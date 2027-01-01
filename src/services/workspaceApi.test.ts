import { expect, test } from 'bun:test';
import { createStandBoardApp } from '../server/app';
import { startLugasSpike } from '../server/lugasSpike';
import { createMemoryWorkspaceStore } from '../server/store';
import {
  createStandBoardEdenClient,
  createStandBoardEdenWorkspaceApi,
  createStandBoardLugasClient,
  createStandBoardLugasWorkspaceApi,
  WorkspaceApiError,
} from './workspaceApi';

type WorkspaceApi = ReturnType<typeof createStandBoardEdenWorkspaceApi>;
type ApiCase = {
  name: string;
  method: string;
  path: string;
  body?: unknown;
  call: (api: WorkspaceApi) => Promise<unknown>;
};

const id = 'task /?% 東京';
const encodedId = encodeURIComponent(id);
const task = {
  title: 'Task', project: 'Project', divisionId: 'engineering', assigneeId: 'm-elena',
  status: 'todo', priority: 'medium', dueDate: '2027-02-03', notes: 'Notes',
  googleTaskId: 'external-id', googleTaskListId: 'external-list',
} as const;
const standup: Parameters<WorkspaceApi['saveStandup']>[0] = {
  memberId: 'm-elena', divisionId: 'engineering', date: '2027-02-03', plans: ['plan'],
  completed: ['done'], blockers: ['blocked'], mood: 'focused', source: 'manual',
};
const message = {
  divisionId: 'engineering', sessionId: 'session', speakerId: 'm-elena', speakerName: 'Elena',
  role: 'member', text: 'Hello',
} as const;
const draft = {
  divisionId: 'engineering', sessionId: 'session', memberId: 'm-elena',
  category: 'plan', text: 'Next', source: 'manual',
} as const;
const chat: Parameters<WorkspaceApi['sendChat']>[0] = {
  history: [{ role: 'user', text: 'Earlier' }], message: 'Hello', rolePersona: 'coach',
  model: 'mock-model', highThinking: false, divisionId: 'engineering',
};
const cases: ApiCase[] = [
  { name: 'workspace', method: 'GET', path: '/api/workspace', call: api => api.fetchWorkspace() },
  { name: 'standup', method: 'POST', path: '/api/standups', body: standup, call: api => api.saveStandup(standup) },
  { name: 'carry-over', method: 'POST', path: '/api/standups/carry-over', body: { taskId: id, date: '2027-02-03' }, call: api => api.carryOverTask(id, '2027-02-03') },
  { name: 'create task', method: 'POST', path: '/api/tasks', body: task, call: api => api.createTask(task) },
  { name: 'update task', method: 'PATCH', path: `/api/tasks/${encodedId}`, body: { title: 'Updated', googleTaskId: 'new' }, call: api => api.updateTask(id, { title: 'Updated', googleTaskId: 'new' }) },
  { name: 'delete task', method: 'DELETE', path: `/api/tasks/${encodedId}`, call: api => api.deleteTask(id) },
  { name: 'member', method: 'POST', path: '/api/members', body: { name: 'Ada', role: 'Engineer', email: '', timezone: 'UTC', divisionId: 'design' }, call: api => api.addMember({ name: 'Ada', role: 'Engineer', email: '', timezone: 'UTC', divisionId: 'design' }) },
  { name: 'reminder', method: 'PUT', path: '/api/reminders/design', body: { enabled: true, days: [1, 3] }, call: api => api.saveReminderConfig('design', { enabled: true, days: [1, 3] }) },
  { name: 'send reminder', method: 'POST', path: '/api/reminders/design/send', body: { recipientNames: ['Ada'], message: 'Hi' }, call: api => api.sendReminderNow('design', { recipientNames: ['Ada'], message: 'Hi' }) },
  { name: 'meet space', method: 'POST', path: '/api/meet-spaces', body: { name: 'Meet', meetingUri: 'https://example.test', meetingCode: 'code', divisionId: 'design', title: 'Title' }, call: api => api.saveMeetSpace({ name: 'Meet', meetingUri: 'https://example.test', meetingCode: 'code', divisionId: 'design', title: 'Title' }) },
  { name: 'live session', method: 'POST', path: '/api/live/sessions', body: { divisionId: 'design', title: 'Session' }, call: api => api.createLiveSession({ divisionId: 'design', title: 'Session' }) },
  { name: 'live message', method: 'POST', path: '/api/live/messages', body: message, call: api => api.postLiveMessage(message) },
  { name: 'live draft', method: 'POST', path: '/api/live/drafts', body: draft, call: api => api.addLiveDraft(draft) },
  { name: 'update draft', method: 'PATCH', path: `/api/live/drafts/${encodedId}`, body: { selected: true, text: 'Edited', memberId: 'm-elena' }, call: api => api.updateLiveDraft(id, { selected: true, text: 'Edited', memberId: 'm-elena' }) },
  { name: 'publish', method: 'POST', path: '/api/live/publish', body: { divisionId: 'engineering', date: '2027-02-03' }, call: api => api.publishLiveDrafts('engineering', '2027-02-03') },
  { name: 'chat', method: 'POST', path: '/api/ai/chat', body: chat, call: api => api.sendChat(chat) },
  { name: 'velocity', method: 'POST', path: '/api/ai/velocity-analysis', body: { divisionId: 'engineering', date: '2027-02-03' }, call: api => api.runVelocityAnalysis('engineering', '2027-02-03') },
  { name: 'extract', method: 'POST', path: '/api/ai/extract-standup', body: { divisionId: 'design', transcript: 'Text', sessionId: 'session' }, call: api => api.extractStandupDrafts('design', 'Text', 'session') },
  { name: 'transcribe', method: 'POST', path: '/api/ai/transcribe', body: { audioBase64: 'YWJj', mimeType: 'audio/wav' }, call: api => api.transcribeAudioFile('YWJj', 'audio/wav') },
];

