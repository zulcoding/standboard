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
      id: `turn-${last ? Number(last.id.slice('turn-'.length)) + 1 : 1}`,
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

/** Remove only posted content, including when the last turn grew during the post. */
export function consumeInterviewSnapshot(
  turns: LiveTranscriptTurn[],
  submitted: LiveTranscriptTurn[]
): LiveTranscriptTurn[] {
  if (!submitted.length) return turns;
  const lastIndex = submitted.length - 1;
  if (!submitted.every((turn, index) => {
    const current = turns[index];
    return current?.id === turn.id && (index === lastIndex
      ? current.text.startsWith(turn.text)
      : current.text === turn.text);
  })) return turns;

  const last = turns[lastIndex];
  const tail = last.text.slice(submitted[lastIndex].text.length);
  const remaining = turns.slice(submitted.length);
  return tail ? [{ ...last, text: tail }, ...remaining] : remaining;
}

export async function flushTranscriptionBeforeClose(options: {
  sendAudioStreamEnd: (() => void) | null;
  waitForClose: Promise<void>;
  timeoutMs?: number;
}): Promise<'closed' | 'timeout' | 'unavailable'> {
  const { sendAudioStreamEnd, waitForClose } = options;
  if (!sendAudioStreamEnd) return 'unavailable';
  try {
    sendAudioStreamEnd();
  } catch {
    // Socket died between the caller's readyState check and send; the
    // caller still tears down via its finally block.
    return 'unavailable';
  }
  const timeoutMs = options.timeoutMs ?? 925;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      waitForClose.then(() => 'closed' as const),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
