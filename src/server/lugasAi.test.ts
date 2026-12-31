import { afterEach, describe, expect, expectTypeOf, mock, test } from 'bun:test';
import { mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppContract } from 'lugas';
import { createClient } from 'lugas/client';
import { createSeedWorkspace } from '../data/seedWorkspace';
import type { DivisionId, LiveDraftActivity } from '../types/standup';
import { createStandBoardApp } from './app';
import type { GeminiService } from './geminiService';
import { createLugasSpikeApp, startLugasSpike } from './lugasSpike';
import { createFileWorkspaceStore, createMemoryWorkspaceStore, WorkspaceRecoveryError } from './store';

const chat = '/api/ai/chat';
const velocity = '/api/ai/velocity-analysis';
const extract = '/api/ai/extract-standup';
const transcribe = '/api/ai/transcribe';
const scope = { divisionId: 'engineering' } as const;
const extractInput = { ...scope, transcript: 'Synthetic transcript' };
const audioInput = { audioBase64: 'AA==', mimeType: 'audio/wav' };
const chatResult = { reply: 'Synthetic reply', model: 'fixture-model', thinkingUsed: false };
const velocityResult = { analysis: 'Synthetic analysis', model: 'fixture-model', thinkingLevel: 'HIGH', generatedAt: '2026-12-03T00:00:00.000Z' };
const transcribeResult = { transcript: 'Synthetic transcription', model: 'fixture-model' };
const recovery = 'Repair AI workspace storage first.';
const diskFailure = 'Simulated AI extract rename failure.';
const malformed = 'Malformed JSON request body.';
const wrongRoot = 'Invalid root: must be object';
const unknownDivision = 'Invalid divisionId: must be equal to constant';
const audioTooLarge = 'Audio file is too large (max ~12MB).';
const unsupportedFormat = 'Unsupported audio format. Upload MP3, WAV, WEBM, OGG, or M4A.';
const noSource = 'No transcript or conversation messages in this division session to extract from.';
const routeNotFound = 'API route not found.';
const defaultSession = 'session-engineering-default';
const designSession = 'session-design-default';
const otherSession = 'ai-fixture-session';
const validItem = { memberId: 'm-marcus', category: 'completed', text: 'Synthetic progress' };
const routes = [
  [chat, { message: 'Hello' }, 'chat', chatResult, 'message', { message: 3 }, 'message: must be string', 'Failed to generate AI response.'],
  [velocity, { date: '2026-12-03' }, 'velocityAnalysis', velocityResult, '', { date: 3 }, 'date: must be string', 'Failed to run deep velocity analysis.'],
  [extract, extractInput, 'extractStandup', undefined, 'divisionId', { transcript: 3 }, 'transcript: must be string', 'Failed to extract standup items.'],
  [transcribe, audioInput, 'transcribeAudio', transcribeResult, 'audioBase64, mimeType', { audioBase64: 3 }, 'audioBase64: must be string', 'Failed to transcribe audio file.'],
] as const;

const cleanup: Array<() => Promise<unknown> | void> = [];
type Contract = AppContract<ReturnType<typeof createLugasSpikeApp>>;
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