function clients(baseUrl: string, headers?: Record<string, string>) {
  return [
    createStandBoardEdenWorkspaceApi(createStandBoardEdenClient(baseUrl, { headers })),
    createStandBoardLugasWorkspaceApi(createStandBoardLugasClient(baseUrl, { headers })),
  ];
}

for (const fixture of cases) {
  test(`Eden/Lugas wire parity: ${fixture.name}`, async () => {
    const requests: Array<{ method: string; path: string; headers: Record<string, string | undefined>; body: string }> = [];
    const reply = { marker: fixture.name, timestamp: '2027-01-01T00:00:00.000Z', nested: [1, null, false] };
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(request) {
        requests.push({ method: request.method, path: new URL(request.url).pathname, headers: Object.fromEntries(request.headers), body: await request.text() });
        return Response.json(reply);
      },
    });
    try {
      for (const headers of [undefined, { authorization: 'Bearer synthetic-token', cookie: 'session=synthetic' }]) {
        const results = await Promise.all(clients(server.url.origin, headers).map(api => fixture.call(api)));
        expect(results).toEqual([reply, reply]);
        const [eden, lugas] = requests.splice(0);
        expect(lugas).toEqual(eden);
        expect(eden.method).toBe(fixture.method);
        expect(eden.path).toBe(fixture.path);
        expect(eden.body).toBe(fixture.body === undefined ? '' : JSON.stringify(fixture.body));
        expect(eden.headers['content-type'] ?? null).toBe(fixture.body === undefined ? null : 'application/json');
        expect(eden.headers.authorization ?? null).toBe(headers?.authorization ?? null);
        expect(eden.headers.cookie ?? null).toBe(headers?.cookie ?? null);
      }
    } finally {
      server.stop(true);
    }
  });
}

const responseCases = [
  { name: 'JSON success', status: 200, contentType: 'application/json', body: '{"date":"2027-01-01T00:00:00.000Z","number":3}', expected: { date: '2027-01-01T00:00:00.000Z', number: 3 } },
  { name: 'JSON validation error', status: 400, contentType: 'application/json', body: '{"error":"Bad request"}', error: ['Bad request', 400, false] },
  { name: 'recovery error', status: 503, contentType: 'application/json', body: '{"error":"Repair first","recoveryMode":true}', error: ['Repair first', 503, true] },
  { name: 'message error', status: 502, contentType: 'application/problem+json', body: '{"message":"Unavailable"}', error: ['Unavailable', 502, false] },
  { name: 'plain text error', status: 403, contentType: 'text/plain', body: '  Not allowed  ', error: ['Not allowed', 403, false] },
  { name: 'JSON-shaped text error', status: 400, contentType: 'text/plain', body: '{"error":"Text object"}', error: ['Text object', 400, false] },
  { name: 'vendor JSON error', status: 400, contentType: 'application/vnd.example+json', body: '{"error":"Vendor object"}', error: ['Vendor object', 400, false] },
  { name: 'malformed vendor JSON', status: 400, contentType: 'application/vnd.example+json', body: '{broken', error: ['{broken', 400, false] },
  { name: 'empty error', status: 418, contentType: 'text/plain', body: '', error: ['Request failed (418)', 418, false] },
  { name: 'success error envelope', status: 200, contentType: 'application/json', body: '{"error":"Application error","recoveryMode":true}', error: ['Application error', 200, true] },
  { name: 'numeric text', status: 200, contentType: 'text/plain', body: '42', expected: 42 },
] as const;

