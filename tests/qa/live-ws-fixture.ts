import assert from 'node:assert/strict';
import { createDefaultWsAuthVerifier, type WsAuthVerifier } from '../../src/server/wsAuth';
import {
  createGeminiService, type LiveInterviewCallbacks, type LiveSessionLike, type LiveTranscribeCallbacks,
} from '../../src/server/geminiService';
import { LIVE_INTERVIEW_PATH, LIVE_TRANSCRIBE_PATH, type LiveSessionTracker } from '../../src/server/liveSockets';

export const FIXTURE_TOKEN = 'slice7-fixture-token';
export const FIXTURE_ORIGIN = 'https://standboard.example';

export function createFixtureVerifier(): WsAuthVerifier {
  const verify = createDefaultWsAuthVerifier({ appUrl: FIXTURE_ORIGIN, allowUnauthenticatedLocalWs: false });
  return async (params) => {
    if (params.token !== FIXTURE_TOKEN) return verify(params);
    const origin = await verify({ ...params, token: undefined });
    return origin.status === 403 ? origin : { authorized: true, uid: 'fixture-user' };
  };
}

type RealtimeInput = Parameters<LiveSessionLike['sendRealtimeInput']>[0];
export const FIXTURE_MODEL = 'mock-interview-model';

export function createMockLiveProvider() {
  const opened: Array<{
    kind: 'interview' | 'transcribe';
    calls: RealtimeInput[];
    closes: number;
    failSend: boolean;
    emitTranscript: (text: string) => void;
  }> = [];
  const interviews: LiveInterviewCallbacks[] = [];
  const transcriptions: LiveTranscribeCallbacks[] = [];
  const interviewQueries: object[] = [];
  let hold: Promise<unknown> | undefined;

  function mockSession(kind: 'interview' | 'transcribe', emitTranscript: (text: string) => void): LiveSessionLike {
    const record = { kind, calls: [] as RealtimeInput[], closes: 0, failSend: false, emitTranscript };
    opened.push(record);
    return {
      model: kind === 'interview' ? FIXTURE_MODEL : undefined,
      sendRealtimeInput(input) {
        if (record.failSend) throw new Error('Mock send failure.');
        record.calls.push(input);
      },
      close() { record.closes += 1; },
    };
  }

  return {
    opened, interviews, transcriptions, interviewQueries,
    holdNextConnect(promise: Promise<unknown>) { hold = promise; },
    gemini: {
      ...createGeminiService(),
      async connectLiveInterview({ callbacks, ...query }: Parameters<ReturnType<typeof createGeminiService>['connectLiveInterview']>[0]) {
        interviews.push(callbacks);
        interviewQueries.push(query);
        const session = mockSession('interview', callbacks.onOutputTranscript);
        const deadline = hold;
        hold = undefined;
        await deadline;
        return session;
      },
      async connectLiveTranscribe({ callbacks }: Parameters<ReturnType<typeof createGeminiService>['connectLiveTranscribe']>[0]) {
        transcriptions.push(callbacks);
        const session = mockSession('transcribe', callbacks.onFinal);
        const deadline = hold;
        hold = undefined;
        await deadline;
        return session;
      },
    },
  };
}

export async function waitFor(condition: () => unknown, label: string, timeout = 3_000) {
  const end = performance.now() + timeout;
  while (!condition()) {
    if (performance.now() >= end) throw new Error(`Timed out: ${label}`);
    await Bun.sleep(5);
  }
}

export function openFixtureSocket(origin: string, path: string, query: Record<string, string> = {}) {
  const url = new URL(path, origin);
  url.protocol = 'ws:';
  url.search = new URLSearchParams({ token: FIXTURE_TOKEN, ...query }).toString();
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  const frames: Array<string | ArrayBuffer> = [];
  const closes: CloseEvent[] = [];
  const errors: Event[] = [];
  socket.onmessage = ({ data }) => frames.push(data);
  socket.onclose = (event) => closes.push(event);
  socket.onerror = (event) => errors.push(event);

  function native(method: 'terminate' | 'pause' | 'resume') {
    const bunSocket = socket as WebSocket & Record<typeof method, () => void>;
    bunSocket[method]();
  }

  return {
    socket, frames, closes, errors,
    send(body: object) { socket.send(JSON.stringify(body)); },
    async ready() { await waitFor(() => frames.length || closes.length, 'ready'); },
    async closed() { await waitFor(() => closes.length, 'close'); },
    terminate: () => native('terminate'),
    pause: () => native('pause'),
    resume: () => native('resume'),
    json() { return frames.map((frame) => JSON.parse(String(frame))); },
  };
}

export async function assertSessionIsolation({ origin, mock, tracker, otherTracker }: {
  origin: string;
  mock: ReturnType<typeof createMockLiveProvider>;
  tracker: LiveSessionTracker;
  otherTracker?: LiveSessionTracker;
}) {
  const clients: ReturnType<typeof openFixtureSocket>[] = [];
  const sessions: typeof mock.opened = [];
  try {
    for (let index = 0; index < 8; index += 1) {
      const kind = index % 2 === 0 ? 'interview' : 'transcribe';
      const previousOpens = mock.opened.length;
      const client = openFixtureSocket(origin, kind === 'interview' ? LIVE_INTERVIEW_PATH : LIVE_TRANSCRIBE_PATH);
      clients.push(client);
      await client.ready();
      assert.equal(client.json()[0]?.type, 'ready');
      assert.equal(mock.opened.length, previousOpens + 1);
      const session = mock.opened[previousOpens];
      assert.equal(session.kind, kind);
      sessions.push(session);
    }

    const peak = tracker.activeCount();
    assert.equal(peak, 8);
    assert.equal(otherTracker?.activeCount() ?? 0, 0);
    const pcm = clients.map((_, index) => Buffer.from([index, 255, 0, 12]));
    clients.forEach((client, index) => client.send({ audio: pcm[index].toString('base64') }));
    await waitFor(() => sessions.every(({ calls }) => calls.length >= 1), 'all concurrent inputs');
    sessions.forEach(({ calls }, index) => {
      assert.equal(calls.length, 1, `client ${index} input count`);
      assert.equal(calls[0].audio?.mimeType, 'audio/pcm;rate=16000');
      assert.deepEqual(Buffer.from(calls[0].audio!.data, 'base64'), pcm[index], `client ${index} upstream PCM`);
    });

    sessions.forEach((session, index) => session.emitTranscript(`reply for client ${index}`));
    sessions.forEach((session) => session.emitTranscript('end-of-replies marker'));
    await waitFor(() => clients.every((client) => client.json().some(({ text }) => text === 'end-of-replies marker')), 'all reply markers');
    clients.forEach((client, index) => {
      const type = sessions[index].kind === 'interview' ? 'outputTranscript' : 'final';
      assert.deepEqual(client.json().slice(1), [
        { type, text: `reply for client ${index}` }, { type, text: 'end-of-replies marker' },
      ], `client ${index} downstream frames`);
      assert.equal(client.socket.readyState, WebSocket.OPEN);
      client.terminate();
    });
    await waitFor(() => tracker.activeCount() === 0, 'all concurrent sessions closed');
    assert(sessions.every(({ closes }) => closes === 1));
    assert.equal(otherTracker?.activeCount() ?? 0, 0);
  } finally {
    clients.forEach((client) => { if (client.socket.readyState < WebSocket.CLOSING) client.terminate(); });
  }
}
