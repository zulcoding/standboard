import { t, type UnwrapSchema } from 'elysia';
import { DivisionIdSchema } from './requestValues';

export const REMINDER_ROUTE = '/reminders/:divisionId';
export const REMINDER_SEND_ROUTE = `${REMINDER_ROUTE}/send` as const;
export const MEET_SPACE_ROUTE = '/meet-spaces';
export const REMINDER_PATH = `/api${REMINDER_ROUTE}` as const;
export const REMINDER_SEND_PATH = `/api${REMINDER_SEND_ROUTE}` as const;
export const MEET_SPACE_PATH = `/api${MEET_SPACE_ROUTE}` as const;

export const ReminderParamsSchema = t.Object({ divisionId: DivisionIdSchema });

export const ReminderUpdateSchema = t.Object({
  enabled: t.Optional(t.Boolean()),
  time: t.Optional(t.String()),
  timezone: t.Optional(t.String()),
  days: t.Optional(t.Array(t.Number())),
  channel: t.Optional(t.String()),
  customPrompt: t.Optional(t.String()),
});

export const ReminderSendSchema = t.Object({
  recipientNames: t.Optional(t.Array(t.String())),
  message: t.Optional(t.String()),
});

export const MeetSpaceCreateSchema = t.Object({
  name: t.Optional(t.String()),
  meetingUri: t.String(),
  meetingCode: t.Optional(t.String()),
  divisionId: DivisionIdSchema,
  title: t.Optional(t.String()),
});

export type ReminderUpdateInput = UnwrapSchema<typeof ReminderUpdateSchema>;
export type ReminderSendInput = UnwrapSchema<typeof ReminderSendSchema>;
export type MeetSpaceCreateInput = UnwrapSchema<typeof MeetSpaceCreateSchema>;

export type ReminderMeetWriteProxy = (
  request: Request,
  path: string,
  body: ReminderUpdateInput | ReminderSendInput | MeetSpaceCreateInput,
) => Promise<Response>;
