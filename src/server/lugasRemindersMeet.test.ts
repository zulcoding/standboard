import { afterEach, describe, expect, expectTypeOf, mock, test } from 'bun:test';
import { mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppContract } from 'lugas';
import { createClient } from 'lugas/client';
import { createSeedWorkspace } from '../data/seedWorkspace';
import type { DivisionId } from '../types/standup';
import { createStandBoardApp } from './app';
import { createLugasSpikeApp, startLugasSpike } from './lugasSpike';
import { MEET_SPACE_PATH, REMINDER_PATH, REMINDER_SEND_PATH } from './reminderMeetSchemas';
import { createFileWorkspaceStore, createMemoryWorkspaceStore } from './store';

const reminder = '/api/reminders/engineering';
const send = `${reminder}/send`;
const meet = '/api/meet-spaces';
const meetUri = 'https://meet.google.com/abc-defg-hij';
const validMeet = { divisionId: 'design', meetingUri: meetUri } as const;
const routes = [['PUT', reminder, {}, 200], ['POST', send, {}, 200], ['POST', meet, validMeet, 201]] as const;
const recoveryReason = 'Repair reminder workspace storage first.';
const writeFailure = 'Simulated reminder/Meet workspace rename failure.';
const malformed = 'Malformed JSON request body.';
const wrongRoot = 'Invalid root: must be object';
const missingMeet = 'Invalid root: must have required properties meetingUri, divisionId';
const invalidDivision = 'Invalid divisionId: must be equal to constant';
const notFound = 'API route not found.';
const badTime = 'Reminder time must be HH:mm format.';
const badMeet = 'Invalid Google Meet URL.';
const cleanup: Array<() => Promise<unknown> | void> = [];
type Contract = AppContract<ReturnType<typeof createLugasSpikeApp>>;

afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

