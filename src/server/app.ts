import { Elysia, NotFound, ParseError, ValidationError } from 'elysia';
import { websocket } from 'elysia/websocket';
import { extractErrorMessage } from '../utils/standupLogic';
import type {
  DivisionId,
  WorkspaceState,
} from '../types/standup';
import {
  createMemoryWorkspaceStore,
  WorkspaceRecoveryError,
  type WorkspaceStore,
} from './store';
import { createGeminiService, type GeminiService } from './geminiService';
import { readHealth } from './health';
import {
  createLiveSessions, liveUpgradeDenial, LIVE_INTERVIEW_PATH, LIVE_TRANSCRIBE_PATH,
  LiveInterviewBody, LiveInterviewQuery, LiveTranscribeBody, LiveTranscribeQuery, type LiveSessionTracker,
} from './liveSockets';
import { createDefaultWsAuthVerifier, type WsAuthVerifier } from './wsAuth';
import { readWorkspace, WORKSPACE_READ_PATH } from './workspaceRead';
import { analyzeVelocity, chatWithGemini, extractStandup, transcribeAudio } from './aiOperations';
import {
  AI_CHAT_PATH, AI_CHAT_ROUTE, AI_EXTRACT_PATH, AI_EXTRACT_ROUTE, AI_TRANSCRIBE_PATH, AI_TRANSCRIBE_ROUTE,
  AI_VELOCITY_PATH, AI_VELOCITY_ROUTE, AiChatSchema, AiExtractSchema, AiTranscribeSchema, AiVelocitySchema,
  type AiWriteProxy,
} from './aiSchemas';
import {
  createLiveDrafts, createLiveSession, patchLiveDraft, postLiveMessage,
  prepareLiveDrafts, prepareLiveMessage, prepareLivePublish, publishLiveDrafts,
} from './liveRoomOperations';
import {
  LIVE_DRAFT_ROUTE, LIVE_DRAFTS_PATH, LIVE_DRAFTS_ROUTE, LIVE_MESSAGES_PATH, LIVE_MESSAGES_ROUTE,
  LIVE_PUBLISH_PATH, LIVE_PUBLISH_ROUTE, LIVE_SESSIONS_PATH, LIVE_SESSIONS_ROUTE,
  LiveDraftCreateSchema, LiveDraftParamsSchema, LiveDraftPatchSchema, LiveMessageCreateSchema,
  LivePublishSchema, LiveSessionCreateSchema, type LiveRoomWriteProxy,
} from './liveRoomSchemas';
import { prepareMeetSpace, prepareReminderUpdate, recordReminderSend, saveMeetSpace, saveReminder } from './reminderMeetOperations';
import {
  MEET_SPACE_PATH, MEET_SPACE_ROUTE, MeetSpaceCreateSchema,
  REMINDER_PATH, REMINDER_ROUTE, REMINDER_SEND_PATH, REMINDER_SEND_ROUTE,
  ReminderParamsSchema, ReminderSendSchema, ReminderUpdateSchema, type ReminderMeetWriteProxy,
} from './reminderMeetSchemas';
import { carryOverStandup, createMember, prepareCarryOver, prepareMemberCreate, prepareStandupCreate, saveStandup } from './standupMemberOperations';
import {
  CARRY_OVER_PATH, CARRY_OVER_ROUTE, CarryOverSchema,
  MEMBERS_PATH, MEMBERS_ROUTE, MemberCreateSchema,
  STANDUPS_PATH, STANDUPS_ROUTE, StandupCreateSchema,
  type StandupMemberWriteProxy,
} from './standupMemberSchemas';
import { createTask, deleteTask, patchTask, prepareTaskCreate, prepareTaskPatch } from './taskOperations';
import { TaskCreateSchema, TaskParamsSchema, TaskPatchSchema, type TaskPatchInput } from './taskSchemas';

