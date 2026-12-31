import { expect, expectTypeOf, test } from 'bun:test';
import { request } from 'node:http';
import { createClient } from 'lugas/client';
import type { AppContract } from 'lugas';
import { createStandBoardEdenClient } from '../services/workspaceApi';
import { createStandBoardApp } from './app';
import { createLugasInterviewProof, INTERVIEW_PATH } from './lugasInterviewProof';
import { createLugasWorkspaceApp, startLugasWorkspaceRead } from './lugasSpike';
import { createMemoryWorkspaceStore } from './store';
import { WORKSPACE_READ_PATH } from './workspaceRead';
import { createDefaultWsAuthVerifier } from './wsAuth';

type WorkspaceContract = AppContract<ReturnType<typeof createLugasWorkspaceApp>>;

test.each([
  ['healthy', undefined],
  ['recovery', 'Repair the workspace file first.'],
] as const)(
  'Lugas typed workspace read matches the Elysia/Eden contract (%s)',
  async (_mode, recoveryReason) => {
    const store = createMemoryWorkspaceStore(undefined, recoveryReason);
    const legacy = createStandBoardApp({ store });
    const sidecar = startLugasWorkspaceRead(store);
    const publicApp = createStandBoardApp({ store, proxyWorkspaceRead: sidecar.proxyWorkspaceRead });
    publicApp.listen({ hostname: '127.0.0.1', port: 0 });
    const baseUrl = publicApp.server!.url.origin;
    const client = createClient<WorkspaceContract>({ baseUrl });
    const eden = createStandBoardEdenClient(baseUrl);

    try {
      const legacyResponse = await legacy.handle(new Request(new URL(WORKSPACE_READ_PATH, baseUrl)));
      const legacyBody: unknown = await legacyResponse.json();
      const result = await client.get(WORKSPACE_READ_PATH);
      const edenResult = await eden.api.workspace.get();

      expect(legacyResponse.status).toBe(result.status);
      expect(edenResult.status).toBe(legacyResponse.status);
      if (recoveryReason) {
        if (result.ok || result.status !== 503) throw new Error('Expected the recovery response');
        expectTypeOf(result.error.recoveryMode).toEqualTypeOf<true>();
        expect(result.error).toEqual({ error: recoveryReason, recoveryMode: true });
        expect(legacyBody).toEqual(result.error);
        expect(legacyBody).toEqual(edenResult.error?.value);
      } else {
        if (!result.ok) throw new Error('Expected the workspace response');
        expectTypeOf(result.status).toEqualTypeOf<200>();
        expectTypeOf(result.data.entries[0].memberId).toEqualTypeOf<string>();
        expect(legacyBody).toEqual(result.data);
        expect(legacyBody).toEqual(edenResult.data);
        const healthResponse = await fetch(`${baseUrl}/api/health`);
        expect(await healthResponse.json()).toEqual({ ok: true, recoveryMode: false });
        const wrongMethod = await fetch(new URL(WORKSPACE_READ_PATH, baseUrl), { method: 'POST' });
        expect(wrongMethod.status).toBe(404);
        await sidecar.shutdown();
        expect((await fetch(new URL(WORKSPACE_READ_PATH, baseUrl))).status).toBe(502);
      }
    } finally {
      await publicApp.stop(true);
      await sidecar.shutdown();
    }
  }
);

function handshakeStatus(url: URL, origin: string) {
  return new Promise<number | undefined>((resolve, reject) => {
    const upgrade = request(url, {
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'sec-websocket-version': '13',
        origin,
      },
      signal: AbortSignal.timeout(2_000),
    });
    upgrade.once('response', (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    upgrade.once('upgrade', (_response, socket) => {
      socket.destroy();
      reject(new Error('Unexpectedly upgraded'));
    });
    upgrade.once('error', reject);
    upgrade.end();
  });
}

function nextSocketEvent<EventName extends keyof WebSocketEventMap>(socket: WebSocket, event: EventName) {
  return new Promise<WebSocketEventMap[EventName]>((resolve, reject) => {
    const timeout = AbortSignal.timeout(2_000);
    timeout.addEventListener('abort', () => reject(new Error(`Timed out waiting for ${event}`)), { once: true });
    socket.addEventListener(event, resolve, { once: true, signal: timeout });
    socket.addEventListener('error', () => reject(new Error(`Socket failed waiting for ${event}`)), {
      once: true, signal: timeout,
    });
  });
}

test('native Lugas interview rejects before opening, echoes binary, and closes mock sessions', async () => {
  let opened = 0;
  let closed = 0;
  const receivedSizes: number[] = [];
  const trustedOrigin = 'https://standboard.example';
  const fixtureToken = 'fixture-interviewer';
  const verifyDefault = createDefaultWsAuthVerifier({
    appUrl: trustedOrigin, allowUnauthenticatedLocalWs: false,
  });
  const proof = createLugasInterviewProof(async (params) => {
    if (params.token !== fixtureToken) return verifyDefault(params);
    const originCheck = await verifyDefault({ ...params, token: undefined });
    return originCheck.status === 403 ? originCheck : { authorized: true, uid: 'fixture-user' };
  }, () => {
    opened += 1;
    return {
      echo(frame) {
        receivedSizes.push(frame.byteLength);
        return frame.slice();
      },
      close() { closed += 1; },
    };
  });
  const listener = proof.app.serve({ hostname: '127.0.0.1', port: 0 });
  const endpoint = new URL(INTERVIEW_PATH, listener.url);
  const accepted = new URL(endpoint);
  accepted.searchParams.set('token', fixtureToken);

  try {
    expect(await handshakeStatus(endpoint, trustedOrigin)).toBe(401);
    const invalid = new URL(endpoint);
    invalid.searchParams.set('token', 'malformed-jwt');
    expect(await handshakeStatus(invalid, trustedOrigin)).toBe(401);
    expect(await handshakeStatus(accepted, 'https://other.example')).toBe(403);
    expect(opened).toBe(0);
    expect(proof.activeCount()).toBe(0);

    accepted.protocol = 'ws:';
    const connect = async () => {
      const socket = new WebSocket(accepted);
      socket.binaryType = 'arraybuffer';
      await nextSocketEvent(socket, 'open');
      expect(proof.activeCount()).toBe(1);
      return socket;
    };
    const socket = await connect();
    const sizes = [5, 2 * 1024 * 1024, 2 * 1024 * 1024 + 1];
    for (const size of sizes) {
      const frame = Uint8Array.from({ length: size }, (_, index) => index % 251);
      const echoed = nextSocketEvent(socket, 'message');
      socket.send(frame);
      expect(new Uint8Array((await echoed).data)).toEqual(frame);
    }
    expect(receivedSizes).toEqual(sizes);

    const peerClose = nextSocketEvent(socket, 'close');
    socket.close(1000);
    expect((await peerClose).code).toBe(1000);
    expect(proof.activeCount()).toBe(0);
    expect(closed).toBe(1);

    const reconnect = await connect();
    const draining = nextSocketEvent(reconnect, 'close');
    await listener.lugasLifecycle.shutdown();
    expect((await draining).code).toBe(1001);
    expect(proof.activeCount()).toBe(0);
    expect(opened).toBe(2);
    expect(closed).toBe(2);
  } finally {
    await listener.lugasLifecycle.shutdown();
  }
});
