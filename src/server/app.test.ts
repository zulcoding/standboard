import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createStandBoardApp, getLiveSessionTracker } from './app';
import {
  createFileWorkspaceStore,
  createMemoryWorkspaceStore,
} from './store';
import {
  createGeminiService,
  resolveLiveModel,
  type GeminiService,
  type LiveSessionLike,
} from './geminiService';
import type { WsAuthVerifier } from './wsAuth';
import { createSeedWorkspace } from '../data/seedWorkspace';
import { createStandBoardEdenClient } from '../services/workspaceApi';

function createStubGeminiService(overrides?: Partial<GeminiService>): GeminiService {
  const defaultSession = (): LiveSessionLike => ({
    sendRealtimeInput: () => {},
    close: () => {},
  });

  return {
    chat: async () => ({
      reply: 'Mock coach reply',
      model: 'gemini-4-hydrogen',
      thinkingUsed: false,
    }),
    velocityAnalysis: async () => ({
      analysis: 'Mock velocity analysis',
      model: 'gemini-4-carbon',
      thinkingLevel: 'HIGH',
      generatedAt: new Date().toISOString(),
    }),
    extractStandup: async () => [],
    transcribeAudio: async () => ({
      transcript: 'Mock audio transcript',
      model: 'gemini-3.5-transcribe',
    }),
    connectLiveInterview: async () => defaultSession(),
    connectLiveTranscribe: async () => defaultSession(),
    ...overrides,
  };
}

function createTokenAuthVerifier(validToken = 'valid-firebase-jwt'): WsAuthVerifier {
  return async ({ originHeader, hostHeader, token }) => {
    if (originHeader && hostHeader) {
      try {
        if (new URL(originHeader).host !== hostHeader) {
          return {
            authorized: false,
            status: 403,
            error: 'Cross-origin WebSocket connection rejected.',
          };
        }
      } catch {
        return {
          authorized: false,
          status: 403,
          error: 'Invalid WebSocket origin.',
        };
      }
    } else if (originHeader && !hostHeader) {
      return {
        authorized: false,
        status: 403,
        error: 'Cross-origin WebSocket connection rejected.',
      };
    }

    if (token !== validToken) {
      return {
        authorized: false,
        status: 401,
        error: 'Unauthorized WebSocket token.',
      };
    }

    return {
      authorized: true,
      uid: 'test-user-123',
      email: 'dev@standboard.team',
    };
  };
}

function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2000,
  stepMs = 15
): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error('Timed out waiting for condition'));
        return;
      }
      setTimeout(tick, stepMs);
    };
    tick();
  });
}

describe('Elysia 2 API compatibility, validation, and unknown /api/* 404 JSON', () => {
  test('normalizes Elysia 2 TypeBox validation errors (422 -> 400 { error }) and malformed JSON (400 { error })', async () => {
    const app = createStandBoardApp({
      store: createMemoryWorkspaceStore(),
      gemini: createStubGeminiService(),
      verifyWsAuth: createTokenAuthVerifier(),
    });

    const badValidationRes = await app.handle(
      new Request('http://localhost/api/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'Invalid division test',
          project: 'Core',
          divisionId: 'invalid-division',
          assigneeId: 'm-marcus',
          dueDate: '2026-12-05',
        }),
      })
    );
    expect(badValidationRes.status).toBe(400);
    const valBody = (await badValidationRes.json()) as Record<string, unknown>;
    expect(typeof valBody.error).toBe('string');
    expect((valBody.error as string).length).toBeGreaterThan(0);

    const badJsonRes = await app.handle(
      new Request('http://localhost/api/standups', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not valid json',
      })
    );
    expect(badJsonRes.status).toBe(400);
    const jsonBody = (await badJsonRes.json()) as Record<string, unknown>;
    expect(jsonBody.error).toBe('Malformed JSON request body.');
  });

  test('unknown /api/* routes always return 404 JSON, never SPA HTML', async () => {
    const app = createStandBoardApp({
      store: createMemoryWorkspaceStore(),
      gemini: createStubGeminiService(),
      verifyWsAuth: createTokenAuthVerifier(),
    });

    // Simulate production SPA fallback mounted after API routes
    app.get('/*', () => new Response('<html><body>SPA</body></html>', {
      headers: { 'content-type': 'text/html' },
    }));

    const missingApi = await app.handle(
      new Request('http://localhost/api/does-not-exist', { method: 'GET' })
    );
    expect(missingApi.status).toBe(404);
    expect(missingApi.headers.get('content-type')).toContain('application/json');
    const body = (await missingApi.json()) as { error: string };
    expect(body.error).toBe('API route not found.');

    const missingPostApi = await app.handle(
      new Request('http://localhost/api/unknown/action', { method: 'POST' })
    );
    expect(missingPostApi.status).toBe(404);
    expect(missingPostApi.headers.get('content-type')).toContain('application/json');

    const spaPage = await app.handle(
      new Request('http://localhost/dashboard', { method: 'GET' })
    );
    expect(spaPage.status).toBe(200);
    expect(spaPage.headers.get('content-type')).toContain('text/html');
  });

  test('Eden Treaty client performs typed CRUD round-trips and preserves ISO timestamp strings', async () => {
    const app = createStandBoardApp({
      store: createMemoryWorkspaceStore(),
      gemini: createStubGeminiService(),
      verifyWsAuth: createTokenAuthVerifier(),
    });

    const server = app.listen({ port: 0, hostname: '127.0.0.1' });
    const port = server.server?.port;
    expect(typeof port).toBe('number');

    try {
      const client = createStandBoardEdenClient(`http://127.0.0.1:${port}`);

      const wsRes = await client.api.workspace.get();
      expect(wsRes.error).toBeNull();
      expect(wsRes.status).toBe(200);
      expect(wsRes.data && 'divisions' in wsRes.data).toBe(true);

      const created = await client.api.tasks.post({
        title: 'Eden Treaty E2E task',
        project: 'Platform',
        divisionId: 'engineering',
        assigneeId: 'm-marcus',
        status: 'todo',
        priority: 'high',
        dueDate: '2026-12-10',
        notes: 'Created via Eden client',
      });
      expect(created.error).toBeNull();
      expect(created.status).toBe(201);
      const taskData = created.data as { task: { id: string; createdAt: unknown } };
      expect(typeof taskData.task.createdAt).toBe('string');

      const patched = await client.api.tasks({ id: taskData.task.id }).patch({
        status: 'in_progress',
      });
      expect(patched.error).toBeNull();
      expect(patched.status).toBe(200);

      const deleted = await client.api.tasks({ id: taskData.task.id }).delete();
      expect(deleted.error).toBeNull();
      expect(deleted.status).toBe(200);

      const badRes = await client.api.tasks({ id: 'nonexistent-id' }).delete();
      expect(badRes.status).toBe(404);
      expect((badRes.error?.value as { error?: string })?.error).toBe('Task not found.');
    } finally {
      server.stop(true);
    }
  });
});

