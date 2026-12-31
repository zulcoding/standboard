import { t, type UnwrapSchema } from 'elysia';
import { DivisionIdSchema } from './requestValues';

export const LIVE_SESSIONS_ROUTE = '/live/sessions';
export const LIVE_MESSAGES_ROUTE = '/live/messages';
export const LIVE_DRAFTS_ROUTE = '/live/drafts';
export const LIVE_DRAFT_ROUTE = '/live/drafts/:id';
export const LIVE_PUBLISH_ROUTE = '/live/publish';
export const LIVE_SESSIONS_PATH = `/api${LIVE_SESSIONS_ROUTE}` as const;
export const LIVE_MESSAGES_PATH = `/api${LIVE_MESSAGES_ROUTE}` as const;
export const LIVE_DRAFTS_PATH = `/api${LIVE_DRAFTS_ROUTE}` as const;
export const LIVE_DRAFT_PATH = `/api${LIVE_DRAFT_ROUTE}` as const;
export const LIVE_PUBLISH_PATH = `/api${LIVE_PUBLISH_ROUTE}` as const;

export const LiveSessionCreateSchema = t.Object({
  divisionId: DivisionIdSchema,
  title: t.Optional(t.String()),
});

export const LiveMessageCreateSchema = t.Object({
  divisionId: DivisionIdSchema,
  sessionId: t.Optional(t.String()),
  speakerId: t.Optional(t.String()),
  speakerName: t.Optional(t.String()),
  role: t.Optional(t.String()),
  text: t.String(),
});

const draftFields = {
  sessionId: t.Optional(t.String()),
  memberId: t.String(),
  category: t.String(),
  text: t.String(),
  source: t.Optional(t.String()),
};

export const LiveDraftCreateSchema = t.Union([
  t.Object({ divisionId: DivisionIdSchema, ...draftFields }),
  t.Object({
    divisionId: t.Optional(DivisionIdSchema),
    sessionId: t.Optional(t.String()),
    drafts: t.Array(t.Object({ divisionId: t.Optional(DivisionIdSchema), ...draftFields })),
  }),
]);

export const LiveDraftParamsSchema = t.Object({ id: t.String() });
export const LiveDraftPatchSchema = t.Object({
  selected: t.Optional(t.Boolean()),
  text: t.Optional(t.String()),
  memberId: t.Optional(t.String()),
});

export const LivePublishSchema = t.Object({
  divisionId: DivisionIdSchema,
  date: t.String(),
  sessionId: t.Optional(t.String()),
});

export type LiveSessionCreateInput = UnwrapSchema<typeof LiveSessionCreateSchema>;
export type LiveMessageCreateInput = UnwrapSchema<typeof LiveMessageCreateSchema>;
export type LiveDraftCreateInput = UnwrapSchema<typeof LiveDraftCreateSchema>;
export type LiveDraftPatchInput = UnwrapSchema<typeof LiveDraftPatchSchema>;
export type LivePublishInput = UnwrapSchema<typeof LivePublishSchema>;

export type LiveRoomWriteProxy = (
  request: Request,
  path: typeof LIVE_SESSIONS_PATH | typeof LIVE_MESSAGES_PATH | typeof LIVE_DRAFTS_PATH | typeof LIVE_PUBLISH_PATH | `${typeof LIVE_DRAFTS_PATH}/${string}`,
  body: LiveSessionCreateInput | LiveMessageCreateInput | LiveDraftCreateInput | LiveDraftPatchInput | LivePublishInput,
) => Promise<Response>;
