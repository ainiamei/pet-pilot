import { ipcMain } from 'electron';
import type { MCPServerConfig } from '../../shared/types';
import type { PluginManager } from '../plugins/pluginManager';
import type { AppStore } from '../store/appStore';

export interface PluginsIpcDeps {
  store: AppStore;
  pluginManager: PluginManager;
  parseMcpServersJson: (rawJson: string) => MCPServerConfig[];
  getPluginState: () => unknown;
  broadcastPluginState: () => void;
  broadcastSettings: (settings: unknown) => void;
}

export function registerPluginsIpc(deps: PluginsIpcDeps): void {
  const {
    store,
    pluginManager,
    parseMcpServersJson,
    getPluginState,
    broadcastPluginState,
    broadcastSettings
  } = deps;

  ipcMain.handle('pilot:import-mcp-json', async (_e, rawJson: string) => {
    try {
      const imported = parseMcpServersJson(rawJson);
      const existing = [...(store.getSettings().mcpServers || [])];
      for (const item of imported) {
        const idx = existing.findIndex((e) => e.name.toLowerCase() === item.name.toLowerCase());
        if (idx >= 0) {
          existing[idx] = { ...item, id: existing[idx].id };
        } else {
          existing.push(item);
        }
      }
      const updated = store.updateSettings({ mcpServers: existing });
      broadcastSettings(updated);
      await pluginManager.syncMcpServers(updated.mcpServers || []);
      broadcastPluginState();
      return {
        ok: true,
        importedCount: imported.length,
        settings: updated,
        pluginState: getPluginState()
      };
    } catch (err: any) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  ipcMain.handle('pilot:reload-local-plugins', () => {
    pluginManager.reloadLocalPlugins();
    broadcastPluginState();
    return getPluginState();
  });

  ipcMain.handle('pilot:toggle-local-plugin', (_e, data: { id: string; enabled: boolean }) => {
    pluginManager.toggleLocalPlugin(data.id, data.enabled);
    broadcastPluginState();
    return getPluginState();
  });

  ipcMain.handle('pilot:create-local-plugin', (_e, params: any) => {
    pluginManager.createLocalScriptPlugin(params);
    broadcastPluginState();
    return getPluginState();
  });

  ipcMain.handle('pilot:generate-api-plugin', (_e, params: any) => {
    try {
      const { created } = pluginManager.createApiPluginFromCurl(params);
      broadcastPluginState();
      return { ok: true, created, pluginState: getPluginState() };
    } catch (err: any) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  ipcMain.handle('pilot:save-distilled-workflow', (_e, workflow: any) => {
    try {
      if (!workflow?.command || !workflow?.promptTemplate) {
        return { ok: false, error: '工作流模板不完整。' };
      }
      const cur = store.getSettings().slashWorkflows || [];
      const cmdKey = String(workflow.command).trim().replace(/^\/+/, '').toLowerCase();
      const filtered = cur.filter(
        (w) => String(w.command).trim().replace(/^\/+/, '').toLowerCase() !== cmdKey
      );
      const nextSettings = store.updateSettings({
        slashWorkflows: [
          ...filtered,
          {
            ...workflow,
            command: String(workflow.command).trim().replace(/^\/+/, ''),
            builtin: false
          }
        ]
      });
      broadcastSettings(nextSettings);
      return { ok: true, settings: nextSettings, command: workflow.command };
    } catch (err: any) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  ipcMain.handle('pilot:delete-local-plugin', (_e, id: string) => {
    pluginManager.deleteLocalPlugin(id);
    broadcastPluginState();
    return getPluginState();
  });

  ipcMain.handle('pilot:open-plugins-folder', () => {
    pluginManager.openPluginsFolder();
    return true;
  });

  ipcMain.handle('pilot:mcp-read-resource', async (_e, data: { uri?: string; server?: string }) => {
    return pluginManager.readMcpResource(data?.uri || '', data?.server);
  });

  ipcMain.handle('pilot:mcp-get-prompt', async (_e, data: { name?: string; arguments?: Record<string, string>; server?: string }) => {
    return pluginManager.getMcpPrompt(data?.name || '', data?.arguments, data?.server);
  });
}
