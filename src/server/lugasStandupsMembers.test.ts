import { afterEach, describe, expect, expectTypeOf, mock, test } from 'bun:test';
import { mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppContract } from 'lugas';
import { createClient } from 'lugas/client';
import { createSeedWorkspace } from '../data/seedWorkspace';
import type { StandupEntry, TeamMember, WorkspaceState } from '../types/standup';
import { createStandBoardApp } from './app';
import { createLugasSpikeApp, startLugasSpike } from './lugasSpike';
import { createFileWorkspaceStore, createMemoryWorkspaceStore } from './store';

const standupsPath = '/api/standups';
const carryOverPath = '/api/standups/carry-over';
const membersPath = '/api/members';
const date = '2028-02-29';
const standup = {
  memberId: 'm-elena', divisionId: 'engineering', date, plans: ['Plan'], completed: [], blockers: [],
} as const;
const carryOver = { taskId: 't-1', date };
const newMember = { name: 'Ada Van Test', role: 'Developer', divisionId: 'design' } as const;
const routes = [
  [standupsPath, standup, 200, 'memberId, divisionId, date, plans, completed, blockers'],
  [carryOverPath, carryOver, 200, 'taskId, date'],
  [membersPath, newMember, 201, 'name, role, divisionId'],
] as const;

const dateError = 'Invalid calendar date (expected valid YYYY-MM-DD).';
const emptyStandup = 'Add at least one completed item, daily plan, or blocker before saving.';
const invalidMember = 'Team member does not belong to this active division.';
const memberRequired = 'Name, role, and valid division are required.';
const notFound = 'API route not found.';
const badRoot = 'Invalid root: must be object';
const malformed = 'Malformed JSON request body.';
const recoveryReason = 'Repair standup workspace storage first.';
const writeFailure = 'Simulated standup workspace rename failure.';
const jsonHeaders = { 'content-type': 'application/json' };
type Contract = AppContract<ReturnType<typeof createLugasSpikeApp>>;

const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

