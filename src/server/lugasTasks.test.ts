import { describe, expect, expectTypeOf, mock, test } from 'bun:test';
import type { AppContract } from 'lugas';
import { createClient } from 'lugas/client';
import { createSeedWorkspace } from '../data/seedWorkspace';
import { createStandBoardApp } from './app';
import { createLugasSpikeApp, startLugasSpike } from './lugasSpike';
import { createMemoryWorkspaceStore } from './store';

const tasksPath = '/api/tasks';
const taskPath = '/api/tasks/:id';
const recoveryReason = 'Repair workspace storage first.';
const assigneeError = 'Assignee must be an active member of this division.';
const dateError = 'Due date must be a valid YYYY-MM-DD calendar date.';
const malformedError = 'Malformed JSON request body.';
const rootError = 'Invalid root: must be object';
const taskMissing = 'Task not found.';
const routeMissing = 'API route not found.';
const validTask = {
  title: ' Verify task parity ',
  project: ' Standboard ',
  divisionId: 'engineering',
  assigneeId: 'm-elena',
  dueDate: ' 2027-02-28 ',
} as const;

type TasksContract = AppContract<ReturnType<typeof createLugasSpikeApp>>;

function setupTasks(optIn: boolean, storeMode?: 'recovery' | 'write-failure') {
  const initial = createSeedWorkspace();
  initial.members.find((member) => member.id === 'm-marcus')!.active = false;
  const store = createMemoryWorkspaceStore(initial, storeMode === 'recovery' ? recoveryReason : undefined);
  if (storeMode === 'write-failure') {
    store.transact = () => { throw new Error('Simulated task storage failure.'); };
  }
  const sidecar = optIn ? startLugasSpike(store) : undefined;
  const proxyTaskWrite = sidecar && mock(sidecar.proxyTaskWrite);
  const app = createStandBoardApp({ store, proxyTaskWrite, proxyWorkspaceRead: sidecar?.proxyWorkspaceRead });
  app.listen({ hostname: '127.0.0.1', port: 0 });
  const baseUrl = app.server!.url.origin;
  const target = `${tasksPath}/${initial.tasks[0].id}`;
  return {
    store, initial, sidecar, proxyTaskWrite, target, baseUrl,
    client: createClient<TasksContract>({ baseUrl }),
    request: (method: string, path: string, body?: BodyInit, contentType?: string) => fetch(baseUrl + path, {
      method, body, headers: contentType ? { 'content-type': contentType } : undefined,
    }),
    json: (method: string, path: string, body?: unknown) => fetch(baseUrl + path, {
      method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
    }),
    stop: async () => {
      await app.stop(true);
      await sidecar?.shutdown();
    },
  };
}

async function expectError(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get('content-type')).toStartWith('application/json');
  expect(await response.json()).toEqual({ error });
}

