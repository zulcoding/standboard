import crypto from 'crypto';
import type { TaskItem } from '../types/standup';
import { isValidIsoDate, validateTaskInput } from '../utils/standupLogic';
import { cleanString } from './requestValues';
import type { WorkspaceStore } from './store';
import type { TaskCreateInput, TaskPatchInput } from './taskSchemas';

const INVALID_ASSIGNEE = 'Assignee must be an active member of this division.';
const TASK_NOT_FOUND = 'Task not found.';

function cleanOptional(value: string | undefined, maxLen: number) {
  return value === undefined ? undefined : cleanString(value, maxLen);
}

function prepareOptionalTaskFields(body: TaskPatchInput) {
  return {
    status: body.status,
    priority: body.priority,
    notes: cleanOptional(body.notes, 1000),
    googleTaskId: cleanOptional(body.googleTaskId, 160),
    googleTaskListId: cleanOptional(body.googleTaskListId, 160),
  };
}

export function prepareTaskCreate(body: TaskCreateInput): TaskCreateInput {
  return {
    title: cleanString(body.title, 180),
    project: cleanString(body.project, 80),
    divisionId: body.divisionId,
    assigneeId: cleanString(body.assigneeId, 80),
    dueDate: cleanString(body.dueDate, 20),
    ...prepareOptionalTaskFields(body),
  };
}

export function prepareTaskPatch(body: TaskPatchInput): TaskPatchInput {
  return {
    title: cleanOptional(body.title, 180),
    project: cleanOptional(body.project, 80),
    assigneeId: cleanOptional(body.assigneeId, 80),
    dueDate: cleanOptional(body.dueDate, 20),
    ...prepareOptionalTaskFields(body),
  };
}

export function createTask(store: WorkspaceStore, input: TaskCreateInput) {
  const validation = validateTaskInput(input);
  if (!validation.valid) {
    return { status: 400, body: { error: validation.error || 'Invalid task payload.' } } as const;
  }

  return store.transact((draft) => {
    const assignee = draft.members.find(
      (member) => member.id === input.assigneeId && member.divisionId === input.divisionId && member.active
    );
    if (!assignee) {
      return { commit: false, value: { status: 400, body: { error: INVALID_ASSIGNEE } } } as const;
    }

    const nowIso = new Date().toISOString();
    const task: TaskItem = {
      id: `t-${crypto.randomUUID().slice(0, 8)}`,
      title: input.title,
      project: input.project,
      divisionId: input.divisionId,
      assigneeId: input.assigneeId,
      status: input.status ?? 'todo',
      priority: input.priority ?? 'medium',
      dueDate: input.dueDate,
      notes: input.notes ?? '',
      googleTaskId: input.googleTaskId || undefined,
      googleTaskListId: input.googleTaskListId || undefined,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    draft.tasks.unshift(task);
    return { commit: true, value: { status: 201, body: { task, workspace: draft } } } as const;
  });
}

export function patchTask(store: WorkspaceStore, rawId: string, input: TaskPatchInput) {
  const id = cleanString(rawId, 80);
  return store.transact((draft) => {
    const task = draft.tasks.find((item) => item.id === id);
    if (!task) {
      return { commit: false, value: { status: 404, body: { error: TASK_NOT_FOUND } } } as const;
    }

    const updatedTask = { ...task };
    if (input.dueDate !== undefined) {
      if (!isValidIsoDate(input.dueDate)) {
        return {
          commit: false,
          value: { status: 400, body: { error: 'Due date must be a valid YYYY-MM-DD calendar date.' } },
        } as const;
      }
      updatedTask.dueDate = input.dueDate;
    }
    if (input.title !== undefined) {
      if (!input.title) {
        return { commit: false, value: { status: 400, body: { error: 'Task title cannot be empty.' } } } as const;
      }
      updatedTask.title = input.title;
    }
    if (input.project) updatedTask.project = input.project;
    if (input.assigneeId !== undefined) {
      if (!draft.members.some((member) =>
        member.id === input.assigneeId && member.divisionId === task.divisionId && member.active
      )) {
        return { commit: false, value: { status: 400, body: { error: INVALID_ASSIGNEE } } } as const;
      }
      updatedTask.assigneeId = input.assigneeId;
    }
    if (input.status !== undefined) updatedTask.status = input.status;
    if (input.priority !== undefined) updatedTask.priority = input.priority;
    if (input.notes !== undefined) updatedTask.notes = input.notes;
    if (input.googleTaskId !== undefined) updatedTask.googleTaskId = input.googleTaskId || undefined;
    if (input.googleTaskListId !== undefined) updatedTask.googleTaskListId = input.googleTaskListId || undefined;

    updatedTask.updatedAt = new Date().toISOString();
    Object.assign(task, updatedTask);
    return { commit: true, value: { status: 200, body: { task, workspace: draft } } } as const;
  });
}

export function deleteTask(store: WorkspaceStore, rawId: string) {
  const id = cleanString(rawId, 80);
  return store.transact((draft) => {
    const before = draft.tasks.length;
    draft.tasks = draft.tasks.filter((task) => task.id !== id);
    if (draft.tasks.length === before) {
      return { commit: false, value: { status: 404, body: { error: TASK_NOT_FOUND } } } as const;
    }
    return { commit: true, value: { status: 200, body: { workspace: draft } } } as const;
  });
}
