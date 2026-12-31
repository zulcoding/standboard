import { expect, expectTypeOf, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from 'lugas/client';
import type { AppContract } from 'lugas';
import {
  assertSessionIsolation, createFixtureVerifier, createMockLiveProvider, FIXTURE_MODEL, FIXTURE_ORIGIN, FIXTURE_TOKEN,
  openFixtureSocket, waitFor,
} from '../../tests/qa/live-ws-fixture';
import { createStandBoardApp, getLiveSessionTracker } from './app';
import { createGeminiService, LIVE_TRANSCRIBE_MODEL, type GeminiService } from './geminiService';
import { HEALTH_PATH, STANDBOARD_JSON } from './health';
import { LIVE_INTERVIEW_PATH, LIVE_TRANSCRIBE_PATH } from './liveSockets';
import { createLugasSpikeApp, startLugasSpike } from './lugasSpike';
import { createFileWorkspaceStore, createMemoryWorkspaceStore } from './store';

const pcm = Uint8Array.of(0, 255, 1, 128, 13, 10, 254, 0);
const audio = Buffer.from(pcm).toString('base64');
const audioInput = { audio: { data: audio, mimeType: 'audio/pcm;rate=16000' } };
const routes = [LIVE_INTERVIEW_PATH, LIVE_TRANSCRIBE_PATH] as const;
const modes = ['flag off (Elysia)', 'flag on (public Elysia)', 'flag on (private Lugas)'] as const;
type Mode = typeof modes[number];

function startMode(mode: Mode, gemini: GeminiService) {
  const store = createMemoryWorkspaceStore();
  const verifyWsAuth = createFixtureVerifier();
  const sidecar = mode === modes[0] ? undefined : startLugasSpike(store, gemini, verifyWsAuth);
  const app = createStandBoardApp({ store, gemini, verifyWsAuth, proxyHealthRead: sidecar?.proxyHealthRead });
  app.listen({ hostname: '127.0.0.1', port: 0 });
  const elysiaTracker = getLiveSessionTracker(app)!;
  const native = mode === modes[2];
  return {
    origin: native ? sidecar!.wsOrigin : app.server!.url.origin,
    tracker: native ? sidecar!.liveSessionTracker : elysiaTracker,
    otherTracker: native ? elysiaTracker : sidecar?.liveSessionTracker,
    async stop() {
      elysiaTracker.closeAll();
      await Promise.all([app.stop(true), sidecar?.shutdown()]);
    },
  };
}

function deniedUpgrade(origin: string, route: string, query: string, site?: string) {
  const url = new URL(route + query, origin);
  url.protocol = 'http:';
  return new Promise<{ status: number; headers: object; body: string }>((resolve, reject) => {
    const upgrade = request(url, {
      headers: {
        connection: 'Upgrade', upgrade: 'websocket',
        'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        ...(site ? { origin: site } : {}),
      },
      signal: AbortSignal.timeout(2_000),
    });
    upgrade.on('response', async (response) => {
      try {
        const body = Buffer.concat(await Array.fromAsync<Buffer>(response)).toString();
        resolve({
          status: response.statusCode!,
          headers: Object.fromEntries(Object.entries(response.headers).filter(([name]) => name !== 'date')),
          body,
        });
      } catch (error) { reject(error); }
    });
    upgrade.on('upgrade', (_response, socket) => {
      socket.destroy();
      reject(new Error('Unexpectedly upgraded denied request.'));
    });
    upgrade.on('error', reject);
    upgrade.end();
  });
}

test.each([false, true])('health parity, recoveryMode=%s (typed HTTP, wire headers and no fallback)', async (recoveryMode) => {
  const root = mkdtempSync(join(tmpdir(), 'standboard-health-'));
  const file = join(root, 'workspace.json');
  if (recoveryMode) writeFileSync(file, 'fixture not JSON');
  const store = createFileWorkspaceStore(file);
  const sidecar = startLugasSpike(store);
  const legacy = createStandBoardApp({ store }).listen({ hostname: '127.0.0.1', port: 0 });
  const optIn = createStandBoardApp({ store, proxyHealthRead: sidecar.proxyHealthRead })
    .listen({ hostname: '127.0.0.1', port: 0 });
  const legacyBase = legacy.server!.url.origin;
  const onBase = optIn.server!.url.origin;
  const privateBase = sidecar.wsOrigin.replace('ws:', 'http:');

  async function get(base: string, path: string, method = 'GET') {
    const response = await fetch(base + path, { method, headers: { origin: 'https://unrelated.example' } });
    const headers = Object.fromEntries(response.headers);
    delete headers.date;
    return { status: response.status, headers, body: await response.text() };
  }

  try {
    const expected = { ok: !recoveryMode, recoveryMode };
    const wire = await get(legacyBase, HEALTH_PATH);
    expect(wire).toEqual({
      status: 200, body: JSON.stringify(expected),
      headers: { ...STANDBOARD_JSON, 'content-length': String(JSON.stringify(expected).length) },
    });
    expect(await get(onBase, `${HEALTH_PATH}?probe=1`)).toEqual(wire);
    expect(await get(onBase, `${HEALTH_PATH}/`)).toEqual(wire);
    expect(await get(privateBase, HEALTH_PATH)).toEqual(wire);
    const rootHealth = await get(legacyBase, '/health');
    expect(rootHealth.status).toBe(404);
    expect(await get(onBase, '/health')).toEqual(rootHealth);
    expect(await get(onBase, HEALTH_PATH, 'HEAD')).toEqual(await get(legacyBase, HEALTH_PATH, 'HEAD'));
    expect(await get(onBase, HEALTH_PATH, 'POST')).toEqual(await get(legacyBase, HEALTH_PATH, 'POST'));

    const client = createClient<AppContract<ReturnType<typeof createLugasSpikeApp>>>({ baseUrl: onBase });
    const result = await client.get(HEALTH_PATH);
    expect(result.status).toBe(200);
    if (result.status !== 200) throw new Error('Expected health success.');
    expect(result.data).toEqual(expected);
    expectTypeOf(result.data.ok).toEqualTypeOf<boolean>();
    expectTypeOf(result.data.recoveryMode).toEqualTypeOf<boolean>();

    await sidecar.shutdown();
    expect((await get(onBase, HEALTH_PATH)).status).toBe(502);
    expect(await get(legacyBase, HEALTH_PATH)).toEqual(wire);
  } finally {
    await Promise.all([optIn.stop(true), legacy.stop(true), sidecar.shutdown()]);
    rmSync(root, { recursive: true, force: true });
  }
});

for (const mode of modes) {
  const native = mode === modes[2];

  test(`${mode}: both upgrade guards match the legacy wire and never open rejected sessions`, async () => {
    const mock = createMockLiveProvider();
    const fixture = startMode(mode, mock.gemini);
    try {
      for (const route of routes) {
        for (const rejection of [
          { query: '', status: 401, site: FIXTURE_ORIGIN, error: 'Sign in with Google is required before opening a Gemini Live session.' },
          { query: '?token=malformed-jwt', status: 401, error: 'Invalid or expired authentication token for Gemini Live session.' },
          { query: `?token=${FIXTURE_TOKEN}&token=malformed-jwt`, status: 401, error: 'Invalid or expired authentication token for Gemini Live session.' },
          { query: `?token=${FIXTURE_TOKEN}`, status: 403, site: 'https://other.example', error: 'Cross-origin WebSocket connection rejected.' },
          { query: '', status: 403, site: 'not a URL', error: 'Cross-origin WebSocket connection rejected.' },
        ]) {
          const body = JSON.stringify({ error: rejection.error });
          expect(await deniedUpgrade(fixture.origin, route, rejection.query, rejection.site)).toEqual({
            status: rejection.status, body,
            headers: { ...STANDBOARD_JSON, 'content-length': String(body.length) },
          });
          expect(fixture.tracker.activeCount()).toBe(0);
          expect(mock.opened).toHaveLength(0);
        }
      }
    } finally { await fixture.stop(); }
  });

  test(`${mode}: interview JSON/base64 PCM, turns, transcripts and text`, async () => {
    const mock = createMockLiveProvider();
    const fixture = startMode(mode, mock.gemini);
    const client = openFixtureSocket(fixture.origin, LIVE_INTERVIEW_PATH, {
      memberName: '  First + Last ', divisionName: ' Engineering ', voice: ' Puck ', language: 'en',
    });
    try {
      await client.ready();
      expect(client.json()).toEqual([{ type: 'ready', model: FIXTURE_MODEL, resolvedModel: FIXTURE_MODEL }]);
      expect(mock.interviewQueries).toEqual([{ memberName: 'First + Last', divisionName: 'Engineering', voiceName: 'Puck', language: 'en' }]);
      expect(fixture.tracker.activeCount()).toBe(1);
      expect(fixture.otherTracker?.activeCount() ?? 0).toBe(0);
      client.send({ audio, text: 'audio takes precedence' });
      client.send({ text: ` \t${'a'.repeat(1001)} ` });
      mock.interviews[0].onAudio(audio);
      mock.interviews[0].onInputTranscript('synthetic input');
      mock.interviews[0].onOutputTranscript('synthetic output');
      mock.interviews[0].onInterrupted();
      mock.interviews[0].onTurnComplete();
      await waitFor(() => client.frames.length === 6 && mock.opened[0].calls.length === 2, 'interview frames');
      expect(mock.opened[0].calls).toEqual([audioInput, { text: 'a'.repeat(1000) }]);
      expect(client.json().slice(1)).toEqual([
        { type: 'audio', audio }, { type: 'inputTranscript', text: 'synthetic input' },
        { type: 'outputTranscript', text: 'synthetic output' }, { type: 'interrupted' }, { type: 'turnComplete' },
      ]);
      expect(Buffer.from(client.json()[1].audio, 'base64')).toEqual(Buffer.from(pcm));

      mock.opened[0].failSend = true;
      client.send({ text: 'synthetic send failure' });
      await waitFor(() => client.frames.length === 7, 'forwarding error');
      expect(client.json()[6]).toEqual({ type: 'error', error: 'Could not forward live interview input.' });
      expect(fixture.tracker.activeCount()).toBe(1);

      client.socket.close();
      await client.closed();
      await waitFor(() => fixture.tracker.activeCount() === 0, 'graceful disconnect');
      expect(mock.opened[0].closes).toBe(1);
      expect(client.errors).toHaveLength(0);
    } finally { await fixture.stop(); }
  });

  test(`${mode}: transcribe PCM, split EOF, duplicate suppression, next utterance and final`, async () => {
    const mock = createMockLiveProvider();
    const fixture = startMode(mode, mock.gemini);
    const client = openFixtureSocket(fixture.origin, LIVE_TRANSCRIBE_PATH);
    try {
      await client.ready();
      expect(client.json()).toEqual([{ type: 'ready', model: LIVE_TRANSCRIBE_MODEL }]);
      for (const input of [
        { audioStreamEnd: true }, { audio, audioStreamEnd: true }, { audio },
        { audioStreamEnd: true }, { audioStreamEnd: true }, { audio }, { audioStreamEnd: true },
      ]) client.send(input);
      await waitFor(() => mock.opened[0].calls.length === 4, 'EOF input sequence');
      expect(mock.opened[0].calls).toEqual([audioInput, { audioStreamEnd: true }, audioInput, { audioStreamEnd: true }]);
      mock.transcriptions[0].onInterim('synthetic interim');
      mock.transcriptions[0].onFinal('synthetic final');
      await waitFor(() => client.frames.length === 4, 'transcribe output');
      expect(client.json().slice(1)).toEqual([
        { type: 'error', error: 'Send end-of-audio separately from an audio chunk.' },
        { type: 'interim', text: 'synthetic interim' }, { type: 'final', text: 'synthetic final' },
      ]);
      expect(fixture.otherTracker?.activeCount() ?? 0).toBe(0);
      expect(client.errors).toHaveLength(0);
    } finally { await fixture.stop(); }
  });

  test(`${mode}: invalid input is not forwarded and a subsequent valid frame still works`, async () => {
    const mock = createMockLiveProvider();
    const fixture = startMode(mode, mock.gemini);
    const client = openFixtureSocket(fixture.origin, LIVE_TRANSCRIBE_PATH);
    try {
      await client.ready();
      client.socket.send('not JSON');
      client.socket.send(pcm);
      client.send({ audioStreamEnd: false });
      client.send({ audio });
      await waitFor(() => mock.opened[0].calls.length === 1, 'valid frame after invalid inputs');
      expect(mock.opened[0].calls).toEqual([audioInput]);
      const errors = native ? [
        'Invalid request payload.', 'Invalid request payload.', 'Invalid request payload.',
      ] : ['Invalid root: must be object', 'Invalid audioStreamEnd: must be equal to constant'];
      await waitFor(() => client.frames.length >= 1 + errors.length, 'validation errors');
      expect(client.json().slice(1)).toEqual(errors.map((error) => ({ error })));
      expect(client.socket.readyState).toBe(WebSocket.OPEN);
    } finally { await fixture.stop(); }
  });

  for (const { label, route, body, expected } of [
    { label: 'interview audio', route: LIVE_INTERVIEW_PATH, body: { audio: 'Ag==' }, expected: { audio: { ...audioInput.audio, data: 'Ag==' } } },
    { label: 'interview text', route: LIVE_INTERVIEW_PATH, body: { text: 'fixture text' }, expected: { text: 'fixture text' } },
    { label: 'transcribe EOF after PCM', route: LIVE_TRANSCRIBE_PATH, body: { audioStreamEnd: true }, expected: { audioStreamEnd: true } },
  ] as const) {
    test(`${mode}: rejects leading-space ${label} without forwarding, accepts compact JSON`, async () => {
      const mock = createMockLiveProvider();
      const fixture = startMode(mode, mock.gemini);
      const client = openFixtureSocket(fixture.origin, route);
      try {
        await client.ready();
        const session = mock.opened[0];
        const priorCalls = route === LIVE_TRANSCRIBE_PATH ? [audioInput] : [];
        if (priorCalls.length) {
          client.send({ audio });
          await waitFor(() => session.calls.length > 0, 'PCM before EOF');
        }
        client.socket.send(` ${JSON.stringify(body)}`);
        await waitFor(() => client.frames.length >= 2, 'leading-space validation response');
        expect(client.json().slice(1)).toEqual([{ error: native ? 'Invalid request payload.' : 'Invalid root: must be object' }]);
        expect(session.calls).toEqual(priorCalls);

        client.send(body);
        await waitFor(() => session.calls.length > priorCalls.length, 'compact JSON accepted');
        expect(session.calls).toEqual([...priorCalls, expected]);
        expect(client.socket.readyState).toBe(WebSocket.OPEN);
      } finally { await fixture.stop(); }
    });
  }

  test(`${mode}: eight concurrent sessions retain input and callback identity`, async () => {
    const mock = createMockLiveProvider();
    const fixture = startMode(mode, mock.gemini);
    try {
      await assertSessionIsolation({ ...fixture, mock });
    } finally { await fixture.stop(); }
  });

  for (const route of routes) {
    test(`${mode}: ${route} terminate pending/ready, reconnect, error/close and late audio`, async () => {
      const mock = createMockLiveProvider();
      const fixture = startMode(mode, mock.gemini);
      const pending = Promise.withResolvers<void>();
      mock.holdNextConnect(pending.promise);
      try {
        const early = openFixtureSocket(fixture.origin, route);
        await waitFor(() => mock.opened.length === 1, 'held upstream');
        expect(fixture.tracker.activeCount()).toBe(1);
        early.terminate();
        await early.closed();
        expect(early.closes[0].code).toBe(1006);
        await waitFor(() => fixture.tracker.activeCount() === 0, 'pending handshake cleanup');
        pending.resolve();
        await waitFor(() => mock.opened[0].closes === 1, 'late upstream disposal');
        expect(early.frames).toEqual([]);

        const streaming = openFixtureSocket(fixture.origin, route);
        await streaming.ready();
        streaming.send({ audio });
        await waitFor(() => mock.opened[1]?.calls.length === 1, 'streaming input');
        streaming.terminate();
        await streaming.closed();
        expect(streaming.closes[0].code).toBe(1006);
        await waitFor(() => fixture.tracker.activeCount() === 0, 'abrupt cleanup');
        expect(mock.opened[1].closes).toBe(1);

        const reconnected = openFixtureSocket(fixture.origin, route);
        await reconnected.ready();
        const upstream = route === LIVE_INTERVIEW_PATH ? mock.interviews[2] : mock.transcriptions[2];
        expect(fixture.tracker.activeCount()).toBe(1);
        upstream.onClose();
        if (reconnected.socket.readyState === WebSocket.OPEN) reconnected.send({ audio });
        await reconnected.closed();
        expect(reconnected.json().slice(1)).toEqual([{ type: 'closed' }]);
        expect(fixture.tracker.activeCount()).toBe(0);
        expect(mock.opened[2].calls).toEqual([]);
        expect(mock.opened[2].closes).toBe(1);

        const errored = openFixtureSocket(fixture.origin, route);
        await errored.ready();
        const failing = route === LIVE_INTERVIEW_PATH ? mock.interviews[3] : mock.transcriptions[3];
        failing.onError('synthetic upstream error');
        if (!native) {
          await waitFor(() => errored.frames.length === 2, 'legacy error frame');
          expect(fixture.tracker.activeCount()).toBe(1);
          expect(errored.socket.readyState).toBe(WebSocket.OPEN);
          failing.onClose();
        }
        await errored.closed();
        failing.onClose();
        expect(errored.json().slice(1)).toEqual([
          { type: 'error', error: 'synthetic upstream error' }, { type: 'closed' },
        ]);
        expect(fixture.tracker.activeCount()).toBe(0);
        expect(mock.opened.map((session) => session.closes)).toEqual([1, 1, 1, 1]);
        expect(reconnected.errors.concat(errored.errors)).toHaveLength(0);
        expect(fixture.otherTracker?.activeCount() ?? 0).toBe(0);
      } finally {
        pending.resolve();
        await fixture.stop();
      }
    });
  }
}

test('explicit Lugas endpoint is not proxied or retried on public Elysia', async () => {
  const store = createMemoryWorkspaceStore();
  const mock = createMockLiveProvider();
  const verifyWsAuth = createFixtureVerifier();
  const sidecar = startLugasSpike(store, mock.gemini, verifyWsAuth);
  const publicApp = createStandBoardApp({ store, gemini: mock.gemini, verifyWsAuth, proxyHealthRead: sidecar.proxyHealthRead })
    .listen({ hostname: '127.0.0.1', port: 0 });
  const publicTracker = getLiveSessionTracker(publicApp)!;
  try {
    const privateUrl = new URL(`${LIVE_INTERVIEW_PATH}?token=${FIXTURE_TOKEN}`, sidecar.wsOrigin);
    privateUrl.protocol = 'http:';
    const nonUpgrade = await fetch(privateUrl);
    expect(nonUpgrade.status).toBe(426);
    expect(nonUpgrade.headers.get('upgrade')).toBe('websocket');
    expect(mock.opened).toHaveLength(0);

    await sidecar.shutdown();
    const failed = openFixtureSocket(sidecar.wsOrigin, LIVE_INTERVIEW_PATH);
    await waitFor(() => failed.errors.length || failed.closes.length, 'private endpoint connection refused');
    expect(failed.frames).toHaveLength(0);
    expect(mock.opened).toHaveLength(0);
    expect(publicTracker.activeCount()).toBe(0);

    const publicSocket = openFixtureSocket(publicApp.server!.url.origin, LIVE_INTERVIEW_PATH);
    await publicSocket.ready();
    expect(publicSocket.json()[0].type).toBe('ready');
    expect(publicTracker.activeCount()).toBe(1);
    expect(sidecar.liveSessionTracker.activeCount()).toBe(0);
  } finally {
    publicTracker.closeAll();
    await Promise.all([publicApp.stop(true), sidecar.shutdown()]);
  }
});

test('native Lugas opt-in binary PCM: empty and small frame boundaries; transcription downstream is text-only', async () => {
  const mock = createMockLiveProvider();
  const fixture = startMode(modes[2], mock.gemini);
  const interview = openFixtureSocket(fixture.origin, LIVE_INTERVIEW_PATH, { audioFormat: 'binary' });
  const transcribe = openFixtureSocket(fixture.origin, LIVE_TRANSCRIBE_PATH, { audioFormat: 'binary' });
  try {
    await Promise.all([interview.ready(), transcribe.ready()]);
    const samples = [Buffer.alloc(0), ...[1, 3, 8, 125, 126].map((size) =>
      Buffer.from(Uint8Array.from({ length: size }, (_, index) => pcm[(index + 1) % pcm.length])))];
    const nonEmpty = samples.slice(1);
    for (const sample of samples) {
      interview.socket.send(sample);
      transcribe.socket.send(sample);
    }
    transcribe.send({ audioStreamEnd: true });
    await waitFor(() => mock.opened.reduce((total, session) => total + session.calls.length, 0) >= nonEmpty.length * 2 + 1, 'binary inputs and EOF');
    for (const session of mock.opened) {
      const inputs = nonEmpty.map((sample) => ({ audio: { ...audioInput.audio, data: sample.toString('base64') } }));
      expect(session.calls).toEqual(session.kind === 'interview' ? inputs : [...inputs, { audioStreamEnd: true }]);
      expect(session.calls.slice(0, nonEmpty.length).map((call) => Buffer.from(call.audio!.data, 'base64'))).toEqual(nonEmpty);
    }
    for (const sample of samples) mock.interviews[0].onAudio(sample.toString('base64'));
    mock.interviews[0].onTurnComplete();
    mock.transcriptions[0].onFinal('binary input final');
    await waitFor(() => interview.frames.length >= samples.length + 2 && transcribe.frames.length >= 2, 'binary outputs and markers');
    expect(interview.frames).toHaveLength(samples.length + 2);
    for (const [index, sample] of samples.entries()) {
      const frame = interview.frames[index + 1];
      expect(frame).toBeInstanceOf(ArrayBuffer);
      expect(Buffer.from(frame as ArrayBuffer)).toEqual(sample);
    }
    expect(JSON.parse(String(interview.frames.at(-1)))).toEqual({ type: 'turnComplete' });
    expect(transcribe.json().slice(1)).toEqual([{ type: 'final', text: 'binary input final' }]);
    expect(fixture.tracker.activeCount()).toBe(2);
    expect(fixture.otherTracker!.activeCount()).toBe(0);
  } finally { await fixture.stop(); }
  await Promise.all([interview.closed(), transcribe.closed()]);
  expect(fixture.tracker.activeCount()).toBe(0);
  expect(mock.opened.map((session) => session.closes)).toEqual([1, 1]);
  expect(interview.closes[0].code).toBe(1001);
  expect(transcribe.closes[0].code).toBe(1001);
});

test('native Lugas reports the actual GEMINI_LIVE_MODEL; rejected models are not retried', async () => {
  const previous = process.env.GEMINI_LIVE_MODEL;
  const attempts: string[] = [];
  const gemini = createGeminiService({
    createLiveClient: () => ({
      live: {
        async connect({ model }: { model: string }) {
          attempts.push(model);
          if (model === 'rejected-model') throw new Error('Model not available');
          process.env.GEMINI_LIVE_MODEL = 'changed-after-connect';
          return { sendRealtimeInput() {}, close() {} };
        },
      },
    }) as never,
  });
  const fixture = startMode(modes[2], gemini);
  try {
    process.env.GEMINI_LIVE_MODEL = 'accepted-model';
    const accepted = openFixtureSocket(fixture.origin, LIVE_INTERVIEW_PATH);
    await accepted.ready();
    expect(accepted.json()).toEqual([{ type: 'ready', model: 'accepted-model', resolvedModel: 'accepted-model' }]);
    accepted.socket.close();
    await waitFor(() => fixture.tracker.activeCount() === 0, 'first model session cleanup');

    process.env.GEMINI_LIVE_MODEL = 'rejected-model';
    const rejected = openFixtureSocket(fixture.origin, LIVE_INTERVIEW_PATH);
    await rejected.closed();
    expect(rejected.json()).toEqual([{ type: 'error', error: 'Model not available' }]);
    expect(fixture.tracker.activeCount()).toBe(0);
    expect(attempts).toEqual(['accepted-model', 'rejected-model']);
  } finally {
    if (previous === undefined) delete process.env.GEMINI_LIVE_MODEL;
    else process.env.GEMINI_LIVE_MODEL = previous;
    await fixture.stop();
  }
});
