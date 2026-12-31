import type { WorkspaceStore } from './store';

export const WORKSPACE_READ_PATH = '/api/workspace';

export function readWorkspace(store: WorkspaceStore) {
  const recovery = store.getRecoveryStatus();
  if (recovery.recoveryMode) {
    return {
      status: 503,
      body: {
        error: recovery.reason || 'Workspace storage is in recovery mode and cannot be overwritten.',
        recoveryMode: true,
      },
    } as const;
  }
  return { status: 200, body: store.getState() } as const;
}
