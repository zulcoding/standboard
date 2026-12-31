import { defineApp, json, route } from 'lugas';
import type { WorkspaceStore } from './store';
import { readWorkspace, WORKSPACE_READ_PATH } from './workspaceRead';

export function createLugasWorkspaceApp(store: WorkspaceStore) {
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
    },
  });
}

export function startLugasWorkspaceRead(store: WorkspaceStore) {
  const listener = createLugasWorkspaceApp(store).serve({ hostname: '127.0.0.1', port: 0 });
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
    shutdown: () => listener.lugasLifecycle.shutdown(),
  };
}