for (const fixture of responseCases) {
  test(`Eden/Lugas response parity: ${fixture.name}`, async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch: () => new Response(fixture.body, { status: fixture.status, headers: { 'content-type': fixture.contentType, 'content-length': String(Buffer.byteLength(fixture.body)) } }),
    });
    try {
      for (const api of clients(server.url.origin)) {
        if ('error' in fixture) {
          try {
            await api.fetchWorkspace();
            throw new Error('Expected a workspace API error');
          } catch (error) {
            expect(error).toBeInstanceOf(WorkspaceApiError);
            expect([(error as WorkspaceApiError).message, (error as WorkspaceApiError).status, (error as WorkspaceApiError).recoveryMode]).toEqual([...fixture.error]);
          }
        } else {
          expect(await api.fetchWorkspace() as unknown).toEqual(fixture.expected);
        }
      }
    } finally {
      server.stop(true);
    }
  });
}

test('Eden/Lugas preserve JSON decode errors and map network failures to 503', async () => {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('{broken', { headers: { 'content-type': 'application/json' } }) });
  const apis = clients(server.url.origin);
  try {
    for (const api of apis) await expect(api.fetchWorkspace()).rejects.toBeInstanceOf(SyntaxError);
  } finally {
    server.stop(true);
  }
  const errors: Array<{ name: string; message: string; status: number; recoveryMode: boolean }> = [];
  for (const api of apis) {
    try {
      await api.fetchWorkspace();
      throw new Error('Expected network failure');
    } catch (error) {
      expect(error).toBeInstanceOf(WorkspaceApiError);
      expect((error as WorkspaceApiError).status).toBe(503);
      expect((error as WorkspaceApiError).recoveryMode).toBe(false);
      expect((error as WorkspaceApiError).message).toBeTruthy();
      const { name, message, status, recoveryMode } = error as WorkspaceApiError;
      errors.push({ name, message, status, recoveryMode });
    }
  }
  expect(errors[1]).toEqual(errors[0]);
});

test('Eden/Lugas reject an empty response declared as JSON', async () => {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null, { status: 204, headers: { 'content-type': 'application/json' } }) });
  try {
    for (const api of clients(server.url.origin)) await expect(api.fetchWorkspace()).rejects.toBeInstanceOf(SyntaxError);
  } finally {
    server.stop(true);
  }
});

for (const optIn of [false, true]) {
  test(`both browser clients work against ${optIn ? 'Lugas' : 'Elysia'} public ingress`, async () => {
    const store = createMemoryWorkspaceStore();
    const sidecar = optIn ? startLugasSpike(store) : undefined;
    const app = createStandBoardApp({
      store,
      proxyWorkspaceRead: sidecar?.proxyWorkspaceRead,
      proxyTaskWrite: sidecar?.proxyTaskWrite,
      proxyStandupMemberWrite: sidecar?.proxyStandupMemberWrite,
      proxyReminderMeetWrite: sidecar?.proxyReminderMeetWrite,
      proxyLiveRoomWrite: sidecar?.proxyLiveRoomWrite,
      proxyAiWrite: sidecar?.proxyAiWrite,
    });
    app.listen({ hostname: '127.0.0.1', port: 0 });
    try {
      const [eden, lugas] = clients(app.server!.url.origin);
      expect(await lugas.fetchWorkspace()).toEqual(await eden.fetchWorkspace());
      const taskId = store.getState().tasks[0].id;
      for (const api of [eden, lugas]) {
        const updated = await api.updateTask(taskId, { notes: 'Synthetic parity' });
        expect(updated.workspace).toEqual(store.getState());
        expect(updated.workspace.tasks.find(item => item.id === taskId)?.notes).toBe('Synthetic parity');
        await expect(api.deleteTask('missing-synthetic-id')).rejects.toMatchObject({ name: 'WorkspaceApiError', status: 404 });
      }
    } finally {
      await app.stop(true);
      await sidecar?.shutdown();
    }
  });
}