function formatElysiaValidationError(err: unknown): string {
  if (typeof err === 'object' && err !== null) {
    const verr = err as {
      customError?: unknown;
      all?: Array<{ path?: string; message?: string; summary?: string }>;
      message?: string;
    };
    if (typeof verr.customError === 'string' && verr.customError.trim()) {
      return verr.customError.trim();
    }
    const first = Array.isArray(verr.all) ? verr.all[0] : undefined;
    if (first) {
      const msg = first.summary || first.message;
      const field = first.path ? first.path.replace(/^\//, '') : '';
      if (msg && field) return `Invalid ${field}: ${msg}`;
      if (msg) return msg;
    }
    if (typeof verr.message === 'string' && verr.message.trim()) {
      const firstLine = verr.message.split('\n')[0]?.trim();
      if (firstLine && !firstLine.startsWith('{')) {
        return firstLine;
      }
    }
  }
  return 'Invalid request payload.';
}

const appSessionTrackers = new WeakMap<object, LiveSessionTracker>();

export function getLiveSessionTracker(app: object): LiveSessionTracker | undefined {
  return appSessionTrackers.get(app);
}

export interface StandBoardServerDeps {
  store: WorkspaceStore;
  gemini: GeminiService;
  verifyWsAuth: WsAuthVerifier;
  proxyWorkspaceRead?: (request: Request) => Promise<Response>;
  proxyTaskWrite?: (request: Request, body?: TaskPatchInput) => Promise<Response>;
  proxyStandupMemberWrite?: StandupMemberWriteProxy;
  proxyReminderMeetWrite?: ReminderMeetWriteProxy;
  proxyLiveRoomWrite?: LiveRoomWriteProxy;
  proxyAiWrite?: AiWriteProxy;
  proxyHealthRead?: (request: Request) => Promise<Response>;
}

export function createStandBoardApp(partialDeps?: Partial<StandBoardServerDeps>) {
  const store = partialDeps?.store ?? createMemoryWorkspaceStore();
  const gemini = partialDeps?.gemini ?? createGeminiService();
  const verifyWsAuth = partialDeps?.verifyWsAuth ?? createDefaultWsAuthVerifier();

  const liveSessions = createLiveSessions(gemini);

  const app = new Elysia()
    .onRequest(({ request }) => {
      if (partialDeps?.proxyWorkspaceRead && request.method === 'GET' &&
        new URL(request.url).pathname === WORKSPACE_READ_PATH) {
        return partialDeps.proxyWorkspaceRead(request);
      }
    })
    .use(
      websocket({
        idleTimeout: 120,
        maxPayloadLength: 2 * 1024 * 1024,
      })
    )
    .onError('global', ({ error, path, set }) => {
      if (error instanceof WorkspaceRecoveryError) {
        set.status = 503;
        return {
          error: error.message,
          recoveryMode: true,
        };
      }

      const rawCode =
        typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { code?: unknown }).code ?? '').toLowerCase()
          : '';

      if (
        error instanceof ValidationError ||
        rawCode === 'validation' ||
        (typeof error === 'object' &&
          error !== null &&
          (error as { '~verr'?: boolean })['~verr'] === true)
      ) {
        set.status = 400;
        return {
          error: formatElysiaValidationError(error),
        };
      }

      if (error instanceof ParseError || rawCode === 'parse') {
        set.status = 400;
        return {
          error: 'Malformed JSON request body.',
        };
      }

      if (error instanceof NotFound || rawCode === 'not-found' || rawCode === 'not_found') {
        set.status = 404;
        if (path.startsWith('/api')) {
          return { error: 'API route not found.' };
        }
        return { error: 'Not found.' };
      }

      console.error('Server error:', error);
      set.status = 500;
      return {
        error: extractErrorMessage(error, 'Internal server error.'),
      };
    })
    .group('/api', (api) =>
      api
        .get('/health', ({ request }) => partialDeps?.proxyHealthRead?.(request) ?? readHealth(store))

        .get('/workspace', ({ set }) => {
          const result = readWorkspace(store);
          if (result.status !== 200) set.status = result.status;
          return result.body;
        })

        .post(
          STANDUPS_ROUTE,
          { body: StandupCreateSchema },
          ({ request, body, set }) => {
            const input = prepareStandupCreate(body);
            if (partialDeps?.proxyStandupMemberWrite) return partialDeps.proxyStandupMemberWrite(request, STANDUPS_PATH, input);
            const result = saveStandup(store, input);
            set.status = result.status;
            return result.body;
          }
        )

        .post(
          CARRY_OVER_ROUTE,
          { body: CarryOverSchema },
          ({ request, body, set }) => {
            const input = prepareCarryOver(body);
            if (partialDeps?.proxyStandupMemberWrite) return partialDeps.proxyStandupMemberWrite(request, CARRY_OVER_PATH, input);
            const result = carryOverStandup(store, input);
            set.status = result.status;
            return result.body;
          }
        )

        .post(
          '/tasks',
          { body: TaskCreateSchema },
          ({ request, body, set }) => {
            const input = prepareTaskCreate(body);
            if (partialDeps?.proxyTaskWrite) return partialDeps.proxyTaskWrite(request, input);
            const result = createTask(store, input);
            set.status = result.status;
            return result.body;
          }
        )

        .patch(
          '/tasks/:id',
          { params: TaskParamsSchema, body: TaskPatchSchema },
          ({ request, params, body, set }) => {
            const input = prepareTaskPatch(body);
            if (partialDeps?.proxyTaskWrite) return partialDeps.proxyTaskWrite(request, input);
            const result = patchTask(store, params.id, input);
            set.status = result.status;
            return result.body;
          }
        )

        .delete(
          '/tasks/:id',
          { params: TaskParamsSchema },
          ({ request, params, set }) => {
            if (partialDeps?.proxyTaskWrite) return partialDeps.proxyTaskWrite(request);
            const result = deleteTask(store, params.id);
            set.status = result.status;
            return result.body;
          }
        )

        .post(
          MEMBERS_ROUTE,
          { body: MemberCreateSchema },
          ({ request, body, set }) => {
            const input = prepareMemberCreate(body);
            if (partialDeps?.proxyStandupMemberWrite) return partialDeps.proxyStandupMemberWrite(request, MEMBERS_PATH, input);
            const result = createMember(store, input);
            set.status = result.status;
            return result.body;
          }
        )

        .put(
          REMINDER_ROUTE,
          { params: ReminderParamsSchema, body: ReminderUpdateSchema },
          ({ request, params, body, set }) => {
            const prepared = prepareReminderUpdate(body);
            if (!prepared.ok) {
              set.status = 400;
              return { error: prepared.error };
            }
            if (partialDeps?.proxyReminderMeetWrite) {
              const path = REMINDER_PATH.replace(':divisionId', params.divisionId);
              return partialDeps.proxyReminderMeetWrite(request, path, prepared.body);
            }
            return saveReminder(store, params.divisionId, prepared.body, prepared.time);
          }
        )

        .post(
          REMINDER_SEND_ROUTE,
          { params: ReminderParamsSchema, body: ReminderSendSchema },
          ({ request, params, body: { recipientNames, message } }) => {
            const body = { recipientNames, message };
            if (partialDeps?.proxyReminderMeetWrite) {
              const path = REMINDER_SEND_PATH.replace(':divisionId', params.divisionId);
              return partialDeps.proxyReminderMeetWrite(request, path, body);
            }
            return recordReminderSend(store, params.divisionId, body);
          }
        )

        .post(
          MEET_SPACE_ROUTE,
          { body: MeetSpaceCreateSchema },
          ({ request, body, set }) => {
            const prepared = prepareMeetSpace(body);
            if (!prepared.ok) {
              set.status = 400;
              return { error: prepared.error };
            }
            if (partialDeps?.proxyReminderMeetWrite) {
              return partialDeps.proxyReminderMeetWrite(request, MEET_SPACE_PATH, prepared.body);
            }
            const result = saveMeetSpace(store, prepared.record);
            set.status = 201;
            return result;
          }
        )

        .post(
          LIVE_SESSIONS_ROUTE,
          { body: LiveSessionCreateSchema },
          ({ request, body, set }) => {
            if (partialDeps?.proxyLiveRoomWrite) return partialDeps.proxyLiveRoomWrite(request, LIVE_SESSIONS_PATH, body);
            const result = createLiveSession(store, body);
            set.status = result.status;
            return result.body;
          }
        )

        .post(
          LIVE_MESSAGES_ROUTE,
          { body: LiveMessageCreateSchema },
          ({ request, body, set }) => {
            const prepared = prepareLiveMessage(body);
            if (!prepared.ok) {
              set.status = 400;
              return { error: prepared.error };
            }
            if (partialDeps?.proxyLiveRoomWrite) return partialDeps.proxyLiveRoomWrite(request, LIVE_MESSAGES_PATH, body);
            const result = postLiveMessage(store, body, prepared.text);
            set.status = result.status;
            return result.body;
          }
        )

        .post(
          LIVE_DRAFTS_ROUTE,
          { body: LiveDraftCreateSchema },
          ({ request, body, set }) => {
            const prepared = prepareLiveDrafts(body);
            if (!prepared.ok) {
              set.status = 400;
              return { error: prepared.error };
            }
            if (partialDeps?.proxyLiveRoomWrite) return partialDeps.proxyLiveRoomWrite(request, LIVE_DRAFTS_PATH, body);
            const result = createLiveDrafts(store, prepared);
            set.status = result.status;
            return result.body;
          }
        )

        .patch(
          LIVE_DRAFT_ROUTE,
          { params: LiveDraftParamsSchema, body: LiveDraftPatchSchema },
          ({ request, params, body, set }) => {
            if (partialDeps?.proxyLiveRoomWrite) {
              return partialDeps.proxyLiveRoomWrite(request, `${LIVE_DRAFTS_PATH}/${encodeURIComponent(params.id)}`, body);
            }
            const result = patchLiveDraft(store, params.id, body);
            set.status = result.status;
            return result.body;
          }
        )

        .post(
          LIVE_PUBLISH_ROUTE,
          { body: LivePublishSchema },
          ({ request, body, set }) => {
            const prepared = prepareLivePublish(body);
            if (!prepared.ok) {
              set.status = 400;
              return { error: prepared.error };
            }
            if (partialDeps?.proxyLiveRoomWrite) return partialDeps.proxyLiveRoomWrite(request, LIVE_PUBLISH_PATH, body);
            const result = publishLiveDrafts(store, body, prepared.date);
            set.status = result.status;
            return result.body;
          }
        )

        .post(
          AI_CHAT_ROUTE,
          { body: AiChatSchema },
          async ({ request, body, set }) => {
            if (partialDeps?.proxyAiWrite) return partialDeps.proxyAiWrite(request, AI_CHAT_PATH, body);
            const result = await chatWithGemini(store, gemini, body);
            set.status = result.status;
            return result.body;
          }
        )
        .post(
          AI_VELOCITY_ROUTE,
          { body: AiVelocitySchema },
          async ({ request, body, set }) => {
            if (partialDeps?.proxyAiWrite) return partialDeps.proxyAiWrite(request, AI_VELOCITY_PATH, body);
            const result = await analyzeVelocity(store, gemini, body);
            set.status = result.status;
            return result.body;
          }
        )
        .post(
          AI_EXTRACT_ROUTE,
          { body: AiExtractSchema },
          async ({ request, body, set }) => {
            if (partialDeps?.proxyAiWrite) return partialDeps.proxyAiWrite(request, AI_EXTRACT_PATH, body);
            const result = await extractStandup(store, gemini, body);
            set.status = result.status;
            return result.body;
          }
        )
        .post(
          AI_TRANSCRIBE_ROUTE,
          { body: AiTranscribeSchema },
          async ({ request, body, set }) => {
            if (partialDeps?.proxyAiWrite) return partialDeps.proxyAiWrite(request, AI_TRANSCRIBE_PATH, body);
            const result = await transcribeAudio(gemini, body);
            set.status = result.status;
            return result.body;
          }
        )

        // Ensure unknown /api/* endpoints always return 404 JSON, never SPA HTML.
        .get('/*', ({ set }) => {
          set.status = 404;
          return { error: 'API route not found.' };
        })
        .post('/*', ({ set }) => {
          set.status = 404;
          return { error: 'API route not found.' };
        })
        .put('/*', ({ set }) => {
          set.status = 404;
          return { error: 'API route not found.' };
        })
        .patch('/*', ({ set }) => {
          set.status = 404;
          return { error: 'API route not found.' };
        })
        .delete('/*', ({ set }) => {
          set.status = 404;
          return { error: 'API route not found.' };
        })
        .all('/*', ({ set }) => {
          set.status = 404;
          return { error: 'API route not found.' };
        })
    )

    .ws(LIVE_INTERVIEW_PATH, {
      query: LiveInterviewQuery,
      body: LiveInterviewBody,
      async beforeHandle({ request, query, set }) {
        const denial = await liveUpgradeDenial(verifyWsAuth, 'interview', request, query.token);
        if (denial) {
          set.status = denial.status;
          return denial.body;
        }
      },
      open: (ws) => liveSessions.open('interview', ws.raw, ws, ws.query),
      message: (ws, body) => liveSessions.message('interview', ws.raw, body),
      close: (ws) => liveSessions.close(ws.raw),
    })
    .ws(LIVE_TRANSCRIBE_PATH, {
      query: LiveTranscribeQuery,
      body: LiveTranscribeBody,
      async beforeHandle({ request, query, set }) {
        const denial = await liveUpgradeDenial(verifyWsAuth, 'transcribe', request, query.token);
        if (denial) {
          set.status = denial.status;
          return denial.body;
        }
      },
      open: (ws) => liveSessions.open('transcribe', ws.raw, ws, ws.query),
      message: (ws, body) => liveSessions.message('transcribe', ws.raw, body),
      close: (ws) => liveSessions.close(ws.raw),
    });

  appSessionTrackers.set(app, liveSessions);

  return app;
}

export type App = ReturnType<typeof createStandBoardApp>;
