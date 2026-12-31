import { t, type UnwrapSchema } from 'elysia';
import { extractErrorMessage, normalizeInterviewLanguage } from '../utils/standupLogic';
import { LIVE_TRANSCRIBE_MODEL, resolveLiveModel, type GeminiService, type LiveSessionLike } from './geminiService';
import { cleanString } from './requestValues';
import type { WsAuthVerifier } from './wsAuth';

export const LIVE_INTERVIEW_PATH = '/ws/live-interview';
export const LIVE_TRANSCRIBE_PATH = '/ws/live-transcribe';

export const LiveInterviewQuery = t.Object({
  memberName: t.Optional(t.String()),
  divisionName: t.Optional(t.String()),
  voice: t.Optional(t.String()),
  language: t.Optional(t.String()),
  token: t.Optional(t.String()),
});
export const LiveTranscribeQuery = t.Object({ token: t.Optional(t.String()) });
export const LiveInterviewBody = t.Object({
  audio: t.Optional(t.String()),
  text: t.Optional(t.String()),
});
export const LiveTranscribeBody = t.Object({
  audio: t.Optional(t.String()),
  audioStreamEnd: t.Optional(t.Literal(true)),
});

export type LiveTextInput = UnwrapSchema<typeof LiveInterviewBody> & UnwrapSchema<typeof LiveTranscribeBody>;
type LiveSocketKind = 'interview' | 'transcribe';
type LiveSocket = Pick<Bun.ServerWebSocket<unknown>, 'send' | 'close' | 'readyState'>;

interface LiveSocketOptions {
  binaryAudio?: boolean;
  closeOnUpstreamError?: boolean;
}

export interface LiveSessionTracker {
  activeCount: () => number;
  closeAll: () => void;
}

interface SessionSlot {
  key: object;
  socket: LiveSocket;
  closed: boolean;
  upstream: LiveSessionLike | null;
  transcriptionAudioPending: boolean;
}

const ALLOWED_VOICES = new Set(['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr']);

export async function liveUpgradeDenial(
  verifyWsAuth: WsAuthVerifier, kind: LiveSocketKind, request: Request, token?: string,
) {
  const auth = await verifyWsAuth({
    originHeader: request.headers.get('origin'),
    hostHeader: request.headers.get('host'),
    token,
  });
  if (!auth.authorized) {
    return {
      status: auth.status ?? 401,
      body: {
        error: auth.error || (kind === 'interview'
          ? 'Unauthorized to open Gemini Live voice interview.'
          : 'Unauthorized to open live transcription stream.'),
      },
    };
  }
}

