import { TypeBoxValidator, type AnySchema, type UnwrapSchema } from 'elysia';
import { defineApp, json, route } from 'lugas';
import { extractErrorMessage } from '../utils/standupLogic';
import { analyzeVelocity, chatWithGemini, extractStandup, transcribeAudio } from './aiOperations';
import {
  AI_CHAT_PATH, AI_EXTRACT_PATH, AI_TRANSCRIBE_PATH, AI_VELOCITY_PATH,
  AiChatSchema, AiExtractSchema, AiTranscribeSchema, AiVelocitySchema, type AiWriteProxy,
} from './aiSchemas';
import { createGeminiService, type GeminiService } from './geminiService';
import { HEALTH_PATH, readHealth, STANDBOARD_JSON } from './health';
import { createLugasLiveSockets } from './lugasLiveSockets';
import {
  createLiveDrafts, createLiveSession, patchLiveDraft, postLiveMessage,
  prepareLiveDrafts, prepareLiveMessage, prepareLivePublish, publishLiveDrafts,
} from './liveRoomOperations';
import {
  LIVE_DRAFT_PATH, LIVE_DRAFTS_PATH, LIVE_MESSAGES_PATH, LIVE_PUBLISH_PATH, LIVE_SESSIONS_PATH,
  LiveDraftCreateSchema, LiveDraftParamsSchema, LiveDraftPatchSchema, LiveMessageCreateSchema,
  LivePublishSchema, LiveSessionCreateSchema, type LiveRoomWriteProxy,
} from './liveRoomSchemas';
import { prepareMeetSpace, prepareReminderUpdate, recordReminderSend, saveMeetSpace, saveReminder } from './reminderMeetOperations';
import {
  MEET_SPACE_PATH, MeetSpaceCreateSchema, REMINDER_PATH, REMINDER_SEND_PATH,
  ReminderParamsSchema, ReminderSendSchema, ReminderUpdateSchema, type ReminderMeetWriteProxy,
} from './reminderMeetSchemas';
import { carryOverStandup, createMember, saveStandup } from './standupMemberOperations';
import {
  CARRY_OVER_PATH, CarryOverSchema, MEMBERS_PATH, MemberCreateSchema, STANDUPS_PATH, StandupCreateSchema,
  type StandupMemberWriteProxy,
} from './standupMemberSchemas';
import { WorkspaceRecoveryError, type WorkspaceStore } from './store';
import { createTask, deleteTask, patchTask } from './taskOperations';
import { TaskCreateSchema, TaskParamsSchema, TaskPatchSchema, type TaskPatchInput } from './taskSchemas';
import { readWorkspace, WORKSPACE_READ_PATH } from './workspaceRead';
import { createDefaultWsAuthVerifier, type WsAuthVerifier } from './wsAuth';

const TASKS_PATH = '/api/tasks';
const TASK_PATH = '/api/tasks/:id';
const BUN_DEFAULT_BODY_LIMIT = 128 * 1024 * 1024;
const REENCODED_JSON_RELAY_BUDGET = 8 * BUN_DEFAULT_BODY_LIMIT;

type StandardSchema<Value> = {
  '~standard': {
    version: 1;
    vendor: string;
    validate(value: unknown): { value: Value } | { issues: Array<{ message: string }> };
    types?: { input: Value; output: Value };
  };
};

function standardSchema<Schema extends AnySchema & ConstructorParameters<typeof TypeBoxValidator>[0]>(
  schema: Schema,
  invalidMessage: string,
): StandardSchema<UnwrapSchema<Schema>> {
  const validator = new TypeBoxValidator(schema);
  return {
    '~standard': {
      version: 1,
      vendor: 'standboard-typebox',
      validate(value) {
        return validator.Check(value as Parameters<typeof validator.Check>[0])
          ? { value: value as UnwrapSchema<Schema> }
          : { issues: [{ message: invalidMessage }] };
      },
    },
  };
}

