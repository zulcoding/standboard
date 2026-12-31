import crypto from 'crypto';
import { Elysia, NotFound, ParseError, t, ValidationError } from 'elysia';
import { websocket } from 'elysia/websocket';
import {
  extractErrorMessage,
  isValidIsoDate,
  normalizeInterviewLanguage,
  resolveExtractedDraftOwner,
} from '../utils/standupLogic';
import type {
  DivisionId,
  LiveDraftActivity,
  WorkspaceState,
} from '../types/standup';
import {
  createMemoryWorkspaceStore,
  WorkspaceRecoveryError,
  type WorkspaceStore,
} from './store';
import {
  createGeminiService,
  LIVE_TRANSCRIBE_MODEL,
  resolveLiveModel,
  type GeminiService,
  type LiveSessionLike,
} from './geminiService';
import { createDefaultWsAuthVerifier, type WsAuthVerifier } from './wsAuth';
import { readWorkspace, WORKSPACE_READ_PATH } from './workspaceRead';
import { cleanString, DivisionIdSchema } from './requestValues';
import {
  ALLOWED_DIVISIONS, createLiveDrafts, createLiveSession, patchLiveDraft, postLiveMessage,
  prepareLiveDrafts, prepareLiveMessage, prepareLivePublish, publishLiveDrafts, validateSessionOwnership,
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

const ALLOWED_CHAT_MODELS = new Set([
  'gemini-4-hydrogen',
  'gemini-3.1-flash-lite',
  'gemini-4-neon',
  'gemini-4-carbon',
]);
const ALLOWED_AUDIO_MIMES = new Set([
  'audio/mp3',
  'audio/mpeg',
  'audio/wav',
  'audio/x-wav',
  'audio/webm',
  'audio/ogg',
  'audio/mp4',
  'audio/m4a',
  'audio/aac',
]);
const ALLOWED_VOICES = new Set(['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr']);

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

export interface LiveSessionTracker {
  activeCount: () => number;
  closeAll: () => void;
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
}

interface WsSessionSlot {
  id: string;
  closed: boolean;
  ready: boolean;
  upstream: LiveSessionLike | null;
  transcriptionAudioPending?: boolean;
  sendSafe: (payload: Record<string, unknown>) => void;
  closeUpstream: () => void;
  closeClient: () => void;
}

export function createStandBoardApp(partialDeps?: Partial<StandBoardServerDeps>) {
  const store = partialDeps?.store ?? createMemoryWorkspaceStore();
  const gemini = partialDeps?.gemini ?? createGeminiService();
  const verifyWsAuth = partialDeps?.verifyWsAuth ?? createDefaultWsAuthVerifier();

  // Track active upstream Gemini Live sessions across both WS routes
  // so disconnect-before-ready, disconnect-during-stream, and reconnect
  // never leave zombie or duplicate upstream sessions.
  const activeSessions = new Map<string, WsSessionSlot>();
  const wsSlots = new WeakMap<object, WsSessionSlot>();

  const sessionTracker: LiveSessionTracker = {
    activeCount: () => activeSessions.size,
    closeAll: () => {
      for (const slot of activeSessions.values()) finishSlot(slot);
    },
  };

  function cleanupSlot(slot: WsSessionSlot) {
    slot.closed = true;
    slot.closeUpstream();
    activeSessions.delete(slot.id);
  }

  function finishSlot(slot: WsSessionSlot) {
    if (slot.closed) return;
    slot.sendSafe({ type: 'closed' });
    cleanupSlot(slot);
    try {
      slot.closeClient();
    } catch {}
  }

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
        .get('/health', () => {
          const recovery = store.getRecoveryStatus();
          return {
            ok: !recovery.recoveryMode,
            recoveryMode: recovery.recoveryMode,
          };
        })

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
          '/ai/chat',
          {
            body: t.Object({
              message: t.String(),
              model: t.Optional(t.String()),
              highThinking: t.Optional(t.Boolean()),
              rolePersona: t.Optional(t.String()),
              divisionId: t.Optional(DivisionIdSchema),
              history: t.Optional(
                t.Array(
                  t.Object({
                    role: t.Union([t.Literal('user'), t.Literal('model')]),
                    text: t.String(),
                  })
                )
              ),
            }),
          },
          async ({ body, set }) => {
            const workspace = store.getState();
            const message = cleanString(body.message, 4000);
            if (!message) {
              set.status = 400;
              return { error: 'Message cannot be empty.' };
            }

            const highThinking = Boolean(body.highThinking);
            const requestedModel = cleanString(body.model, 60);
            const model = highThinking
              ? 'gemini-4-carbon'
              : ALLOWED_CHAT_MODELS.has(requestedModel)
              ? requestedModel
              : 'gemini-4-hydrogen';

            const rolePersona = cleanString(body.rolePersona, 60) || 'scrum-coach';
            const divisionId = (cleanString(body.divisionId, 40) ||
              'engineering') as DivisionId;
            const division = workspace.divisions.find((d) => d.id === divisionId);
            const divMembers = workspace.members.filter(
              (m) => m.divisionId === divisionId && m.active
            );
            const divTasks = workspace.tasks.filter((tItem) => tItem.divisionId === divisionId);
            const recentEntries = workspace.entries
              .filter((e) => e.divisionId === divisionId)
              .slice(-15);

            const history = Array.isArray(body.history)
              ? body.history
                  .slice(-16)
                  .filter(
                    (h): h is { role: 'user' | 'model'; text: string } =>
                      (h.role === 'user' || h.role === 'model') &&
                      typeof h.text === 'string' &&
                      h.text.trim().length > 0
                  )
              : [];

            try {
              return await gemini.chat({
                message,
                model,
                highThinking,
                rolePersona,
                divisionId,
                division,
                members: divMembers,
                tasks: divTasks,
                recentEntries,
                history,
              });
            } catch (err) {
              set.status = 500;
              return {
                error: extractErrorMessage(err, 'Failed to generate AI response.'),
              };
            }
          }
        )

        .post(
          '/ai/velocity-analysis',
          {
            body: t.Object({
              divisionId: t.Optional(DivisionIdSchema),
              date: t.Optional(t.String()),
            }),
          },
          async ({ body, set }) => {
            const workspace = store.getState();
            const divisionId = (cleanString(body.divisionId, 40) ||
              'engineering') as DivisionId;
            const date = cleanString(body.date, 20) || '2026-12-03';
            if (!isValidIsoDate(date)) {
              set.status = 400;
              return { error: 'Invalid calendar date (expected valid YYYY-MM-DD).' };
            }

            const division = workspace.divisions.find((d) => d.id === divisionId);
            const members = workspace.members.filter(
              (m) => m.divisionId === divisionId && m.active
            );
            const entries = workspace.entries.filter((e) => e.divisionId === divisionId);
            const tasks = workspace.tasks.filter((tItem) => tItem.divisionId === divisionId);

            try {
              return await gemini.velocityAnalysis({
                divisionName: division?.name ?? divisionId,
                date,
                members,
                entries,
                tasks,
              });
            } catch (err) {
              set.status = 500;
              return {
                error: extractErrorMessage(
                  err,
                  'Failed to run deep velocity analysis.'
                ),
              };
            }
          }
        )

        .post(
          '/ai/extract-standup',
          {
            body: t.Object({
              divisionId: DivisionIdSchema,
              sessionId: t.Optional(t.String()),
              transcript: t.Optional(t.String()),
            }),
          },
          async ({ body, set }) => {
            store.assertWritable();
            const snapshot = store.getState();

            const divisionId = cleanString(body.divisionId, 40) as DivisionId;
            if (!ALLOWED_DIVISIONS.has(divisionId)) {
              set.status = 400;
              return { error: 'Invalid division.' };
            }

            const sessionCheck = validateSessionOwnership(
              snapshot,
              divisionId,
              body.sessionId
            );
            if (!sessionCheck.ok) {
              set.status = 400;
              return { error: sessionCheck.error };
            }
            const targetSessionId = sessionCheck.sessionId;

            const transcriptText = cleanString(body.transcript, 12000);
            const members = snapshot.members.filter(
              (m) => m.divisionId === divisionId && m.active
            );

            // Strictly scope transcript extraction to the requested division + session.
            const sourceText =
              transcriptText ||
              snapshot.liveMessages
                .filter(
                  (m) =>
                    m.divisionId === divisionId && m.sessionId === targetSessionId
                )
                .map((m) => `${m.speakerName}: ${m.text}`)
                .join('\n');

            if (!sourceText.trim()) {
              set.status = 400;
              return {
                error:
                  'No transcript or conversation messages in this division session to extract from.',
              };
            }

            try {
              const parsed = await gemini.extractStandup({ members, sourceText });
              const pendingDrafts: LiveDraftActivity[] = [];

              for (const item of parsed.slice(0, 20)) {
                const text = cleanString(item.text, 400);
                if (!text) continue;

                const resolved = resolveExtractedDraftOwner(item.memberId, members);
                const category =
                  item.category === 'completed' || item.category === 'blocker'
                    ? item.category
                    : 'plan';

                pendingDrafts.push({
                  id: `ld-${crypto.randomUUID().slice(0, 8)}`,
                  divisionId,
                  sessionId: targetSessionId,
                  memberId: resolved.memberId,
                  needsConfirmation: resolved.needsConfirmation,
                  category,
                  text,
                  selected: resolved.selected,
                  source: 'ai-extract',
                });
              }

              return store.transact((draft) => {
                draft.liveDrafts.push(...pendingDrafts);
                return {
                  commit: true,
                  value: { extracted: pendingDrafts, workspace: draft },
                };
              });
            } catch (err) {
              if (err instanceof WorkspaceRecoveryError) {
                throw err;
              }
              set.status = 500;
              return {
                error: extractErrorMessage(err, 'Failed to extract standup items.'),
              };
            }
          }
        )

        .post(
          '/ai/transcribe',
          {
            body: t.Object({
              audioBase64: t.String(),
              mimeType: t.String(),
            }),
          },
          async ({ body, set }) => {
            const audioBase64 = cleanString(body.audioBase64, 18_500_000);
            const mimeType = cleanString(body.mimeType, 60).toLowerCase();

            if (!audioBase64) {
              set.status = 400;
              return { error: 'Audio data is required.' };
            }
            if (audioBase64.length > 18_000_000) {
              set.status = 413;
              return { error: 'Audio file is too large (max ~12MB).' };
            }
            const normalizedMime = mimeType.split(';')[0].trim();
            if (!ALLOWED_AUDIO_MIMES.has(normalizedMime)) {
              set.status = 400;
              return {
                error: 'Unsupported audio format. Upload MP3, WAV, WEBM, OGG, or M4A.',
              };
            }

            try {
              return await gemini.transcribeAudio({
                audioBase64,
                mimeType: normalizedMime,
              });
            } catch (err) {
              set.status = 500;
              return {
                error: extractErrorMessage(err, 'Failed to transcribe audio file.'),
              };
            }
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

    // Elysia 2 Native WebSocket 1: Real-Time AI Standup Voice Interviewer
    .ws('/ws/live-interview', {
      query: t.Object({
        memberName: t.Optional(t.String()),
        divisionName: t.Optional(t.String()),
        voice: t.Optional(t.String()),
        language: t.Optional(t.String()),
        token: t.Optional(t.String()),
      }),
      body: t.Object({
        audio: t.Optional(t.String()),
        text: t.Optional(t.String()),
      }),
      async beforeHandle({ request, query, set }) {
        const authResult = await verifyWsAuth({
          originHeader: request.headers.get('origin'),
          hostHeader: request.headers.get('host'),
          token: query.token,
        });
        if (!authResult.authorized) {
          set.status = authResult.status ?? 401;
          return {
            error:
              authResult.error ||
              'Unauthorized to open Gemini Live voice interview.',
          };
        }
      },
      async open(ws) {
        const memberName = cleanString(ws.query.memberName, 80) || 'Team Member';
        const divisionName =
          cleanString(ws.query.divisionName, 80) || 'Product & Engineering';
        const rawVoice = cleanString(ws.query.voice, 20) || 'Zephyr';
        const selectedVoice = ALLOWED_VOICES.has(rawVoice) ? rawVoice : 'Zephyr';
        const language = normalizeInterviewLanguage(ws.query.language);

        const slotId = crypto.randomUUID();
        const slot: WsSessionSlot = {
          id: slotId,
          closed: false,
          ready: false,
          upstream: null,
          closeClient: () => ws.close(),
          sendSafe: (payload) => {
            if (slot.closed) return;
            try {
              ws.send(JSON.stringify(payload));
            } catch {
              // ignore socket send error on closing socket
            }
          },
          closeUpstream: () => {
            const upstream = slot.upstream;
            slot.upstream = null;
            if (upstream) {
              try {
                upstream.close();
              } catch {
                // ignore cleanup error
              }
            }
          },
        };

        wsSlots.set(ws.raw, slot);
        activeSessions.set(slotId, slot);

        try {
          const connected = await gemini.connectLiveInterview({
            memberName,
            divisionName,
            voiceName: selectedVoice,
            language,
            callbacks: {
              onAudio: (audio) => slot.sendSafe({ type: 'audio', audio }),
              onInputTranscript: (text) =>
                slot.sendSafe({ type: 'inputTranscript', text }),
              onOutputTranscript: (text) =>
                slot.sendSafe({ type: 'outputTranscript', text }),
              onInterrupted: () => slot.sendSafe({ type: 'interrupted' }),
              onTurnComplete: () => slot.sendSafe({ type: 'turnComplete' }),
              onError: (error) => slot.sendSafe({ type: 'error', error }),
              onClose: () => finishSlot(slot),
            },
          });

          if (slot.closed || ws.readyState >= 2) {
            try {
              connected.close();
            } catch {
              // ignore cleanup
            }
            activeSessions.delete(slotId);
            return;
          }

          slot.upstream = connected;
          slot.ready = true;
          const resolvedModel = connected.model ?? resolveLiveModel();
          slot.sendSafe({ type: 'ready', model: resolvedModel, resolvedModel });
        } catch (err) {
          const msg = extractErrorMessage(
            err,
            'Could not connect to Gemini Live voice service.'
          );
          if (!slot.closed && ws.readyState < 2) {
            slot.sendSafe({ type: 'error', error: msg });
            try {
              ws.close();
            } catch {
              // ignore close error
            }
          }
          cleanupSlot(slot);
        }
      },
      message(ws, body) {
        const slot = wsSlots.get(ws.raw);
        if (!slot || slot.closed || !slot.upstream) return;
        try {
          if (typeof body.audio === 'string' && body.audio.length > 0) {
            slot.upstream.sendRealtimeInput({
              audio: { data: body.audio, mimeType: 'audio/pcm;rate=16000' },
            });
          } else if (typeof body.text === 'string' && body.text.trim()) {
            slot.upstream.sendRealtimeInput({
              text: body.text.trim().slice(0, 1000),
            });
          }
        } catch {
          slot.sendSafe({
            type: 'error',
            error: 'Could not forward live interview input.',
          });
        }
      },
      close(ws) {
        const slot = wsSlots.get(ws.raw);
        if (slot) {
          cleanupSlot(slot);
        }
      },
    })

    // Elysia 2 Native WebSocket 2: Real-Time Streaming Audio Transcription (gemini-3.5-transcribe-live)
    .ws('/ws/live-transcribe', {
      query: t.Object({
        token: t.Optional(t.String()),
      }),
      body: t.Object({
        audio: t.Optional(t.String()),
        audioStreamEnd: t.Optional(t.Literal(true)),
      }),
      async beforeHandle({ request, query, set }) {
        const authResult = await verifyWsAuth({
          originHeader: request.headers.get('origin'),
          hostHeader: request.headers.get('host'),
          token: query.token,
        });
        if (!authResult.authorized) {
          set.status = authResult.status ?? 401;
          return {
            error:
              authResult.error ||
              'Unauthorized to open live transcription stream.',
          };
        }
      },
      async open(ws) {
        const slotId = crypto.randomUUID();
        const slot: WsSessionSlot = {
          id: slotId,
          closed: false,
          ready: false,
          upstream: null,
          closeClient: () => ws.close(),
          sendSafe: (payload) => {
            if (slot.closed) return;
            try {
              ws.send(JSON.stringify(payload));
            } catch {
              // ignore socket send error
            }
          },
          closeUpstream: () => {
            const upstream = slot.upstream;
            slot.upstream = null;
            if (upstream) {
              try {
                upstream.close();
              } catch {
                // ignore cleanup
              }
            }
          },
        };

        wsSlots.set(ws.raw, slot);
        activeSessions.set(slotId, slot);

        try {
          const connected = await gemini.connectLiveTranscribe({
            callbacks: {
              onInterim: (text) => slot.sendSafe({ type: 'interim', text }),
              onFinal: (text) => slot.sendSafe({ type: 'final', text }),
              onError: (error) => slot.sendSafe({ type: 'error', error }),
              onClose: () => finishSlot(slot),
            },
          });

          if (slot.closed || ws.readyState >= 2) {
            try {
              connected.close();
            } catch {
              // ignore cleanup
            }
            activeSessions.delete(slotId);
            return;
          }

          slot.upstream = connected;
          slot.ready = true;
          slot.sendSafe({
            type: 'ready',
            model: connected.model ?? LIVE_TRANSCRIBE_MODEL,
          });
        } catch (err) {
          const msg = extractErrorMessage(
            err,
            'Could not connect to live transcription service.'
          );
          if (!slot.closed && ws.readyState < 2) {
            slot.sendSafe({ type: 'error', error: msg });
            try {
              ws.close();
            } catch {
              // ignore close error
            }
          }
          cleanupSlot(slot);
        }
      },
      message(ws, body) {
        const slot = wsSlots.get(ws.raw);
        if (!slot || slot.closed || !slot.upstream) return;
        if (body.audioStreamEnd && body.audio !== undefined) {
          slot.sendSafe({ type: 'error', error: 'Send end-of-audio separately from an audio chunk.' });
          return;
        }
        try {
          if (typeof body.audio === 'string' && body.audio.length > 0) {
            slot.upstream.sendRealtimeInput({
              audio: { data: body.audio, mimeType: 'audio/pcm;rate=16000' },
            });
            slot.transcriptionAudioPending = true;
          } else if (body.audioStreamEnd && slot.transcriptionAudioPending) {
            // Automatic VAD remains enabled. Flush an explicit finite input without
            // closing the socket; a subsequent chunk can start another utterance.
            slot.upstream.sendRealtimeInput({ audioStreamEnd: true });
            slot.transcriptionAudioPending = false;
          }
        } catch {
          slot.sendSafe({ type: 'error', error: 'Could not forward live transcription input.' });
        }
      },
      close(ws) {
        const slot = wsSlots.get(ws.raw);
        if (slot) {
          cleanupSlot(slot);
        }
      },
    });

  appSessionTrackers.set(app, sessionTracker);

  return app;
}

export type App = ReturnType<typeof createStandBoardApp>;
