import { TypeBoxValidator } from 'elysia';
import { guard, websocket } from 'lugas';
import type { GeminiService } from './geminiService';
import { STANDBOARD_JSON } from './health';
import {
  createLiveSessions, liveUpgradeDenial, LIVE_INTERVIEW_PATH, LIVE_TRANSCRIBE_PATH,
  LiveInterviewBody, LiveTranscribeBody, type LiveTextInput,
} from './liveSockets';
import type { WsAuthVerifier } from './wsAuth';

const interviewBody = new TypeBoxValidator(LiveInterviewBody);
const transcribeBody = new TypeBoxValidator(LiveTranscribeBody);

function liveQuery(request: Request) {
  return Object.fromEntries(new URL(request.url).searchParams);
}

export function createLugasLiveSockets(gemini: GeminiService, verifyWsAuth: WsAuthVerifier) {
  const tracker = createLiveSessions(gemini);

  function liveRoute(kind: 'interview' | 'transcribe') {
    const binarySockets = new WeakSet<object>();
    const auth = guard({
      name: `${kind}-ws-auth`,
      async handler({ request }) {
        const denial = await liveUpgradeDenial(verifyWsAuth, kind, request, liveQuery(request).token);
        return denial ? Response.json(denial.body, { status: denial.status, headers: STANDBOARD_JSON }) : {};
      },
    });

    return websocket({
      before: [auth],
      open(socket, { request }) {
        const query = liveQuery(request);
        const binaryAudio = query.audioFormat === 'binary';
        if (binaryAudio) binarySockets.add(socket);
        return tracker.open(kind, socket, socket, query, { binaryAudio, closeOnUpstreamError: true });
      },
      message(socket, frame) {
        if (typeof frame !== 'string' && binarySockets.has(socket)) {
          tracker.message(kind, socket, frame);
          return;
        }

        let body: unknown;
        if (typeof frame === 'string') {
          try {
            body = JSON.parse(frame);
          } catch {}
        }
        const validator = kind === 'interview' ? interviewBody : transcribeBody;
        const input = body as LiveTextInput;
        if (validator.Check(input)) {
          tracker.message(kind, socket, input);
        } else {
          tracker.rejectMessage(socket);
        }
      },
      close(socket) {
        tracker.close(socket);
      },
    });
  }

  return {
    tracker,
    routes: {
      [LIVE_INTERVIEW_PATH]: { GET: liveRoute('interview') },
      [LIVE_TRANSCRIBE_PATH]: { GET: liveRoute('transcribe') },
    },
  };
}
