import { contextBridge, ipcRenderer, webUtils } from 'electron';

const pilotAPI = {
  // File drag & drop path extraction (works across Electron 34+ on macOS & Windows)
  getFilePath(file: File): string {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return (file as any).path || '';
    }
  },

  // App state & settings
  getInitState: () => ipcRenderer.invoke('pilot:get-init-state'),
  updateSettings: (patch: unknown) => ipcRenderer.invoke('pilot:update-settings', patch),
  pickWorkspaceDir: () => ipcRenderer.invoke('pilot:pick-workspace'),
  checkPermissions: () => ipcRenderer.invoke('pilot:check-permissions'),
  requestPermissions: () => ipcRenderer.invoke('pilot:request-permissions'),
  detectModels: (params: unknown) => ipcRenderer.invoke('pilot:detect-models', params),
  openControlledBrowser: () => ipcRenderer.invoke('pilot:open-controlled-browser'),
  revertFileSnapshot: (sessionId: string, diffId: string) =>
    ipcRenderer.invoke('pilot:revert-snapshot', { sessionId, diffId }),
  addMemory: (category: string, content: string) =>
    ipcRenderer.invoke('pilot:add-memory', { category, content }),
  deleteMemory: (id: string) => ipcRenderer.invoke('pilot:delete-memory', id),
  upsertAutomation: (auto: unknown) => ipcRenderer.invoke('pilot:upsert-automation', auto),
  deleteAutomation: (id: string) => ipcRenderer.invoke('pilot:delete-automation', id),
  openExternalUrl: (url: string) => ipcRenderer.send('pilot:open-external', url),

  // Plugins & MCP Marketplace
  saveMcpServers: (servers: unknown) => ipcRenderer.invoke('pilot:save-mcp-servers', servers),
  importMcpJson: (rawJson: string) => ipcRenderer.invoke('pilot:import-mcp-json', rawJson),
  reloadLocalPlugins: () => ipcRenderer.invoke('pilot:reload-local-plugins'),
  toggleLocalPlugin: (id: string, enabled: boolean) =>
    ipcRenderer.invoke('pilot:toggle-local-plugin', { id, enabled }),
  createLocalPlugin: (params: unknown) => ipcRenderer.invoke('pilot:create-local-plugin', params),
  deleteLocalPlugin: (id: string) => ipcRenderer.invoke('pilot:delete-local-plugin', id),
  openPluginsFolder: () => ipcRenderer.invoke('pilot:open-plugins-folder'),

  // Local RAG Knowledge Base
  kbPickSource: (kind: 'folder' | 'file') => ipcRenderer.invoke('pilot:kb-pick-source', kind),
  kbAddPath: (targetPath: string) => ipcRenderer.invoke('pilot:kb-add-path', targetPath),
  kbRemoveSource: (sourceId: string) => ipcRenderer.invoke('pilot:kb-remove-source', sourceId),
  kbSearch: (query: string) => ipcRenderer.invoke('pilot:kb-search', query),

  // Teach-by-Demonstration Recorder
  demoStart: () => ipcRenderer.invoke('pilot:demo-start'),
  demoAddNote: (note: string) => ipcRenderer.invoke('pilot:demo-note', note),
  demoStop: (taskHint?: string) => ipcRenderer.invoke('pilot:demo-stop', taskHint),

  // Offline Voice ASR & Global Selection Companion
  transcribeAudio: (wavBase64: string) => ipcRenderer.invoke('pilot:transcribe-audio', wavBase64),
  runSelectionAction: (kind: string) => ipcRenderer.send('pilot:selection-action', kind),
  hideSelectionToolbar: () => ipcRenderer.send('pilot:selection-hide'),
  sendSelectionToWorkbench: () => ipcRenderer.send('pilot:selection-to-workbench'),

  // Auto-Updater & Distribution
  checkForUpdates: (feedUrl?: string) => ipcRenderer.invoke('pilot:check-updates', feedUrl),
  openDistFolder: () => ipcRenderer.invoke('pilot:open-dist-folder'),

  // Multimodal Paste, Compact, Macro Replay, Todos & Clipboard Vault
  savePastedImage: (dataUrl: string) => ipcRenderer.invoke('pilot:save-pasted-image', dataUrl),
  compactSession: (sessionId: string) => ipcRenderer.invoke('pilot:compact-session', sessionId),
  replaySkillMacro: (steps: unknown) => ipcRenderer.invoke('pilot:replay-skill-macro', steps),
  todoAdd: (params: unknown) => ipcRenderer.invoke('pilot:todo-add', params),
  todoToggle: (id: string) => ipcRenderer.invoke('pilot:todo-toggle', id),
  todoDelete: (id: string) => ipcRenderer.invoke('pilot:todo-delete', id),
  clipboardClear: () => ipcRenderer.invoke('pilot:clipboard-clear'),
  exportDocument: (params: unknown) => ipcRenderer.invoke('pilot:export-document', params),
  saveArtifactFile: (params: unknown) => ipcRenderer.invoke('pilot:save-artifact-file', params),

  // Agent sessions & execution
  createSession: (title?: string) => ipcRenderer.invoke('pilot:create-session', title),
  deleteSession: (id: string) => ipcRenderer.invoke('pilot:delete-session', id),
  sendAgentPrompt: (params: unknown) => ipcRenderer.invoke('pilot:send-prompt', params),
  stopAgentRun: () => ipcRenderer.invoke('pilot:stop-run'),
  resolveApproval: (id: string, approved: boolean) =>
    ipcRenderer.invoke('pilot:resolve-approval', { id, approved }),

  // Pet window interactions
  setPetHitTestable: (interactive: boolean) =>
    ipcRenderer.send('pet:set-hit-testable', interactive),
  setPetFocusNeeded: (focusable: boolean) =>
    ipcRenderer.send('pet:set-focusable', focusable),
  petDragStart: (screenX: number, screenY: number) =>
    ipcRenderer.send('pet:drag-start', { screenX, screenY }),
  petDragMove: (screenX: number, screenY: number) =>
    ipcRenderer.send('pet:drag-move', { screenX, screenY }),
  petDragEnd: (screenX: number, screenY: number) =>
    ipcRenderer.send('pet:drag-end', { screenX, screenY }),
  openPetContextMenu: () => ipcRenderer.send('pet:context-menu'),
  openWorkbench: (tab?: string, sessionId?: string) =>
    ipcRenderer.send('pilot:open-workbench', { tab, sessionId }),

  // Real-time subscriptions
  onPresenceUpdate: (cb: (state: any) => void) => {
    const handler = (_e: any, data: any) => cb(data);
    ipcRenderer.on('pilot:presence', handler);
    return () => ipcRenderer.removeListener('pilot:presence', handler);
  },
  onSessionUpdate: (cb: (session: any) => void) => {
    const handler = (_e: any, data: any) => cb(data);
    ipcRenderer.on('pilot:session-updated', handler);
    return () => ipcRenderer.removeListener('pilot:session-updated', handler);
  },
  onSettingsUpdate: (cb: (settings: any) => void) => {
    const handler = (_e: any, data: any) => cb(data);
    ipcRenderer.on('pilot:settings-updated', handler);
    return () => ipcRenderer.removeListener('pilot:settings-updated', handler);
  },
  onPluginsUpdate: (cb: (pluginState: any) => void) => {
    const handler = (_e: any, data: any) => cb(data);
    ipcRenderer.on('pilot:plugins-updated', handler);
    return () => ipcRenderer.removeListener('pilot:plugins-updated', handler);
  },
  onKbUpdate: (cb: (kbStatus: any) => void) => {
    const handler = (_e: any, data: any) => cb(data);
    ipcRenderer.on('pilot:kb-updated', handler);
    return () => ipcRenderer.removeListener('pilot:kb-updated', handler);
  },
  onDemoUpdate: (cb: (demoState: any) => void) => {
    const handler = (_e: any, data: any) => cb(data);
    ipcRenderer.on('pilot:demo-updated', handler);
    return () => ipcRenderer.removeListener('pilot:demo-updated', handler);
  },
  onSelectionStream: (cb: (payload: any) => void) => {
    const handler = (_e: any, data: any) => cb(data);
    ipcRenderer.on('pilot:selection-stream', handler);
    return () => ipcRenderer.removeListener('pilot:selection-stream', handler);
  },
  onClipboardUpdate: (cb: (items: any[]) => void) => {
    const handler = (_e: any, data: any) => cb(data);
    ipcRenderer.on('pilot:clipboard-updated', handler);
    return () => ipcRenderer.removeListener('pilot:clipboard-updated', handler);
  },
  onPetHostTick: (cb: (tick: any) => void) => {
    const handler = (_e: any, data: any) => cb(data);
    ipcRenderer.on('pet:host-tick', handler);
    return () => ipcRenderer.removeListener('pet:host-tick', handler);
  },
  onPetCommand: (cb: (cmd: any) => void) => {
    const handler = (_e: any, data: any) => cb(data);
    ipcRenderer.on('pet:command', handler);
    return () => ipcRenderer.removeListener('pet:command', handler);
  }
};

contextBridge.exposeInMainWorld('pilotAPI', pilotAPI);