const createBody = standardSchema(TaskCreateSchema, 'Invalid task request.');
const patchBody = standardSchema(TaskPatchSchema, 'Invalid task request.');
const taskParams = standardSchema(TaskParamsSchema, 'Invalid task request.');
const standupBody = standardSchema(StandupCreateSchema, 'Invalid standup request.');
const carryOverBody = standardSchema(CarryOverSchema, 'Invalid carry-over request.');
const memberBody = standardSchema(MemberCreateSchema, 'Invalid member request.');
const reminderParams = standardSchema(ReminderParamsSchema, 'Invalid division.');
const reminderBody = standardSchema(ReminderUpdateSchema, 'Invalid reminder settings.');
const reminderSendBody = standardSchema(ReminderSendSchema, 'Invalid reminder send request.');
const meetSpaceBody = standardSchema(MeetSpaceCreateSchema, 'Invalid Meet space request.');
const liveSessionBody = standardSchema(LiveSessionCreateSchema, 'Invalid live session request.');
const liveMessageBody = standardSchema(LiveMessageCreateSchema, 'Invalid live message request.');
const liveDraftCreateBody = standardSchema(LiveDraftCreateSchema, 'Invalid live draft request.');
const liveDraftPatchBody = standardSchema(LiveDraftPatchSchema, 'Invalid live draft request.');
const liveDraftParams = standardSchema(LiveDraftParamsSchema, 'Invalid live draft ID.');
const livePublishBody = standardSchema(LivePublishSchema, 'Invalid live publish request.');
const aiChatBody = standardSchema(AiChatSchema, 'Invalid chat request.');
const aiVelocityBody = standardSchema(AiVelocitySchema, 'Invalid velocity analysis request.');
const aiExtractBody = standardSchema(AiExtractSchema, 'Invalid standup extraction request.');
const aiTranscribeBody = standardSchema(AiTranscribeSchema, 'Invalid audio transcription request.');
const aiJsonInit = { headers: STANDBOARD_JSON };

function writeErrorReply(error: unknown, init?: ResponseInit) {
  if (error instanceof WorkspaceRecoveryError) {
    return json(503, { error: error.message, recoveryMode: true as const }, init);
  }
  console.error('Server error:', error);
  return json(500, { error: extractErrorMessage(error, 'Internal server error.') }, init);
}

function writeReply<Reply extends Response>(respond: () => Reply) {
  try {
    return respond();
  } catch (error) {
    return writeErrorReply(error);
  }
}