export function createLiveSessions(gemini: GeminiService) {
  const sessions = new Map<object, SessionSlot>();

  function sendSafe(slot: SessionSlot, frame: Record<string, unknown> | Uint8Array) {
    if (slot.closed) return;
    try {
      slot.socket.send(frame instanceof Uint8Array ? frame : JSON.stringify(frame));
    } catch {}
  }

  function closeUpstream(upstream: LiveSessionLike | null) {
    try {
      upstream?.close();
    } catch {}
  }

  function cleanup(slot: SessionSlot) {
    slot.closed = true;
    const upstream = slot.upstream;
    slot.upstream = null;
    closeUpstream(upstream);
    sessions.delete(slot.key);
  }

  function finish(slot: SessionSlot) {
    if (slot.closed) return;
    sendSafe(slot, { type: 'closed' });
    cleanup(slot);
    try {
      slot.socket.close();
    } catch {}
  }

  async function open(
    kind: LiveSocketKind,
    key: object,
    socket: LiveSocket,
    query: UnwrapSchema<typeof LiveInterviewQuery>,
    options: LiveSocketOptions = {},
  ) {
    const slot: SessionSlot = { key, socket, closed: false, upstream: null, transcriptionAudioPending: false };
    sessions.set(key, slot);

    const onError = (error: string) => {
      sendSafe(slot, { type: 'error', error });
      if (options.closeOnUpstreamError) finish(slot);
    };
    const onClose = () => finish(slot);

    try {
      const rawVoice = cleanString(query.voice, 20);
      const connected = kind === 'interview'
        ? await gemini.connectLiveInterview({
            memberName: cleanString(query.memberName, 80) || 'Team Member',
            divisionName: cleanString(query.divisionName, 80) || 'Product & Engineering',
            voiceName: ALLOWED_VOICES.has(rawVoice) ? rawVoice : 'Zephyr',
            language: normalizeInterviewLanguage(query.language),
            callbacks: {
              onAudio: (audio) => {
                if (slot.closed) return;
                sendSafe(slot, options.binaryAudio ? Buffer.from(audio, 'base64') : { type: 'audio', audio });
              },
              onInputTranscript: (text) => sendSafe(slot, { type: 'inputTranscript', text }),
              onOutputTranscript: (text) => sendSafe(slot, { type: 'outputTranscript', text }),
              onInterrupted: () => sendSafe(slot, { type: 'interrupted' }),
              onTurnComplete: () => sendSafe(slot, { type: 'turnComplete' }),
              onError,
              onClose,
            },
          })
        : await gemini.connectLiveTranscribe({
            callbacks: {
              onInterim: (text) => sendSafe(slot, { type: 'interim', text }),
              onFinal: (text) => sendSafe(slot, { type: 'final', text }),
              onError,
              onClose,
            },
          });

      if (slot.closed || socket.readyState >= 2) {
        slot.closed = true;
        closeUpstream(connected);
        sessions.delete(key);
        return;
      }

      slot.upstream = connected;
      if (kind === 'interview') {
        const resolvedModel = connected.model ?? resolveLiveModel();
        sendSafe(slot, { type: 'ready', model: resolvedModel, resolvedModel });
      } else {
        sendSafe(slot, { type: 'ready', model: connected.model ?? LIVE_TRANSCRIBE_MODEL });
      }
    } catch (error) {
      if (!slot.closed && socket.readyState < 2) {
        sendSafe(slot, { type: 'error', error: extractErrorMessage(error, kind === 'interview'
          ? 'Could not connect to Gemini Live voice service.'
          : 'Could not connect to live transcription service.') });
        try {
          socket.close();
        } catch {}
      }
      cleanup(slot);
    }
  }

  function message(kind: LiveSocketKind, key: object, frame: LiveTextInput | Uint8Array) {
    const slot = sessions.get(key);
    if (!slot || slot.closed || !slot.upstream) return;
    const body = frame instanceof Uint8Array
      ? { audio: Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength).toString('base64') }
      : frame;
    if (kind === 'transcribe' && body.audioStreamEnd && body.audio !== undefined) {
      sendSafe(slot, { type: 'error', error: 'Send end-of-audio separately from an audio chunk.' });
      return;
    }
    try {
      if (typeof body.audio === 'string' && body.audio.length > 0) {
        slot.upstream.sendRealtimeInput({ audio: { data: body.audio, mimeType: 'audio/pcm;rate=16000' } });
        if (kind === 'transcribe') slot.transcriptionAudioPending = true;
      } else if (kind === 'interview' && typeof body.text === 'string' && body.text.trim()) {
        slot.upstream.sendRealtimeInput({ text: body.text.trim().slice(0, 1000) });
      } else if (kind === 'transcribe' && body.audioStreamEnd && slot.transcriptionAudioPending) {
        slot.upstream.sendRealtimeInput({ audioStreamEnd: true });
        slot.transcriptionAudioPending = false;
      }
    } catch {
      sendSafe(slot, { type: 'error', error: kind === 'interview'
        ? 'Could not forward live interview input.' : 'Could not forward live transcription input.' });
    }
  }

  return {
    open,
    message,
    rejectMessage(key: object) {
      const slot = sessions.get(key);
      if (slot) sendSafe(slot, { error: 'Invalid request payload.' });
    },
    close(key: object) {
      const slot = sessions.get(key);
      if (slot) cleanup(slot);
    },
    activeCount: () => sessions.size,
    closeAll: () => {
      for (const slot of sessions.values()) finish(slot);
    },
  };
}
