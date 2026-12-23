import { dialog, ipcMain } from 'electron';
import { readFile, stat } from 'node:fs/promises';
import { maxRevocationBytes } from '../security/revocations';
import type { OfflineLicenseStore } from '../security/offlineLicense';

export interface LicenseIpcDeps {
  getLicenseStore: () => OfflineLicenseStore;
  broadcastToAll: (channel: string, payload: unknown) => void;
  onActivationChange?: (active: boolean) => void;
  ipc?: Pick<typeof ipcMain, 'handle'>;
}

export const LICENSE_IPC_CHANNELS = [
  'pilot:license-status',
  'pilot:license-import-revocations',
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

  ipc.handle('pilot:license-import-revocations', async () => {
    const file = await dialog.showOpenDialog({
      title: '导入管理员签发的撤销名单',
      properties: ['openFile'],
      filters: [{ name: 'Intovo 撤销名单', extensions: ['intovo'] }]
    });
    if (file.canceled || !file.filePaths[0]) return;
    try {
      const name = file.filePaths[0];
      const info = await stat(name);
      if (!info.isFile() || info.size > maxRevocationBytes)
        return { message: '请选择不超过 4 MB 的撤销名单。' };
      const raw = await readFile(name, 'utf8');
      const store = deps.getLicenseStore();
      const wasActive = store.isActivated();
      const added = store.importRevocations(raw);
      const status = store.getStatus();
      deps.broadcastToAll('pilot:license-updated', status);
      if (wasActive !== status.activated) deps.onActivationChange?.(status.activated);
      return { message: added ? '已导入 ' + added + ' 条撤销记录。' : '名单已是最新。' };
    } catch (error) {
      return { message: error instanceof Error ? error.message : '更新撤销名单失败，请检查文件。' };
    }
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
