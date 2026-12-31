import { createDefaultWsAuthVerifier, type WsAuthVerifier } from '../../src/server/wsAuth';
import {
  createGeminiService, type LiveInterviewCallbacks, type LiveSessionLike, type LiveTranscribeCallbacks,
} from '../../src/server/geminiService';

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
  }> = [];
  const interviews: LiveInterviewCallbacks[] = [];
  const transcriptions: LiveTranscribeCallbacks[] = [];
  const interviewQueries: object[] = [];
  let hold: Promise<unknown> | undefined;

  function mockSession(kind: 'interview' | 'transcribe'): LiveSessionLike {
    const record = { kind, calls: [] as RealtimeInput[], closes: 0, failSend: false };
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
        const session = mockSession('interview');
        const deadline = hold;
        hold = undefined;
        await deadline;
        return session;
      },
      async connectLiveTranscribe({ callbacks }: Parameters<ReturnType<typeof createGeminiService>['connectLiveTranscribe']>[0]) {
        transcriptions.push(callbacks);
        const session = mockSession('transcribe');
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
