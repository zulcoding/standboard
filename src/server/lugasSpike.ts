import { TypeBoxValidator, type AnySchema, type UnwrapSchema } from 'elysia';
import { defineApp, json, route } from 'lugas';
import { extractErrorMessage } from '../utils/standupLogic';
import { carryOverStandup, createMember, saveStandup } from './standupMemberOperations';
import {
  CARRY_OVER_PATH, CarryOverSchema, MEMBERS_PATH, MemberCreateSchema, STANDUPS_PATH, StandupCreateSchema,
  type StandupMemberWriteProxy,
} from './standupMemberSchemas';
import { WorkspaceRecoveryError, type WorkspaceStore } from './store';
import { createTask, deleteTask, patchTask } from './taskOperations';
import { TaskCreateSchema, TaskParamsSchema, TaskPatchSchema, type TaskPatchInput } from './taskSchemas';
import { readWorkspace, WORKSPACE_READ_PATH } from './workspaceRead';

const TASKS_PATH = '/api/tasks';
const TASK_PATH = '/api/tasks/:id';
const BUN_DEFAULT_BODY_LIMIT = 128 * 1024 * 1024;
const STANDUP_RELAY_BUDGET = 8 * BUN_DEFAULT_BODY_LIMIT;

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

function writeReply<Reply extends Response>(respond: () => Reply) {
  try {
    return respond();
  } catch (error) {
    if (error instanceof WorkspaceRecoveryError) {
      return json(503, { error: error.message, recoveryMode: true as const });
    }
    console.error('Server error:', error);
    return json(500, { error: extractErrorMessage(error, 'Internal server error.') });
  }
}

export function createLugasSpikeApp(store: WorkspaceStore) {
  return defineApp({
    routes: {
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
          budget: STANDUP_RELAY_BUDGET,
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
    },
  });
}

export function startLugasSpike(store: WorkspaceStore) {
  const listener = createLugasSpikeApp(store).serve({
    hostname: '127.0.0.1', port: 0, maxRequestBodySize: STANDUP_RELAY_BUDGET,
  });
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
    shutdown: () => listener.lugasLifecycle.shutdown(),
  };
}