describe.each([['Elysia', false], ['Lugas', true]] as const)('%s tasks public API', (_name, optIn) => {
  test('typed create, patch and delete round-trip through public ingress and the shared store', async () => {
    const fixture = setupTasks(optIn);
    const { client, store } = fixture;
    try {
      type CreateBody = TasksContract[typeof tasksPath]['POST']['input']['body'];
      type PatchBody = TasksContract[typeof taskPath]['PATCH']['input']['body'];
      expectTypeOf<CreateBody['divisionId']>().toEqualTypeOf<'engineering' | 'm2mpd' | 'design'>();
      expectTypeOf<PatchBody['status']>().toEqualTypeOf<'todo' | 'in_progress' | 'blocked' | 'done' | undefined>();
      expectTypeOf<TasksContract[typeof taskPath]['DELETE']['input']['params']>().toEqualTypeOf<{ id: string }>();

      const created = await client.post(tasksPath, { body: { ...validTask, googleTaskId: ' external-id ' } });
      if (!created.ok) throw new Error(`Expected create success, got ${created.status}`);
      expectTypeOf(created.status).toEqualTypeOf<201>();
      expectTypeOf(created.data.task.id).toEqualTypeOf<string>();
      expect(created.status).toBe(201);
      const { id, createdAt, updatedAt } = created.data.task;
      expect(id).toMatch(/^t-[0-9a-f]{8}$/);
      expect(new Date(createdAt).toISOString()).toBe(createdAt);
      expect(updatedAt).toBe(createdAt);
      const expectedCreate = {
        task: {
          id, createdAt, updatedAt, title: 'Verify task parity', project: 'Standboard',
          divisionId: 'engineering', assigneeId: 'm-elena', dueDate: '2027-02-28',
          status: 'todo', priority: 'medium', notes: '', googleTaskId: 'external-id',
        },
        workspace: JSON.parse(JSON.stringify(store.getState())),
      } as const;
      expect(created.data).toStrictEqual(expectedCreate);
      expect(created.data.workspace.tasks[0]).toEqual(created.data.task);

      const patched = await client.patch(taskPath, {
        params: { id }, body: {
          title: ` ${'x'.repeat(179)} after the cut`, project: ' ', status: 'done', priority: 'low',
          dueDate: ' 2028-02-29 ', notes: ' updated ', googleTaskId: ' ', googleTaskListId: ' external-list ',
        },
      });
      if (!patched.ok) throw new Error(`Expected patch success, got ${patched.status}`);
      expectTypeOf(patched.status).toEqualTypeOf<200>();
      expectTypeOf(patched.data.workspace.tasks[0].updatedAt).toEqualTypeOf<string>();
      expect(patched.status).toBe(200);
      expect(Object.keys(patched.data).sort()).toEqual(['task', 'workspace']);
      expect(patched.data.task).toMatchObject({
        id, createdAt, title: `${'x'.repeat(179)} `, project: 'Standboard', assigneeId: 'm-elena',
        status: 'done', priority: 'low', dueDate: '2028-02-29', notes: 'updated', googleTaskListId: 'external-list',
      });
      expect(patched.data.task).not.toHaveProperty('googleTaskId');
      expect(patched.data.workspace.tasks[0]).toEqual(patched.data.task);
      expect(patched.data.workspace).toEqual(store.getState());

      const deleted = await client.delete(taskPath, { params: { id } });
      if (!deleted.ok) throw new Error(`Expected delete success, got ${deleted.status}`);
      expectTypeOf(deleted.status).toEqualTypeOf<200>();
      expectTypeOf(deleted.data.workspace.tasks[0].divisionId).toEqualTypeOf<'engineering' | 'm2mpd' | 'design'>();
      expect(deleted.status).toBe(200);
      expect(deleted.data).toEqual({ workspace: fixture.initial });
      expect(store.getState()).toEqual(fixture.initial);
    } finally {
      await fixture.stop();
    }
  });

  test.each([
    ['division', { divisionId: 'unknown' }, 'Invalid divisionId: must be equal to constant'],
    ['status', { status: 'unknown' }, 'Invalid status: must be equal to constant'],
    ['priority', { priority: 'unknown' }, 'Invalid priority: must be equal to constant'],
    ['wrong title type', { title: 13 }, 'Invalid title: must be string'],
    ['blank title', { title: ' ' }, 'Task title is required.'],
    ['blank project', { project: ' ' }, 'Project name is required.'],
    ['invalid calendar date', { dueDate: '2027-02-29' }, dateError],
    ['blank assignee', { assigneeId: ' ' }, 'Select an assignee for this task.'],
    ['inactive assignee', { assigneeId: 'm-marcus' }, assigneeError],
    ['wrong-division assignee', { assigneeId: 'm-claire' }, assigneeError],
  ] as const)('create rejects %s without a write', async (_case, fields, error) => {
    const fixture = setupTasks(optIn);
    try {
      await expectError(await fixture.json('POST', tasksPath, { ...validTask, ...fields }), 400, error);
      expect(fixture.store.getState()).toEqual(fixture.initial);
    } finally {
      await fixture.stop();
    }
  });

  test.each([
    ['invalid date', { dueDate: '2027-02-30', title: 'not committed' }, dateError],
    ['blank title', { title: ' ', dueDate: '2028-02-29' }, 'Task title cannot be empty.'],
    ['inactive assignee', { assigneeId: 'm-marcus', title: 'not committed' }, assigneeError],
    ['wrong-division assignee', { assigneeId: 'm-claire', title: 'not committed' }, assigneeError],
    ['bad status', { status: 'unknown', title: 'not committed' }, 'Invalid status: must be equal to constant'],
    ['bad priority', { priority: 'unknown', title: 'not committed' }, 'Invalid priority: must be equal to constant'],
    ['wrong priority type', { priority: null, title: 'not committed' }, 'Invalid priority: must be string'],
  ] as const)('patch rejects %s with no partial mutation', async (_case, fields, error) => {
    const fixture = setupTasks(optIn);
    try {
      const target = `${tasksPath}/${fixture.initial.tasks.find((task) => task.divisionId === 'engineering')!.id}`;
      await expectError(await fixture.json('PATCH', target, fields), 400, error);
      expect(fixture.store.getState()).toEqual(fixture.initial);
      const read = await fixture.request('GET', '/api/workspace');
      expect(await read.json()).toEqual(JSON.parse(JSON.stringify(fixture.initial)));
    } finally {
      await fixture.stop();
    }
  });

  test('typed errors distinguish semantic 400 and missing-task 404', async () => {
    const fixture = setupTasks(optIn);
    try {
      const invalid = await fixture.client.post(tasksPath, { body: { ...validTask, title: ' ' } });
      if (invalid.ok || invalid.status !== 400 || !('error' in invalid.error)) {
        throw new Error('Expected bad task response');
      }
      expectTypeOf(invalid.error.error).toEqualTypeOf<string>();
      expect(invalid.error).toEqual({ error: 'Task title is required.' });
      const params = { id: 'missing-task' };
      const patch = await fixture.client.patch(taskPath, { params, body: { title: 'Rename' } });
      const deletion = await fixture.client.delete(taskPath, { params });
      if (patch.ok || patch.status !== 404 || deletion.ok || deletion.status !== 404) {
        throw new Error('Expected missing task responses');
      }
      expectTypeOf(patch.error.error).toEqualTypeOf<'Task not found.'>();
      expectTypeOf(deletion.error.error).toEqualTypeOf<'Task not found.'>();
      expect(patch.error).toEqual({ error: taskMissing });
      expect(deletion.error).toEqual({ error: taskMissing });
      expect(fixture.store.getState()).toEqual(fixture.initial);
    } finally {
      await fixture.stop();
    }
  });

  test('preserves parse errors, schema errors, and ignored extra fields', async () => {
    const fixture = setupTasks(optIn);
    const { request, json, target } = fixture;
    try {
      for (const [method, path] of [['POST', tasksPath], ['PATCH', target]] as const) {
        await expectError(await request(method, path, '{', 'application/json'), 400, malformedError);
        await expectError(await json(method, path), 400, malformedError);
        await expectError(await request(method, path), 400, rootError);
        await expectError(await json(method, path, null), 400, rootError);
        await expectError(await json(method, path, []), 400, rootError);
      }
      await expectError(await json('POST', tasksPath, {}), 400,
        'Invalid root: must have required properties title, project, divisionId, assigneeId, dueDate');
      await expectError(await json('PATCH', target, { title: false }), 400, 'Invalid title: must be string');
      expect(fixture.store.getState()).toEqual(fixture.initial);

      for (const extra of [{ extra: 'ignored' }, { extra: 'x'.repeat(2 * 1024 * 1024) }]) {
        const created = await json('POST', tasksPath, { ...validTask, ...extra });
        expect(created.status).toBe(201);
        expect((await created.json()).task).not.toHaveProperty('extra');
      }
      const originalTask = fixture.initial.tasks[0];
      for (const body of [{ divisionId: 'ignored' }, {}]) {
        const patched = await json('PATCH', target, body);
        expect(patched.status).toBe(200);
        const { task } = await patched.json();
        expect(task).toEqual({ ...originalTask, updatedAt: task.updatedAt });
        expect(new Date(task.updatedAt).toISOString()).toBe(task.updatedAt);
      }
    } finally {
      await fixture.stop();
    }
  });

  test('preserves accepted ingress media and ignores a DELETE body', async () => {
    const fixture = setupTasks(optIn);
    try {
      const { request, target } = fixture;
      for (const media of ['application/vnd.example+json', 'Application/JSON', 'application/json; charset=utf-8']) {
        expect((await request('POST', tasksPath, JSON.stringify(validTask), media)).status).toBe(201);
      }
      const form = new URLSearchParams(validTask);
      expect((await request('POST', tasksPath, form)).status).toBe(201);
      const multipart = new FormData();
      for (const [field, value] of Object.entries(validTask)) multipart.append(field, value);
      expect((await request('POST', tasksPath, multipart)).status).toBe(201);
      await expectError(await request('POST', tasksPath, JSON.stringify(validTask), 'text/plain'),
        500, 'Internal server error.');
      expect((await request('DELETE', target, '{', 'application/json')).status).toBe(200);
    } finally {
      await fixture.stop();
    }
  });

  test('forwards only matched task routes, preserving query, trailing slash and encoded ID behavior', async () => {
    const fixture = setupTasks(optIn);
    try {
      const { request, json, target, proxyTaskWrite } = fixture;
      await expectError(await json('PUT', tasksPath, validTask), 404, routeMissing);
      await expectError(await request('GET', target), 404, routeMissing);
      await expectError(await json('POST', `${tasksPath}//`, validTask), 404, routeMissing);
      await expectError(await json('PATCH', `${tasksPath}/`, {}), 404, routeMissing);
      await expectError(await json('PATCH', `${target}/?key=value`, {}), 404, routeMissing);
      await expectError(await request('DELETE', `${target}/`), 404, routeMissing);
      expect(proxyTaskWrite?.mock.calls.length ?? 0).toBe(0);
      expect((await json('POST', `${tasksPath}/?key=value`, validTask)).status).toBe(201);
      expect((await json('PATCH', `${target.replace('/t-', '/%74-')}?key=value`, {})).status).toBe(200);
      await expectError(await json('PATCH', `${target}%2F`, {}), 404, taskMissing);
      await expectError(await json('PATCH', `${target}%GG`, {}), 404, taskMissing);
      expect((await request('DELETE', `${target}?key=value`)).status).toBe(200);
      expect(proxyTaskWrite?.mock.calls.length ?? 0).toBe(optIn ? 5 : 0);
    } finally {
      await fixture.stop();
    }
  });

  test('maps recovery and store failures without mutation', async () => {
    for (const mode of ['recovery', 'write-failure'] as const) {
      const fixture = setupTasks(optIn, mode);
      try {
        const requests = [
          await fixture.client.post(tasksPath, { body: validTask }),
          await fixture.client.patch(taskPath, { params: { id: fixture.initial.tasks[0].id }, body: {} }),
          await fixture.client.delete(taskPath, { params: { id: fixture.initial.tasks[0].id } }),
        ];
        for (const result of requests) {
          if (result.ok) throw new Error('Expected task storage error');
          if (mode === 'recovery') {
            if (result.status !== 503) throw new Error(`Expected recovery, got ${result.status}`);
            expectTypeOf(result.error.recoveryMode).toEqualTypeOf<true>();
            expect(result.error).toEqual({ error: recoveryReason, recoveryMode: true });
          } else {
            expect(result.status).toBe(500);
            expect(result.error).toEqual({ error: 'Simulated task storage failure.' });
          }
        }
        expect(fixture.store.getState()).toEqual(fixture.initial);
      } finally {
        await fixture.stop();
      }
    }
  });
});

test('unreachable task sidecar gives 502 without a legacy write or fallback', async () => {
  const fixture = setupTasks(true);
  try {
    await fixture.sidecar!.shutdown();
    for (const response of [
      await fixture.json('POST', tasksPath, validTask),
      await fixture.json('PATCH', fixture.target, { title: 'not committed' }),
      await fixture.request('DELETE', fixture.target),
    ]) {
      await expectError(response, 502, 'Task write service unavailable.');
    }
    await expectError(await fixture.json('POST', tasksPath, {}), 400,
      'Invalid root: must have required properties title, project, divisionId, assigneeId, dueDate');
    expect(fixture.store.getState()).toEqual(fixture.initial);
    expect(fixture.proxyTaskWrite!.mock.calls.length).toBe(3);
    expect((await fixture.request('GET', '/api/health')).status).toBe(200);
  } finally {
    await fixture.stop();
  }
});
