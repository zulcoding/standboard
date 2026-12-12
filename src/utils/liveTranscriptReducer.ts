// Pure transcript state machine for Gemini Live interview sessions.
//
// Gemini Live streams input/output transcription as incremental text
// fragments. Appending every fragment as its own turn fragments one
// sentence into many rows, so fragments merge into the active turn until
// turnComplete (or interrupted, for the AI turn) closes it. A speaker
// switch also closes the previous turn implicitly.
//
// No React/DOM dependencies: this module is reusable as-is if Standboard
// and Luma merge.

export type LiveTranscriptSpeaker = 'You' | 'StandBoard AI';

export interface LiveTranscriptTurn {
  id: string;
  speaker: LiveTranscriptSpeaker;
  text: string;
  /** True once turnComplete, interrupted, or a speaker switch closed it. */
  complete: boolean;
  /** True when the AI turn was cut off by barge-in (interrupted). */
  interrupted?: boolean;
}

export type LiveTranscriptEvent =
  | { type: 'inputTranscript'; text: string }
  | { type: 'outputTranscript'; text: string }
  | { type: 'turnComplete' }
  | { type: 'interrupted' };

export function liveTranscriptReducer(
  turns: LiveTranscriptTurn[],
  event: LiveTranscriptEvent
): LiveTranscriptTurn[] {
  if (event.type === 'turnComplete' || event.type === 'interrupted') {
    const last = turns[turns.length - 1];
    if (!last || last.complete) return turns;
    if (event.type === 'interrupted' && last.speaker !== 'StandBoard AI') {
      return turns;
    }
    return [
      ...turns.slice(0, -1),
      {
        ...last,
        complete: true,
        ...(event.type === 'interrupted' ? { interrupted: true } : {}),
      },
    ];
  }

  const text = event.text;
  if (!text) return turns;
  const speaker: LiveTranscriptSpeaker =
    event.type === 'inputTranscript' ? 'You' : 'StandBoard AI';
  const last = turns[turns.length - 1];

  if (last && !last.complete && last.speaker === speaker) {
    // Fragments are verbatim increments; append without inventing spacing.
    return [...turns.slice(0, -1), { ...last, text: last.text + text }];
  }

  const closed =
    last && !last.complete
      ? [...turns.slice(0, -1), { ...last, complete: true }]
      : turns;
  return [
    ...closed,
    {
      id: `turn-${closed.length + 1}`,
      speaker,
      text,
      complete: false,
    },
  ];
}

/** Full AI + user conversation, one turn per line, for saving to a room. */
export function formatInterviewTranscript(
  turns: LiveTranscriptTurn[]
): string {
  return turns
    .filter((turn) => turn.text.trim().length > 0)
    .map((turn) => `${turn.speaker}: ${turn.text.trim()}`)
    .join('\n');
}

/**
 * Ask the live-transcription upstream to flush its final utterance and
 * wait briefly for that final event before the caller closes the socket.
 * Resolves 'final' when the final event arrives in time, 'timeout' when
 * the wait elapses (caller should close anyway; never hangs), and
 * 'unavailable' when there is no open socket to flush.
 */
export async function flushTranscriptionBeforeClose(options: {
  sendAudioStreamEnd: (() => void) | null;
  waitForFinal: Promise<void> | null;
  timeoutMs?: number;
}): Promise<'final' | 'timeout' | 'unavailable'> {
  const { sendAudioStreamEnd, waitForFinal } = options;
  if (!sendAudioStreamEnd) return 'unavailable';
  try {
    sendAudioStreamEnd();
  } catch {
    // Socket died between the caller's readyState check and send; the
    // caller still tears down via its finally block.
    return 'unavailable';
  }
  if (!waitForFinal) return 'timeout';
  const timeoutMs = options.timeoutMs ?? 1000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      waitForFinal.then(() => 'final' as const),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
