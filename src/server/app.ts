import crypto from 'crypto';
import { Elysia, NotFound, ParseError, t, ValidationError } from 'elysia';
import { websocket } from 'elysia/websocket';
import {
  extractErrorMessage,
  getDefaultLiveSessionId,
  isValidIsoDate,
  isValidMeetUrl,
  LIVE_ROOM_MESSAGE_MAX_LENGTH,
  normalizeInterviewLanguage,
  resolveExtractedDraftOwner,
  selectPublishableLiveDrafts,
  validateStandupInput,
  validateTaskInput,
} from '../utils/standupLogic';
import type {
  DivisionId,
  LiveDraftActivity,
  LiveSessionMessage,
  LiveSessionRecord,
  MeetSpaceRecord,
  ReminderConfig,
  ReminderLog,
  StandupEntry,
  TaskItem,
  TaskPriority,
  TaskStatus,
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

const ALLOWED_DIVISIONS = new Set<DivisionId>(['engineering', 'm2mpd', 'design']);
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
const ALLOWED_TASK_STATUSES = new Set<TaskStatus>(['todo', 'in_progress', 'blocked', 'done']);
const ALLOWED_TASK_PRIORITIES = new Set<TaskPriority>(['low', 'medium', 'high']);
const ALLOWED_VOICES = new Set(['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr']);

const DivisionIdSchema = t.Union([
  t.Literal('engineering'),
  t.Literal('m2mpd'),
  t.Literal('design'),
]);

const TaskStatusSchema = t.Union([
  t.Literal('todo'),
  t.Literal('in_progress'),
  t.Literal('blocked'),
  t.Literal('done'),
]);

const TaskPrioritySchema = t.Union([
  t.Literal('low'),
  t.Literal('medium'),
  t.Literal('high'),
]);

function cleanString(value: unknown, maxLen = 500): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function formatCurrentTimeShort(): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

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

function validateSessionOwnership(
  workspace: WorkspaceState,
  divisionId: DivisionId,
  rawSessionId: unknown
): { ok: true; sessionId: string } | { ok: false; error: string } {
  if (rawSessionId !== undefined && typeof rawSessionId === 'string' && !rawSessionId.trim()) {
    return { ok: false, error: 'Session ID cannot be empty.' };
  }
  const sessionId =
    typeof rawSessionId === 'string' && rawSessionId.trim()
      ? cleanString(rawSessionId, 80)
      : getDefaultLiveSessionId(divisionId);

  const registered = workspace.liveSessions?.find((s) => s.id === sessionId);
  if (registered && registered.divisionId !== divisionId) {
    return {
      ok: false,
      error: 'Live session belongs to a different division.',
    };
  }
  if (!registered && sessionId !== getDefaultLiveSessionId(divisionId)) {
    return { ok: false, error: 'Live session is not available in this division.' };
  }
  return { ok: true, sessionId };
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
          '/standups',
          {
            body: t.Object({
              memberId: t.String(),
              divisionId: DivisionIdSchema,
              date: t.String(),
              plans: t.Array(t.Union([t.String(), t.Object({ text: t.Optional(t.String()) })])),
              completed: t.Array(
                t.Union([t.String(), t.Object({ text: t.Optional(t.String()) })])
              ),
              blockers: t.Array(
                t.Union([t.String(), t.Object({ text: t.Optional(t.String()) })])
              ),
              mood: t.Optional(t.String()),
              source: t.Optional(t.String()),
            }),
          },
          ({ body, set }) => {
            const memberId = cleanString(body.memberId, 80);
            const divisionId = cleanString(body.divisionId, 40) as DivisionId;
            const date = cleanString(body.date, 20);
            const mood = cleanString(body.mood, 20) || 'focused';
            const source = cleanString(body.source, 20) || 'manual';

            if (!ALLOWED_DIVISIONS.has(divisionId)) {
              set.status = 400;
              return { error: 'Invalid division.' };
            }
            if (!isValidIsoDate(date)) {
              set.status = 400;
              return { error: 'Invalid calendar date (expected valid YYYY-MM-DD).' };
            }

            const toCleanLines = (arr: Array<string | { text?: string }> | undefined) =>
              Array.isArray(arr)
                ? arr
                    .map((p) =>
                      cleanString(typeof p === 'string' ? p : p?.text, 400)
                    )
                    .filter(Boolean)
                : [];

            const plansRaw = toCleanLines(body.plans);
            const completedRaw = toCleanLines(body.completed);
            const blockersRaw = toCleanLines(body.blockers);

            const check = validateStandupInput({
              plans: plansRaw,
              completed: completedRaw,
              blockers: blockersRaw,
            });
            if (!check.valid) {
              set.status = 400;
              return { error: check.error || 'Invalid standup payload.' };
            }

            return store.transact((draft) => {
              const member = draft.members.find((m) => m.id === memberId);
              if (!member) {
                set.status = 404;
                return { commit: false, value: { error: 'Team member not found.' } };
              }
              if (!member.active || member.divisionId !== divisionId) {
                set.status = 400;
                return {
                  commit: false,
                  value: { error: 'Team member does not belong to this active division.' },
                };
              }

              const existingIndex = draft.entries.findIndex(
                (e) =>
                  e.memberId === memberId &&
                  e.divisionId === divisionId &&
                  e.date === date
              );

              const allowedMoods = new Set(['focused', 'energized', 'blocked', 'steady']);
              const allowedSources = new Set([
                'manual',
                'ai-interview',
                'transcript',
                'import',
              ]);

              const entry: StandupEntry = {
                id:
                  existingIndex >= 0
                    ? draft.entries[existingIndex].id
                    : `e-${crypto.randomUUID().slice(0, 8)}`,
                memberId,
                divisionId,
                date,
                plans: plansRaw.map((text, idx) => ({
                  id: `pl-${Date.now()}-${idx}`,
                  text,
                })),
                completed: completedRaw.map((text, idx) => ({
                  id: `cp-${Date.now()}-${idx}`,
                  text,
                })),
                blockers: blockersRaw.map((text, idx) => ({
                  id: `bl-${Date.now()}-${idx}`,
                  text,
                })),
                mood: (allowedMoods.has(mood) ? mood : 'focused') as StandupEntry['mood'],
                updatedAt: `${formatCurrentTimeShort()} Local`,
                source: (allowedSources.has(source)
                  ? source
                  : 'manual') as StandupEntry['source'],
              };

              if (existingIndex >= 0) {
                draft.entries[existingIndex] = entry;
              } else {
                draft.entries.push(entry);
              }

              return { commit: true, value: { entry, workspace: draft } };
            });
          }
        )

        .post(
          '/standups/carry-over',
          {
            body: t.Object({
              taskId: t.String(),
              date: t.String(),
            }),
          },
          ({ body, set }) => {
            const taskId = cleanString(body.taskId, 80);
            const date = cleanString(body.date, 20);
            if (!isValidIsoDate(date)) {
              set.status = 400;
              return { error: 'Invalid calendar date (expected valid YYYY-MM-DD).' };
            }

            return store.transact((draft) => {
              const task = draft.tasks.find((tItem) => tItem.id === taskId);
              if (!task) {
                set.status = 404;
                return { commit: false, value: { error: 'Task not found.' } };
              }

              const existing = draft.entries.find(
                (e) =>
                  e.memberId === task.assigneeId &&
                  e.divisionId === task.divisionId &&
                  e.date === date
              );

              if (existing) {
                const alreadyLinked = existing.plans.some(
                  (p) =>
                    p.linkedTaskId === task.id ||
                    p.text.toLowerCase() === task.title.toLowerCase()
                );
                if (!alreadyLinked) {
                  existing.plans.push({
                    id: `co-${Date.now()}`,
                    text: task.title,
                    linkedTaskId: task.id,
                    source: 'carryover',
                  });
                  existing.updatedAt = `${formatCurrentTimeShort()} Local`;
                }
              } else {
                draft.entries.push({
                  id: `e-${crypto.randomUUID().slice(0, 8)}`,
                  memberId: task.assigneeId,
                  divisionId: task.divisionId,
                  date,
                  plans: [
                    {
                      id: `co-${Date.now()}`,
                      text: task.title,
                      linkedTaskId: task.id,
                      source: 'carryover',
                    },
                  ],
                  completed: [],
                  blockers: [],
                  mood: 'focused',
                  updatedAt: `${formatCurrentTimeShort()} Local`,
                  source: 'manual',
                });
              }

              return { commit: true, value: { workspace: draft } };
            });
          }
        )

        .post(
          '/tasks',
          {
            body: t.Object({
              title: t.String(),
              project: t.String(),
              divisionId: DivisionIdSchema,
              assigneeId: t.String(),
              status: t.Optional(TaskStatusSchema),
              priority: t.Optional(TaskPrioritySchema),
              dueDate: t.String(),
              notes: t.Optional(t.String()),
              googleTaskId: t.Optional(t.String()),
              googleTaskListId: t.Optional(t.String()),
            }),
          },
          ({ body, set }) => {
            const title = cleanString(body.title, 180);
            const project = cleanString(body.project, 80);
            const divisionId = cleanString(body.divisionId, 40) as DivisionId;
            const assigneeId = cleanString(body.assigneeId, 80);
            const status = (cleanString(body.status, 20) || 'todo') as TaskStatus;
            const priority = (cleanString(body.priority, 20) || 'medium') as TaskPriority;
            const dueDate = cleanString(body.dueDate, 20);
            const notes = cleanString(body.notes, 1000);
            const googleTaskId = cleanString(body.googleTaskId, 160) || undefined;
            const googleTaskListId = cleanString(body.googleTaskListId, 160) || undefined;

            if (!ALLOWED_DIVISIONS.has(divisionId)) {
              set.status = 400;
              return { error: 'Invalid division.' };
            }
            if (
              !ALLOWED_TASK_STATUSES.has(status) ||
              !ALLOWED_TASK_PRIORITIES.has(priority)
            ) {
              set.status = 400;
              return { error: 'Invalid task status or priority.' };
            }

            const validation = validateTaskInput({ title, project, dueDate, assigneeId });
            if (!validation.valid) {
              set.status = 400;
              return { error: validation.error || 'Invalid task payload.' };
            }

            return store.transact((draft) => {
              const assignee = draft.members.find(
                (m) => m.id === assigneeId && m.divisionId === divisionId && m.active
              );
              if (!assignee) {
                set.status = 400;
                return {
                  commit: false,
                  value: { error: 'Assignee must be an active member of this division.' },
                };
              }

              const nowIso = new Date().toISOString();
              const task: TaskItem = {
                id: `t-${crypto.randomUUID().slice(0, 8)}`,
                title,
                project,
                divisionId,
                assigneeId,
                status,
                priority,
                dueDate,
                notes,
                googleTaskId,
                googleTaskListId,
                createdAt: nowIso,
                updatedAt: nowIso,
              };

              draft.tasks.unshift(task);
              set.status = 201;
              return { commit: true, value: { task, workspace: draft } };
            });
          }
        )

        .patch(
          '/tasks/:id',
          {
            params: t.Object({ id: t.String() }),
            body: t.Object({
              title: t.Optional(t.String()),
              project: t.Optional(t.String()),
              assigneeId: t.Optional(t.String()),
              status: t.Optional(TaskStatusSchema),
              priority: t.Optional(TaskPrioritySchema),
              dueDate: t.Optional(t.String()),
              notes: t.Optional(t.String()),
              googleTaskId: t.Optional(t.String()),
              googleTaskListId: t.Optional(t.String()),
            }),
          },
          ({ params, body, set }) => {
            const id = cleanString(params.id, 80);

            return store.transact((draft) => {
              const task = draft.tasks.find((tItem) => tItem.id === id);
              if (!task) {
                set.status = 404;
                return { commit: false, value: { error: 'Task not found.' } };
              }

              // Stage edits so a validation failure cannot mutate the stored task.
              const updatedTask = { ...task };
              if (body.dueDate !== undefined) {
                const nextDue = cleanString(body.dueDate, 20);
                if (!isValidIsoDate(nextDue)) {
                  set.status = 400;
                  return {
                    commit: false,
                    value: { error: 'Due date must be a valid YYYY-MM-DD calendar date.' },
                  };
                }
                updatedTask.dueDate = nextDue;
              }
              if (body.title !== undefined) {
                const nextTitle = cleanString(body.title, 180);
                if (!nextTitle) {
                  set.status = 400;
                  return {
                    commit: false,
                    value: { error: 'Task title cannot be empty.' },
                  };
                }
                updatedTask.title = nextTitle;
              }
              if (body.project !== undefined) {
                const nextProject = cleanString(body.project, 80);
                if (nextProject) updatedTask.project = nextProject;
              }
              if (body.assigneeId !== undefined) {
                const nextAssignee = cleanString(body.assigneeId, 80);
                if (
                  !draft.members.some(
                    (m) =>
                      m.id === nextAssignee &&
                      m.divisionId === task.divisionId &&
                      m.active
                  )
                ) {
                  set.status = 400;
                  return {
                    commit: false,
                    value: { error: 'Assignee must be an active member of this division.' },
                  };
                }
                updatedTask.assigneeId = nextAssignee;
              }
              if (body.status !== undefined) {
                const nextStatus = cleanString(body.status, 20) as TaskStatus;
                if (!ALLOWED_TASK_STATUSES.has(nextStatus)) {
                  set.status = 400;
                  return { commit: false, value: { error: 'Invalid status.' } };
                }
                updatedTask.status = nextStatus;
              }
              if (body.priority !== undefined) {
                const nextPriority = cleanString(body.priority, 20) as TaskPriority;
                if (!ALLOWED_TASK_PRIORITIES.has(nextPriority)) {
                  set.status = 400;
                  return { commit: false, value: { error: 'Invalid priority.' } };
                }
                updatedTask.priority = nextPriority;
              }
              if (body.notes !== undefined) {
                updatedTask.notes = cleanString(body.notes, 1000);
              }
              if (body.googleTaskId !== undefined) {
                updatedTask.googleTaskId = cleanString(body.googleTaskId, 160) || undefined;
              }
              if (body.googleTaskListId !== undefined) {
                updatedTask.googleTaskListId = cleanString(body.googleTaskListId, 160) || undefined;
              }

              updatedTask.updatedAt = new Date().toISOString();
              Object.assign(task, updatedTask);
              return { commit: true, value: { task, workspace: draft } };
            });
          }
        )

        .delete(
          '/tasks/:id',
          {
            params: t.Object({ id: t.String() }),
          },
          ({ params, set }) => {
            const id = cleanString(params.id, 80);

            return store.transact((draft) => {
              const before = draft.tasks.length;
              draft.tasks = draft.tasks.filter((tItem) => tItem.id !== id);
              if (draft.tasks.length === before) {
                set.status = 404;
                return { commit: false, value: { error: 'Task not found.' } };
              }
              return { commit: true, value: { workspace: draft } };
            });
          }
        )

        .post(
          '/members',
          {
            body: t.Object({
              name: t.String(),
              role: t.String(),
              email: t.Optional(t.String()),
              timezone: t.Optional(t.String()),
              divisionId: DivisionIdSchema,
            }),
          },
          ({ body, set }) => {
            const name = cleanString(body.name, 80);
            const role = cleanString(body.role, 80);
            const email = cleanString(body.email, 120);
            const timezone = cleanString(body.timezone, 60) || 'UTC';
            const divisionId = cleanString(body.divisionId, 40) as DivisionId;

            if (!name || !role || !ALLOWED_DIVISIONS.has(divisionId)) {
              set.status = 400;
              return { error: 'Name, role, and valid division are required.' };
            }

            return store.transact((draft) => {
              const parts = name.split(/\s+/).filter(Boolean);
              const initials = (
                parts.length >= 2
                  ? `${parts[0][0]}${parts[parts.length - 1][0]}`
                  : name.slice(0, 2)
              ).toUpperCase();

              const palettes = [
                { bg: '#D1FAE5', text: '#065F46' },
                { bg: '#DBEAFE', text: '#1E40AF' },
                { bg: '#EDE9FE', text: '#5B21B6' },
                { bg: '#FEF3C7', text: '#92400E' },
                { bg: '#FCE7F3', text: '#9D174D' },
              ];
              const palette = palettes[draft.members.length % palettes.length];

              const member = {
                id: `m-${crypto.randomUUID().slice(0, 8)}`,
                name,
                initials,
                role,
                divisionId,
                avatarBg: palette.bg,
                avatarText: palette.text,
                email:
                  email ||
                  `${name.toLowerCase().replace(/[^a-z0-9]/g, '.')}@standboard.team`,
                timezone,
                active: true,
              };

              draft.members.push(member);
              set.status = 201;
              return { commit: true, value: { member, workspace: draft } };
            });
          }
        )

        .put(
          '/reminders/:divisionId',
          {
            params: t.Object({ divisionId: DivisionIdSchema }),
            body: t.Object({
              enabled: t.Optional(t.Boolean()),
              time: t.Optional(t.String()),
              timezone: t.Optional(t.String()),
              days: t.Optional(t.Array(t.Number())),
              channel: t.Optional(t.String()),
              customPrompt: t.Optional(t.String()),
            }),
          },
          ({ params, body, set }) => {
            const divisionId = cleanString(params.divisionId, 40) as DivisionId;
            if (!ALLOWED_DIVISIONS.has(divisionId)) {
              set.status = 400;
              return { error: 'Invalid division.' };
            }

            const time = cleanString(body.time, 10);
            if (time && !/^\d{2}:\d{2}$/.test(time)) {
              set.status = 400;
              return { error: 'Reminder time must be HH:mm format.' };
            }

            return store.transact((draft) => {
              const existing = draft.reminders.find(
                (r) => r.divisionId === divisionId
              );
              const allowedChannels = new Set([
                'in-app',
                'email-digest',
                'slack-webhook',
              ]);
              const nextChannel =
                body.channel && allowedChannels.has(body.channel)
                  ? (body.channel as ReminderConfig['channel'])
                  : existing?.channel ?? 'in-app';

              const nextDays = Array.isArray(body.days)
                ? body.days.filter((d) => typeof d === 'number' && d >= 0 && d <= 6)
                : existing?.days ?? [1, 2, 3, 4, 5];

              if (existing) {
                if (typeof body.enabled === 'boolean') existing.enabled = body.enabled;
                if (time) existing.time = time;
                if (body.timezone) existing.timezone = cleanString(body.timezone, 60);
                existing.days = nextDays;
                existing.channel = nextChannel;
                if (body.customPrompt !== undefined) {
                  existing.customPrompt = cleanString(body.customPrompt, 300);
                }
              } else {
                draft.reminders.push({
                  id: `rem-${divisionId}`,
                  divisionId,
                  enabled: Boolean(body.enabled ?? true),
                  time: time || '09:00',
                  timezone: cleanString(body.timezone, 60) || 'UTC',
                  days: nextDays,
                  channel: nextChannel,
                  customPrompt:
                    cleanString(body.customPrompt, 300) ||
                    'Share your daily standup update.',
                });
              }

              return { commit: true, value: { workspace: draft } };
            });
          }
        )

        .post(
          '/reminders/:divisionId/send',
          {
            params: t.Object({ divisionId: DivisionIdSchema }),
            body: t.Object({
              recipientNames: t.Optional(t.Array(t.String())),
              message: t.Optional(t.String()),
            }),
          },
          ({ params, body, set }) => {
            const divisionId = cleanString(params.divisionId, 40) as DivisionId;
            if (!ALLOWED_DIVISIONS.has(divisionId)) {
              set.status = 400;
              return { error: 'Invalid division.' };
            }

            const recipients = Array.isArray(body.recipientNames)
              ? body.recipientNames.map((n) => cleanString(n, 80)).filter(Boolean)
              : [];
            const message =
              cleanString(body.message, 300) ||
              'Friendly reminder to submit your daily standup check-in.';

            return store.transact((draft) => {
              const config = draft.reminders.find(
                (r) => r.divisionId === divisionId
              );
              const nowIso = new Date().toISOString();
              if (config) {
                config.lastTriggeredAt = nowIso;
              }

              const targetSummary =
                recipients.length > 0 ? recipients : ['Pending Team Members'];

              const log: ReminderLog = {
                id: `rlog-${crypto.randomUUID().slice(0, 8)}`,
                timestamp: nowIso,
                divisionId,
                recipientNames: targetSummary,
                channel: config?.channel ?? 'in-app',
                message,
              };

              draft.reminderLogs.unshift(log);
              draft.reminderLogs = draft.reminderLogs.slice(0, 30);
              return {
                commit: true,
                value: {
                  logged: true,
                  notice: `Reminder recorded in audit log for ${targetSummary.length} member(s) (channel: ${log.channel}; external delivery not dispatched).`,
                  log,
                  workspace: draft,
                },
              };
            });
          }
        )

        .post(
          '/meet-spaces',
          {
            body: t.Object({
              name: t.Optional(t.String()),
              meetingUri: t.String(),
              meetingCode: t.Optional(t.String()),
              divisionId: DivisionIdSchema,
              title: t.Optional(t.String()),
            }),
          },
          ({ body, set }) => {
            const meetingUri = cleanString(body.meetingUri, 300);
            const meetingCode = cleanString(body.meetingCode, 60);
            const name = cleanString(body.name, 120);
            const title = cleanString(body.title, 120) || 'Daily Standup Video Meet';
            const divisionId = cleanString(body.divisionId, 40) as DivisionId;

            if (!isValidMeetUrl(meetingUri)) {
              set.status = 400;
              return { error: 'Invalid Google Meet URL.' };
            }
            if (!ALLOWED_DIVISIONS.has(divisionId)) {
              set.status = 400;
              return { error: 'Invalid division.' };
            }

            return store.transact((draft) => {
              const record: MeetSpaceRecord = {
                id: `meet-${crypto.randomUUID().slice(0, 8)}`,
                name: name || meetingCode,
                meetingUri,
                meetingCode: meetingCode || meetingUri.split('/').pop() || 'standup',
                createdAt: new Date().toISOString(),
                divisionId,
                title,
              };

              draft.meetSpaces.unshift(record);
              draft.meetSpaces = draft.meetSpaces.slice(0, 20);
              set.status = 201;
              return { commit: true, value: { record, workspace: draft } };
            });
          }
        )

        .post(
          '/live/sessions',
          {
            body: t.Object({
              divisionId: DivisionIdSchema,
              title: t.Optional(t.String()),
            }),
          },
          ({ body, set }) => {
            const divisionId = cleanString(body.divisionId, 40) as DivisionId;
            if (!ALLOWED_DIVISIONS.has(divisionId)) {
              set.status = 400;
              return { error: 'Invalid division.' };
            }

            const title = cleanString(body.title, 80) || 'Concurrent Standup Session';

            return store.transact((draft) => {
              const sessions = (draft.liveSessions ??= []);
              if (!sessions.some((s) => s.id === getDefaultLiveSessionId(divisionId))) {
                const divName =
                  draft.divisions.find((d) => d.id === divisionId)?.name ?? divisionId;
                sessions.push({
                  id: getDefaultLiveSessionId(divisionId),
                  divisionId,
                  title: `${divName} Main Session`,
                  createdAt: new Date().toISOString(),
                });
              }

              const session: LiveSessionRecord = {
                id: `session-${divisionId}-${crypto.randomUUID().slice(0, 8)}`,
                divisionId,
                title,
                createdAt: new Date().toISOString(),
              };
              sessions.push(session);
              set.status = 201;
              return { commit: true, value: { session, workspace: draft } };
            });
          }
        )

        .post(
          '/live/messages',
          {
            body: t.Object({
              divisionId: DivisionIdSchema,
              sessionId: t.Optional(t.String()),
              speakerId: t.Optional(t.String()),
              speakerName: t.Optional(t.String()),
              role: t.Optional(t.String()),
              text: t.String(),
            }),
          },
          ({ body, set }) => {
            const divisionId = cleanString(body.divisionId, 40) as DivisionId;
            if (!ALLOWED_DIVISIONS.has(divisionId)) {
              set.status = 400;
              return { error: 'Invalid division.' };
            }

            const text = body.text.trim();
            if (!text) {
              set.status = 400;
              return { error: 'Message text is required.' };
            }
            if (text.length > LIVE_ROOM_MESSAGE_MAX_LENGTH) {
              set.status = 400;
              return { error: `Room messages are limited to ${LIVE_ROOM_MESSAGE_MAX_LENGTH.toLocaleString('en-US')} characters. Shorten or split your message and try again.` };
            }

            const role =
              body.role === 'ai-interviewer' || body.role === 'transcript'
                ? body.role
                : 'member';
            const requestedSpeakerId = cleanString(body.speakerId, 80);

            return store.transact((draft) => {
              const sessionCheck = validateSessionOwnership(
                draft,
                divisionId,
                body.sessionId
              );
              if (!sessionCheck.ok) {
                set.status = 400;
                return { commit: false, value: { error: sessionCheck.error } };
              }

              let speakerId = requestedSpeakerId;
              let speakerName = cleanString(body.speakerName, 80);

              if (role === 'ai-interviewer') {
                speakerId = speakerId || 'ai';
                speakerName = speakerName || 'StandBoard AI Interviewer';
              } else {
                const member = draft.members.find(
                  (m) =>
                    m.id === requestedSpeakerId &&
                    m.divisionId === divisionId &&
                    m.active
                );
                if (!member) {
                  set.status = 400;
                  return {
                    commit: false,
                    value: {
                      error: 'Speaker must be an active member of this division.',
                    },
                  };
                }
                speakerId = member.id;
                speakerName = speakerName || member.name;
              }

              const msg: LiveSessionMessage = {
                id: `lm-${crypto.randomUUID().slice(0, 8)}`,
                divisionId,
                sessionId: sessionCheck.sessionId,
                speakerId,
                speakerName,
                role,
                text,
                timestamp: formatCurrentTimeShort(),
              };

              draft.liveMessages.push(msg);

              // Retain up to 80 messages per division+session without evicting other divisions
              const sessionMsgIndices: number[] = [];
              draft.liveMessages.forEach((m, idx) => {
                if (
                  m.divisionId === divisionId &&
                  m.sessionId === sessionCheck.sessionId
                ) {
                  sessionMsgIndices.push(idx);
                }
              });
              if (sessionMsgIndices.length > 80) {
                const dropIndices = new Set(
                  sessionMsgIndices.slice(0, sessionMsgIndices.length - 80)
                );
                draft.liveMessages = draft.liveMessages.filter(
                  (_, idx) => !dropIndices.has(idx)
                );
              }

              set.status = 201;
              return { commit: true, value: { message: msg, workspace: draft } };
            });
          }
        )

        .post(
          '/live/drafts',
          {
            body: t.Union([
              t.Object({
                divisionId: DivisionIdSchema,
                sessionId: t.Optional(t.String()),
                memberId: t.String(),
                category: t.String(),
                text: t.String(),
                source: t.Optional(t.String()),
              }),
              t.Object({
                divisionId: t.Optional(DivisionIdSchema),
                sessionId: t.Optional(t.String()),
                drafts: t.Array(
                  t.Object({
                    divisionId: t.Optional(DivisionIdSchema),
                    sessionId: t.Optional(t.String()),
                    memberId: t.String(),
                    category: t.String(),
                    text: t.String(),
                    source: t.Optional(t.String()),
                  })
                ),
              }),
            ]),
          },
          ({ body, set }) => {
            const batchDivisionId =
              'divisionId' in body && body.divisionId
                ? (cleanString(body.divisionId, 40) as DivisionId)
                : undefined;
            const batchSessionId =
              'sessionId' in body ? body.sessionId : undefined;
            const draftsInput =
              'drafts' in body && Array.isArray(body.drafts) ? body.drafts : [body];

            if (draftsInput.length === 0) {
              set.status = 400;
              return { error: 'At least one draft activity is required.' };
            }

            return store.transact((draft) => {
              const added: LiveDraftActivity[] = [];

              for (const raw of draftsInput) {
                const item = raw as {
                  divisionId?: unknown;
                  sessionId?: unknown;
                  text?: unknown;
                  memberId?: unknown;
                  category?: unknown;
                  source?: unknown;
                };
                const itemDivisionId = cleanString(
                  item.divisionId ?? batchDivisionId,
                  40
                ) as DivisionId;
                if (!ALLOWED_DIVISIONS.has(itemDivisionId)) {
                  set.status = 400;
                  return {
                    commit: false,
                    value: { error: 'Each draft must specify a valid divisionId.' },
                  };
                }

                const rawSessionId =
                  item.sessionId !== undefined ? item.sessionId : batchSessionId;
                const sessionCheck = validateSessionOwnership(
                  draft,
                  itemDivisionId,
                  rawSessionId
                );
                if (!sessionCheck.ok) {
                  set.status = 400;
                  return { commit: false, value: { error: sessionCheck.error } };
                }

                const text = cleanString(item.text, 400);
                const memberId = cleanString(item.memberId, 80);
                if (!text) {
                  set.status = 400;
                  return { commit: false, value: { error: 'Draft text is required.' } };
                }
                const owner = draft.members.find(
                  (m) =>
                    m.id === memberId &&
                    m.divisionId === itemDivisionId &&
                    m.active
                );
                if (!owner) {
                  set.status = 400;
                  return {
                    commit: false,
                    value: {
                      error: 'Draft owner must be an active member of the selected division.',
                    },
                  };
                }

                const category =
                  item.category === 'completed' || item.category === 'blocker'
                    ? item.category
                    : 'plan';
                const source = item.source === 'ai-extract' ? 'ai-extract' : 'manual';
                added.push({
                  id: `ld-${crypto.randomUUID().slice(0, 8)}`,
                  divisionId: itemDivisionId,
                  sessionId: sessionCheck.sessionId,
                  memberId: owner.id,
                  needsConfirmation: false,
                  category,
                  text,
                  selected: true,
                  source,
                });
              }

              draft.liveDrafts.push(...added);
              set.status = 201;
              return { commit: true, value: { drafts: added, workspace: draft } };
            });
          }
        )

        .patch(
          '/live/drafts/:id',
          {
            params: t.Object({ id: t.String() }),
            body: t.Object({
              selected: t.Optional(t.Boolean()),
              text: t.Optional(t.String()),
              memberId: t.Optional(t.String()),
            }),
          },
          ({ params, body, set }) => {
            const id = cleanString(params.id, 80);

            return store.transact((draft) => {
              const draftItem = draft.liveDrafts.find((d) => d.id === id);
              if (!draftItem) {
                set.status = 404;
                return { commit: false, value: { error: 'Draft not found.' } };
              }

              const nextDraft = { ...draftItem };

              if (body.memberId !== undefined) {
                if (
                  !draftItem.divisionId ||
                  !ALLOWED_DIVISIONS.has(draftItem.divisionId)
                ) {
                  set.status = 400;
                  return {
                    commit: false,
                    value: {
                      error:
                        'Legacy draft without a division cannot be assigned automatically.',
                    },
                  };
                }
                const nextMemberId = cleanString(body.memberId, 80);
                const validOwner = draft.members.find(
                  (m) =>
                    m.id === nextMemberId &&
                    m.divisionId === draftItem.divisionId &&
                    m.active
                );
                if (!validOwner) {
                  set.status = 400;
                  return {
                    commit: false,
                    value: {
                      error: 'Selected owner must be an active member of this division.',
                    },
                  };
                }
                nextDraft.memberId = validOwner.id;
                nextDraft.needsConfirmation = false;
              }

              if (body.text !== undefined) {
                const nextText = cleanString(body.text, 400);
                if (!nextText) {
                  set.status = 400;
                  return {
                    commit: false,
                    value: { error: 'Draft text cannot be empty.' },
                  };
                }
                nextDraft.text = nextText;
              }

              if (typeof body.selected === 'boolean') {
                if (body.selected === true) {
                  const hasDivisionAndSession =
                    Boolean(nextDraft.divisionId) &&
                    ALLOWED_DIVISIONS.has(nextDraft.divisionId as DivisionId) &&
                    Boolean(nextDraft.sessionId);
                  if (hasDivisionAndSession) {
                    const sessionCheck = validateSessionOwnership(
                      draft, nextDraft.divisionId as DivisionId, nextDraft.sessionId
                    );
                    if (!sessionCheck.ok) {
                      set.status = 400;
                      return { commit: false, value: { error: sessionCheck.error } };
                    }
                  }
                  const validOwner =
                    hasDivisionAndSession &&
                    nextDraft.needsConfirmation !== true &&
                    Boolean(nextDraft.memberId) &&
                    draft.members.some(
                      (m) =>
                        m.id === nextDraft.memberId &&
                        m.divisionId === nextDraft.divisionId &&
                        m.active
                    );
                  if (!validOwner) {
                    set.status = 400;
                    return {
                      commit: false,
                      value: {
                        error:
                          'Confirm an active member from this division before selecting this draft.',
                      },
                    };
                  }
                }
                nextDraft.selected = body.selected;
              }

              Object.assign(draftItem, nextDraft);
              return { commit: true, value: { draft: draftItem, workspace: draft } };
            });
          }
        )

        .post(
          '/live/publish',
          {
            body: t.Object({
              divisionId: DivisionIdSchema,
              date: t.String(),
              sessionId: t.Optional(t.String()),
            }),
          },
          ({ body, set }) => {
            const divisionId = cleanString(body.divisionId, 40) as DivisionId;
            const date = cleanString(body.date, 20);
            if (!ALLOWED_DIVISIONS.has(divisionId) || !isValidIsoDate(date)) {
              set.status = 400;
              return { error: 'Invalid division or calendar date.' };
            }

            return store.transact((draft) => {
              const sessionCheck = validateSessionOwnership(
                draft,
                divisionId,
                body.sessionId
              );
              if (!sessionCheck.ok) {
                set.status = 400;
                return { commit: false, value: { error: sessionCheck.error } };
              }
              const targetSessionId = sessionCheck.sessionId;

              const { matched: selectedDrafts, unconfirmed } =
                selectPublishableLiveDrafts(
                  draft.liveDrafts,
                  draft.members,
                  divisionId,
                  targetSessionId
                );

              if (selectedDrafts.length === 0) {
                set.status = 400;
                return {
                  commit: false,
                  value: {
                    error:
                      'Select at least one confirmed draft activity in this division session to publish.',
                  },
                };
              }

              if (unconfirmed.length > 0) {
                set.status = 400;
                return {
                  commit: false,
                  value: {
                    error:
                      'All selected drafts must have a confirmed active member from this division before publishing.',
                  },
                };
              }

              const byMember = new Map<string, LiveDraftActivity[]>();
              for (const item of selectedDrafts) {
                const ownerId = item.memberId!;
                const list = byMember.get(ownerId) ?? [];
                list.push(item);
                byMember.set(ownerId, list);
              }

              for (const [memberId, items] of byMember.entries()) {
                let entry = draft.entries.find(
                  (e) =>
                    e.memberId === memberId &&
                    e.divisionId === divisionId &&
                    e.date === date
                );
                if (!entry) {
                  entry = {
                    id: `e-${crypto.randomUUID().slice(0, 8)}`,
                    memberId,
                    divisionId,
                    date,
                    plans: [],
                    completed: [],
                    blockers: [],
                    mood: 'focused',
                    updatedAt: `${formatCurrentTimeShort()} Local`,
                    source: 'ai-interview',
                  };
                  draft.entries.push(entry);
                }

                for (const item of items) {
                  const standupItem = {
                    id: `pub-${crypto.randomUUID().slice(0, 6)}`,
                    text: item.text,
                    source: 'ai-interview' as const,
                  };
                  if (item.category === 'plan') entry.plans.push(standupItem);
                  else if (item.category === 'completed')
                    entry.completed.push(standupItem);
                  else entry.blockers.push(standupItem);
                }
                entry.updatedAt = `${formatCurrentTimeShort()} Local`;
                entry.source = 'ai-interview';
              }

              const publishedIds = new Set(selectedDrafts.map((d) => d.id));
              draft.liveDrafts = draft.liveDrafts.filter(
                (d) => !publishedIds.has(d.id)
              );

              return {
                commit: true,
                value: {
                  publishedCount: selectedDrafts.length,
                  workspace: draft,
                },
              };
            });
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