describe('Three legacy bug regressions (recovery mode, calendar dates, honest reminders)', () => {
  test('corrupt workspace.json is NEVER overwritten and puts API into 503 recovery mode', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'standboard-recovery-'));
    const dataFile = path.join(tmpDir, 'workspace.json');
    const corruptRaw = '{ "broken": true, "unclosed": [';
    fs.writeFileSync(dataFile, corruptRaw, 'utf-8');

    try {
      const store = createFileWorkspaceStore(dataFile);
      expect(store.getRecoveryStatus().recoveryMode).toBe(true);

      const app = createStandBoardApp({
        store,
        gemini: createStubGeminiService(),
        verifyWsAuth: createTokenAuthVerifier(),
      });

      const healthRes = await app.handle(new Request('http://localhost/api/health'));
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({ ok: false, recoveryMode: true });

      const getWsRes = await app.handle(new Request('http://localhost/api/workspace'));
      expect(getWsRes.status).toBe(503);
      const wsErr = (await getWsRes.json()) as { error: string; recoveryMode: boolean };
      expect(wsErr.recoveryMode).toBe(true);
      expect(wsErr.error).toContain('preserved untouched');

      const mutRes = await app.handle(
        new Request('http://localhost/api/tasks', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'Should fail in recovery mode',
            project: 'Core',
            divisionId: 'engineering',
            assigneeId: 'm-marcus',
            dueDate: '2026-12-10',
          }),
        })
      );
      expect(mutRes.status).toBe(503);
      const mutErr = (await mutRes.json()) as { error: string; recoveryMode: boolean };
      expect(mutErr.recoveryMode).toBe(true);

      // Corrupt file on disk must remain byte-for-byte untouched
      expect(fs.readFileSync(dataFile, 'utf-8')).toBe(corruptRaw);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('invalid calendar dates (2026-02-31, 2025-02-29) are rejected with 400 before mutating workspace', async () => {
    const store = createMemoryWorkspaceStore(createSeedWorkspace());
    const initialTaskCount = store.getState().tasks.length;
    const initialEntryCount = store.getState().entries.length;
    const existingTaskId = store.getState().tasks[0].id;
    const existingTaskDue = store.getState().tasks[0].dueDate;

    const app = createStandBoardApp({
      store,
      gemini: createStubGeminiService(),
      verifyWsAuth: createTokenAuthVerifier(),
    });

    const standupRes = await app.handle(
      new Request('http://localhost/api/standups', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          memberId: 'm-marcus',
          divisionId: 'engineering',
          date: '2026-02-31',
          plans: ['Ship feature'],
          completed: [],
          blockers: [],
        }),
      })
    );
    expect(standupRes.status).toBe(400);

    const carryRes = await app.handle(
      new Request('http://localhost/api/standups/carry-over', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          taskId: existingTaskId,
          date: '2025-02-29',
        }),
      })
    );
    expect(carryRes.status).toBe(400);

    const createTaskRes = await app.handle(
      new Request('http://localhost/api/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'Impossible due date',
          project: 'API',
          divisionId: 'engineering',
          assigneeId: 'm-marcus',
          dueDate: '2026-02-31',
        }),
      })
    );
    expect(createTaskRes.status).toBe(400);

    const patchTaskRes = await app.handle(
      new Request(`http://localhost/api/tasks/${existingTaskId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dueDate: '2026-04-31' }),
      })
    );
    expect(patchTaskRes.status).toBe(400);

    const publishRes = await app.handle(
      new Request('http://localhost/api/live/publish', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          divisionId: 'engineering',
          date: '2026-02-31',
        }),
      })
    );
    expect(publishRes.status).toBe(400);

    expect(store.getState().tasks.length).toBe(initialTaskCount);
    expect(store.getState().entries.length).toBe(initialEntryCount);
    expect(store.getState().tasks[0].dueDate).toBe(existingTaskDue);
  });

  test('rejected mixed task patch stays rejected after reads and later writes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'standboard-task-patch-'));
    const dataFile = path.join(tmpDir, 'workspace.json');
    try {
      const store = createFileWorkspaceStore(dataFile);
      const before = { ...store.getState().tasks[0] };
      const initialBytes = fs.readFileSync(dataFile, 'utf-8');
      const app = createStandBoardApp({
        store,
        gemini: createStubGeminiService(),
        verifyWsAuth: createTokenAuthVerifier(),
      });

      const patch = (body: Record<string, string>) =>
        app.handle(new Request(`http://localhost/api/tasks/${before.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }));

      const rejectedDate = before.dueDate === '2026-12-11' ? '2026-12-12' : '2026-12-11';
      const rejected = await patch({ dueDate: rejectedDate, title: '   ' });
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toEqual({ error: 'Task title cannot be empty.' });
      const read = await app.handle(new Request('http://localhost/api/workspace'));
      expect(read.status).toBe(200);
      const snapshot = (await read.json()) as { tasks: (typeof before)[] };
      expect(snapshot.tasks.find((task) => task.id === before.id)).toEqual(before);
      expect(fs.readFileSync(dataFile, 'utf-8')).toBe(initialBytes);

      const accepted = await patch({ notes: 'Independent accepted edit' });
      expect(accepted.status).toBe(200);
      const persisted = createFileWorkspaceStore(dataFile).getState().tasks.find((task) => task.id === before.id);
      expect(persisted?.dueDate).toBe(before.dueDate);
      expect(persisted?.title).toBe(before.title);
      expect(persisted?.notes).toBe('Independent accepted edit');

      expect((await patch({ dueDate: rejectedDate, title: 'Accepted title' })).status).toBe(200);
      const committed = createFileWorkspaceStore(dataFile).getState().tasks.find((task) => task.id === before.id);
      expect(committed?.dueDate).toBe(rejectedDate);
      expect(committed?.title).toBe('Accepted title');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('reminder send endpoint states reminder was recorded in audit log, not externally sent', async () => {
    const app = createStandBoardApp({
      store: createMemoryWorkspaceStore(),
      gemini: createStubGeminiService(),
      verifyWsAuth: createTokenAuthVerifier(),
    });

    const res = await app.handle(
      new Request('http://localhost/api/reminders/engineering/send', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          recipientNames: ['Devon Brooks'],
          message: 'Please post your standup.',
        }),
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      logged: boolean;
      notice: string;
      log: { recipientNames: string[] };
    };
    expect(body.logged).toBe(true);
    expect(body.notice.toLowerCase()).toContain('recorded in audit log');
    expect(body.notice.toLowerCase()).toContain('external delivery not dispatched');
    expect(body.notice.toLowerCase()).not.toContain('sent');
    expect(body.log.recipientNames).toEqual(['Devon Brooks']);
  });
});