export function createLugasSpikeApp(
  store: WorkspaceStore,
  gemini = createGeminiService(),
  disableAiIdleTimeout?: (request: Request) => void,
  liveRoutes = createLugasLiveSockets(gemini, createDefaultWsAuthVerifier()).routes,
) {
  async function aiReply<Reply extends Response>(request: Request, respond: () => Promise<Reply>) {
    try {
      disableAiIdleTimeout?.(request);
      return await respond();
    } catch (error) {
      return writeErrorReply(error, aiJsonInit);
    }
  }

  return defineApp({
    routes: {
      ...liveRoutes,
      [HEALTH_PATH]: {
        GET: route({ handler: () => json(200, readHealth(store), { headers: STANDBOARD_JSON }) }),
      },
      [WORKSPACE_READ_PATH]: {
        GET: route({
          handler: () => {
            const result = readWorkspace(store);
            return result.status === 200 ? json(200, result.body) : json(503, result.body);
          },
        }),
      },
      [TASKS_PATH]: {
        POST: route({
          body: createBody,
          handler: ({ body }) => writeReply(() => {
            const result = createTask(store, body);
            return result.status === 201 ? json(201, result.body) : json(400, result.body);
          }),
        }),
      },
      [TASK_PATH]: {
        PATCH: route({
          params: taskParams,
          body: patchBody,
          handler: ({ params, body }) => writeReply(() => {
            const result = patchTask(store, params.id, body);
            if (result.status === 200) return json(200, result.body);
            return result.status === 400 ? json(400, result.body) : json(404, result.body);
          }),
        }),
        DELETE: route({
          params: taskParams,
          handler: ({ params }) => writeReply(() => {
            const result = deleteTask(store, params.id);
            return result.status === 200 ? json(200, result.body) : json(404, result.body);
          }),
        }),
      },
      [STANDUPS_PATH]: {
        POST: route({
          body: standupBody,
          budget: REENCODED_JSON_RELAY_BUDGET,
          handler: ({ body }) => writeReply(() => {
            const result = saveStandup(store, body);
            if (result.status === 200) return json(200, result.body);
            return result.status === 400 ? json(400, result.body) : json(404, result.body);
          }),
        }),
      },
      [CARRY_OVER_PATH]: {
        POST: route({
          body: carryOverBody,
          handler: ({ body }) => writeReply(() => {
            const result = carryOverStandup(store, body);
            if (result.status === 200) return json(200, result.body);
            return result.status === 400 ? json(400, result.body) : json(404, result.body);
          }),
        }),
      },
      [MEMBERS_PATH]: {
        POST: route({
          body: memberBody,
          handler: ({ body }) => writeReply(() => {
            const result = createMember(store, body);
            return result.status === 201 ? json(201, result.body) : json(400, result.body);
          }),
        }),
      },
      [REMINDER_PATH]: {
        PUT: route({
          params: reminderParams,
          body: reminderBody,
          budget: REENCODED_JSON_RELAY_BUDGET,
          handler: ({ params, body }) => writeReply(() => {
            const prepared = prepareReminderUpdate(body);
            if (!prepared.ok) return json(400, { error: prepared.error });
            return json(200, saveReminder(store, params.divisionId, prepared.body, prepared.time));
          }),
        }),
      },
      [REMINDER_SEND_PATH]: {
        POST: route({
          params: reminderParams,
          body: reminderSendBody,
          budget: REENCODED_JSON_RELAY_BUDGET,
          handler: ({ params, body }) => writeReply(() => json(200, recordReminderSend(store, params.divisionId, body))),
        }),
      },
      [MEET_SPACE_PATH]: {
        POST: route({
          body: meetSpaceBody,
          budget: REENCODED_JSON_RELAY_BUDGET,
          handler: ({ body }) => writeReply(() => {
            const prepared = prepareMeetSpace(body);
            if (!prepared.ok) return json(400, { error: prepared.error });
            return json(201, saveMeetSpace(store, prepared.record));
          }),
        }),
      },
      [LIVE_SESSIONS_PATH]: {
        POST: route({
          body: liveSessionBody,
          budget: REENCODED_JSON_RELAY_BUDGET,
          handler: ({ body }) => writeReply(() => json(201, createLiveSession(store, body).body)),
        }),
      },
      [LIVE_MESSAGES_PATH]: {
        POST: route({
          body: liveMessageBody,
          budget: REENCODED_JSON_RELAY_BUDGET,
          handler: ({ body }) => writeReply(() => {
            const prepared = prepareLiveMessage(body);
            if (!prepared.ok) return json(400, { error: prepared.error });
            const result = postLiveMessage(store, body, prepared.text);
            return result.status === 201 ? json(201, result.body) : json(400, result.body);
          }),
        }),
      },
      [LIVE_DRAFTS_PATH]: {
        POST: route({
          body: liveDraftCreateBody,
          budget: REENCODED_JSON_RELAY_BUDGET,
          handler: ({ body }) => writeReply(() => {
            const prepared = prepareLiveDrafts(body);
            if (!prepared.ok) return json(400, { error: prepared.error });
            const result = createLiveDrafts(store, prepared);
            return result.status === 201 ? json(201, result.body) : json(400, result.body);
          }),
        }),
      },
      [LIVE_DRAFT_PATH]: {
        PATCH: route({
          params: liveDraftParams,
          body: liveDraftPatchBody,
          budget: REENCODED_JSON_RELAY_BUDGET,
          handler: ({ body, params }) => writeReply(() => {
            const result = patchLiveDraft(store, params.id, body);
            if (result.status === 200) return json(200, result.body);
            return result.status === 400 ? json(400, result.body) : json(404, result.body);
          }),
        }),
      },
      [LIVE_PUBLISH_PATH]: {
        POST: route({
          body: livePublishBody,
          budget: REENCODED_JSON_RELAY_BUDGET,
          handler: ({ body }) => writeReply(() => {
            const prepared = prepareLivePublish(body);
            if (!prepared.ok) return json(400, { error: prepared.error });
            const result = publishLiveDrafts(store, body, prepared.date);
            return result.status === 200 ? json(200, result.body) : json(400, result.body);
          }),
        }),
      },
      [AI_CHAT_PATH]: {
        POST: route({
          body: aiChatBody,
          budget: REENCODED_JSON_RELAY_BUDGET,
          handler: ({ body, request }) => aiReply(request, async () => {
            const result = await chatWithGemini(store, gemini, body);
            return result.status === 200 ? json(200, result.body, aiJsonInit) : json(result.status, result.body, aiJsonInit);
          }),
        }),
      },
      [AI_VELOCITY_PATH]: {
        POST: route({
          body: aiVelocityBody,
          budget: REENCODED_JSON_RELAY_BUDGET,
          handler: ({ body, request }) => aiReply(request, async () => {
            const result = await analyzeVelocity(store, gemini, body);
            return result.status === 200 ? json(200, result.body, aiJsonInit) : json(result.status, result.body, aiJsonInit);
          }),
        }),
      },
      [AI_EXTRACT_PATH]: {
        POST: route({
          body: aiExtractBody,
          budget: REENCODED_JSON_RELAY_BUDGET,
          handler: ({ body, request }) => aiReply(request, async () => {
            const result = await extractStandup(store, gemini, body);
            return result.status === 200 ? json(200, result.body, aiJsonInit) : json(result.status, result.body, aiJsonInit);
          }),
        }),
      },
      [AI_TRANSCRIBE_PATH]: {
        POST: route({
          body: aiTranscribeBody,
          budget: REENCODED_JSON_RELAY_BUDGET,
          handler: ({ body, request }) => aiReply(request, async () => {
            const result = await transcribeAudio(gemini, body);
            return result.status === 200 ? json(200, result.body, aiJsonInit) : json(result.status, result.body, aiJsonInit);
          }),
        }),
      },
    },
  });
}