function setup(optIn: boolean, storeMode?: 'recovery' | 'write-failure') {
  const initial = createSeedWorkspace();
  initial.members.find((member) => member.id === 'm-marcus')!.active = false;
  const firstTask = initial.tasks[0];
  initial.tasks.push(
    { ...firstTask, id: 'same-title', title: firstTask.title.toUpperCase() },
    { ...firstTask, id: 'orphan', assigneeId: 'unknown-member' },
    { ...firstTask, id: 'wrong-division', divisionId: 'design' },
    { ...firstTask, id: 'done', status: 'done' },
  );

  let readDisk: (() => string) | undefined;
  const store = storeMode === 'write-failure' ? (() => {
    const dir = mkdtempSync(join(tmpdir(), 'standboard-rest3-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'workspace.json');
    readDisk = () => readFileSync(file, 'utf8');
    let fail = false;
    const fileStore = createFileWorkspaceStore(file, {
      renameSync(previous, next) {
        if (fail) throw new Error(writeFailure);
        renameSync(previous, next);
      },
    });
    fileStore.save(initial);
    fail = true;
    return fileStore;
  })() : createMemoryWorkspaceStore(initial, storeMode === 'recovery' ? recoveryReason : undefined);

  const sidecar = optIn ? startLugasSpike(store) : undefined;
  const proxyStandupMemberWrite = sidecar && mock(sidecar.proxyStandupMemberWrite);
  if (sidecar) cleanup.push(sidecar.shutdown);
  const app = createStandBoardApp({ store, proxyStandupMemberWrite });
  app.listen({ hostname: '127.0.0.1', port: 0 });
  cleanup.push(() => app.stop(true));
  const origin = app.server!.url.origin;
  const request = (path: string, options: RequestInit) => fetch(origin + path, options);
  return {
    initial, store, request, readDisk, sidecar, proxyStandupMemberWrite,
    client: createClient<Contract>({ baseUrl: origin }),
    post: (path: string, body: unknown) => request(path, {
      method: 'POST', headers: jsonHeaders, body: JSON.stringify(body),
    }),
  };
}

async function expectError(response: Response, status: number, error: string, recoveryMode = false) {
  expect(response.status).toBe(status);
  expect(response.headers.get('content-type')).toStartWith('application/json');
  expect(await response.json()).toEqual(recoveryMode ? { error, recoveryMode: true } : { error });
}

async function expectWorkspace(response: Response, status: number, state: WorkspaceState) {
  expect(response.status).toBe(status);
  expect(response.headers.get('content-type')).toStartWith('application/json');
  const payload = await response.json() as { workspace: WorkspaceState; entry?: StandupEntry; member?: TeamMember };
  expect(payload.workspace).toEqual(state);
  return payload;
}

describe.each([['Elysia', false], ['Lugas', true]] as const)('%s standups/members public API', (_mode, optIn) => {
  test('typed client covers inputs, success payloads and recovery at the public listener', async () => {
    const { client, store } = setup(optIn);
    type StandupInput = Contract[typeof standupsPath]['POST']['input']['body'];
    type CarryInput = Contract[typeof carryOverPath]['POST']['input']['body'];
    type MemberInput = Contract[typeof membersPath]['POST']['input']['body'];
    expectTypeOf<StandupInput['plans'][number]>().toEqualTypeOf<string | { text?: string }>();
    expectTypeOf<CarryInput>().toEqualTypeOf<{ taskId: string; date: string }>();
    expectTypeOf<MemberInput['divisionId']>().toEqualTypeOf<'engineering' | 'm2mpd' | 'design'>();
    expectTypeOf<MemberInput['timezone']>().toEqualTypeOf<string | undefined>();

    const created = await client.post(membersPath, { body: newMember });
    expect(created.status).toBe(201);
    if (!created.ok) throw new Error('Expected typed member success');
    expectTypeOf(created.status).toEqualTypeOf<201>();
    expectTypeOf(created.data.member.active).toEqualTypeOf<boolean>();
    expect(created.data.workspace.members.at(-1)).toEqual(created.data.member);

    const written = await client.post(standupsPath, {
      body: { ...standup, memberId: created.data.member.id, divisionId: 'design', plans: [{ text: 'Typed plan' }], completed: [], blockers: [] },
    });
    expect(written.status).toBe(200);
    if (!written.ok) throw new Error('Expected typed standup success');
    expectTypeOf(written.status).toEqualTypeOf<200>();
    expectTypeOf(written.data.entry.plans[0].text).toEqualTypeOf<string>();
    expect(written.data.workspace.entries.at(-1)).toEqual(written.data.entry);

    const carried = await client.post(carryOverPath, { body: carryOver });
    expect(carried.status).toBe(200);
    if (!carried.ok) throw new Error('Expected typed carry-over success');
    expectTypeOf(carried.status).toEqualTypeOf<200>();
    expectTypeOf(carried.data.workspace.entries[0].memberId).toEqualTypeOf<string>();
    expect(carried.data.workspace).toEqual(store.getState());
    expect(carried.data.workspace.entries.at(-1)!.plans[0]).toMatchObject({ linkedTaskId: 't-1', source: 'carryover' });

    const missing = await client.post(carryOverPath, { body: { ...carryOver, taskId: 'missing' } });
    expect(missing.status).toBe(404);
    if (missing.ok || missing.status !== 404) throw new Error('Expected typed task not found');
    expectTypeOf(missing.error.error).toEqualTypeOf<'Task not found.'>();
    expect(missing.error).toEqual({ error: 'Task not found.' });

    const recovery = setup(optIn, 'recovery');
    const unavailable = await recovery.client.post(membersPath, { body: newMember });
    expect(unavailable.status).toBe(503);
    if (unavailable.ok || unavailable.status !== 503) throw new Error('Expected typed recovery response');
    expectTypeOf(unavailable.error.recoveryMode).toEqualTypeOf<true>();
    expect(unavailable.error).toEqual({ error: recoveryReason, recoveryMode: true });
  });

  test('standup cleans lines, defaults arbitrary mood/source, and upserts by member/division/date', async () => {
    const { post, store, initial } = setup(optIn);
    const response = await post(standupsPath, {
      ...standup, memberId: ' m-elena ', date: ` ${date} `, mood: 'unknown', source: 'unknown',
      plans: [' ', {}, ' Plan ', { text: ' Linked ', linkedTaskId: 't-1', source: 'carryover' }],
      completed: [` ${'x'.repeat(450)} `], blockers: [{ text: ' Waiting ' }], unexpected: 'ignored',
    });
    const { entry } = await expectWorkspace(response, 200, store.getState());
    expect(entry).toEqual({
      ...standup, id: expect.stringMatching(/^e-[\da-f]{8}$/), updatedAt: expect.stringMatching(/^\d\d:\d\d Local$/),
      plans: [{ id: expect.stringMatching(/^pl-\d+-0$/), text: 'Plan' }, { id: expect.stringMatching(/^pl-\d+-1$/), text: 'Linked' }],
      completed: [{ id: expect.stringMatching(/^cp-\d+-0$/), text: 'x'.repeat(400) }],
      blockers: [{ id: expect.stringMatching(/^bl-\d+-0$/), text: 'Waiting' }], mood: 'focused', source: 'manual',
    });
    expect(store.getState().entries).toEqual([...initial.entries, entry!]);

    const { entry: revised } = await expectWorkspace(await post(standupsPath, {
      ...standup, plans: [], completed: ['Finished'], mood: ' energized ', source: ' transcript ',
    }), 200, store.getState());
    expect(revised).toMatchObject({ id: entry!.id, plans: [], completed: [{ text: 'Finished' }], blockers: [], mood: 'energized', source: 'transcript' });
    expect(store.getState().entries).toEqual([...initial.entries, revised!]);
  });

  test('standup invalid business or schema input cannot overwrite a valid entry', async () => {
    const { post, store } = setup(optIn);
    expect((await post(standupsPath, standup)).status).toBe(200);
    const before = structuredClone(store.getState());
    for (const [fields, status, error] of [
      [{ date: '2026-02-29', memberId: 'unknown' }, 400, dateError],
      [{ date: '2028-2-29' }, 400, dateError],
      [{ plans: ['', {}, { text: '  ' }] }, 400, emptyStandup],
      [{ plans: [], memberId: 'unknown' }, 400, emptyStandup],
      [{ memberId: 'unknown' }, 404, 'Team member not found.'],
      [{ memberId: ' ' }, 404, 'Team member not found.'],
      [{ memberId: 'm-marcus' }, 400, invalidMember],
      [{ memberId: 'm-isra' }, 400, invalidMember],
      [{ divisionId: ' engineering ' }, 400, 'Invalid divisionId: must be equal to constant'],
      [{ memberId: 4 }, 400, 'Invalid memberId: must be string'],
      [{ mood: null }, 400, 'Invalid mood: must be string'],
      [{ source: false }, 400, 'Invalid source: must be string'],
      [{ plans: [null] }, 400, 'Invalid plans.0: must be string'],
      [{ plans: [{ text: 23 }] }, 400, 'Invalid plans.0: must be string'],
      [{ completed: 'done' }, 400, 'Invalid completed: must be array'],
      [{ blockers: [{}, false] }, 400, 'Invalid blockers.1: must be string'],
    ] as const) {
      await expectError(await post(standupsPath, { ...standup, ...fields }), status, error);
      expect(store.getState()).toEqual(before);
    }
  });

  test('carry-over creates from the task; repeats and case-insensitive title conflicts are successful no-ops', async () => {
    const { post, store, initial } = setup(optIn);
    const applied = await expectWorkspace(await post(carryOverPath, { taskId: ' t-1 ', date: ` ${date} ` }), 200, store.getState());
    expect(Object.keys(applied)).toEqual(['workspace']);
    const entry = applied.workspace.entries.at(-1)!;
    expect(entry).toEqual({
      id: expect.stringMatching(/^e-[\da-f]{8}$/), memberId: 'm-elena', divisionId: 'engineering', date,
      plans: [{ id: expect.stringMatching(/^co-\d+$/), text: initial.tasks[0].title, linkedTaskId: 't-1', source: 'carryover' }],
      completed: [], blockers: [], mood: 'focused', updatedAt: expect.stringMatching(/^\d\d:\d\d Local$/), source: 'manual',
    });
    expect(applied.workspace).toEqual({ ...initial, entries: [...initial.entries, entry] });
    await expectWorkspace(await post(carryOverPath, carryOver), 200, applied.workspace);
    await expectWorkspace(await post(carryOverPath, { ...carryOver, taskId: 'same-title' }), 200, applied.workspace);

    const revised = structuredClone(store.getState());
    revised.entries.at(-1)!.plans[0].text = 'Renamed plan';
    store.save(revised);
    await expectWorkspace(await post(carryOverPath, carryOver), 200, revised);
    expect(store.getState()).toEqual(revised);
  });

  test('carry-over appends to a matching entry; task status/member validity do not gate it', async () => {
    const { post, store, initial } = setup(optIn);
    const { entry } = await expectWorkspace(await post(standupsPath, standup), 200, store.getState());
    await expectWorkspace(await post(carryOverPath, carryOver), 200, store.getState());
    expect(store.getState().entries.at(-1)).toEqual({
      ...entry!, updatedAt: expect.stringMatching(/^\d\d:\d\d Local$/),
      plans: [...entry!.plans, { id: expect.stringMatching(/^co-\d+$/), text: initial.tasks[0].title, linkedTaskId: 't-1', source: 'carryover' }],
    });
    for (const [taskId, nextDate, memberId, divisionId] of [
      ['t-2', date, 'm-marcus', 'engineering'],
      ['orphan', date, 'unknown-member', 'engineering'],
      ['wrong-division', date, 'm-elena', 'design'],
      ['done', '2028-03-01', 'm-elena', 'engineering'],
    ]) {
      const before = store.getState().entries.length;
      await expectWorkspace(await post(carryOverPath, { taskId, date: nextDate }), 200, store.getState());
      expect(store.getState().entries).toHaveLength(before + 1);
      expect(store.getState().entries.at(-1)).toMatchObject({ memberId, divisionId, date: nextDate, plans: [{ linkedTaskId: taskId }] });
    }
  });

  test('concurrent carry-over retries produce one linked plan', async () => {
    const { post, store, initial } = setup(optIn);
    const responses = await Promise.all([post(carryOverPath, carryOver), post(carryOverPath, carryOver)]);
    for (const response of responses) await expectWorkspace(response, 200, store.getState());
    expect(store.getState().entries).toHaveLength(initial.entries.length + 1);
    expect(store.getState().entries.at(-1)!.plans).toMatchObject([{ linkedTaskId: 't-1' }]);
  });

  test('carry-over validates date before task lookup and never mutates on rejection', async () => {
    const { post, store, initial } = setup(optIn);
    for (const [body, status, error] of [
      [{ taskId: 'missing', date: '2028-04-31' }, 400, dateError],
      [{ ...carryOver, date: '  ' }, 400, dateError],
      [{ ...carryOver, taskId: '' }, 404, 'Task not found.'],
      [{ ...carryOver, taskId: 'T-1' }, 404, 'Task not found.'],
      [{ ...carryOver, taskId: 1 }, 400, 'Invalid taskId: must be string'],
      [{ ...carryOver, date: null }, 400, 'Invalid date: must be string'],
    ] as const) {
      await expectError(await post(carryOverPath, body), status, error);
      expect(store.getState()).toEqual(initial);
    }
  });

  test('member defaults, caps, and accepts duplicate name/email and unvalidated email/timezone strings', async () => {
    const { post, store, initial } = setup(optIn);
    const { member } = await expectWorkspace(await post(membersPath, {
      ...newMember, name: ' Ada Van Test ', role: ' Developer ', email: ' ', active: false,
    }), 201, store.getState());
    expect(member).toEqual({
      ...newMember, id: expect.stringMatching(/^m-[\da-f]{8}$/), initials: 'AT', avatarBg: '#FCE7F3',
      avatarText: '#9D174D', email: 'ada.van.test@standboard.team', timezone: 'UTC', active: true,
    });

    const { member: duplicate } = await expectWorkspace(await post(membersPath, newMember), 201, store.getState());
    expect(duplicate).toMatchObject({ ...newMember, email: member!.email, avatarBg: '#D1FAE5', avatarText: '#065F46' });
    expect(duplicate!.id).not.toBe(member!.id);
    const { member: capped } = await expectWorkspace(await post(membersPath, {
      ...newMember, name: 'X'.repeat(100), role: 'r'.repeat(100), email: 'not-an-email'.repeat(20), timezone: 'arbitrary-zone'.repeat(10),
    }), 201, store.getState());
    expect(capped).toMatchObject({
      name: 'X'.repeat(80), initials: 'XX', role: 'r'.repeat(80), email: 'not-an-email'.repeat(10), timezone: 'arbitrary-zone'.repeat(10).slice(0, 60),
    });
    expect(store.getState().members).toEqual([...initial.members, member!, duplicate!, capped!]);
  });

  test('member rejects blank required text, invalid division and non-string fields', async () => {
    const { post, store, initial } = setup(optIn);
    for (const [fields, error] of [
      [{ name: ' ' }, memberRequired], [{ role: ' ' }, memberRequired],
      [{ divisionId: ' design ' }, 'Invalid divisionId: must be equal to constant'],
      [{ name: 1 }, 'Invalid name: must be string'], [{ role: false }, 'Invalid role: must be string'],
      [{ email: 3 }, 'Invalid email: must be string'], [{ timezone: null }, 'Invalid timezone: must be string'],
    ] as const) {
      await expectError(await post(membersPath, { ...newMember, ...fields }), 400, error);
      expect(store.getState()).toEqual(initial);
    }
  });

  test.each(routes)('%s JSON media, method and path matching', async (path, body, success, required) => {
    const { post, request, store, initial, proxyStandupMemberWrite } = setup(optIn);
    for (const [method, suffix, raw, contentType, status, message] of [
      ['PUT', '', '{', 'application/json', 404, notFound],
      ['GET', '', undefined, undefined, 404, notFound],
      ['POST', '//', '{', 'application/json', 404, notFound],
      ['POST', '/extra', '{', 'application/json', 404, notFound],
      ['POST', '', '{', 'application/json', 400, malformed],
      ['POST', '/', '', 'application/json', 400, malformed],
      ['POST', '', undefined, undefined, 400, badRoot],
      ['POST', '', new TextEncoder().encode(JSON.stringify(body)), undefined, 400, badRoot],
      ['POST', '', 'null', 'application/json', 400, badRoot],
      ['POST', '', '[]', 'application/json', 400, badRoot],
      ['POST', '', '{}', 'application/json', 400, `Invalid root: must have required properties ${required}`],
      ['POST', '', JSON.stringify(body), 'text/plain', 500, 'Internal server error.'],
    ] as const) {
      await expectError(await request(path + suffix, {
        method, body: raw, headers: contentType ? { 'content-type': contentType } : undefined,
      }), status, message);
      expect(store.getState()).toEqual(initial);
    }
    if (proxyStandupMemberWrite) expect(proxyStandupMemberWrite).not.toHaveBeenCalled();
    const query = '?date=invalid&divisionId=invalid&unknown=%2F';
    await expectWorkspace(await post(`${path}/${query}`, {
      ...body, ignored: 'x'.repeat(2 * 1024 * 1024),
    }), success, store.getState());
    if (proxyStandupMemberWrite) {
      expect(proxyStandupMemberWrite).toHaveBeenCalledTimes(1);
      const [request, destination, prepared] = proxyStandupMemberWrite.mock.calls[0];
      expect(request.method).toBe('POST');
      expect(new URL(request.url).search).toBe(query);
      expect(destination).toBe(path);
      expect(prepared).not.toHaveProperty('ignored');
    }
    for (const type of ['application/json; charset=utf-8', 'application/vnd.standboard+json']) {
      await expectWorkspace(await request(path, {
        method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(body),
      }), success, store.getState());
    }
  });

  test.each(routes)('%s supports URL-encoded and multipart bodies through Elysia', async (path, body, success) => {
    const { request, store, initial } = setup(optIn);
    const fields = Object.entries(body).filter((pair): pair is [string, string] => typeof pair[1] === 'string');
    if (path === standupsPath) {
      await expectError(await request(path, { method: 'POST', body: new URLSearchParams(fields) }), 400,
        'Invalid root: must have required properties plans, completed, blockers');
      expect(store.getState()).toEqual(initial);
      for (const key of ['plans', 'completed', 'blockers']) fields.push([key, key], [key, '']);
    }
    const form = new FormData();
    for (const [key, value] of fields) form.append(key, value);
    for (const encoded of [new URLSearchParams(fields), form]) {
      const { entry } = await expectWorkspace(await request(path, { method: 'POST', body: encoded }), success, store.getState());
      if (path === standupsPath) {
        expect(entry).toMatchObject({ plans: [{ text: 'plans' }], completed: [{ text: 'completed' }], blockers: [{ text: 'blockers' }] });
      }
    }
  });

  test('standups accept a large ignored JSON field without forwarding it', async () => {
    const { post, store, proxyStandupMemberWrite } = setup(optIn);
    const { entry } = await expectWorkspace(await post(standupsPath, {
      ...standup, ignored: 'x'.repeat(2 * 1024 * 1024),
    }), 200, store.getState());
    expect(entry!.plans).toHaveLength(1);
    expect(entry!.plans[0].text).toBe('Plan');
    if (proxyStandupMemberWrite) {
      expect(proxyStandupMemberWrite).toHaveBeenCalledTimes(1);
      expect(proxyStandupMemberWrite.mock.calls[0][2]).toEqual({
        ...standup, plans: ['Plan'], completed: [], blockers: [], mood: '', source: '',
      });
    }
  });

  test('standups accept recognized content beyond the Lugas default 1 MiB limit', async () => {
    const { post, store } = setup(optIn);
    const line = 'x'.repeat(400);
    const { entry } = await expectWorkspace(await post(standupsPath, {
      ...standup, plans: Array.from({ length: 2700 }, () => line),
    }), 200, store.getState());
    expect(entry!.plans).toHaveLength(2700);
    expect(entry!.plans.at(-1)!.text).toBe(line);
  });

  test('multipart can grow beyond 1 MiB when normalized to JSON without changing accepted bullets', async () => {
    const { request, store } = setup(optIn);
    const form = new FormData();
    for (const [key, value] of [['memberId', standup.memberId], ['divisionId', standup.divisionId], ['date', date]]) {
      form.append(key, value);
    }
    for (const key of ['completed', 'blockers']) {
      form.append(key, '');
      form.append(key, '');
    }
    const line = `x${'\u0001'.repeat(398)}y`;
    for (let index = 0; index < 500; index++) form.append('plans', line);
    const formRequest = new Request('http://localhost', { method: 'POST', body: form });
    expect((await formRequest.arrayBuffer()).byteLength).toBeLessThan(1024 * 1024);
    expect(JSON.stringify(Array.from({ length: 500 }, () => line)).length).toBeGreaterThan(1024 * 1024);
    const { entry } = await expectWorkspace(await request(standupsPath, { method: 'POST', body: form }), 200, store.getState());
    expect(entry!.plans).toHaveLength(500);
    expect(entry!.plans.at(-1)!.text).toBe(line);
  });

  test.each(routes)('%s preserves recovery status, precedence and workspace', async (path, body, _success, required) => {
    const { post, store, initial } = setup(optIn, 'recovery');
    await expectError(await post(path, {}), 400, `Invalid root: must have required properties ${required}`);
    const invalid = path === membersPath ? { name: ' ' } : { date: '2028-02-30' };
    await expectError(await post(path, { ...body, ...invalid }), 400, path === membersPath ? memberRequired : dateError);
    await expectError(await post(path, body), 503, recoveryReason, true);
    if (path !== membersPath) {
      await expectError(await post(path, { ...body, taskId: 'missing', memberId: 'missing' }), 503, recoveryReason, true);
    }
    expect(store.getState()).toEqual(initial);
  });

  test.each(routes)('%s failed atomic rename does not change memory or disk', async (path, body) => {
    const { post, store, initial, readDisk } = setup(optIn, 'write-failure');
    const before = readDisk!();
    await expectError(await post(path, body), 500, writeFailure);
    expect(store.getState()).toEqual(initial);
    expect(readDisk!()).toBe(before);
  });
});

test('stopped sidecar returns 502 for all three writes, without fallback or losing ingress validation', async () => {
  const { post, store, initial, sidecar, proxyStandupMemberWrite } = setup(true);
  await sidecar!.shutdown();
  for (const [path, body, , required] of routes) {
    await expectError(await post(path, body), 502, 'Standup/member write service unavailable.');
    await expectError(await post(path, {}), 400, `Invalid root: must have required properties ${required}`);
    expect(store.getState()).toEqual(initial);
  }
  expect(proxyStandupMemberWrite).toHaveBeenCalledTimes(3);
});