describe('WebSocket authentication & mock-Gemini disconnect lifecycle (/ws/live-interview & /ws/live-transcribe)', () => {
  test('rejects unauthenticated and cross-origin upgrades before Gemini session creation', async () => {
    let connectCalls = 0;
    const app = createStandBoardApp({
      store: createMemoryWorkspaceStore(),
      gemini: createStubGeminiService({
        connectLiveInterview: async () => {
          connectCalls += 1;
          return { sendRealtimeInput: () => {}, close: () => {} };
        },
        connectLiveTranscribe: async () => {
          connectCalls += 1;
          return { sendRealtimeInput: () => {}, close: () => {} };
        },
      }),
      verifyWsAuth: createTokenAuthVerifier('secret-token'),
    });

    const server = app.listen({ port: 0, hostname: '127.0.0.1' });
    const port = server.server?.port!;

    try {
      const unauthHttp = await app.handle(
        new Request(`http://127.0.0.1:${port}/ws/live-interview?memberName=Marcus`, {
          headers: {
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'sec-websocket-version': '13',
            host: `127.0.0.1:${port}`,
          },
        })
      );
      expect(unauthHttp.status).toBe(401);

      const unauthTranscribe = await app.handle(
        new Request(`http://127.0.0.1:${port}/ws/live-transcribe`, {
          headers: {
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'sec-websocket-version': '13',
            host: `127.0.0.1:${port}`,
          },
        })
      );
      expect(unauthTranscribe.status).toBe(401);

      const crossOriginHttp = await app.handle(
        new Request(`http://127.0.0.1:${port}/ws/live-interview?token=secret-token`, {
          headers: {
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'sec-websocket-version': '13',
            origin: 'https://evil.example',
            host: `127.0.0.1:${port}`,
          },
        })
      );
      expect(crossOriginHttp.status).toBe(403);

      // Native WebSocket client without token should fail to open against real server
      await new Promise<void>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/live-interview`);
        ws.onerror = () => resolve();
        ws.onclose = () => resolve();
      });

      await new Promise<void>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/live-transcribe`);
        ws.onerror = () => resolve();
        ws.onclose = () => resolve();
      });

      expect(connectCalls).toBe(0);
      expect(getLiveSessionTracker(app)!.activeCount()).toBe(0);
    } finally {
      server.stop(true);
    }
  });

  for (const route of [
    {
      name: 'live-interview',
      buildUrl: (port: number) =>
        `ws://127.0.0.1:${port}/ws/live-interview?token=valid-firebase-jwt&memberName=Marcus&divisionName=Engineering&voice=Zephyr&language=en`,
    },
    {
      name: 'live-transcribe',
      buildUrl: (port: number) =>
        `ws://127.0.0.1:${port}/ws/live-transcribe?token=valid-firebase-jwt`,
    },
  ]) {
    test(`${route.name}: handles disconnect before ready, during streaming, and reconnect with zero zombie sessions`, async () => {
      let openCount = 0;
      let closeCount = 0;
      const receivedInputs: Array<Parameters<LiveSessionLike['sendRealtimeInput']>[0]> = [];
      let pendingResolve: ((session: LiveSessionLike) => void) | null = null;
      let holdConnectPromise = true;

      const makeMockSession = (): LiveSessionLike => {
        let closed = false;
        return {
          sendRealtimeInput: (payload) => {
            receivedInputs.push(payload);
          },
          close: () => {
            if (!closed) {
              closed = true;
              closeCount += 1;
            }
          },
        };
      };

      const connectMock = async () => {
        openCount += 1;
        if (holdConnectPromise) {
          return new Promise<LiveSessionLike>((resolve) => {
            pendingResolve = resolve;
          });
        }
        return makeMockSession();
      };

      const app = createStandBoardApp({
        store: createMemoryWorkspaceStore(),
        gemini: createStubGeminiService({
          connectLiveInterview: connectMock,
          connectLiveTranscribe: connectMock,
        }),
        verifyWsAuth: createTokenAuthVerifier('valid-firebase-jwt'),
      });

      const server = app.listen({ port: 0, hostname: '127.0.0.1' });
      const port = server.server?.port!;
      const tracker = getLiveSessionTracker(app)!;

      try {
        // 1. Disconnect BEFORE upstream Gemini resolves (`ready`)
        const earlyFrames: unknown[] = [];
        const wsEarly = new WebSocket(route.buildUrl(port));
        wsEarly.onmessage = (e) => earlyFrames.push(JSON.parse(String(e.data)));
        await waitForCondition(() => pendingResolve !== null);
        wsEarly.close();
        await waitForCondition(() => wsEarly.readyState === WebSocket.CLOSED);

        // Now upstream resolves after client already disconnected
        pendingResolve!(makeMockSession());
        await waitForCondition(() => closeCount === 1);
        expect(earlyFrames.length).toBe(0);
        expect(tracker.activeCount()).toBe(0);

        // 2. Connect, wait for `ready`, stream audio/text, and disconnect DURING streaming
        holdConnectPromise = false;
        const streamReady = await new Promise<WebSocket>((resolve, reject) => {
          const ws = new WebSocket(route.buildUrl(port));
          ws.onmessage = (e) => {
            const msg = JSON.parse(String(e.data)) as { type?: string };
            if (msg.type === 'ready') resolve(ws);
          };
          ws.onerror = () => reject(new Error('Stream socket error'));
        });

        expect(tracker.activeCount()).toBe(1);
        if (route.name === 'live-interview') {
          streamReady.send(JSON.stringify({ audio: 'AQID' }));
          streamReady.send(JSON.stringify({ text: 'Hello StandBoard AI' }));
          await waitForCondition(() => receivedInputs.length >= 2);
        } else {
          // No empty/duplicate EOF, and a new clip can reuse the same upstream session.
          for (const payload of [
            { audioStreamEnd: true }, { audio: 'AQIDBA==' },
            { audioStreamEnd: true }, { audioStreamEnd: true }, { audio: 'BAUGBw==' },
            { audioStreamEnd: true },
          ]) streamReady.send(JSON.stringify(payload));
          await waitForCondition(() => receivedInputs.length >= 4);
          expect(receivedInputs).toEqual([
            { audio: { data: 'AQIDBA==', mimeType: 'audio/pcm;rate=16000' } },
            { audioStreamEnd: true },
            { audio: { data: 'BAUGBw==', mimeType: 'audio/pcm;rate=16000' } },
            { audioStreamEnd: true },
          ]);
        }

        streamReady.close();
        await waitForCondition(() => closeCount === 2);
        expect(tracker.activeCount()).toBe(0);

        // 3. Reconnect immediately — no duplicate/zombie sessions
        const wsReconnect = await new Promise<WebSocket>((resolve, reject) => {
          const ws = new WebSocket(route.buildUrl(port));
          ws.onmessage = (e) => {
            const msg = JSON.parse(String(e.data)) as { type?: string };
            if (msg.type === 'ready') resolve(ws);
          };
          ws.onerror = () => reject(new Error('Reconnect socket error'));
        });

        expect(tracker.activeCount()).toBe(1);
        wsReconnect.close();
        await waitForCondition(() => closeCount === 3);

        expect(openCount).toBe(3);
        expect(closeCount).toBe(3);
        expect(tracker.activeCount()).toBe(0);
      } finally {
        server.stop(true);
      }
    });
  }
});