export function startLugasSpike(
  store: WorkspaceStore,
  gemini = createGeminiService(),
  verifyWsAuth = createDefaultWsAuthVerifier(),
) {
  const live = createLugasLiveSockets(gemini, verifyWsAuth);
  const listener = createLugasSpikeApp(store, gemini, (request) => {
    listener.timeout(request, 0);
  }, live.routes).serve({
    hostname: '127.0.0.1', port: 0, maxRequestBodySize: REENCODED_JSON_RELAY_BUDGET,
  });
  const proxyAiWrite: AiWriteProxy = async (request, path, body) => {
    const destination = new URL(path, listener.url);
    destination.search = new URL(request.url).search;
    try {
      return await fetch(destination, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: request.signal,
        timeout: false,
        redirect: 'manual',
      });
    } catch {
      return Response.json({ error: 'AI service unavailable.' }, { ...aiJsonInit, status: 502 });
    }
  };
  const proxyLiveRoomWrite: LiveRoomWriteProxy = async (request, path, body) => {
    const destination = new URL(listener.url);
    destination.pathname = path;
    destination.search = new URL(request.url).search;
    try {
      return await fetch(destination, {
        method: request.method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: request.signal,
        redirect: 'manual',
      });
    } catch {
      return Response.json({ error: 'Live-room write service unavailable.' }, { status: 502 });
    }
  };
  const proxyReminderMeetWrite: ReminderMeetWriteProxy = async (request, path, body) => {
    const destination = new URL(listener.url);
    destination.pathname = path;
    destination.search = new URL(request.url).search;
    try {
      const wireJSON = JSON as JSON & { rawJSON: (text: string) => unknown };
      return await fetch(destination, {
        method: request.method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body, (_key, value: unknown) => Object.is(value, -0) ? wireJSON.rawJSON('-0') : value),
        signal: request.signal,
        redirect: 'manual',
      });
    } catch {
      return Response.json({ error: 'Reminder/Meet write service unavailable.' }, { status: 502 });
    }
  };
  const proxyStandupMemberWrite: StandupMemberWriteProxy = async (request, path, body) => {
    const destination = new URL(path, listener.url);
    destination.search = new URL(request.url).search;
    try {
      return await fetch(destination, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: request.signal,
        redirect: 'manual',
      });
    } catch {
      return Response.json({ error: 'Standup/member write service unavailable.' }, { status: 502 });
    }
  };
  return {
    wsOrigin: `ws://${listener.url.host}`,
    liveSessionTracker: live.tracker,
    async proxyHealthRead(request: Request) {
      const destination = new URL(HEALTH_PATH, listener.url);
      destination.search = new URL(request.url).search;
      try {
        return await fetch(destination, { signal: request.signal, redirect: 'manual' });
      } catch {
        return Response.json({ error: 'Health service unavailable.' }, { status: 502, headers: STANDBOARD_JSON });
      }
    },
    proxyWorkspaceRead: async (request: Request) => {
      const destination = new URL(WORKSPACE_READ_PATH, listener.url);
      destination.search = new URL(request.url).search;
      try {
        return await fetch(destination, { signal: request.signal, redirect: 'manual' });
      } catch {
        return Response.json({ error: 'Workspace read service unavailable.' }, { status: 502 });
      }
    },
    proxyTaskWrite: async (request: Request, body?: TaskPatchInput) => {
      const incoming = new URL(request.url);
      const destination = new URL(listener.url);
      destination.pathname = request.method === 'POST' ? TASKS_PATH : incoming.pathname;
      destination.search = incoming.search;
      try {
        return await fetch(destination, {
          method: request.method,
          headers: body ? { 'content-type': 'application/json' } : undefined,
          body: body ? JSON.stringify(body) : undefined,
          signal: request.signal,
          redirect: 'manual',
        });
      } catch {
        return Response.json({ error: 'Task write service unavailable.' }, { status: 502 });
      }
    },
    proxyStandupMemberWrite,
    proxyReminderMeetWrite,
    proxyLiveRoomWrite,
    proxyAiWrite,
    shutdown: () => listener.lugasLifecycle.shutdown(),
  };
}
