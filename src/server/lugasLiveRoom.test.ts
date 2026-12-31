import { afterEach, describe, expect, expectTypeOf, mock, test } from 'bun:test';
import { mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppContract } from 'lugas';
import { createClient } from 'lugas/client';
import { createSeedWorkspace } from '../data/seedWorkspace';
import type { DivisionId, LiveDraftActivity, LiveSessionMessage, WorkspaceState } from '../types/standup';
import { LIVE_ROOM_MESSAGE_MAX_LENGTH } from '../utils/standupLogic';
import { createStandBoardApp } from './app';
import { createLugasSpikeApp, startLugasSpike } from './lugasSpike';
import { createFileWorkspaceStore, createMemoryWorkspaceStore } from './store';

const sessions = '/api/live/sessions';
const messages = '/api/live/messages';
const drafts = '/api/live/drafts';
const patch = `${drafts}/ld-1`;
const publish = '/api/live/publish';
const scope = { divisionId: 'engineering' } as const;
const defaultSession = 'session-engineering-default';
const designSession = 'session-design-default';
const roomMessage = { ...scope, speakerId: 'm-marcus', text: 'Synthetic update' };
const roomDraft = { ...scope, memberId: 'm-marcus', category: 'plan', text: 'Synthetic draft' };
const publication = { ...scope, date: '2026-12-03' };
const routes = [
  ['POST', sessions, scope, 201, 'divisionId', { title: true }, 'title: must be string'],
  ['POST', messages, roomMessage, 201, 'divisionId, text', { role: false }, 'role: must be string'],
  ['POST', drafts, roomDraft, 201, 'divisionId, memberId, category, text', { memberId: 1 }, 'memberId: must be string'],
  ['PATCH', patch, {}, 200, '', { selected: 'true' }, 'selected: must be boolean'],
  ['POST', publish, publication, 200, 'divisionId, date', { date: 20261203 }, 'date: must be string'],
] as const;
const malformed = 'Malformed JSON request body.';
const wrongRoot = 'Invalid root: must be object';
const routeNotFound = 'API route not found.';
const draftNotFound = 'Draft not found.';
const unknownSession = 'Live session is not available in this division.';
const wrongDivisionSession = 'Live session belongs to a different division.';
const blankSession = 'Session ID cannot be empty.';
const invalidSpeaker = 'Speaker must be an active member of this division.';
const invalidDraftOwner = 'Draft owner must be an active member of the selected division.';
const invalidPatchOwner = 'Selected owner must be an active member of this division.';
const noSelection = 'Select at least one confirmed draft activity in this division session to publish.';
const invalidSelection = 'Confirm an active member from this division before selecting this draft.';
const invalidPublication = 'All selected drafts must have a confirmed active member from this division before publishing.';
const invalidDate = 'Invalid division or calendar date.';
const oversizedMessage = 'Room messages are limited to 1,500 characters. Shorten or split your message and try again.';
const recovery = 'Repair live-room workspace storage first.';
const diskFailure = 'Simulated live-room workspace rename failure.';
const cleanup: Array<() => Promise<unknown> | void> = [];
type Contract = AppContract<ReturnType<typeof createLugasSpikeApp>>;

afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