describe('Live interview upstream-close lifecycle & GEMINI_LIVE_MODEL env', () => {
  for (const route of ['live-interview', 'live-transcribe']) {
    test(`${route}: upstream close drops racing audio and releases the slot once`, async () => {
      let closeProvider!: () => void;
      let sendCalls = 0;
      let closeCalls = 0;
      const connect = async ({ callbacks }: { callbacks: { onClose: () => void } }) => {
        closeProvider = callbacks.onClose;
        return {
          sendRealtimeInput: () => { sendCalls++; },
          close: () => { closeCalls++; },
        };
      };
      const app = createStandBoardApp({
        gemini: createStubGeminiService({ connectLiveInterview: connect, connectLiveTranscribe: connect }),
        verifyWsAuth: createTokenAuthVerifier(),
      });
      app.listen({ port: 0, hostname: '127.0.0.1' });
      const tracker = getLiveSessionTracker(app)!;
      const ws = new WebSocket(`ws://127.0.0.1:${app.server!.port}/ws/${route}?token=valid-firebase-jwt`);
      try {
        const events: string[] = [];
        ws.onmessage = event => events.push(JSON.parse(String(event.data)).type);
        await waitForCondition(() => events.includes('ready'));
        expect(tracker.activeCount()).toBe(1);
        closeProvider();
        expect(ws.readyState).toBe(WebSocket.OPEN);
        ws.send(JSON.stringify({ audio: 'AQID' }));
        await waitForCondition(() => ws.readyState === WebSocket.CLOSED);
        expect(events).toEqual(['ready', 'closed']);
        expect(sendCalls).toBe(0);
        expect(closeCalls).toBe(1);
        expect(tracker.activeCount()).toBe(0);
      } finally {
        ws.close();
        app.server!.stop(true);
      }
    });
  }

  test('closeAll cancels a pending connect instead of reviving an untracked session', async () => {
    let finishConnect!: (session: LiveSessionLike) => void;
    const pending = new Promise<LiveSessionLike>(resolve => { finishConnect = resolve; });
    const app = createStandBoardApp({
      gemini: createStubGeminiService({ connectLiveInterview: () => pending }),
      verifyWsAuth: createTokenAuthVerifier(),
    });
    app.listen({ port: 0, hostname: '127.0.0.1' });
    const tracker = getLiveSessionTracker(app)!;
    const ws = new WebSocket(`ws://127.0.0.1:${app.server!.port}/ws/live-interview?token=valid-firebase-jwt`);
    try {
      let closed = 0;
      const events: string[] = [];
      ws.onmessage = event => events.push(JSON.parse(String(event.data)).type);
      await waitForCondition(() => tracker.activeCount() === 1);
      tracker.closeAll();
      finishConnect({ sendRealtimeInput() {}, close() { closed++; } });
      await waitForCondition(() => ws.readyState === WebSocket.CLOSED && closed === 1);
      expect(events).toEqual(['closed']);
      expect(closed).toBe(1);
      expect(tracker.activeCount()).toBe(0);
    } finally {
      ws.close();
      app.server!.stop(true);
    }
  });

  test('sendRealtimeInput throwing is caught and reported, session stays tracked', async () => {
    const app = createStandBoardApp({
      store: createMemoryWorkspaceStore(),
      gemini: createStubGeminiService({
        connectLiveInterview: async () => ({
          sendRealtimeInput: () => {
            throw new Error('upstream already closed');
          },
          close: () => {},
        }),
      }),
      verifyWsAuth: createTokenAuthVerifier('valid-firebase-jwt'),
    });
    const server = app.listen({ port: 0, hostname: '127.0.0.1' });
    const port = server.server?.port!;
    const tracker = getLiveSessionTracker(app)!;
    try {
      const frames: Array<{ type?: string; error?: string }> = [];
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/ws/live-interview?token=valid-firebase-jwt&memberName=Marcus`
      );
      ws.onmessage = (e) => frames.push(JSON.parse(String(e.data)));
      await waitForCondition(() => frames.some((f) => f.type === 'ready'));
      ws.send(JSON.stringify({ audio: 'AQID' }));
      await waitForCondition(() => frames.some((f) => f.type === 'error'));
      expect(frames.find((f) => f.type === 'error')?.error).toBe(
        'Could not forward live interview input.'
      );
      expect(tracker.activeCount()).toBe(1);
      ws.close();
      await waitForCondition(() => tracker.activeCount() === 0);
    } finally {
      server.stop(true);
    }
  });

  test('live-transcribe sendRealtimeInput throwing is caught and reported, session stays tracked', async () => {
    let attempts = 0;
    const app = createStandBoardApp({
      store: createMemoryWorkspaceStore(),
      gemini: createStubGeminiService({
        connectLiveTranscribe: async () => ({
          sendRealtimeInput: () => {
            if (++attempts === 2) return;
            throw new Error('upstream already closed');
          },
          close: () => {},
        }),
      }),
      verifyWsAuth: createTokenAuthVerifier('valid-firebase-jwt'),
    });
    const server = app.listen({ port: 0, hostname: '127.0.0.1' });
    const port = server.server?.port!;
    const tracker = getLiveSessionTracker(app)!;
    try {
      const frames: Array<{ type?: string; error?: string }> = [];
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/ws/live-transcribe?token=valid-firebase-jwt`
      );
      ws.onmessage = (e) => frames.push(JSON.parse(String(e.data)));
      await waitForCondition(() => frames.some((f) => f.type === 'ready'));
      ws.send(JSON.stringify({ audio: 'AQID' }));
      await waitForCondition(() => frames.some((f) => f.type === 'error'));
      ws.send(JSON.stringify({ audio: 'AQID' }));
      ws.send(JSON.stringify({ audioStreamEnd: true }));
      await waitForCondition(() => frames.filter(frame => frame.type === 'error').length === 2);
      expect(attempts).toBe(3);
      expect(frames.filter(frame => frame.type === 'error').map(frame => frame.error)).toEqual([
        'Could not forward live transcription input.',
        'Could not forward live transcription input.',
      ]);
      expect(tracker.activeCount()).toBe(1);
      ws.close();
      await waitForCondition(() => tracker.activeCount() === 0);
    } finally {
      server.stop(true);
    }
  });

  test('only an absent GEMINI_LIVE_MODEL selects the default', () => {
    expect(resolveLiveModel({})).toBe('gemini-3.8-live');
    expect(() => resolveLiveModel({ GEMINI_LIVE_MODEL: '  ' })).toThrow('GEMINI_LIVE_MODEL');
    expect(resolveLiveModel({ GEMINI_LIVE_MODEL: ' gemini-4-live ' })).toBe('gemini-4-live');
  });

  test('GEMINI_LIVE_MODEL drives connect and ready; rejected models never retry a default', async () => {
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
    const app = createStandBoardApp({ gemini, verifyWsAuth: createTokenAuthVerifier() });
    app.listen({ port: 0, hostname: '127.0.0.1' });
    const tracker = getLiveSessionTracker(app)!;
    try {
      for (const model of ['gemini-4-live', 'rejected-model']) {
        process.env.GEMINI_LIVE_MODEL = model;
        const frames: Array<{ type: string; model?: string; resolvedModel?: string }> = [];
        const ws = new WebSocket(`ws://127.0.0.1:${app.server!.port}/ws/live-interview?token=valid-firebase-jwt`);
        ws.onmessage = event => frames.push(JSON.parse(String(event.data)));
        await waitForCondition(() => frames.length > 0);
        if (model === 'rejected-model') {
          await waitForCondition(() => ws.readyState === WebSocket.CLOSED);
          expect(frames.map(frame => frame.type)).toEqual(['error']);
        } else {
          expect(frames[0]).toMatchObject({ type: 'ready', model, resolvedModel: model });
          ws.close();
        }
        await waitForCondition(() => tracker.activeCount() === 0);
      }
      expect(attempts).toEqual(['gemini-4-live', 'rejected-model']);
    } finally {
      if (previous === undefined) delete process.env.GEMINI_LIVE_MODEL;
      else process.env.GEMINI_LIVE_MODEL = previous;
      app.server!.stop(true);
    }
  });
});

