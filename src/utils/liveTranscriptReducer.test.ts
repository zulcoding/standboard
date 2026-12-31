import test from 'node:test';
import assert from 'node:assert/strict';
import {
  consumeInterviewSnapshot,
  flushTranscriptionBeforeClose,
  formatInterviewTranscript,
  liveTranscriptReducer,
  type LiveTranscriptEvent,
  type LiveTranscriptTurn,
} from './liveTranscriptReducer';

function run(events: LiveTranscriptEvent[]): LiveTranscriptTurn[] {
  return events.reduce(liveTranscriptReducer, [] as LiveTranscriptTurn[]);
}

test('5 input chunks + turnComplete merge into exactly 1 user turn', () => {
  const turns = run([
    { type: 'inputTranscript', text: 'Halo, ' },
    { type: 'inputTranscript', text: 'kemarin ' },
    { type: 'inputTranscript', text: 'saya ' },
    { type: 'inputTranscript', text: 'selesai ' },
    { type: 'inputTranscript', text: 'migrasi.' },
    { type: 'turnComplete' },
  ]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].speaker, 'You');
  assert.equal(turns[0].text, 'Halo, kemarin saya selesai migrasi.');
  assert.equal(turns[0].complete, true);
});

test('interrupted closes the AI turn flagged, user text starts a new turn', () => {
  const turns = run([
    { type: 'outputTranscript', text: 'Masih ada ' },
    { type: 'outputTranscript', text: 'blocker ' },
    { type: 'outputTranscript', text: 'di auth?' },
    { type: 'interrupted' },
    { type: 'inputTranscript', text: 'Iya, masih 401.' },
    { type: 'turnComplete' },
  ]);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].speaker, 'StandBoard AI');
  assert.equal(turns[0].text, 'Masih ada blocker di auth?');
  assert.equal(turns[0].interrupted, true);
  assert.equal(turns[0].complete, true);
  assert.equal(turns[1].speaker, 'You');
  assert.equal(turns[1].text, 'Iya, masih 401.');
  assert.equal(turns[1].interrupted, undefined);
});

test('speaker switch closes the previous turn without turnComplete', () => {
  const turns = run([
    { type: 'outputTranscript', text: 'Apa rencanamu hari ini?' },
    { type: 'inputTranscript', text: 'Review PR.' },
    { type: 'outputTranscript', text: 'Ada blocker?' },
  ]);
  assert.deepEqual(
    turns.map((t) => [t.speaker, t.complete]),
    [
      ['StandBoard AI', true],
      ['You', true],
      ['StandBoard AI', false],
    ]
  );
});

test('saved transcript keeps the AI question paired with the user answer', () => {
  const turns = run([
    { type: 'outputTranscript', text: 'Masih ada blocker di auth?' },
    { type: 'turnComplete' },
    { type: 'inputTranscript', text: 'Iya, masih 401' },
    { type: 'turnComplete' },
  ]);
  assert.equal(
    formatInterviewTranscript(turns),
    'StandBoard AI: Masih ada blocker di auth?\nYou: Iya, masih 401'
  );
});

test('consuming a snapshot retains late fragments and turns without reusing their IDs', () => {
  const submitted = run([
    { type: 'outputTranscript', text: 'Any blockers?' },
    { type: 'inputTranscript', text: 'No' },
  ]);
  const lateEvents: LiveTranscriptEvent[] = [
    { type: 'inputTranscript', text: ' blockers today' },
    { type: 'outputTranscript', text: 'What is next?' },
  ];
  const current = lateEvents.reduce(liveTranscriptReducer, submitted);
  const remaining = consumeInterviewSnapshot(current, submitted);
  assert.equal(formatInterviewTranscript(remaining), 'You: blockers today\nStandBoard AI: What is next?');
  assert.equal(remaining[0].complete, true);
  assert.equal(remaining[1], current[2]);
  const next = liveTranscriptReducer(remaining, { type: 'inputTranscript', text: 'Ship the fix.' });
  assert.equal(new Set(next.map(turn => turn.id)).size, next.length);
  assert.deepEqual(consumeInterviewSnapshot(submitted, submitted), []);
});

test('empty chunks and stray turnComplete/interrupted are no-ops', () => {
  assert.deepEqual(run([{ type: 'turnComplete' }, { type: 'interrupted' }]), []);
  const turns = run([
    { type: 'inputTranscript', text: '' },
    { type: 'inputTranscript', text: 'Halo' },
    { type: 'interrupted' },
  ]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].complete, false);
});

test('stop flush sends audioStreamEnd immediately and releases on socket close', async () => {
  const sent: string[] = [];
  let resolveClose!: () => void;
  const waitForClose = new Promise<void>((resolve) => {
    resolveClose = resolve;
  });
  const flush = flushTranscriptionBeforeClose({
    sendAudioStreamEnd: () => sent.push('audioStreamEnd'),
    waitForClose,
  });
  assert.deepEqual(sent, ['audioStreamEnd']);
  resolveClose();
  assert.equal(await flush, 'closed');
});

test('stop keeps the socket open for the 850 ms final tail but drains in under a second', async () => {
  const events: string[] = [];
  const started = performance.now();
  const flush = flushTranscriptionBeforeClose({
    sendAudioStreamEnd() {
      events.push('EOF', 'first final');
      setTimeout(() => events.push('last final'), 850);
    },
    waitForClose: new Promise<void>(() => {}),
  });
  assert.deepEqual(events, ['EOF', 'first final']);
  assert.equal(await flush, 'timeout');
  assert.deepEqual(events, ['EOF', 'first final', 'last final']);
  assert.ok(performance.now() - started < 1000);
});

test('stop flush never hangs past the timeout and handles no socket', async () => {
  const started = Date.now();
  const result = await flushTranscriptionBeforeClose({
    sendAudioStreamEnd: () => {},
    waitForClose: new Promise<void>(() => {}),
    timeoutMs: 50,
  });
  assert.equal(result, 'timeout');
  assert.ok(Date.now() - started < 1000);
  assert.equal(
    await flushTranscriptionBeforeClose({
      sendAudioStreamEnd: null,
      waitForClose: Promise.resolve(),
    }),
    'unavailable'
  );
});

test('saved transcript drops whitespace-only turns, keeps turns ending in a colon', () => {
  const turns: LiveTranscriptTurn[] = [
    { id: 'turn-1', speaker: 'StandBoard AI', text: 'Agenda hari ini:', complete: true },
    { id: 'turn-2', speaker: 'You', text: '   ', complete: true },
    { id: 'turn-3', speaker: 'You', text: 'Review PR.', complete: true },
  ];
  assert.equal(
    formatInterviewTranscript(turns),
    'StandBoard AI: Agenda hari ini:\nYou: Review PR.'
  );
});

test('stop flush resolves unavailable instead of rejecting when send throws', async () => {
  const result = await flushTranscriptionBeforeClose({
    sendAudioStreamEnd: () => {
      throw new Error('socket closed');
    },
    waitForClose: new Promise<void>(() => {}),
    timeoutMs: 50,
  });
  assert.equal(result, 'unavailable');
});