function setup(optIn: boolean, mode?: 'file' | 'recovery' | 'write-failure', idleTimeout?: number) {
  const initial = createSeedWorkspace();
  initial.members.push({ ...initial.members[0], id: 'ai-inactive', active: false });
  initial.liveSessions!.push({ ...initial.liveSessions![0], id: otherSession, divisionId: 'engineering' });
  initial.liveMessages = [];
  let readDisk: (() => string) | undefined;
  let fail = false;
  const store = mode === 'file' || mode === 'write-failure' ? (() => {
    const dir = mkdtempSync(join(tmpdir(), 'standboard-rest6-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const filename = join(dir, 'workspace.json');
    readDisk = () => readFileSync(filename, 'utf8');
    const file = createFileWorkspaceStore(filename, {
      renameSync(from, to) {
        if (fail) throw new Error(diskFailure);
        renameSync(from, to);
      },
    });
    file.save(initial);
    fail = mode === 'write-failure';
    return file;
  })() : createMemoryWorkspaceStore(initial, mode === 'recovery' ? recovery : undefined);
  const unexpected = async () => { throw new Error('Unexpected live provider or auth call.'); };
  const gemini = {
    chat: mock<GeminiService['chat']>(async () => chatResult),
    velocityAnalysis: mock<GeminiService['velocityAnalysis']>(async () => velocityResult),
    extractStandup: mock<GeminiService['extractStandup']>(async () => []),
    transcribeAudio: mock<GeminiService['transcribeAudio']>(async () => transcribeResult),
    connectLiveInterview: mock(unexpected),
    connectLiveTranscribe: mock(unexpected),
  };
  const verifyWsAuth = mock(unexpected);
  const sidecar = optIn ? startLugasSpike(store, gemini) : undefined;
  const hop = sidecar && mock(sidecar.proxyAiWrite);
  if (sidecar) cleanup.push(sidecar.shutdown);
  const app = createStandBoardApp({ store, gemini, verifyWsAuth, proxyAiWrite: hop });
  app.listen({ hostname: '127.0.0.1', port: 0, idleTimeout });
  cleanup.push(async () => {
    await app.stop(true);
    for (const call of [verifyWsAuth, gemini.connectLiveInterview, gemini.connectLiveTranscribe]) {
      expect(call).not.toHaveBeenCalled();
    }
  });
  const origin = app.server!.url.origin;
  const request = (path: string, body?: BodyInit, headers?: HeadersInit, method = 'POST') =>
    fetch(origin + path, { method, body, headers, timeout: false });
  const rawJson = (path: string, body: string) => request(path, body, { 'content-type': 'application/json' });
  return {
    store, readDisk, gemini, request, rawJson, sidecar, hop,
    client: createClient<Contract>({ baseUrl: origin }),
    json: (path: string, input: unknown) => rawJson(path, JSON.stringify(input)),
  };
}

type Fixture = ReturnType<typeof setup>;

async function jsonBody(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get('content-type')).toBe('application/json;charset=utf-8');
  return response.json();
}

async function reject(fixture: Fixture, send: () => Promise<Response>, status: number, error: string, recovering = false) {
  const before = fixture.store.getState();
  const disk = fixture.readDisk?.();
  expect(await jsonBody(await send(), status)).toEqual(recovering ? { error, recoveryMode: true } : { error });
  expect(fixture.store.getState()).toBe(before);
  if (disk !== undefined) expect(fixture.readDisk?.()).toBe(disk);
}

for (const optIn of [false, true]) describe(optIn ? 'AI REST via Lugas' : 'AI REST via Elysia', () => {
  for (const [path, valid, provider, success, missing, bad, invalid, fallback] of routes) {
    test(`${path}: ingress media, routing, validation, and extra fields`, async () => {
      const fixture = setup(optIn);
      const call = fixture.gemini[provider];
      for (const body of ['', '{']) await reject(fixture, () => fixture.rawJson(path, body), 400, malformed);
      for (const body of [null, 42, [], 'text']) await reject(fixture, () => fixture.json(path, body), 400, wrongRoot);
      await reject(fixture, () => fixture.request(path), 400, wrongRoot);
      if (missing) await reject(fixture, () => fixture.json(path, {}), 400, `Invalid root: must have required properties ${missing}`);
      await reject(fixture, () => fixture.json(path, { ...valid, ...bad }), 400, `Invalid ${invalid}`);
      await reject(fixture, () => fixture.request(path, JSON.stringify(valid), { 'content-type': 'text/plain' }), 500, 'Internal server error.');
      await reject(fixture, () => fixture.request(path, undefined, undefined, 'GET'), 404, routeNotFound);
      await reject(fixture, () => fixture.request(path, JSON.stringify(valid), { 'content-type': 'application/json' }, 'PUT'), 404, routeNotFound);
      await reject(fixture, () => fixture.json(`${path}//`, valid), 404, routeNotFound);
      await reject(fixture, () => fixture.json(`${path}/other`, valid), 404, routeNotFound);
      expect(call).not.toHaveBeenCalled();
      if (fixture.hop) expect(fixture.hop).not.toHaveBeenCalled();

      const baseline = await jsonBody(await fixture.json(path, valid), 200);
      expect(baseline).toEqual(success ?? { extracted: [], workspace: fixture.store.getState() });
      const args = call.mock.calls[0];
      for (const response of [
        await fixture.json(`${path}?divisionId=design&message=ignored`, { ...valid, extra: { ignored: true } }),
        await fixture.json(`${path}/`, valid),
        await fixture.request(path, new URLSearchParams(Object.entries(valid))),
      ]) expect(await jsonBody(response, 200)).toEqual(baseline);
      expect(call).toHaveBeenCalledTimes(4);
      for (const actual of call.mock.calls) expect<unknown>(actual).toEqual(args);
      if (fixture.hop) {
        expect(fixture.hop.mock.calls.map(([request, destination]) => {
          const url = new URL(request.url);
          return [request.method, url.pathname, url.search, destination];
        })).toEqual([
          ['POST', path, '', path],
          ['POST', path, '?divisionId=design&message=ignored', path],
          ['POST', `${path}/`, '', path],
          ['POST', path, '', path],
        ]);
      }
    });

    test(`${path}: provider rejection shapes, fallback, and recovery precedence`, async () => {
      const fixture = setup(optIn);
      const call = fixture.gemini[provider];
      const errors = [
        [new Error(' provider error '), 'provider error'],
        [' provider string ', 'provider string'],
        [{ error: new Error(' wrapped Error '), message: 'outer' }, 'wrapped Error'],
        [{ error: { message: ' nested message ' }, message: 'outer' }, 'nested message'],
        [{ message: ' top-level message ' }, 'top-level message'],
        [{ error: 'not a nested message', message: ' ' }, fallback],
        [new Error(''), fallback],
        [null, fallback],
      ] as const;
      for (const [thrown, error] of errors) {
        call.mockRejectedValueOnce(thrown);
        await reject(fixture, () => fixture.json(path, valid), 500, error);
      }
      call.mockRejectedValueOnce(new WorkspaceRecoveryError(recovery));
      await reject(fixture, () => fixture.json(path, valid), path === extract ? 503 : 500, recovery, path === extract);
      expect(call).toHaveBeenCalledTimes(errors.length + 1);
    });
  }

  test('chat model, persona, division, workspace and history semantics', async () => {
    const fixture = setup(optIn);
    const { store, gemini, json } = fixture;
    const { divisions, members, entries, tasks } = store.getState();
    store.getState().entries.push(...Array.from({ length: 17 }, (_, index) => ({ ...entries[0], id: `ai-entry-${index}` })));
    await reject(fixture, () => json(chat, { message: ' \n ' }), 400, 'Message cannot be empty.');
    for (const [input, error] of [
      [{ highThinking: 'true' }, 'Invalid highThinking: must be boolean'],
      [{ model: null }, 'Invalid model: must be string'],
      [{ divisionId: ' engineering ' }, unknownDivision],
      [{ history: false }, 'Invalid history: must be array'],
      [{ history: [{ role: 'assistant', text: 'hello' }] }, 'Invalid history.0.role: must be equal to constant'],
      [{ history: [{ role: 'user', text: 3 }] }, 'Invalid history.0.text: must be string'],
    ] as const) await reject(fixture, () => json(chat, { message: 'Hello', ...input }), 400, error);
    expect(gemini.chat).not.toHaveBeenCalled();

    await jsonBody(await json(chat, { message: '  hello  ' }), 200);
    expect(gemini.chat).toHaveBeenLastCalledWith({
      message: 'hello', model: 'gemini-4-hydrogen', highThinking: false, rolePersona: 'scrum-coach', divisionId: 'engineering',
      division: divisions.find((division) => division.id === 'engineering'),
      members: members.filter((member) => member.active && member.divisionId === 'engineering'),
      tasks: tasks.filter((task) => task.divisionId === 'engineering'),
      recentEntries: entries.filter((entry) => entry.divisionId === 'engineering').slice(-15), history: [],
    });
    for (const [model, expected] of [
      ['gemini-4-hydrogen', 'gemini-4-hydrogen'], ['gemini-3.1-flash-lite', 'gemini-3.1-flash-lite'],
      ['gemini-4-neon', 'gemini-4-neon'], ['gemini-4-carbon', 'gemini-4-carbon'],
      ['unknown', 'gemini-4-hydrogen'], ['gemini-4-neon'.padEnd(61, 'x'), 'gemini-4-hydrogen'],
    ]) {
      await jsonBody(await json(chat, { message: 'hello', model: ` ${model} `, rolePersona: ' ' }), 200);
      expect(gemini.chat.mock.calls.at(-1)?.[0]).toMatchObject({ model: expected, highThinking: false, rolePersona: 'scrum-coach' });
    }
    const history = Array.from({ length: 18 }, (_, index) => ({
      role: index % 2 ? 'model' : 'user', text: index === 4 ? ' \n ' : index === 16 ? 'h'.repeat(4001) : ` ${index} `,
    }));
    await jsonBody(await json(chat, {
      message: 'hello', highThinking: true, model: 'gemini-4-neon', rolePersona: ` ${'p'.repeat(61)} `, divisionId: 'design', history,
    }), 200);
    expect(gemini.chat.mock.calls.at(-1)?.[0]).toMatchObject({
      model: 'gemini-4-carbon', highThinking: true, rolePersona: 'p'.repeat(60), divisionId: 'design',
      history: history.slice(2).filter((item) => item.text.trim()),
    });
  });

  test('velocity defaults, calendar validation, and division scoping', async () => {
    const fixture = setup(optIn);
    const { divisions, members, entries, tasks } = fixture.store.getState();
    for (const [input, divisionId, date] of [
      [{}, 'engineering', '2026-12-03'],
      [{ date: '   ' }, 'engineering', '2026-12-03'],
      [{ date: ' 2028-02-29 ', divisionId: 'design' }, 'design', '2028-02-29'],
    ] as const) {
      expect(await jsonBody(await fixture.json(velocity, input), 200)).toEqual(velocityResult);
      expect(fixture.gemini.velocityAnalysis).toHaveBeenLastCalledWith({
        divisionName: divisions.find((division) => division.id === divisionId)?.name, date,
        members: members.filter((member) => member.active && member.divisionId === divisionId),
        entries: entries.filter((entry) => entry.divisionId === divisionId),
        tasks: tasks.filter((task) => task.divisionId === divisionId),
      });
    }
    for (const date of ['2026-02-29', '2026-04-31', '2026-12-3', '2026-12-03T00:00:00.000Z']) {
      await reject(fixture, () => fixture.json(velocity, { date }), 400, 'Invalid calendar date (expected valid YYYY-MM-DD).');
    }
    await reject(fixture, () => fixture.json(velocity, { divisionId: 'unknown' }), 400, unknownDivision);
    expect(fixture.gemini.velocityAnalysis).toHaveBeenCalledTimes(3);
  });

  test('extract checks division and session before provider, then uses only the requested conversation', async () => {
    const fixture = setup(optIn);
    const { store, gemini, json } = fixture;
    for (const [input, error] of [
      [{ divisionId: 'unknown' }, unknownDivision],
      [{ ...scope, sessionId: 5 }, 'Invalid sessionId: must be string'],
      [{ ...scope, sessionId: ' ' }, 'Session ID cannot be empty.'],
      [{ ...scope, sessionId: 'unknown' }, 'Live session is not available in this division.'],
      [{ ...scope, sessionId: designSession }, 'Live session belongs to a different division.'],
      [{ ...scope, transcript: ' \n ' }, noSource],
    ] as const) await reject(fixture, () => json(extract, input), 400, error);
    expect(gemini.extractStandup).not.toHaveBeenCalled();

    const state = store.getState();
    for (const [id, divisionId, sessionId, text] of [
      ['one', 'engineering', defaultSession, 'not this session'],
      ['two', 'design', otherSession, 'not this division'],
      ['three', 'engineering', otherSession, 'first in scope'],
      ['four', 'engineering', otherSession, 'second in scope'],
    ] as const) state.liveMessages.push({ id, divisionId, sessionId, role: 'member', speakerId: 'm-marcus', speakerName: 'Marcus', text, timestamp: 'fixture' });
    await jsonBody(await json(extract, { ...scope, sessionId: ` ${otherSession} `, transcript: ' ' }), 200);
    expect(gemini.extractStandup).toHaveBeenLastCalledWith({
      members: state.members.filter((member) => member.active && member.divisionId === 'engineering'),
      sourceText: 'Marcus: first in scope\nMarcus: second in scope',
    });
    await jsonBody(await json(extract, { ...scope, sessionId: otherSession, transcript: ' explicit override ' }), 200);
    expect(gemini.extractStandup.mock.calls.at(-1)?.[0].sourceText).toBe('explicit override');
  });

  test('extract saves one batch and does not guess unknown, inactive, or cross-division owners', async () => {
    const fixture = setup(optIn, 'file');
    const { store, gemini, json } = fixture;
    const before = store.getState().liveDrafts;
    const foreign = store.getState().members.find((member) => member.divisionId === 'design')!.id;
    gemini.extractStandup.mockResolvedValueOnce([
      { ...validItem, memberId: ' m-marcus ', text: ` ${'d'.repeat(401)} ` },
      { memberId: 'unknown', category: 'UNKNOWN', text: ' Unassigned ' },
      { memberId: 'ai-inactive', category: 'blocker', text: 'Inactive' },
      { memberId: foreign, category: 'completed', text: 'Other division' },
      { memberId: '', category: 'plan', text: 'Missing' },
      { ...validItem, text: ' ' },
      ...Array.from({ length: 15 }, (_, index) => ({ ...validItem, text: `Item ${index}` })),
    ]);
    const body = await jsonBody(await json(extract, extractInput), 200) as { extracted: LiveDraftActivity[]; workspace: unknown };
    expect(body.extracted).toHaveLength(19);
    expect(new Set(body.extracted.map((item) => item.id)).size).toBe(19);
    expect(body.extracted[0]).toEqual({
      id: expect.stringMatching(/^ld-[0-9a-f]{8}$/), ...scope, sessionId: defaultSession, memberId: 'm-marcus', needsConfirmation: false,
      category: 'completed', text: 'd'.repeat(400), selected: true, source: 'ai-extract',
    });
    expect(body.extracted.slice(1, 5).map(({ memberId, needsConfirmation, selected, category, text }) =>
      ({ memberId, needsConfirmation, selected, category, text }))).toEqual([
      { memberId: null, needsConfirmation: true, selected: false, category: 'plan', text: 'Unassigned' },
      { memberId: null, needsConfirmation: true, selected: false, category: 'blocker', text: 'Inactive' },
      { memberId: null, needsConfirmation: true, selected: false, category: 'completed', text: 'Other division' },
      { memberId: null, needsConfirmation: true, selected: false, category: 'plan', text: 'Missing' },
    ]);
    expect(body.extracted.at(-1)?.text).toBe('Item 13');
    expect(store.getState().liveDrafts).toEqual([...before, ...body.extracted]);
    expect(body.workspace).toEqual(store.getState());
    expect(JSON.parse(fixture.readDisk!())).toEqual(body.workspace);
  });

  test('extract stages all drafts before any mutation and rolls back a failed rename', async () => {
    const staging = setup(optIn, 'file');
    const badItem = { ...validItem, get text(): string { throw new Error('Synthetic bad second item'); } };
    staging.gemini.extractStandup.mockResolvedValueOnce([validItem, badItem]);
    await reject(staging, () => staging.json(extract, extractInput), 500, 'Synthetic bad second item');

    const commit = setup(optIn, 'write-failure');
    commit.gemini.extractStandup.mockResolvedValueOnce([validItem, validItem]);
    await reject(commit, () => commit.json(extract, extractInput), 500, diskFailure);
    expect(commit.gemini.extractStandup).toHaveBeenCalledTimes(1);
  });

  test('extract recovery precedes session validation; read-only AI remains available', async () => {
    const fixture = setup(optIn, 'recovery');
    await reject(fixture, () => fixture.json(extract, { ...extractInput, sessionId: 'unknown' }), 503, recovery, true);
    await reject(fixture, () => fixture.json(extract, { divisionId: 'unknown' }), 400, unknownDivision);
    expect(fixture.gemini.extractStandup).not.toHaveBeenCalled();
    for (const [path, input, , success] of routes.filter(([path]) => path !== extract)) {
      expect(await jsonBody(await fixture.json(path, input), 200)).toEqual(success);
    }
  });

  test('transcribe trims, normalizes MIME and rejects empty or unsupported audio', async () => {
    const fixture = setup(optIn);
    await reject(fixture, () => fixture.json(transcribe, { audioBase64: ' \n ', mimeType: 'wrong' }), 400, 'Audio data is required.');
    for (const mimeType of ['', 'video/webm', 'audio/flac', 'audio/wave', 'audio/mp3x']) {
      await reject(fixture, () => fixture.json(transcribe, { ...audioInput, mimeType }), 400, unsupportedFormat);
    }
    expect(fixture.gemini.transcribeAudio).not.toHaveBeenCalled();
    for (const mimeType of ['audio/mp3', 'audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/webm', 'audio/ogg', 'audio/mp4', 'audio/m4a', 'audio/aac']) {
      expect(await jsonBody(await fixture.json(transcribe, {
        audioBase64: '  not locally base64-validated  ', mimeType: `  ${mimeType.toUpperCase()} ; ${'p'.repeat(64)} `,
      }), 200)).toEqual(transcribeResult);
      expect(fixture.gemini.transcribeAudio).toHaveBeenLastCalledWith({ audioBase64: 'not locally base64-validated', mimeType });
    }
  });

  test('message and transcript field caps, measured on public HTTP', async () => {
    const fixture = setup(optIn);
    for (const size of [3999, 4000, 4001, 2_097_152]) {
      const value = 'm'.repeat(size);
      const raw = JSON.stringify({ message: ` ${value} ` });
      expect(Buffer.byteLength(raw)).toBe(size + 16);
      await jsonBody(await fixture.rawJson(chat, raw), 200);
      expect(fixture.gemini.chat.mock.calls.at(-1)?.[0].message).toBe(value.slice(0, 4000));
      if (fixture.hop) expect(Buffer.byteLength(JSON.stringify(fixture.hop.mock.calls.at(-1)?.[2]))).toBe(size + 16);
    }
    for (const size of [11999, 12000, 12001, 2_097_152]) {
      const value = 't'.repeat(size);
      const raw = JSON.stringify({ ...scope, transcript: ` ${value} ` });
      expect(Buffer.byteLength(raw)).toBe(size + 46);
      await jsonBody(await fixture.rawJson(extract, raw), 200);
      expect(fixture.gemini.extractStandup.mock.calls.at(-1)?.[0].sourceText).toBe(value.slice(0, 12000));
      if (fixture.hop) expect(Buffer.byteLength(JSON.stringify(fixture.hop.mock.calls.at(-1)?.[2]))).toBe(size + 46);
    }
  });

  test('audioBase64 application limit and cleaning cap, measured on public HTTP', async () => {
    const fixture = setup(optIn);
    for (const size of [1_048_577, 17_999_999, 18_000_000, 18_000_001, 18_499_999, 18_500_000, 18_500_001]) {
      const value = 'A'.repeat(size);
      const raw = JSON.stringify({ ...audioInput, audioBase64: ` ${value} ` });
      expect(Buffer.byteLength(raw)).toBe(size + 43);
      if (size <= 18_000_000) {
        expect(await jsonBody(await fixture.rawJson(transcribe, raw), 200)).toEqual(transcribeResult);
        expect(fixture.gemini.transcribeAudio.mock.calls.at(-1)?.[0].audioBase64).toBe(value);
        fixture.gemini.transcribeAudio.mockClear();
      } else {
        await reject(fixture, () => fixture.rawJson(transcribe, raw), 413, audioTooLarge);
        expect(fixture.gemini.transcribeAudio).not.toHaveBeenCalled();
      }
      if (fixture.hop) {
        expect(Buffer.byteLength(JSON.stringify(fixture.hop.mock.calls.at(-1)?.[2]))).toBe(size + 43);
        fixture.hop.mockClear();
      }
    }
  }, 20_000);

  test('all four routes await delayed Gemini without a second idle deadline and return one JSON response', async () => {
    const fixture = setup(optIn, undefined, 0);
    const release = Promise.withResolvers<void>();
    const entered = routes.map(() => Promise.withResolvers<void>());
    const waitForRelease = async (index: number) => {
      entered[index].resolve();
      await release.promise;
    };
    fixture.gemini.chat.mockImplementationOnce(async () => { await waitForRelease(0); return chatResult; });
    fixture.gemini.velocityAnalysis.mockImplementationOnce(async () => { await waitForRelease(1); return velocityResult; });
    fixture.gemini.extractStandup.mockImplementationOnce(async () => { await waitForRelease(2); return []; });
    fixture.gemini.transcribeAudio.mockImplementationOnce(async () => { await waitForRelease(3); return transcribeResult; });
    const responses = routes.map(([path, input]) => fixture.json(path, input));
    const early = Promise.race(responses).then(() => { throw new Error('Response arrived before releasing mock providers.'); });
    try {
      await Promise.race([
        Promise.all(entered.map(({ promise }) => promise)),
        early,
      ]);
      await Promise.race([
        Bun.sleep(16_000),
        early,
      ]);
    } finally {
      release.resolve();
    }
    const completed = await Promise.all(responses);
    for (const [index, [, , , success]] of routes.entries()) {
      expect(await jsonBody(completed[index], 200)).toEqual(success ?? { extracted: [], workspace: fixture.store.getState() });
    }
  }, 25_000);

  test('Bun typed client derives four input, success and error contracts through public ingress', async () => {
    const fixture = setup(optIn);
    const { client } = fixture;
    type ChatBody = Parameters<typeof client.post<typeof chat>>[1]['body'];
    type VelocityBody = Parameters<typeof client.post<typeof velocity>>[1]['body'];
    type ExtractBody = Parameters<typeof client.post<typeof extract>>[1]['body'];
    type TranscribeBody = Parameters<typeof client.post<typeof transcribe>>[1]['body'];
    expectTypeOf<ChatBody['message']>().toEqualTypeOf<string>();
    expectTypeOf<ChatBody['highThinking']>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<NonNullable<ChatBody['history']>[number]['role']>().toEqualTypeOf<'user' | 'model'>();
    expectTypeOf<VelocityBody['date']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<ExtractBody['divisionId']>().toEqualTypeOf<DivisionId>();
    expectTypeOf<TranscribeBody>().toEqualTypeOf<{ audioBase64: string; mimeType: string }>();

    const reply = await client.post(chat, { body: { message: 'Contract check' } });
    if (reply.status !== 200 || !reply.ok) throw new Error(`Expected chat success: ${reply.status}`);
    expectTypeOf(reply.data).toEqualTypeOf<typeof chatResult>();
    expect(reply.data).toEqual(chatResult);

    const analysis = await client.post(velocity, { body: {} });
    if (analysis.status !== 200 || !analysis.ok) throw new Error(`Expected velocity success: ${analysis.status}`);
    expectTypeOf(analysis.data).toEqualTypeOf<typeof velocityResult>();
    expect(analysis.data).toEqual(velocityResult);

    fixture.gemini.extractStandup.mockResolvedValueOnce([validItem]);
    const extraction = await client.post(extract, { body: extractInput });
    if (extraction.status !== 200 || !extraction.ok) throw new Error(`Expected extract success: ${extraction.status}`);
    expectTypeOf(extraction.data.extracted[0].category).toEqualTypeOf<LiveDraftActivity['category']>();
    expectTypeOf(extraction.data.workspace.liveDrafts[0].text).toEqualTypeOf<string>();
    expect(extraction.data.extracted[0]).toMatchObject({ ...validItem, divisionId: 'engineering', sessionId: defaultSession });
    expect(extraction.data.workspace.liveDrafts.at(-1)).toEqual(extraction.data.extracted[0]);

    const transcription = await client.post(transcribe, { body: audioInput });
    if (transcription.status !== 200 || !transcription.ok) throw new Error(`Expected transcribe success: ${transcription.status}`);
    expectTypeOf(transcription.data).toEqualTypeOf<typeof transcribeResult>();
    expect(transcription.data).toEqual(transcribeResult);

    const invalid = await client.post(chat, { body: { message: ' ' } });
    if (invalid.status !== 400 || invalid.ok || !('error' in invalid.error)) throw new Error(`Expected invalid message: ${invalid.status}`);
    expectTypeOf(invalid.error.error).toEqualTypeOf<string>();
    expect(invalid.error).toEqual({ error: 'Message cannot be empty.' });

    fixture.gemini.velocityAnalysis.mockRejectedValueOnce(' Synthetic provider failure ');
    const failed = await client.post(velocity, { body: {} });
    if (failed.status !== 500 || failed.ok || !('error' in failed.error)) throw new Error(`Expected provider failure: ${failed.status}`);
    expectTypeOf(failed.error.error).toEqualTypeOf<string>();
    expect(failed.error).toEqual({ error: 'Synthetic provider failure' });

    const oversized = await client.post(transcribe, { body: { ...audioInput, audioBase64: 'A'.repeat(18_000_001) } });
    if (oversized.status !== 413 || oversized.ok || !oversized.error || !('error' in oversized.error)) {
      throw new Error(`Expected audio limit: ${oversized.status}`);
    }
    expectTypeOf(oversized.error.error).toEqualTypeOf<string>();
    expect(oversized.error).toEqual({ error: audioTooLarge });

    const readOnly = await setup(optIn, 'recovery').client.post(extract, { body: extractInput });
    if (readOnly.status !== 503 || readOnly.ok) throw new Error(`Expected extract recovery: ${readOnly.status}`);
    expectTypeOf(readOnly.error.recoveryMode).toEqualTypeOf<true>();
    expect(readOnly.error).toEqual({ error: recovery, recoveryMode: true });
  });
});

test('offline AI sidecar returns 502 after ingress validation without provider calls or fallback', async () => {
  const fixture = setup(true, 'file');
  await fixture.sidecar!.shutdown();
  for (const [path, input, provider] of routes) {
    await reject(fixture, () => fixture.json(path, input), 502, 'AI service unavailable.');
    await reject(fixture, () => fixture.rawJson(path, '{'), 400, malformed);
    expect(fixture.gemini[provider]).not.toHaveBeenCalled();
  }
  expect(fixture.hop).toHaveBeenCalledTimes(routes.length);
});