describe('RFC #8: Live Board isolation, atomic store failure protection, and AI owner confirmation', () => {
  test('rejects unavailable Live Board sessions without mutating the workspace or calling AI', async () => {
    const seed = createSeedWorkspace();
    const sessionId = 'session-not-registered';
    seed.liveDrafts.push({
      id: 'ld-stale-session',
      divisionId: 'engineering',
      sessionId,
      memberId: 'm-marcus',
      category: 'plan',
      text: 'Held for manual recovery',
      selected: false,
      source: 'manual',
    });
    const store = createMemoryWorkspaceStore(seed);
    const app = createStandBoardApp({
      store,
      gemini: createStubGeminiService({
        extractStandup: async () => {
          throw new Error('Unavailable sessions must not call the provider');
        },
      }),
      verifyWsAuth: createTokenAuthVerifier(),
    });
    const initial = JSON.stringify(store.getState());
    const request = (path: string, method: string, body: object) =>
      app.handle(new Request(`http://localhost/api${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }));
    const scope = { divisionId: 'engineering', sessionId };
    const attempts = [
      ['/live/messages', 'POST', { ...scope, speakerId: 'm-marcus', text: 'Synthetic' }],
      ['/live/drafts', 'POST', { ...scope, memberId: 'm-marcus', category: 'plan', text: 'Synthetic' }],
      ['/ai/extract-standup', 'POST', { ...scope, transcript: 'Synthetic' }],
      ['/live/publish', 'POST', { ...scope, date: '2026-12-03' }],
      ['/live/drafts/ld-stale-session', 'PATCH', { selected: true }],
    ] as const;
    for (const [path, method, body] of attempts) {
      const res = await request(path, method, body);
      expect(res.status).toBe(400);
      expect((await res.json() as { error: string }).error).toContain('Live session is not available');
      expect(JSON.stringify(store.getState())).toBe(initial);
    }
    const legacy = await request('/live/messages', 'POST', {
      divisionId: 'engineering', speakerId: 'm-marcus', text: 'Canonical default remains available'
    });
    expect(legacy.status).toBe(201);
    expect(store.getState().liveMessages.at(-1)?.sessionId).toBe('session-engineering-default');
  });

  test('live messages preserve the full trimmed text at the limit and reject oversized text without writing', async () => {
    const store = createMemoryWorkspaceStore();
    const app = createStandBoardApp({ store, gemini: createStubGeminiService() });
    const post = (text: string) => app.handle(new Request('http://localhost/api/live/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ divisionId: 'engineering', speakerId: 'm-marcus', text: ` \n${text}\t ` }),
    }));
    const marker = 'UNIQUE-TAIL';
    const withTail = (length: number) => 'x'.repeat(length - marker.length) + marker;
    for (const length of [1499, 1500]) {
      const text = withTail(length);
      const res = await post(text);
      expect(res.status).toBe(201);
      expect(store.getState().liveMessages.at(-1)?.text).toBe(text);
    }
    const before = structuredClone(store.getState());
    for (const length of [1501, 1612]) {
      const res = await post(withTail(length));
      expect(res.status).toBe(400);
      expect((await res.json() as { error: string }).error).toMatch(/1,500 characters.*shorten or split/i);
      expect(store.getState()).toEqual(before);
    }
  });

  test('isolates Live Board messages, AI extraction, and publishing across divisions, concurrent sessions, and legacy drafts', async () => {
    const seed = createSeedWorkspace();
    // Add a legacy draft with no divisionId or sessionId and clear default drafts for clean assertion
    seed.liveMessages = [];
    seed.liveDrafts = [
      {
        id: 'ld-legacy-ambiguous',
        memberId: 'm-marcus',
        category: 'plan',
        text: 'Legacy draft without division or session',
        selected: true,
        source: 'manual',
      },
    ];

    const extractCalls: Array<{ sourceText: string; memberIds: string[] }> = [];
    const store = createMemoryWorkspaceStore(seed);
    const app = createStandBoardApp({
      store,
      gemini: createStubGeminiService({
        extractStandup: async ({ members, sourceText }) => {
          extractCalls.push({
            sourceText,
            memberIds: members.map((m) => m.id),
          });
          return [
            {
              memberId: 'm-hana',
              category: 'plan',
              text: 'Review sprint B telemetry dashboard',
            },
          ];
        },
      }),
      verifyWsAuth: createTokenAuthVerifier(),
    });

    // 1. Create a second concurrent Engineering session
    const createSessRes = await app.handle(
      new Request('http://localhost/api/live/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          divisionId: 'engineering',
          title: 'Platform Triage',
        }),
      })
    );
    expect(createSessRes.status).toBe(201);
    const { session: engSessionB } = (await createSessRes.json()) as {
      session: { id: string; divisionId: string };
    };

    const engDefaultSessionId = 'session-engineering-default';
    const opsDefaultSessionId = 'session-m2mpd-default';

    // 2. Server-side validation rejects cross-division speaker/owner/session
    const crossMsg = await app.handle(
      new Request('http://localhost/api/live/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          divisionId: 'engineering',
          sessionId: engDefaultSessionId,
          speakerId: 'm-isra',
          role: 'member',
          text: 'Should be rejected across divisions',
        }),
      })
    );
    expect(crossMsg.status).toBe(400);

    const crossDraft = await app.handle(
      new Request('http://localhost/api/live/drafts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          divisionId: 'engineering',
          sessionId: engDefaultSessionId,
          memberId: 'm-isra',
          category: 'plan',
          text: 'Cross division draft should fail',
        }),
      })
    );
    expect(crossDraft.status).toBe(400);

    const wrongDivSession = await app.handle(
      new Request('http://localhost/api/live/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          divisionId: 'm2mpd',
          sessionId: engSessionB.id,
          speakerId: 'm-isra',
          role: 'member',
          text: 'Should reject session belonging to engineering',
        }),
      })
    );
    expect(wrongDivSession.status).toBe(400);

    // 3. Post messages & drafts into Engineering (default), Engineering (session B), and Operations (default)
    for (const msg of [
      {
        divisionId: 'engineering',
        sessionId: engDefaultSessionId,
        speakerId: 'm-marcus',
        text: 'ENG-DEFAULT-MSG: Deploy billing worker',
      },
      {
        divisionId: 'engineering',
        sessionId: engSessionB.id,
        speakerId: 'm-hana',
        text: 'ENG-SESSB-MSG: Audit latency spikes',
      },
      {
        divisionId: 'm2mpd',
        sessionId: opsDefaultSessionId,
        speakerId: 'm-isra',
        text: 'OPS-MSG: Coordinate regional shift handoff',
      },
    ]) {
      const res = await app.handle(
        new Request('http://localhost/api/live/messages', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...msg, role: 'member' }),
        })
      );
      expect(res.status).toBe(201);
    }

    for (const draft of [
      {
        divisionId: 'engineering',
        sessionId: engDefaultSessionId,
        memberId: 'm-marcus',
        category: 'plan',
        text: 'Publish billing worker PR',
      },
      {
        divisionId: 'engineering',
        sessionId: engSessionB.id,
        memberId: 'm-hana',
        category: 'completed',
        text: 'Triaged p99 latency spikes',
      },
      {
        divisionId: 'm2mpd',
        sessionId: opsDefaultSessionId,
        memberId: 'm-isra',
        category: 'plan',
        text: 'Finalize operations shift roster',
      },
    ]) {
      const res = await app.handle(
        new Request('http://localhost/api/live/drafts', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(draft),
        })
      );
      expect(res.status).toBe(201);
    }

    // 4. Synthetic extract-standup on Engineering session B receives ONLY session B transcript
    const extractRes = await app.handle(
      new Request('http://localhost/api/ai/extract-standup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          divisionId: 'engineering',
          sessionId: engSessionB.id,
        }),
      })
    );
    expect(extractRes.status).toBe(200);
    expect(extractCalls.length).toBe(1);
    expect(extractCalls[0].sourceText).toContain('ENG-SESSB-MSG');
    expect(extractCalls[0].sourceText).not.toContain('ENG-DEFAULT-MSG');
    expect(extractCalls[0].sourceText).not.toContain('OPS-MSG');
    expect(extractCalls[0].memberIds).not.toContain('m-isra');

    const entriesBeforePublish = store.getState().entries.length;
    const opsEntriesBefore = store
      .getState()
      .entries.filter((e) => e.divisionId === 'm2mpd');

    // 5. Publish ONLY Engineering default session
    const publishRes = await app.handle(
      new Request('http://localhost/api/live/publish', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          divisionId: 'engineering',
          sessionId: engDefaultSessionId,
          date: '2026-12-03',
        }),
      })
    );
    expect(publishRes.status).toBe(200);
    const publishBody = (await publishRes.json()) as { publishedCount: number };
    expect(publishBody.publishedCount).toBe(1);

    const afterState = store.getState();
    // Engineering default draft published; Engineering session B drafts, Operations drafts, and legacy unassigned draft remain intact
    expect(
      afterState.liveDrafts.some((d) => d.text === 'Publish billing worker PR')
    ).toBe(false);
    expect(
      afterState.liveDrafts.some(
        (d) =>
          d.divisionId === 'engineering' &&
          d.sessionId === engSessionB.id &&
          d.text === 'Triaged p99 latency spikes'
      )
    ).toBe(true);
    expect(
      afterState.liveDrafts.some(
        (d) =>
          d.divisionId === 'm2mpd' &&
          d.text === 'Finalize operations shift roster'
      )
    ).toBe(true);
    expect(
      afterState.liveDrafts.some((d) => d.id === 'ld-legacy-ambiguous')
    ).toBe(true);

    // Operations messages and entries were untouched
    expect(
      afterState.liveMessages.some(
        (m) => m.divisionId === 'm2mpd' && m.text.includes('OPS-MSG')
      )
    ).toBe(true);
    expect(
      afterState.entries.filter((e) => e.divisionId === 'm2mpd')
    ).toEqual(opsEntriesBefore);

    // Marcus engineering entry received the published item without creating extra entries for other divisions
    const marcusEntry = afterState.entries.find(
      (e) =>
        e.memberId === 'm-marcus' &&
        e.divisionId === 'engineering' &&
        e.date === '2026-12-03'
    );
    expect(
      marcusEntry?.plans.some((p) => p.text === 'Publish billing worker PR')
    ).toBe(true);
    expect(afterState.entries.length).toBe(entriesBeforePublish);
  });

  test('protects in-memory and disk state via atomic write-then-rename when writeFileSync or renameSync fails', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'standboard-atomic-'));
    const dataFile = path.join(tmpDir, 'workspace.json');

    try {
      let failWrite = false;
      let failRename = false;

      const store = createFileWorkspaceStore(dataFile, {
        existsSync: fs.existsSync,
        mkdirSync: fs.mkdirSync,
        readFileSync: fs.readFileSync,
        unlinkSync: fs.unlinkSync,
        writeFileSync: (filePath, data, encoding) => {
          if (failWrite) {
            throw new Error('ENOSPC: simulated disk write failure');
          }
          fs.writeFileSync(filePath, data, encoding);
        },
        renameSync: (oldPath, newPath) => {
          if (failRename) {
            throw new Error('EIO: simulated atomic rename failure');
          }
          fs.renameSync(oldPath, newPath);
        },
      });

      const app = createStandBoardApp({
        store,
        gemini: createStubGeminiService(),
        verifyWsAuth: createTokenAuthVerifier(),
      });

      // Phase A: Write failure
      const beforeWriteBytes = fs.readFileSync(dataFile, 'utf-8');
      failWrite = true;
      const writeFailRes = await app.handle(
        new Request('http://localhost/api/tasks', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'Should survive failed write',
            project: 'Reliability',
            divisionId: 'engineering',
            assigneeId: 'm-marcus',
            dueDate: '2026-12-12',
          }),
        })
      );
      expect(writeFailRes.status).toBe(500);
      expect(fs.readFileSync(dataFile, 'utf-8')).toBe(beforeWriteBytes);
      expect(fs.readdirSync(tmpDir)).toEqual(['workspace.json']);

      const readAfterWriteFail = await (
        await app.handle(new Request('http://localhost/api/workspace'))
      ).json() as { tasks: Array<{ title: string }> };
      expect(
        readAfterWriteFail.tasks.some((t) => t.title === 'Should survive failed write')
      ).toBe(false);

      // Simulate restart before retry
      const reloadedAfterWriteFail = createFileWorkspaceStore(dataFile);
      expect(
        reloadedAfterWriteFail
          .getState()
          .tasks.some((t) => t.title === 'Should survive failed write')
      ).toBe(false);

      // Successful retry persists exactly once
      failWrite = false;
      const writeRetryRes = await app.handle(
        new Request('http://localhost/api/tasks', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'Should survive failed write',
            project: 'Reliability',
            divisionId: 'engineering',
            assigneeId: 'm-marcus',
            dueDate: '2026-12-12',
          }),
        })
      );
      expect(writeRetryRes.status).toBe(201);
      const afterWriteRetry = createFileWorkspaceStore(dataFile).getState();
      expect(
        afterWriteRetry.tasks.filter((t) => t.title === 'Should survive failed write')
          .length
      ).toBe(1);

      // Phase B: Rename failure
      const beforeRenameBytes = fs.readFileSync(dataFile, 'utf-8');
      failRename = true;
      const renameFailRes = await app.handle(
        new Request('http://localhost/api/tasks', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'Should survive failed rename',
            project: 'Reliability',
            divisionId: 'engineering',
            assigneeId: 'm-marcus',
            dueDate: '2026-12-13',
          }),
        })
      );
      expect(renameFailRes.status).toBe(500);
      expect(fs.readFileSync(dataFile, 'utf-8')).toBe(beforeRenameBytes);
      // Temp file cleaned up after rename failure
      expect(fs.readdirSync(tmpDir)).toEqual(['workspace.json']);

      const readAfterRenameFail = await (
        await app.handle(new Request('http://localhost/api/workspace'))
      ).json() as { tasks: Array<{ title: string }> };
      expect(
        readAfterRenameFail.tasks.some((t) => t.title === 'Should survive failed rename')
      ).toBe(false);

      // Simulate restart after rename failure
      expect(
        createFileWorkspaceStore(dataFile)
          .getState()
          .tasks.some((t) => t.title === 'Should survive failed rename')
      ).toBe(false);

      // Successful retry after rename failure stores exactly once
      failRename = false;
      const renameRetryRes = await app.handle(
        new Request('http://localhost/api/tasks', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'Should survive failed rename',
            project: 'Reliability',
            divisionId: 'engineering',
            assigneeId: 'm-marcus',
            dueDate: '2026-12-13',
          }),
        })
      );
      expect(renameRetryRes.status).toBe(201);
      const afterRenameRetry = createFileWorkspaceStore(dataFile).getState();
      expect(
        afterRenameRetry.tasks.filter(
          (t) => t.title === 'Should survive failed rename'
        ).length
      ).toBe(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('AI extraction flags unknown, ambiguous, cross-division, and empty-division speakers as needsConfirmation without guessing', async () => {
    const seed = createSeedWorkspace();
    seed.liveDrafts = [];
    // Add two Alex members to engineering to simulate ambiguous first-name transcripts
    seed.members.push(
      {
        id: 'm-alex-1',
        name: 'Alex Rivera',
        initials: 'AR',
        role: 'Backend Engineer',
        divisionId: 'engineering',
        avatarBg: '#D1FAE5',
        avatarText: '#065F46',
        email: 'alex.r@standboard.team',
        timezone: 'UTC',
        active: true,
      },
      {
        id: 'm-alex-2',
        name: 'Alex Kim',
        initials: 'AK',
        role: 'QA Engineer',
        divisionId: 'engineering',
        avatarBg: '#DBEAFE',
        avatarText: '#1E40AF',
        email: 'alex.k@standboard.team',
        timezone: 'UTC',
        active: true,
      }
    );
    // Deactivate all design members to test empty division handling (no fallback to 'm-elena')
    for (const member of seed.members) {
      if (member.divisionId === 'design') {
        member.active = false;
      }
    }

    const store = createMemoryWorkspaceStore(seed);
    const app = createStandBoardApp({
      store,
      gemini: createStubGeminiService({
        extractStandup: async ({ members }) => {
          if (members.length === 0) {
            return [
              {
                memberId: 'm-elena',
                category: 'plan',
                text: 'Design audit without active members',
              },
            ];
          }
          return [
            {
              memberId: 'm-unknown-id',
              category: 'plan',
              text: 'Unknown speaker follow-up',
            },
            {
              memberId: '',
              category: 'blocker',
              text: 'Alex ambiguous blocker',
            },
            {
              memberId: 'm-isra',
              category: 'plan',
              text: 'Cross-division misattributed item',
            },
            {
              memberId: 'm-hana',
              category: 'completed',
              text: 'Hana confirmed feature',
            },
          ];
        },
      }),
      verifyWsAuth: createTokenAuthVerifier(),
    });

    const extractEng = await app.handle(
      new Request('http://localhost/api/ai/extract-standup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          divisionId: 'engineering',
          transcript: 'Alex: blocked on staging. Hana: finished migration.',
        }),
      })
    );
    expect(extractEng.status).toBe(200);
    const engRes = (await extractEng.json()) as {
      extracted: Array<{
        id: string;
        memberId: string | null;
        needsConfirmation?: boolean;
        selected: boolean;
        text: string;
      }>;
    };
    expect(engRes.extracted.length).toBe(4);

    const unknownItem = engRes.extracted.find((d) => d.text === 'Unknown speaker follow-up')!;
    const ambiguousItem = engRes.extracted.find((d) => d.text === 'Alex ambiguous blocker')!;
    const crossItem = engRes.extracted.find((d) => d.text === 'Cross-division misattributed item')!;
    const confirmedItem = engRes.extracted.find((d) => d.text === 'Hana confirmed feature')!;

    for (const item of [unknownItem, ambiguousItem, crossItem]) {
      expect(item.memberId).toBeNull();
      expect(item.needsConfirmation).toBe(true);
      expect(item.selected).toBe(false);
    }
    expect(confirmedItem.memberId).toBe('m-hana');
    expect(confirmedItem.needsConfirmation).toBe(false);
    expect(confirmedItem.selected).toBe(true);

    // Operator cannot select an unconfirmed draft before picking an active member
    const prematureSelect = await app.handle(
      new Request(`http://localhost/api/live/drafts/${ambiguousItem.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ selected: true }),
      })
    );
    expect(prematureSelect.status).toBe(400);

    // Operator cannot assign a member from another division
    const crossOwnerPatch = await app.handle(
      new Request(`http://localhost/api/live/drafts/${ambiguousItem.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ memberId: 'm-isra' }),
      })
    );
    expect(crossOwnerPatch.status).toBe(400);

    // Assigning an active Engineering member resolves confirmation and allows selection + publish
    const assignPatch = await app.handle(
      new Request(`http://localhost/api/live/drafts/${ambiguousItem.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ memberId: 'm-alex-1' }),
      })
    );
    expect(assignPatch.status).toBe(200);
    const selectPatch = await app.handle(
      new Request(`http://localhost/api/live/drafts/${ambiguousItem.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ selected: true }),
      })
    );
    expect(selectPatch.status).toBe(200);

    const publishRes = await app.handle(
      new Request('http://localhost/api/live/publish', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          divisionId: 'engineering',
          date: '2026-12-03',
        }),
      })
    );
    expect(publishRes.status).toBe(200);
    const pubJson = (await publishRes.json()) as { publishedCount: number };
    expect(pubJson.publishedCount).toBe(2); // Hana + confirmed Alex Rivera item; other 2 stay unconfirmed

    expect(
      store
        .getState()
        .liveDrafts.filter((d) => d.divisionId === 'engineering' && d.needsConfirmation)
        .length
    ).toBe(2);

    // Empty division (0 active members) never falls back to 'm-elena'
    const extractDesign = await app.handle(
      new Request('http://localhost/api/ai/extract-standup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          divisionId: 'design',
          transcript: 'Someone: finished prototype review',
        }),
      })
    );
    expect(extractDesign.status).toBe(200);
    const designRes = (await extractDesign.json()) as {
      extracted: Array<{ memberId: string | null; needsConfirmation?: boolean; selected: boolean }>;
    };
    expect(designRes.extracted[0].memberId).toBeNull();
    expect(designRes.extracted[0].needsConfirmation).toBe(true);
    expect(designRes.extracted[0].selected).toBe(false);
  });
});