function setup(optIn: boolean, storeMode?: 'recovery' | 'write-failure' | 'file') {
  const initial = createSeedWorkspace();
  initial.reminders = initial.reminders.filter((item) => item.divisionId !== 'design');
  let readDisk: (() => string) | undefined;
  let fail = false;
  const store = storeMode === 'write-failure' || storeMode === 'file' ? (() => {
    const dir = mkdtempSync(join(tmpdir(), 'standboard-rest4-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const filename = join(dir, 'workspace.json');
    readDisk = () => readFileSync(filename, 'utf8');
    const fileStore = createFileWorkspaceStore(filename, {
      renameSync(previous, next) {
        if (fail) throw new Error(writeFailure);
        renameSync(previous, next);
      },
    });
    fileStore.save(initial);
    fail = storeMode === 'write-failure';
    return fileStore;
  })() : createMemoryWorkspaceStore(initial, storeMode === 'recovery' ? recoveryReason : undefined);

  const createProviderCall = () => mock(async () => { throw new Error('Unexpected provider call.'); });
  const gemini = {
    chat: createProviderCall(), velocityAnalysis: createProviderCall(), extractStandup: createProviderCall(),
    transcribeAudio: createProviderCall(), connectLiveInterview: createProviderCall(), connectLiveTranscribe: createProviderCall(),
  };
  const verifyWsAuth = createProviderCall();
  const sidecar = optIn ? startLugasSpike(store) : undefined;
  const proxyReminderMeetWrite = sidecar && mock(sidecar.proxyReminderMeetWrite);
  if (sidecar) cleanup.push(sidecar.shutdown);
  const app = createStandBoardApp({ store, gemini, verifyWsAuth, proxyReminderMeetWrite });
  app.listen({ hostname: '127.0.0.1', port: 0 });
  cleanup.push(async () => {
    await app.stop(true);
    for (const providerCall of [...Object.values(gemini), verifyWsAuth]) expect(providerCall).not.toHaveBeenCalled();
  });
  const origin = app.server!.url.origin;
  const request = (method: string, path: string, body?: BodyInit, headers?: HeadersInit) =>
    fetch(origin + path, { method, body, headers });
  const rawJson = (method: string, path: string, text?: string) =>
    request(method, path, text, { 'content-type': 'application/json' });
  return {
    initial, store, readDisk, request, rawJson, sidecar, proxyReminderMeetWrite,
    client: createClient<Contract>({ baseUrl: origin }),
    json: (method: string, path: string, value: unknown) => rawJson(method, path, JSON.stringify(value)),
  };
}

async function expectError(response: Response, status: number, error: string, recoveryMode = false) {
  expect(response.status).toBe(status);
  expect(response.headers.get('content-type')).toStartWith('application/json');
  expect(await response.json()).toEqual(recoveryMode ? { error, recoveryMode: true } : { error });
}

async function expectWrite(fixture: ReturnType<typeof setup>, response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get('content-type')).toStartWith('application/json');
  const payload = await response.json();
  expect(payload.workspace).toEqual(JSON.parse(JSON.stringify(fixture.store.getState())));
  return payload;
}

describe.each([['Elysia', false], ['Lugas', true]] as const)('%s reminders/Meet public API', (_mode, optIn) => {
  test('PUT creates defaults, then replaces only the supplied values without a duplicate', async () => {
    const fixture = setup(optIn);
    const path = '/api/reminders/design';
    const defaults = { id: 'rem-design', divisionId: 'design', enabled: true, time: '09:00', timezone: 'UTC',
      days: [1, 2, 3, 4, 5], channel: 'in-app', customPrompt: 'Share your daily standup update.' };
    const create = await expectWrite(fixture, await fixture.json('PUT', path, {
      time: ' ', timezone: ' ', customPrompt: ' ', channel: 'other', id: 'client-id',
    }), 200);
    expect(create).toEqual({ workspace: { ...fixture.initial, reminders: [...fixture.initial.reminders, defaults] } });

    const set = { enabled: false, time: ' 99:99 ', days: [-1, 0, 1.5, 6, 7, 1.5], channel: 'slack-webhook',
      timezone: ` ${'t'.repeat(70)} `, customPrompt: ` ${'p'.repeat(350)} ` };
    const updated = await expectWrite(fixture, await fixture.json('PUT', path, set), 200);
    const config = { ...defaults, enabled: false, time: '99:99', days: [0, 1.5, 6, 1.5], channel: 'slack-webhook',
      timezone: 't'.repeat(60), customPrompt: 'p'.repeat(300) };
    expect(updated.workspace.reminders).toEqual([...fixture.initial.reminders, config]);

    const cleared = await expectWrite(fixture, await fixture.json('PUT', path, {
      time: '', timezone: ' ', days: [], customPrompt: '', channel: ' email-digest ', extra: true,
    }), 200);
    expect(cleared.workspace.reminders).toEqual([...fixture.initial.reminders,
      { ...config, timezone: '', customPrompt: '', days: [] }]);
    for (const channel of ['email-digest', 'in-app']) {
      const result = await expectWrite(fixture, await fixture.json('PUT', path, { channel, timezone: '' }), 200);
      expect(result.workspace.reminders.at(-1)).toMatchObject({ channel, timezone: '' });
    }
  });

  test('send is audit-only, preserves trimmed duplicate names, and refreshes the config timestamp', async () => {
    const fixture = setup(optIn);
    const defaultLog = await expectWrite(fixture, await fixture.json('POST', '/api/reminders/design/send', {}), 200);
    expect(defaultLog).toEqual({
      logged: true, notice: 'Reminder recorded in audit log for 1 member(s) (channel: in-app; external delivery not dispatched).',
      log: { id: expect.stringMatching(/^rlog-[a-f0-9]{8}$/), timestamp: expect.any(String), divisionId: 'design',
        recipientNames: ['Pending Team Members'], channel: 'in-app', message: 'Friendly reminder to submit your daily standup check-in.' },
      workspace: { ...fixture.initial, reminderLogs: [defaultLog.log, ...fixture.initial.reminderLogs] },
    });
    expect(new Date(defaultLog.log.timestamp).toISOString()).toBe(defaultLog.log.timestamp);

    const result = await expectWrite(fixture, await fixture.json('POST', '/api/reminders/m2mpd/send', {
      recipientNames: [` ${'n'.repeat(85)} `, '  ', ' Nobody ', 'Nobody'], message: ` ${'m'.repeat(330)} `,
      channel: 'slack-webhook', logged: false,
    }), 200);
    expect(result.logged).toBe(true);
    expect(result.log).toEqual({
      id: expect.stringMatching(/^rlog-[a-f0-9]{8}$/), timestamp: expect.any(String), divisionId: 'm2mpd',
      recipientNames: ['n'.repeat(80), 'Nobody', 'Nobody'], channel: 'email-digest', message: 'm'.repeat(300),
    });
    expect(result.notice).toBe('Reminder recorded in audit log for 3 member(s) (channel: email-digest; external delivery not dispatched).');
    expect(result.workspace.reminders).toEqual(fixture.initial.reminders.map((item) => item.divisionId === 'm2mpd'
      ? { ...item, lastTriggeredAt: result.log.timestamp } : item));
    expect(result.workspace.reminderLogs).toEqual([result.log, defaultLog.log, ...fixture.initial.reminderLogs]);
  });

  test('Meet defaults, truncation and raw suffix behavior are unchanged', async () => {
    const fixture = setup(optIn);
    const cases = [
      [validMeet, { name: '', meetingCode: 'abc-defg-hij', title: 'Daily Standup Video Meet', meetingUri: meetUri }],
      [{ ...validMeet, meetingUri: ' https://meet.google.com/ ', name: ' ', title: ' ', meetingCode: ' ' },
        { name: '', meetingCode: 'standup', title: 'Daily Standup Video Meet', meetingUri: 'https://meet.google.com/' }],
      [{ ...validMeet, meetingUri: `${meetUri}/?key=value`, meetingCode: ' code ', id: 'client-id' },
        { name: 'code', meetingCode: 'code', title: 'Daily Standup Video Meet', meetingUri: `${meetUri}/?key=value` }],
      [{ ...validMeet, meetingUri: ` ${meetUri}?x=${'u'.repeat(300)} `, name: ` ${'n'.repeat(150)} `,
        meetingCode: ` ${'c'.repeat(70)} `, title: ` ${'t'.repeat(150)} ` },
        { name: 'n'.repeat(120), meetingCode: 'c'.repeat(60), title: 't'.repeat(120),
          meetingUri: `${meetUri}?x=${'u'.repeat(300)}`.slice(0, 300) }],
      [{ ...validMeet, meetingUri: `${meetUri}/?key=value` },
        { name: '', meetingCode: '?key=value', title: 'Daily Standup Video Meet', meetingUri: `${meetUri}/?key=value` }],
    ] as const;
    for (const [input, expected] of cases) {
      const result = await expectWrite(fixture, await fixture.json('POST', meet, input), 201);
      expect(result.record).toEqual({ ...expected, id: expect.stringMatching(/^meet-[a-f0-9]{8}$/),
        createdAt: expect.any(String), divisionId: 'design' });
      expect(new Date(result.record.createdAt).toISOString()).toBe(result.record.createdAt);
      expect(result.workspace.meetSpaces[0]).toEqual(result.record);
    }
  });

  test('duplicate sends and Meet URLs are new records, newest first, capped at 30/20', async () => {
    const fixture = setup(optIn);
    const logs = [...fixture.initial.reminderLogs];
    const spaces = [];
    for (let index = 0; index < 32; index++) {
      const { log } = await expectWrite(fixture, await fixture.json('POST', send, { message: 'Same reminder.' }), 200);
      logs.unshift(log);
      if (index >= 22) continue;
      const { record } = await expectWrite(fixture, await fixture.json('POST', meet, validMeet), 201);
      spaces.unshift(record);
    }
    expect(fixture.store.getState().reminderLogs).toEqual(logs.slice(0, 30));
    expect(fixture.store.getState().meetSpaces).toEqual(spaces.slice(0, 20));
    expect(new Set(logs.map((item) => item.id)).size).toBe(logs.length);
    expect(new Set(spaces.map((item) => item.id)).size).toBe(spaces.length);
  });

  test.each(routes)('%s %s: malformed, empty, root types, extra keys and media', async (method, path, input, status) => {
    const fixture = setup(optIn);
    for (const text of [undefined, '', '{']) await expectError(await fixture.rawJson(method, path, text), 400, malformed);
    for (const text of ['null', '[]', '1', '"text"']) await expectError(await fixture.rawJson(method, path, text), 400, wrongRoot);
    await expectError(await fixture.request(method, path), 400, wrongRoot);
    await expectError(await fixture.request(method, path, JSON.stringify(input), { 'content-type': 'text/plain' }),
      500, 'Internal server error.');
    expect(fixture.proxyReminderMeetWrite?.mock.calls.length ?? 0).toBe(0);
    expect(fixture.store.getState()).toEqual(fixture.initial);
    if (path === meet) await expectError(await fixture.json(method, path, {}), 400, missingMeet);
    else await expectWrite(fixture, await fixture.json(method, path, {}), status);
    await expectWrite(fixture, await fixture.request(method, path, JSON.stringify({ ...input, unknown: { nested: true } }), {
      'content-type': 'application/json; charset=utf-8',
    }), status);
    const form = new FormData();
    for (const [key, value] of Object.entries(input)) form.append(key, value);
    await expectWrite(fixture, await fixture.request(method, path, form), status);
  });

  test('form coercion allows repeated recipientNames but rejects scalar arrays and string booleans/numbers', async () => {
    const fixture = setup(optIn);
    const form = (method: string, path: string, fields: string) => fixture.request(method, path, new URLSearchParams(fields));
    await expectError(await form('POST', send, 'recipientNames=A'), 400, 'Invalid recipientNames: must be array');
    await expectError(await form('PUT', reminder, 'enabled=false'), 400, 'Invalid enabled: must be boolean');
    await expectError(await form('PUT', reminder, 'days=1&days=2'), 400, 'Invalid days.0: must be number');
    expect(fixture.store.getState()).toEqual(fixture.initial);
    const result = await expectWrite(fixture, await form('POST', send, 'recipientNames=A&recipientNames=B'), 200);
    expect(result.log.recipientNames).toEqual(['A', 'B']);
    await expectWrite(fixture, await form('POST', meet, new URLSearchParams(validMeet).toString()), 201);
  });

  test('invalid fields and business rules never partially mutate the workspace', async () => {
    const fixture = setup(optIn, 'file');
    const disk = fixture.readDisk!();
    const badRequests = [
      ['PUT', reminder, { enabled: false, time: '9:00' }, badTime],
      ['PUT', reminder, { enabled: false, time: '09:00:00' }, badTime],
      ['PUT', reminder, { enabled: 'false' }, 'Invalid enabled: must be boolean'],
      ['PUT', reminder, { time: null }, 'Invalid time: must be string'],
      ['PUT', reminder, { timezone: 1 }, 'Invalid timezone: must be string'],
      ['PUT', reminder, { days: ['1'] }, 'Invalid days.0: must be number'],
      ['PUT', reminder, { days: false }, 'Invalid days: must be array'],
      ['PUT', reminder, { channel: 2 }, 'Invalid channel: must be string'],
      ['PUT', reminder, { customPrompt: [] }, 'Invalid customPrompt: must be string'],
      ['POST', send, { recipientNames: ['Valid', 2] }, 'Invalid recipientNames.1: must be string'],
      ['POST', send, { message: 2 }, 'Invalid message: must be string'],
      ['POST', meet, { meetingUri: meetUri }, 'Invalid root: must have required properties divisionId'],
      ['POST', meet, { divisionId: 'design' }, 'Invalid root: must have required properties meetingUri'],
      ['POST', meet, { ...validMeet, divisionId: ' design ' }, invalidDivision],
      ['POST', meet, { ...validMeet, meetingUri: 2 }, 'Invalid meetingUri: must be string'],
      ['POST', meet, { ...validMeet, name: null }, 'Invalid name: must be string'],
      ['POST', meet, { ...validMeet, meetingCode: 2 }, 'Invalid meetingCode: must be string'],
      ['POST', meet, { ...validMeet, title: 2 }, 'Invalid title: must be string'],
      ...[' ', 'not a URL', 'http://meet.google.com/a', 'https://meet.google.com.example.test/a', 'https://example.test/a']
        .map((meetingUri) => ['POST', meet, { ...validMeet, meetingUri }, badMeet] as const),
    ] as const;
    for (const [method, path, body, error] of badRequests) {
      await expectError(await fixture.json(method, path, body), 400, error);
      expect(fixture.store.getState()).toEqual(fixture.initial);
      expect(fixture.readDisk!()).toBe(disk);
    }
    expect(fixture.proxyReminderMeetWrite?.mock.calls.length ?? 0).toBe(0);
  });

  test.each(routes)('%s %s: route boundaries and query strings', async (method, path, input, status) => {
    const fixture = setup(optIn);
    for (const suffix of ['//', '/extra']) await expectError(await fixture.json(method, path + suffix, input), 404, notFound);
    await expectError(await fixture.json('PATCH', path, input), 404, notFound);
    if (path !== meet) await expectError(await fixture.json(method, `${path}/?test=x`, input), 404, notFound);
    expect(fixture.store.getState()).toEqual(fixture.initial);
    expect(fixture.proxyReminderMeetWrite?.mock.calls.length ?? 0).toBe(0);
    await expectWrite(fixture, await fixture.json(method, `${path}?divisionId=unknown&test=x`, input), status);
    if (path === meet) await expectWrite(fixture, await fixture.json(method, `${path}/?test=x`, input), status);
    const hops = fixture.proxyReminderMeetWrite?.mock.calls.map(([request, destination]) =>
      [request.method, destination, new URL(request.url).search]) ?? [];
    expect(hops).toEqual(optIn ? [
      [method, path, '?divisionId=unknown&test=x'], ...(path === meet ? [[method, path, '?test=x']] : []),
    ] : []);
  });

  test('reminder params distinguish missing/extra segments and case/encoding before forwarding', async () => {
    const fixture = setup(optIn);
    for (const [method, suffix] of [['PUT', ''], ['POST', '/send']] as const) {
      const path = (segment: string) => `/api/reminders/${segment}${suffix}`;
      for (const segment of ['', 'engineering/extra']) await expectError(await fixture.json(method, path(segment), {}), 404, notFound);
      for (const segment of ['unknown', 'Engineering', '%20engineering%20', '%2F', 'engineering%2F', '%2565ngineering', '%ZZ']) {
        await expectError(await fixture.json(method, path(segment), {}), 400, invalidDivision);
      }
      await expectError(await fixture.rawJson(method, path('unknown'), '{'), 400, malformed);
    }
    expect(fixture.store.getState()).toEqual(fixture.initial);
    expect(fixture.proxyReminderMeetWrite?.mock.calls.length ?? 0).toBe(0);
    await expectWrite(fixture, await fixture.json('PUT', '/api/reminders/%65ngineering?test=x', { enabled: false }), 200);
    const { log } = await expectWrite(fixture, await fixture.json('POST', '/api/reminders/%65ngineering/send', {}), 200);
    expect(log.divisionId).toBe('engineering');
    expect(fixture.proxyReminderMeetWrite?.mock.calls.map(([, path]) => path) ?? []).toEqual(optIn ? [reminder, send] : []);
  });

  test.each(routes)('%s %s: recovery and atomic write failure', async (method, path, input) => {
    const recovering = setup(optIn, 'recovery');
    await expectError(await recovering.rawJson(method, path, '{'), 400, malformed);
    if (path === reminder) await expectError(await recovering.json(method, path, { time: 'bad' }), 400, badTime);
    if (path === meet) await expectError(await recovering.json(method, path, { ...validMeet, meetingUri: 'bad' }), 400, badMeet);
    await expectError(await recovering.json(method, path, input), 503, recoveryReason, true);
    expect(recovering.store.getState()).toEqual(recovering.initial);
    const broken = setup(optIn, 'write-failure');
    const disk = broken.readDisk!();
    await expectError(await broken.json(method, path, input), 500, writeFailure);
    expect(broken.store.getState()).toEqual(broken.initial);
    expect(broken.readDisk!()).toBe(disk);
  });

  test('finite numeric days preserve negative zero in the store and reject non-finite JSON numbers', async () => {
    const fixture = setup(optIn);
    await expectError(await fixture.rawJson('PUT', reminder, '{"days":[1e309]}'), 400, 'Invalid days.0: must be number');
    expect(fixture.store.getState()).toEqual(fixture.initial);
    await expectWrite(fixture, await fixture.rawJson('PUT', reminder, '{"days":[-0,0]}'), 200);
    const { days } = fixture.store.getState().reminders[0];
    expect(Object.is(days[0], -0)).toBe(true);
    expect(Object.is(days[1], 0)).toBe(true);
  });

  test.each(routes)('%s %s: 4 MiB ignored JSON field and 2 MiB known field', async (method, path, input, status) => {
    const fixture = setup(optIn, 'file');
    const text = 'x'.repeat(2 * 1024 * 1024);
    const fields = path === reminder ? { customPrompt: text } : path === send ? { message: text } : { title: text };
    const projection = { ...input, ...fields };
    const payload = JSON.stringify({ ...projection, ignored: 'z'.repeat(4 * 1024 * 1024) });
    const expectedPublicBytes = path === reminder ? 6291488 : path === send ? 6291483 : 6291555;
    const expectedRelayBytes = path === reminder ? 2097171 : path === send ? 2097166 : 2097238;
    expect(Buffer.byteLength(payload)).toBe(expectedPublicBytes);
    const result = await expectWrite(fixture, await fixture.rawJson(method, path, payload), status);
    const hop = fixture.proxyReminderMeetWrite?.mock.calls[0]?.[2];
    expect(hop && Buffer.byteLength(JSON.stringify(hop))).toBe(optIn ? expectedRelayBytes : undefined);
    if (hop) expect(JSON.parse(JSON.stringify(hop))).toEqual(projection);
    expect(JSON.parse(fixture.readDisk!())).toEqual(result.workspace);
    if (path === reminder) expect(result.workspace.reminders[0].customPrompt).toBe('x'.repeat(300));
    if (path === send) expect(result.log.message).toBe('x'.repeat(300));
    if (path === meet) expect(result.record.title).toBe('x'.repeat(120));
  });

  test('sub-1 MiB multipart expands above 1 MiB and retains every send recipient', async () => {
    const fixture = setup(optIn, 'file');
    const boundary = 'standboard-rest4';
    const name = `x${'\u0001'.repeat(78)}y`;
    const recipientNames = Array<string>(4000).fill(name);
    const multipart = recipientNames.map((value) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="recipientNames"\r\n\r\n${value}\r\n`).join('') + `--${boundary}--\r\n`;
    expect(Buffer.byteLength(multipart)).toBe(636022);
    const result = await expectWrite(fixture, await fixture.request('POST', send, multipart, {
      'content-type': `multipart/form-data; boundary=${boundary}`,
    }), 200);
    const hop = fixture.proxyReminderMeetWrite?.mock.calls[0]?.[2];
    expect(hop && Buffer.byteLength(JSON.stringify(hop))).toBe(optIn ? 1892020 : undefined);
    expect(result.log.recipientNames).toEqual(recipientNames);
    expect(JSON.parse(fixture.readDisk!())).toEqual(result.workspace);
  });

  test('typed client uses division params, declared bodies and success/recovery payloads at the public listener', async () => {
    const { client, store } = setup(optIn);
    const params = { divisionId: 'engineering' } as const;
    type ReminderInput = Contract[typeof REMINDER_PATH]['PUT']['input'];
    type SendInput = Contract[typeof REMINDER_SEND_PATH]['POST']['input'];
    type MeetInput = Contract[typeof MEET_SPACE_PATH]['POST']['input'];
    expectTypeOf<ReminderInput['params']>().toEqualTypeOf<{ divisionId: DivisionId }>();
    expectTypeOf<SendInput['params']>().toEqualTypeOf<ReminderInput['params']>();
    expectTypeOf<ReminderInput['body']>().toEqualTypeOf<{
      enabled?: boolean; time?: string; timezone?: string; days?: number[]; channel?: string; customPrompt?: string;
    }>();
    expectTypeOf<SendInput['body']>().toEqualTypeOf<{ recipientNames?: string[]; message?: string }>();
    expectTypeOf<MeetInput['body']>().toEqualTypeOf<{
      name?: string; meetingUri: string; meetingCode?: string; divisionId: DivisionId; title?: string;
    }>();
    const updated = await client.put(REMINDER_PATH, { params, body: { enabled: false } });
    expect(updated.status).toBe(200);
    if (!updated.ok || updated.status !== 200) throw new Error('Expected typed reminder update.');
    expectTypeOf(updated.data.workspace.reminders[0].enabled).toEqualTypeOf<boolean>();
    expect(updated.data).toEqual({ workspace: store.getState() });

    const sent = await client.post(REMINDER_SEND_PATH, { params, body: { message: 'Typed reminder' } });
    expect(sent.status).toBe(200);
    if (!sent.ok || sent.status !== 200) throw new Error('Expected typed reminder audit log.');
    expectTypeOf(sent.data.logged).toEqualTypeOf<true>();
    expectTypeOf(sent.data.log.recipientNames).toEqualTypeOf<string[]>();
    expect(sent.data.workspace).toEqual(store.getState());
    expect(sent.data.log).toEqual(store.getState().reminderLogs[0]);

    const created = await client.post(MEET_SPACE_PATH, { body: validMeet });
    expect(created.status).toBe(201);
    if (!created.ok || created.status !== 201) throw new Error('Expected typed Meet space.');
    expectTypeOf(created.data.record.meetingUri).toEqualTypeOf<string>();
    expect(created.data.workspace).toEqual(store.getState());
    expect(created.data.record).toEqual(store.getState().meetSpaces[0]);

    const recovering = setup(optIn, 'recovery').client;
    const failures = await Promise.all([
      recovering.put(REMINDER_PATH, { params, body: {} }),
      recovering.post(REMINDER_SEND_PATH, { params, body: {} }),
      recovering.post(MEET_SPACE_PATH, { body: validMeet }),
    ]);
    for (const result of failures) {
      expect(result.status).toBe(503);
      if (result.ok || result.status !== 503) throw new Error('Expected typed recovery response.');
      expectTypeOf(result.error).toEqualTypeOf<{ error: string; recoveryMode: true }>();
      expect(result.error).toEqual({ error: recoveryReason, recoveryMode: true });
    }
  });
});

test('stopped Lugas returns 502 for all three writes, without fallback or loss of validation', async () => {
  const fixture = setup(true);
  await fixture.sidecar!.shutdown();
  for (const [method, path, body] of routes) {
    await expectError(await fixture.json(method, path, body), 502, 'Reminder/Meet write service unavailable.');
    await expectError(await fixture.rawJson(method, path, '{'), 400, malformed);
  }
  await expectError(await fixture.json('PUT', reminder, { time: 'bad' }), 400, badTime);
  await expectError(await fixture.json('POST', meet, { ...validMeet, meetingUri: 'bad' }), 400, badMeet);
  expect(fixture.proxyReminderMeetWrite).toHaveBeenCalledTimes(3);
  expect(fixture.store.getState()).toEqual(fixture.initial);
});
