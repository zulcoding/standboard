import { t, type UnwrapSchema } from 'elysia';
import { DivisionIdSchema } from './requestValues';

export const STANDUPS_ROUTE = '/standups';
export const CARRY_OVER_ROUTE = '/standups/carry-over';
export const MEMBERS_ROUTE = '/members';
export const STANDUPS_PATH = `/api${STANDUPS_ROUTE}` as const;
export const CARRY_OVER_PATH = `/api${CARRY_OVER_ROUTE}` as const;
export const MEMBERS_PATH = `/api${MEMBERS_ROUTE}` as const;

const StandupLineSchema = t.Union([t.String(), t.Object({ text: t.Optional(t.String()) })]);

export const StandupCreateSchema = t.Object({
  memberId: t.String(),
  divisionId: DivisionIdSchema,
  date: t.String(),
  plans: t.Array(StandupLineSchema),
  completed: t.Array(StandupLineSchema),
  blockers: t.Array(StandupLineSchema),
  mood: t.Optional(t.String()),
  source: t.Optional(t.String()),
});

export const CarryOverSchema = t.Object({
  taskId: t.String(),
  date: t.String(),
});

export const MemberCreateSchema = t.Object({
  name: t.String(),
  role: t.String(),
  email: t.Optional(t.String()),
  timezone: t.Optional(t.String()),
  divisionId: DivisionIdSchema,
});

export type StandupCreateInput = UnwrapSchema<typeof StandupCreateSchema>;
export type CarryOverInput = UnwrapSchema<typeof CarryOverSchema>;
export type MemberCreateInput = UnwrapSchema<typeof MemberCreateSchema>;

export type StandupMemberWriteProxy = (
  request: Request,
  path: typeof STANDUPS_PATH | typeof CARRY_OVER_PATH | typeof MEMBERS_PATH,
  body: StandupCreateInput | CarryOverInput | MemberCreateInput,
) => Promise<Response>;
