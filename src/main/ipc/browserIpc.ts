import { ipcMain, type BrowserWindow } from 'electron';
import type { ControlledBrowserCommand } from '../../shared/types';
import type { SemanticBrowserEngine } from '../drivers/browserEngine';
import {
  detectInstalledChromiumBrowsers,
  launchPersistentWorkBrowser
} from '../drivers/browserLoginBridge';

export interface BrowserIpcDeps {
  browserEngine: SemanticBrowserEngine;
  getWorkbenchWindow: () => BrowserWindow | null;
}

export function registerBrowserIpc(deps: BrowserIpcDeps): void {
  const { browserEngine, getWorkbenchWindow } = deps;

  ipcMain.handle('pilot:open-controlled-browser', () => {
    browserEngine.showInteractiveWindow(getWorkbenchWindow());
    return true;
  });

  ipcMain.handle('pilot:controlled-browser-action', async (_e, command: ControlledBrowserCommand) => {
    try {
      await browserEngine.control(command, getWorkbenchWindow());
      return { ok: true };
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
  });

  ipcMain.handle('pilot:browser-external-status', async () => {
    const found = await browserEngine.listExternalTabs().catch(() => null);
    return {
      attached: browserEngine.isUsingExternalCdp(),
      attachedUrl: browserEngine.isUsingExternalCdp() ? browserEngine.getActiveTaskUrl() : '',
      endpoint: found?.endpoint || '',
      tabs: found?.tabs || [],
      installedBrowsers: detectInstalledChromiumBrowsers()
    };
  });

  ipcMain.handle(
    'pilot:browser-launch-work-chrome',
    async (_e, opts?: { browserId?: any; startUrl?: string }) => {
      const launched = await launchPersistentWorkBrowser(opts);
      const found = launched.ok ? await browserEngine.listExternalTabs().catch(() => null) : null;
      return { ...launched, tabs: found?.tabs || [] };
    }
  );

  ipcMain.handle('pilot:browser-attach-external-tab', async (_e, tabIdOrQuery: string) => {
    return await browserEngine.connectExternalBrowser(tabIdOrQuery);
  });

  ipcMain.handle('pilot:browser-detach-external', () => {
    browserEngine.disconnectExternalBrowser();
    return { ok: true };
  });
}
