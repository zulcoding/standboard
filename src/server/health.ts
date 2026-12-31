import type { WorkspaceStore } from './store';

export const HEALTH_PATH = '/api/health';
export const STANDBOARD_JSON = { 'content-type': 'application/json;charset=utf-8' };

export function readHealth(store: WorkspaceStore) {
  const { recoveryMode } = store.getRecoveryStatus();
  return { ok: !recoveryMode, recoveryMode };
}
