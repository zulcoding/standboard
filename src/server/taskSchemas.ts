import { t, type UnwrapSchema } from 'elysia';
import { DivisionIdSchema } from './requestValues';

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

const optionalTaskFields = {
  status: t.Optional(TaskStatusSchema),
  priority: t.Optional(TaskPrioritySchema),
  notes: t.Optional(t.String()),
  googleTaskId: t.Optional(t.String()),
  googleTaskListId: t.Optional(t.String()),
};

export const TaskCreateSchema = t.Object({
  title: t.String(),
  project: t.String(),
  divisionId: DivisionIdSchema,
  assigneeId: t.String(),
  status: optionalTaskFields.status,
  priority: optionalTaskFields.priority,
  dueDate: t.String(),
  notes: optionalTaskFields.notes,
  googleTaskId: optionalTaskFields.googleTaskId,
  googleTaskListId: optionalTaskFields.googleTaskListId,
});

export const TaskPatchSchema = t.Object({
  title: t.Optional(t.String()),
  project: t.Optional(t.String()),
  assigneeId: t.Optional(t.String()),
  status: optionalTaskFields.status,
  priority: optionalTaskFields.priority,
  dueDate: t.Optional(t.String()),
  notes: optionalTaskFields.notes,
  googleTaskId: optionalTaskFields.googleTaskId,
  googleTaskListId: optionalTaskFields.googleTaskListId,
});

export const TaskParamsSchema = t.Object({ id: t.String() });

export type TaskCreateInput = UnwrapSchema<typeof TaskCreateSchema>;
export type TaskPatchInput = UnwrapSchema<typeof TaskPatchSchema>;
