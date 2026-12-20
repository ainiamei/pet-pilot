import { ipcMain } from 'electron';
import type { OfflineLicenseStore } from '../security/offlineLicense';

export interface LicenseIpcDeps {
  getLicenseStore: () => OfflineLicenseStore;
  broadcastToAll: (channel: string, payload: unknown) => void;
  onActivationChange?: (active: boolean) => void;
  ipc?: Pick<typeof ipcMain, 'handle'>;
}

export const LICENSE_IPC_CHANNELS = [
  'pilot:license-status',
  'pilot:license-activate',
  'pilot:license-deactivate'
] as const;

/**
 * Registers Ed25519 offline license status, activation, and deactivation IPC handlers.
 * Extracted from `src/main/index.ts` for clean modularity and isolated testability.
 */
export function registerLicenseIpc(deps: LicenseIpcDeps): void {
  const ipc = deps.ipc || ipcMain;

  ipc.handle('pilot:license-status', () => {
    return deps.getLicenseStore().getStatus();
  });

  ipc.handle('pilot:license-activate', (_e: unknown, code: string) => {
    const res = deps.getLicenseStore().activate(code);
    if (res.ok) {
      deps.broadcastToAll('pilot:license-updated', res.status);
      deps.onActivationChange?.(true);
    }
    return res;
  });

  ipc.handle('pilot:license-deactivate', () => {
    const status = deps.getLicenseStore().deactivate();
    deps.broadcastToAll('pilot:license-updated', status);
    deps.onActivationChange?.(false);
    return { ok: true, status };
  });
}