function setup(optIn: boolean, modify?: (state: WorkspaceState) => void, mode?: 'file' | 'recovery' | 'write-failure') {
  const initial = createSeedWorkspace();
  initial.members.push({ ...initial.members[0], id: 'inactive', active: false });
  modify?.(initial);
  let readDisk: (() => string) | undefined;
  let fail = false;
  const store = mode === 'file' || mode === 'write-failure' ? (() => {
    const dir = mkdtempSync(join(tmpdir(), 'standboard-rest5-'));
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
  const providerCall = () => mock(async () => { throw new Error('Unexpected provider call.'); });
  const gemini = {
    chat: providerCall(), velocityAnalysis: providerCall(), extractStandup: providerCall(),
    transcribeAudio: providerCall(), connectLiveInterview: providerCall(), connectLiveTranscribe: providerCall(),
  };
  const verifyWsAuth = providerCall();
  const sidecar = optIn ? startLugasSpike(store) : undefined;
  const hop = sidecar && mock(sidecar.proxyLiveRoomWrite);
  if (sidecar) cleanup.push(sidecar.shutdown);
  const app = createStandBoardApp({ store, gemini, verifyWsAuth, proxyLiveRoomWrite: hop });
  app.listen({ hostname: '127.0.0.1', port: 0 });
  cleanup.push(async () => {
    await app.stop(true);
    for (const call of [...Object.values(gemini), verifyWsAuth]) expect(call).not.toHaveBeenCalled();
  });
  const origin = app.server!.url.origin;
  const request = (method: string, path: string, body?: BodyInit, headers?: HeadersInit) =>
    fetch(origin + path, { method, body, headers });
  const rawJson = (method: string, path: string, body?: string) =>
    request(method, path, body, { 'content-type': 'application/json' });
  return {
    store, readDisk, request, rawJson, hop, sidecar,
    client: createClient<Contract>({ baseUrl: origin }),
    json: (method: string, path: string, value: unknown) => rawJson(method, path, JSON.stringify(value)),
  };
}

type Fixture = ReturnType<typeof setup>;

async function rejected(fixture: Fixture, send: () => Promise<Response>, status: number, error: string, recoveryMode = false) {
  const before = fixture.store.getState();
  const disk = fixture.readDisk?.();
  const response = await send();
  expect(response.status).toBe(status);
  expect(response.headers.get('content-type')).toStartWith('application/json');
  expect(await response.json()).toEqual(recoveryMode ? { error, recoveryMode: true } : { error });
  expect(fixture.store.getState()).toBe(before);
  expect(fixture.readDisk?.()).toBe(disk);
}

async function written(fixture: Fixture, response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get('content-type')).toStartWith('application/json');
  const payload = await response.json();
  expect(payload.workspace).toEqual(JSON.parse(JSON.stringify(fixture.store.getState())));
  if (fixture.readDisk) expect(JSON.parse(fixture.readDisk())).toEqual(payload.workspace);
  return payload;
}

for (const optIn of [false, true]) describe(optIn ? 'live room via Lugas' : 'live room via Elysia', () => {
  for (const [method, path, valid, status, missing, wrong, badField] of routes) {
    test(`${method} ${path}: parsing, routing, and validation precede writes`, async () => {
      const fx = setup(optIn);
      for (const raw of ['{', '']) await rejected(fx, () => fx.rawJson(method, path, raw), 400, malformed);
      for (const body of [null, [], 'json string', 42]) await rejected(fx, () => fx.json(method, path, body), 400, wrongRoot);
      await rejected(fx, () => fx.request(method, path), 400, wrongRoot);
      await rejected(fx, () => fx.request(method, path, JSON.stringify(valid), { 'content-type': 'text/plain' }), 500, 'Internal server error.');
      if (missing) await rejected(fx, () => fx.json(method, path, {}), 400, `Invalid root: must have required properties ${missing}`);
      await rejected(fx, () => fx.json(method, path, { ...valid, ...wrong }), 400, `Invalid ${badField}`);
      if ('divisionId' in valid) {
        for (const divisionId of [' engineering ', 'other', 42, null]) {
          const error = typeof divisionId === 'string' ? 'must be equal to constant' : 'must be string';
          await rejected(fx, () => fx.json(method, path, { ...valid, divisionId }), 400, `Invalid divisionId: ${error}`);
        }
      }
      await rejected(fx, () => fx.rawJson('PUT', path, '{'), 404, routeNotFound);
      await rejected(fx, () => fx.rawJson(method, `${path}//`, '{'), 404, routeNotFound);
      if (method === 'PATCH') await rejected(fx, () => fx.json(method, `${path}/`, valid), 404, routeNotFound);
      expect(fx.hop?.mock.calls.length ?? 0).toBe(0);
      await written(fx, await fx.json(method, `${path}${method === 'POST' ? '/' : ''}?divisionId=other&value=%2F`, { ...valid, extra: { arbitrary: true } }), status);
      expect(fx.hop?.mock.calls.map(([request, destination, body]) => [request.method, new URL(request.url).search, destination, body]) ?? []).toEqual(
        optIn ? [[method, '?divisionId=other&value=%2F', path, valid]] : [],
      );
    });

    test(`${method} ${path}: form-encoded input uses legacy parsed strings`, async () => {
      const fx = setup(optIn);
      if (method === 'PATCH') {
        await rejected(fx, () => fx.request(method, path, new URLSearchParams({ selected: 'true' })), 400, 'Invalid selected: must be boolean');
      }
      await written(fx, await fx.request(method, path, new URLSearchParams({ ...valid, extra: 'discard' })), status);
    });
  }

  test('session creates a missing default once and does not deduplicate or cap concurrent rooms', async () => {
    const fx = setup(optIn, (state) => {
      state.liveSessions = Array.from({ length: 81 }, (_, index) => ({
        id: `synthetic-${index}`, ...scope, title: 'Existing', createdAt: '2026-12-03T09:00:00Z',
      }));
    });
    const first = (await written(fx, await fx.json('POST', sessions, scope), 201)).session;
    const longTitle = 't'.repeat(80);
    const second = (await written(fx, await fx.json('POST', sessions, { ...scope, title: ` ${longTitle}more ` }), 201)).session;
    const third = (await written(fx, await fx.json('POST', sessions, { ...scope, title: ' ' }), 201)).session;
    expect(first).toEqual({ ...scope, id: expect.stringMatching(/^session-engineering-[a-f0-9]{8}$/), title: 'Concurrent Standup Session', createdAt: expect.any(String) });
    expect(Number.isFinite(Date.parse(first.createdAt))).toBe(true);
    expect(second.title).toBe(longTitle);
    expect(third.title).toBe(first.title);
    expect(third.id).not.toBe(first.id);
    const all = fx.store.getState().liveSessions!;
    expect(all).toHaveLength(85);
    expect(all.slice(-4)).toEqual([
      { ...scope, id: defaultSession, title: 'Product & Engineering Main Session', createdAt: expect.any(String) }, first, second, third,
    ]);
  });

  test('message roles, names and registered/implicit session ownership', async () => {
    const fx = setup(optIn, (state) => { state.liveSessions = state.liveSessions!.filter((item) => item.id !== defaultSession); });
    const registeredId = 'r'.repeat(80);
    fx.store.transact((state) => {
      state.liveSessions!.push({ id: registeredId, ...scope, title: 'Registered', createdAt: '2026-12-03T09:00:00Z' });
      return { commit: true, value: null };
    });
    for (const role of [undefined, 'user', 'member', ' transcript ', 'transcript', 'ai-interviewer']) {
      const body = { ...roomMessage, role, text: '  Synthetic update  ', speakerId: role === 'ai-interviewer' ? undefined : ' m-marcus ' };
      const result = (await written(fx, await fx.json('POST', messages, body), 201)).message;
      expect(result).toEqual({
        id: expect.stringMatching(/^lm-[a-f0-9]{8}$/), ...scope, sessionId: defaultSession, text: 'Synthetic update',
        role: role === 'transcript' || role === 'ai-interviewer' ? role : 'member',
        speakerId: role === 'ai-interviewer' ? 'ai' : 'm-marcus',
        speakerName: role === 'ai-interviewer' ? 'StandBoard AI Interviewer' : 'Marcus Chen',
        timestamp: expect.stringMatching(/^\d{2}:\d{2}$/),
      });
    }
    const name = 'n'.repeat(80);
    const speakerId = 's'.repeat(80);
    const custom = await written(fx, await fx.json('POST', messages, {
      ...roomMessage, sessionId: ` ${registeredId}suffix `, role: 'ai-interviewer', speakerId: ` ${speakerId}suffix `, speakerName: ` ${name}suffix `,
    }), 201);
    expect(custom.message).toMatchObject({ sessionId: registeredId, speakerId, speakerName: name });
    for (const [sessionId, error] of [[' ', blankSession], ['missing', unknownSession], [designSession, wrongDivisionSession]]) {
      await rejected(fx, () => fx.json('POST', messages, { ...roomMessage, sessionId }), 400, error);
    }
    for (const invalidId of [undefined, 'missing', 'inactive', fx.store.getState().members.find((member) => member.divisionId === 'design')!.id]) {
      await rejected(fx, () => fx.json('POST', messages, { ...roomMessage, speakerId: invalidId, role: 'transcript' }), 400, invalidSpeaker);
    }
    await rejected(fx, () => fx.json('POST', messages, { ...roomMessage, text: '  ' }), 400, 'Message text is required.');
  });

  test('1,500 UTF-16 units accepted; oversized post preserves transcripts and retention is per room', async () => {
    const fx = setup(optIn, (state) => {
      const exemplar = state.liveMessages[1];
      state.liveMessages = [
        { ...exemplar, id: 'other-division', divisionId: 'design', sessionId: designSession },
        { ...exemplar, id: 'other-session', sessionId: 'concurrent' },
        ...Array.from({ length: 80 }, (_, index) => ({ ...exemplar, id: `transcript-${index}`, role: 'transcript' as const })),
      ];
    }, 'file');
    const max = '🎙'.repeat(LIVE_ROOM_MESSAGE_MAX_LENGTH / 2);
    expect(max).toHaveLength(1500);
    const transcript = { ...roomMessage, role: 'transcript' };
    await rejected(fx, () => fx.json('POST', messages, { ...transcript, text: `${max}x ` }), 400, oversizedMessage);
    const { message } = await written(fx, await fx.json('POST', messages, { ...transcript, text: ` ${max}\n` }), 201);
    expect(message.text).toBe(max);
    const ids = fx.store.getState().liveMessages.map((item) => item.id);
    expect(ids).toEqual(['other-division', 'other-session', ...Array.from({ length: 79 }, (_, index) => `transcript-${index + 1}`), message.id]);
  });

  test('draft single/batch precedence, defaults, overrides, duplicates and no REST cap at 83 additions', async () => {
    const fx = setup(optIn, (state) => { state.liveSessions!.push({ id: 'concurrent', ...scope, title: 'Other', createdAt: '2026-12-03T09:00:00Z' }); });
    const single = await written(fx, await fx.json('POST', drafts, {
      ...roomDraft, category: 'unknown', source: 'AI-extract', drafts: [{ ...roomDraft, text: 'Ignored batch' }],
    }), 201);
    expect(single.drafts).toEqual([{
      id: expect.stringMatching(/^ld-[a-f0-9]{8}$/), ...scope, sessionId: defaultSession, memberId: 'm-marcus',
      category: 'plan', source: 'manual', text: roomDraft.text, selected: true, needsConfirmation: false,
    }]);
    const designMember = fx.store.getState().members.find((member) => member.divisionId === 'design')!;
    const text = 't'.repeat(400);
    const { divisionId: _divisionId, ...item } = roomDraft;
    const batch = await written(fx, await fx.json('POST', drafts, {
      ...scope, sessionId: ' concurrent ', drafts: [
        { ...item, text: ` ${text}over `, category: 'completed', extra: 'discard' },
        { ...item, divisionId: 'design', sessionId: designSession, category: 'blocker', memberId: designMember.id, source: 'ai-extract' },
        ...Array.from({ length: 81 }, () => item),
      ],
    }), 201);
    expect(batch.drafts).toHaveLength(83);
    expect(batch.drafts[0]).toMatchObject({ ...scope, category: 'completed', text, sessionId: 'concurrent', source: 'manual' });
    expect(batch.drafts[0]).not.toHaveProperty('extra');
    expect(batch.drafts[1]).toMatchObject({ divisionId: 'design', sessionId: designSession, source: 'ai-extract', category: 'blocker', memberId: designMember.id });
    expect(batch.drafts[2]).toMatchObject({ ...roomDraft, sessionId: 'concurrent' });
    expect(batch.drafts[2].id).not.toBe(batch.drafts[3].id);
    expect(fx.store.getState().liveDrafts).toHaveLength(87);
    const mixed = await written(fx, await fx.json('POST', drafts, { drafts: [roomDraft] }), 201);
    expect(mixed.drafts[0]).toMatchObject({ ...roomDraft, sessionId: defaultSession });
  });

  test('bad singles or batches never leave partial drafts', async () => {
    const fx = setup(optIn, undefined, 'file');
    const { divisionId: _divisionId, ...item } = roomDraft;
    for (const [body, error] of [
      [{ drafts: [] }, 'At least one draft activity is required.'],
      [{ drafts: [item] }, 'Each draft must specify a valid divisionId.'],
      [{ ...roomDraft, memberId: 'missing' }, invalidDraftOwner],
      [{ ...roomDraft, memberId: 'inactive' }, invalidDraftOwner],
      [{ ...roomDraft, divisionId: 'design' }, invalidDraftOwner],
      [{ ...roomDraft, sessionId: ' ' }, blankSession],
      [{ ...roomDraft, sessionId: 'missing' }, unknownSession],
      [{ ...roomDraft, sessionId: designSession }, wrongDivisionSession],
      [{ ...roomDraft, text: ' ' }, 'Draft text is required.'],
      [{ ...scope, drafts: [item, { ...item, text: ' ' }] }, 'Draft text is required.'],
      [{ ...scope, drafts: [item, { ...item, memberId: 'missing' }] }, invalidDraftOwner],
      [{ ...scope, drafts: [item, { ...item, divisionId: 'design', sessionId: defaultSession }] }, wrongDivisionSession],
      [{ ...scope, drafts: [item, { ...item, text: 99 }] }, 'Invalid root: must have required properties memberId, category, text'],
    ] as const) await rejected(fx, () => fx.json('POST', drafts, body), 400, error);
  });

  test('draft path is exact; encoded, reserved, malformed and overlong IDs use the legacy lookup', async () => {
    const pathCases = [
      ['%6cd-1', 'ld-1'], ['%20ld-1%20', 'ld-1'], ['%256cd-1', '%6cd-1'], ['%2F', '%2F'], ['%5C', '%5C'],
      ['%252F', '%2F'], ['%ZZ', '%ZZ'], ['%E0%A4%A', '�%A'], ['%3F%23', '?#'], ['%C3%A9', 'é'], ['a+b', 'a+b'],
      ['%20.%20', '.'], ['%00', '\0'], ['z'.repeat(81), 'z'.repeat(80)],
    ] as const;
    const fx = setup(optIn, (state) => {
      const existing = new Set(state.liveDrafts.map((item) => item.id));
      for (const [, id] of pathCases) if (!existing.has(id)) {
        state.liveDrafts.push({ ...state.liveDrafts[0], id });
        existing.add(id);
      }
    });
    for (const [segment, id] of pathCases) {
      const result = await written(fx, await fx.json('PATCH', `${drafts}/${segment}?id=ld-2&query=%2F`, { extra: true }), 200);
      expect(result.draft.id).toBe(id);
    }
    for (const suffix of ['', '/', '/ld-1/', '/ld-1/more', '//ld-1', '/%2e']) {
      await rejected(fx, () => fx.json('PATCH', `${drafts}${suffix}`, {}), 404, routeNotFound);
    }
    for (const segment of ['missing', '%20']) await rejected(fx, () => fx.json('PATCH', `${drafts}/${segment}`, {}), 404, draftNotFound);
  });

  test('patch validates owner, session and confirmation before committing any field', async () => {
    const fx = setup(optIn, (state) => {
      const sample = state.liveDrafts[0];
      state.liveDrafts.push(
        { ...sample, id: 'legacy', divisionId: undefined, sessionId: undefined },
        { ...sample, id: 'stale', sessionId: 'missing' },
        { ...sample, id: 'foreign', sessionId: designSession },
        { ...sample, id: 'unconfirmed', memberId: null, needsConfirmation: true, selected: false },
        { ...sample, id: 'inactive', memberId: 'inactive', selected: false },
      );
    }, 'file');
    for (const [id, fields, error] of [
      ['legacy', { memberId: 'm-hana' }, 'Legacy draft without a division cannot be assigned automatically.'],
      ['ld-1', { memberId: '' }, invalidPatchOwner], ['ld-1', { memberId: 'missing' }, invalidPatchOwner],
      ['ld-1', { memberId: 'inactive' }, invalidPatchOwner],
      ['ld-1', { memberId: 'm-hana', text: ' ' }, 'Draft text cannot be empty.'],
      ['stale', { memberId: 'm-hana', selected: true }, unknownSession],
      ['foreign', { selected: true }, wrongDivisionSession],
      ['legacy', { selected: true }, invalidSelection], ['unconfirmed', { selected: true }, invalidSelection],
      ['inactive', { selected: true }, invalidSelection],
    ] as const) await rejected(fx, () => fx.json('PATCH', `${drafts}/${id}`, { text: 'No partial write', ...fields }), 400, error);
    const text = 't'.repeat(400);
    const updated = await written(fx, await fx.json('PATCH', `${drafts}/unconfirmed`, {
      memberId: ' m-hana ', selected: true, text: ` ${text}over `, divisionId: 'design', sessionId: 'other', category: 'plan', source: 'manual',
    }), 200);
    expect(updated.draft).toMatchObject({ ...scope, sessionId: defaultSession, category: 'completed', source: 'ai-extract', memberId: 'm-hana', needsConfirmation: false, selected: true, text });
    const deselected = await written(fx, await fx.json('PATCH', `${drafts}/stale`, { selected: false }), 200);
    expect(deselected.draft.selected).toBe(false);
  });

  test('publish rejects invalid days, sessions or any unconfirmed selection atomically', async () => {
    const fx = setup(optIn, (state) => {
      state.liveSessions!.push({ id: 'empty-room', ...scope, title: 'Empty room', createdAt: '2026-12-03T09:00:00Z' });
    }, 'file');
    for (const [fields, error] of [
      [{ date: '2026-02-29' }, invalidDate], [{ date: 'Dec 3' }, invalidDate],
      [{ sessionId: '' }, blankSession], [{ sessionId: 'missing' }, unknownSession],
      [{ sessionId: designSession }, wrongDivisionSession], [{ sessionId: 'empty-room' }, noSelection],
    ] as const) await rejected(fx, () => fx.json('POST', publish, { ...publication, ...fields }), 400, error);
    const foreignMember = fx.store.getState().members.find((member) => member.divisionId === 'design')!;
    for (const problem of [{ needsConfirmation: true }, ...[null, 'missing', 'inactive', foreignMember.id].map((memberId) => ({ memberId }))]) {
      fx.store.transact((state) => {
        state.liveDrafts = [...state.liveDrafts.filter((item) => item.id !== 'bad'), { ...state.liveDrafts[0], id: 'bad', ...problem }];
        return { commit: true, value: null };
      });
      await rejected(fx, () => fx.json('POST', publish, publication), 400, invalidPublication);
    }
  });

  test('publish appends by member and category; drains only published drafts, not transcripts or other rooms', async () => {
    const kept: LiveDraftActivity[] = [];
    const fx = setup(optIn, (state) => {
      const sample = state.liveDrafts[0];
      kept.push(
        { ...sample, id: 'not-selected', selected: false }, { ...sample, id: 'other-session', sessionId: 'concurrent' },
        { ...sample, id: 'other-division', divisionId: 'design', sessionId: designSession },
        { ...sample, id: 'legacy', divisionId: undefined, sessionId: undefined },
      );
      state.liveDrafts.push({ ...sample, id: 'other-owner', memberId: 'm-hana', text: 'One more update' }, ...kept);
      state.entries = state.entries.filter((entry) => entry.memberId !== 'm-hana' || entry.date !== publication.date);
    }, 'file');
    const before = fx.store.getState();
    const { publishedCount } = await written(fx, await fx.json('POST', publish, { ...publication, date: ` ${publication.date} ` }), 200);
    const after = fx.store.getState();
    expect(publishedCount).toBe(4);
    expect(after.liveDrafts).toEqual(kept);
    expect(after.liveMessages).toEqual(before.liveMessages);
    expect(after.liveSessions).toEqual(before.liveSessions!);
    const existing = before.entries.find((entry) => entry.memberId === 'm-marcus' && entry.date === publication.date)!;
    const updated = after.entries.find((entry) => entry.id === existing.id)!;
    expect(updated.source).toBe('ai-interview');
    const keys = ['completed', 'plans', 'blockers'] as const;
    for (const [index, key] of keys.entries()) {
      expect(updated[key]).toEqual([...existing[key], { id: expect.stringMatching(/^pub-/), text: before.liveDrafts[index].text, source: 'ai-interview' }]);
    }
    expect(after.entries.find((entry) => entry.memberId === 'm-hana' && entry.date === publication.date)).toMatchObject({
      ...scope, mood: 'focused', source: 'ai-interview', plans: [], blockers: [], completed: [{ text: 'One more update', source: 'ai-interview' }],
    });
    await rejected(fx, () => fx.json('POST', publish, publication), 400, noSelection);
  });

  test('recovery and failed disk commits preserve state across all five routes', async () => {
    for (const mode of ['recovery', 'write-failure'] as const) {
      const fx = setup(optIn, undefined, mode);
      for (const [method, path, body] of routes) {
        await rejected(fx, () => fx.json(method, path, body), mode === 'recovery' ? 503 : 500, mode === 'recovery' ? recovery : diskFailure, mode === 'recovery');
      }
    }
  });

  test('derived Bun client uses the public URL for five writes and error contracts', async () => {
    const { client } = setup(optIn);
    type SessionBody = Parameters<typeof client.post<typeof sessions>>[1]['body'];
    type PatchOptions = Parameters<typeof client.patch<`${typeof drafts}/:id`>>[1];
    expectTypeOf<SessionBody['divisionId']>().toEqualTypeOf<DivisionId>();
    expectTypeOf<NonNullable<PatchOptions['params']>['id']>().toEqualTypeOf<string>();
    expectTypeOf<PatchOptions['body']['selected']>().toEqualTypeOf<boolean | undefined>();

    const room = await client.post(sessions, { body: { ...scope, title: 'Contract room' } });
    if (room.status !== 201 || !room.ok) throw new Error(`Expected room: ${room.status}`);
    expectTypeOf(room.data.session.id).toEqualTypeOf<string>();
    const sessionId = room.data.session.id;

    const message = await client.post(messages, { body: { ...roomMessage, sessionId, role: 'transcript' } });
    if (message.status !== 201 || !message.ok) throw new Error(`Expected message: ${message.status}`);
    expectTypeOf(message.data.message.role).toEqualTypeOf<LiveSessionMessage['role']>();
    expect(message.data.message).toMatchObject({ sessionId, role: 'transcript', text: roomMessage.text });

    const added = await client.post(drafts, { body: { ...scope, sessionId, drafts: [roomDraft] } });
    if (added.status !== 201 || !added.ok) throw new Error(`Expected drafts: ${added.status}`);
    expectTypeOf(added.data.drafts[0].category).toEqualTypeOf<LiveDraftActivity['category']>();
    expect(added.data.drafts[0]).toMatchObject({ sessionId, category: 'plan' });

    const updated = await client.patch(`${drafts}/:id`, { params: { id: added.data.drafts[0].id }, body: { text: 'Updated' } });
    if (updated.status !== 200 || !updated.ok) throw new Error(`Expected updated draft: ${updated.status}`);
    expectTypeOf(updated.data.draft.selected).toEqualTypeOf<boolean>();
    expect(updated.data.draft.text).toBe('Updated');

    const published = await client.post(publish, { body: { ...publication, sessionId } });
    if (published.status !== 200 || !published.ok) throw new Error(`Expected published drafts: ${published.status}`);
    expectTypeOf(published.data.publishedCount).toEqualTypeOf<number | null>();
    expect(published.data.publishedCount).toBe(1);
    expect(published.data.workspace.liveDrafts).toHaveLength(3);

    const missing = await client.patch(`${drafts}/:id`, { params: { id: added.data.drafts[0].id }, body: {} });
    if (missing.status !== 404 || missing.ok) throw new Error(`Expected missing draft: ${missing.status}`);
    expectTypeOf(missing.error.error).toEqualTypeOf<string>();
    expect(missing.error).toEqual({ error: draftNotFound });

    const retry = await client.post(publish, { body: { ...publication, sessionId } });
    if (retry.status !== 400 || retry.ok || !('error' in retry.error)) throw new Error(`Expected no selection: ${retry.status}`);
    expectTypeOf(retry.error.error).toEqualTypeOf<string>();
    expect(retry.error).toEqual({ error: noSelection });

    const readOnly = await setup(optIn, undefined, 'recovery').client.post(sessions, { body: scope });
    if (readOnly.status !== 503 || readOnly.ok) throw new Error(`Expected recovery: ${readOnly.status}`);
    expectTypeOf(readOnly.error.recoveryMode).toEqualTypeOf<true>();
    expect(readOnly.error).toEqual({ error: recovery, recoveryMode: true });
  });

  test('measured above the private default JSON budget; normalization and rejection still match', async () => {
    const fx = setup(optIn);
    const padding = ' '.repeat(2 * 1024 * 1024);
    const large = 'x'.repeat(padding.length);
    const measured = [
      ['POST', sessions, { ...scope, title: large }, 'session', 'title', 80, 2_097_191],
      ['POST', messages, { ...roomMessage, text: padding + roomMessage.text }, 'message', 'text', roomMessage.text.length, 2_097_229],
      ['POST', drafts, { ...roomDraft, text: large }, 'drafts', 'text', 400, 2_097_230],
      ['PATCH', patch, { text: large }, 'draft', 'text', 400, 2_097_163],
      ['POST', publish, { ...publication, date: padding + publication.date }, '', '', 0, 2_097_200],
    ] as const;
    for (const [method, path, body, key, field, length, bytes] of measured) {
      const wire = JSON.stringify(body);
      expect(Buffer.byteLength(wire)).toBe(bytes);
      const result = await written(fx, await fx.rawJson(method, path, wire), method === 'PATCH' || path === publish ? 200 : 201);
      if (key) expect((key === 'drafts' ? result.drafts[0] : result[key])[field]).toHaveLength(length);
    }
    const wire = JSON.stringify({ ...roomMessage, text: large });
    expect(Buffer.byteLength(wire)).toBe(2_097_213);
    await rejected(fx, () => fx.rawJson('POST', messages, wire), 400, oversizedMessage);
  });
});

test('unreachable sidecar returns 502 without a legacy write or bypassing ingress checks', async () => {
  const fx = setup(true, undefined, 'file');
  await fx.sidecar!.shutdown();
  for (const [method, path, body] of routes) {
    await rejected(fx, () => fx.json(method, path, body), 502, 'Live-room write service unavailable.');
    await rejected(fx, () => fx.rawJson(method, path, '{'), 400, malformed);
  }
  await rejected(fx, () => fx.json('POST', messages, { ...roomMessage, text: 'x'.repeat(1501) }), 400, oversizedMessage);
  await rejected(fx, () => fx.json('POST', drafts, { drafts: [] }), 400, 'At least one draft activity is required.');
  await rejected(fx, () => fx.json('POST', publish, { ...publication, date: 'invalid' }), 400, invalidDate);
  expect(fx.hop?.mock.calls.length).toBe(5);
});
