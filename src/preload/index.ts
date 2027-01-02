import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { parseSavePatchResult, parseTurnReview } from '../shared/turnReview';
import { createPromptSender } from './promptSubmission';
import { createSteeringSender } from './steeringSubmission';
import { detailUnavailable, isTerminalDetailTarget, parseTerminalDetailResult, type TerminalDetailResult } from '../shared/terminalDetail';
import type { TerminalTarget } from '../shared/terminalQuote';
import { parseRevealSource, parseSourcePreview, type SourceRequest } from '../shared/sourceReference';
import { isBranchOf, type ForkRequest } from '../shared/conversationBranch';
import { isArchivePage, isSessionId, isSessionChangeResult, type SessionChange } from '../shared/sessionHistory';
import type { AppSettings, CanonicalBundleStatus, CanonicalInstallResult, ChatQuickAction, ControlledBrowserCommand, ControlledBrowserState, CustomPetDraft, CustomPetProgress, MacSystemPermission } from '../shared/types';

import type { QueueChange, QueueResult, TaskStopTarget } from '../shared/turnQueue';
import { isLiveCommand, type LiveCommand } from '../shared/commandProgress';
import { isFileReview, parseChangeSelection, parseRevertResult, type ChangeSelection, type FileReview } from '../shared/fileReview';

interface GitView {
  sessionId?: string;
  scope: 'all' | 'unstaged' | 'staged' | 'base';
  baseRef?: string;
}

interface GitSelection extends GitView {
  file: string;
  revision: string;
}

const pilotAPI = {
  // File drag & drop path extraction (works across Electron 34+ on macOS & Windows)
  getFilePath(file: File): string {
    try {
      const filePath = webUtils.getPathForFile(file);
      // Only a native selection or drop carries a local path across the bridge.
      if (filePath) void ipcRenderer.invoke('pilot:chat-file-selected', filePath).catch(() => {});
      return filePath;
    } catch {
      return '';
    }
  },

  savePastedImage: (bytes: Uint8Array) => ipcRenderer.invoke('pilot:save-pasted-image', bytes),

  // App state & settings
  getInitState: () => ipcRenderer.invoke('pilot:get-init-state'),
  readTerminalDetail: async (target: TerminalTarget): Promise<TerminalDetailResult> => {
    if (!isTerminalDetailTarget(target)) return { ok: false, message: detailUnavailable };
    return parseTerminalDetailResult(await ipcRenderer.invoke('pilot:read-terminal-detail', target));
  },
  getLiveCommand: async (sessionId: string, messageId: string): Promise<LiveCommand | null> => {
    const result: unknown = await ipcRenderer.invoke('pilot:get-live-command', sessionId, messageId);
    return isLiveCommand(result) && result.sessionId === sessionId && result.messageId === messageId
      ? result : null;
  },
  onLiveCommand: (callback: (event: LiveCommand) => void) => {
    const receive = (_event: Electron.IpcRendererEvent, data: unknown) => {
      if (isLiveCommand(data)) callback(data);
    };
    ipcRenderer.on('pilot:live-command', receive);
    return () => ipcRenderer.removeListener('pilot:live-command', receive);
  },
  updateSettings: (patch: unknown) => ipcRenderer.invoke('pilot:update-settings', patch),
  generateCustomPet: (prompt: string, requestId: string): Promise<CustomPetDraft> =>
    ipcRenderer.invoke('pilot:generate-custom-pet', prompt, requestId),
  importCustomPet: (bytes: Uint8Array, description: string, requestId: string): Promise<CustomPetDraft> =>
    ipcRenderer.invoke('pilot:import-custom-pet', bytes, description, requestId),
  playPetAction: (action: string): Promise<boolean> => ipcRenderer.invoke('pilot:play-pet-action', action),
  cancelCustomPet: (requestId: string): Promise<void> => ipcRenderer.invoke('pilot:cancel-custom-pet', requestId),
  onCustomPetProgress: (callback: (progress: CustomPetProgress) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, progress: CustomPetProgress) => callback(progress);
    ipcRenderer.on('pilot:custom-pet-progress', handler);
    return () => ipcRenderer.removeListener('pilot:custom-pet-progress', handler);
  },
  saveCustomPet: (id: string, name: string, use: boolean, motion: unknown): Promise<AppSettings> =>
    ipcRenderer.invoke('pilot:save-custom-pet', id, name, use, motion),
  editSavedPetMotion: (id: string): Promise<CustomPetDraft> => ipcRenderer.invoke('pilot:edit-saved-pet-motion', id),
  updateSavedPetMotion: (id: string, motion: unknown): Promise<AppSettings> =>
    ipcRenderer.invoke('pilot:update-saved-pet-motion', id, motion),
  petMotionImage: (id: string): Promise<string> => ipcRenderer.invoke('pilot:pet-motion-image', id),
  removeSavedPetBackground: (id: string): Promise<AppSettings> => ipcRenderer.invoke('pilot:remove-saved-pet-background', id),
  pickWorkspaceDir: () => ipcRenderer.invoke('pilot:pick-workspace'),
  checkPermissions: () => ipcRenderer.invoke('pilot:check-permissions'),
  requestPermissions: (target: MacSystemPermission) => ipcRenderer.invoke('pilot:request-permissions', target),
  getAppBundleInfo: (): Promise<CanonicalBundleStatus> =>
    ipcRenderer.invoke('pilot:get-app-bundle-info'),
  installCanonicalApp: (opts?: { relaunch?: boolean; forceResign?: boolean }): Promise<CanonicalInstallResult> =>
    ipcRenderer.invoke('pilot:install-canonical-app', opts),
  cleanupDuplicateApps: (): Promise<{ ok: boolean; cleaned: string[] }> =>
    ipcRenderer.invoke('pilot:cleanup-duplicate-apps'),
  resolveContactChoice: (
    sessionId: string,
    choice: NonNullable<ChatQuickAction['contactChoice']>
  ): Promise<{ ok: boolean; sessionId?: string; executionId?: string; error?: string }> =>
    ipcRenderer.invoke('pilot:resolve-contact-choice', { sessionId, choice }),
  revealRunningApp: (): Promise<{ ok: boolean; path: string }> => ipcRenderer.invoke('pilot:reveal-running-app'),
  relaunchApp: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('pilot:relaunch-app'),
  hideSpotlight: () => ipcRenderer.invoke('pilot:spotlight-hide'),
  resizeSpotlight: (height: number) => ipcRenderer.invoke('pilot:spotlight-resize', height),
  openWorkbenchFromSpotlight: (sessionId?: string) => ipcRenderer.invoke('pilot:spotlight-open-workbench', sessionId),
  onSpotlightOpen: (callback: (payload: any) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: any) => callback(payload);
    ipcRenderer.on('pilot:spotlight-open', handler);
    return () => ipcRenderer.removeListener('pilot:spotlight-open', handler);
  },
  checkWorkspaceAccess: () => ipcRenderer.invoke('pilot:check-workspace-access'),
  offlineModelStatus: (config?: { localTextModelPath?: string; localImageModelPath?: string }) =>
    ipcRenderer.invoke('pilot:offline-model-status', config),
  installOfflineVision: (): Promise<{ ok: boolean; filePath?: string; sizeBytes?: number; error?: string }> =>
    ipcRenderer.invoke('pilot:install-offline-vision'),
  onOfflineVisionProgress: (callback: (progress: { percent: number; receivedMb: number; totalMb: number; status: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, progress: any) => callback(progress);
    ipcRenderer.on('pilot:offline-vision-progress', handler);
    return () => ipcRenderer.removeListener('pilot:offline-vision-progress', handler);
  },
  chooseOfflineModel: (kind: 'text' | 'image') => ipcRenderer.invoke('pilot:choose-offline-model', kind),
  modelVersionStatus: () => ipcRenderer.invoke('pilot:model-version-status'),
  installModelVersion: () => ipcRenderer.invoke('pilot:install-model-version'),
  cancelModelVersion: () => ipcRenderer.invoke('pilot:cancel-model-version'),
  changeModelVersion: (kind: 'text' | 'image', action: 'rollback' | 'bundled') =>
    ipcRenderer.invoke('pilot:change-model-version', kind, action),
  detectModels: (params: unknown) => ipcRenderer.invoke('pilot:detect-models', params),
  testGrounder: (params: unknown) => ipcRenderer.invoke('pilot:test-grounder', params),
  openControlledBrowser: () => ipcRenderer.invoke('pilot:open-controlled-browser'),
  controlledBrowserAction: (command: ControlledBrowserCommand) => ipcRenderer.invoke('pilot:controlled-browser-action', command),
  getExternalBrowserStatus: () => ipcRenderer.invoke('pilot:browser-external-status'),
  launchWorkBrowser: (opts?: { browserId?: string; startUrl?: string }) => ipcRenderer.invoke('pilot:browser-launch-work-chrome', opts),
  attachExternalBrowserTab: (tabIdOrQuery: string) => ipcRenderer.invoke('pilot:browser-attach-external-tab', tabIdOrQuery),
  detachExternalBrowser: () => ipcRenderer.invoke('pilot:browser-detach-external'),
  onControlledBrowserUpdate: (callback: (state: ControlledBrowserState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, status: ControlledBrowserState) => callback(status);
    ipcRenderer.on('pilot:controlled-browser-state', handler);
    return () => ipcRenderer.removeListener('pilot:controlled-browser-state', handler);
  },
  previewSource: async (request: SourceRequest) =>
    parseSourcePreview(await ipcRenderer.invoke('pilot:preview-source', request)),
  revealSource: async (request: SourceRequest) =>
    parseRevealSource(await ipcRenderer.invoke('pilot:reveal-source', request)),
  reviewTurnChanges: async (sessionId: string, messageId: string) =>
    parseTurnReview(await ipcRenderer.invoke('pilot:review-turn-changes', { sessionId, messageId })),
  saveTurnPatch: async (sessionId: string, messageId: string, revision: string) =>
    parseSavePatchResult(await ipcRenderer.invoke('pilot:save-turn-patch', { sessionId, messageId, revision })),
  reviewFileChange: async (sessionId: string, diffId: string): Promise<FileReview> => {
    const result: unknown = await ipcRenderer.invoke('pilot:review-file-change', { sessionId, diffId });
    if (!isFileReview(result)) throw new Error('变更记录不完整，请刷新后重试。');
    return result;
  },
  revertFileSnapshot: async (sessionId: string, diffId: string) =>
    parseRevertResult(await ipcRenderer.invoke('pilot:revert-snapshot', { sessionId, diffId })),
  applyChangeSelection: async (sessionId: string, diffId: string, selection: ChangeSelection) =>
    parseRevertResult(await ipcRenderer.invoke('pilot:apply-change-selection', {
      sessionId, diffId, selection: parseChangeSelection(selection)
    })),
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
  generateApiPlugin: (params: unknown) => ipcRenderer.invoke('pilot:generate-api-plugin', params),
  saveDistilledWorkflow: (workflow: unknown) => ipcRenderer.invoke('pilot:save-distilled-workflow', workflow),
  getEntityGraph: () => ipcRenderer.invoke('pilot:entity-graph-get'),
  deleteEntityGraphNode: (nodeId: string) => ipcRenderer.invoke('pilot:entity-graph-delete-node', nodeId),
  deleteEntityGraphEdge: (params: { fromId: string; toId: string; relation?: string }) =>
    ipcRenderer.invoke('pilot:entity-graph-delete-edge', params),
  addEntityGraphAlias: (params: { nodeId: string; alias: string }) =>
    ipcRenderer.invoke('pilot:entity-graph-add-alias', params),
  previewPresentation: (params: import('../shared/presentation').PresentationTarget):
    Promise<import('../shared/presentation').PresentationPreview> => ipcRenderer.invoke('pilot:preview-presentation', params),
  previewChatFile: (request: import('../shared/chatPreview').PreviewRequest):
    Promise<import('../shared/chatPreview').ChatPreview> => ipcRenderer.invoke('pilot:chat-file-preview', request),
  locateDelivery: (target:{sessionId:string;messageId:string;file:string}):Promise<boolean> => ipcRenderer.invoke('pilot:locate-delivery',target),
  revealChatFile: (request: import('../shared/chatPreview').PreviewTarget): Promise<boolean> =>
    ipcRenderer.invoke('pilot:chat-file-reveal', request),
  previewArtifactInline: (params: { sessionId: string; file: string }) =>
    ipcRenderer.invoke('pilot:preview-artifact-inline', params),
  getTelemetrySummary: () => ipcRenderer.invoke('pilot:telemetry-summary'),
  clearTelemetry: () => ipcRenderer.invoke('pilot:telemetry-clear'),
  getHardwareBrainProfile: () => ipcRenderer.invoke('pilot:hardware-brain-profile'),
  getClipboardHistory: (params?: { query?: string; limit?: number }) =>
    ipcRenderer.invoke('pilot:clipboard-history', params),
  clearClipboardHistory: () => ipcRenderer.invoke('pilot:clipboard-history-clear'),
  listUndoTransactions: (limit?: number) => ipcRenderer.invoke('pilot:undo-ledger-list', limit),
  rollbackUndoTransaction: (txId?: string) => ipcRenderer.invoke('pilot:undo-ledger-rollback', txId),
  createNaturalAutomation: (sentence: string) =>
    ipcRenderer.invoke('pilot:automation-studio-create-nl', sentence),
  exportPersonalBackup: (passphrase?: string) => ipcRenderer.invoke('pilot:backup-export', passphrase),
  importPersonalBackup: (passphrase?: string) => ipcRenderer.invoke('pilot:backup-import', passphrase),
  deleteLocalPlugin: (id: string) => ipcRenderer.invoke('pilot:delete-local-plugin', id),
  openPluginsFolder: () => ipcRenderer.invoke('pilot:open-plugins-folder'),

  // Local RAG Knowledge Base
  kbPickSource: (kind: 'folder' | 'file') => ipcRenderer.invoke('pilot:kb-pick-source', kind),
  kbAddPath: (targetPath: string) => ipcRenderer.invoke('pilot:kb-add-path', targetPath),
  kbPresetFolders: (): Promise<Array<{ label: string; path: string; icon: string }>> =>
    ipcRenderer.invoke('pilot:kb-preset-folders'),
  kbRemoveSource: (sourceId: string) => ipcRenderer.invoke('pilot:kb-remove-source', sourceId),
  kbOpenSource: (chunkId: string): Promise<string> => ipcRenderer.invoke('pilot:kb-open-source', chunkId),
  kbSearch: (query: string) => ipcRenderer.invoke('pilot:kb-search', query),

  // Teach-by-Demonstration Recorder
  demoStart: () => ipcRenderer.invoke('pilot:demo-start'),
  demoAddNote: (note: string) => ipcRenderer.invoke('pilot:demo-note', note),
  demoStop: (taskHint?: string) => ipcRenderer.invoke('pilot:demo-stop', taskHint),
  demoReplay: (skillId: string, values?: Record<string, string>) => ipcRenderer.invoke('pilot:demo-replay', skillId, values),

  // Offline Voice ASR & Global Selection Companion
  transcribeAudio: (wavBase64: string) => ipcRenderer.invoke('pilot:transcribe-audio', wavBase64),
  getAmbientContext: () => ipcRenderer.invoke('pilot:get-ambient-context'),
  listDisplays: () => ipcRenderer.invoke('pilot:list-displays'),
  runSelectionAction: (kind: string) => ipcRenderer.send('pilot:selection-action', kind),
  hideSelectionToolbar: () => ipcRenderer.send('pilot:selection-hide'),
  sendSelectionToWorkbench: () => ipcRenderer.send('pilot:selection-to-workbench'),

  // P2-A: Parallel Task Board & Git Worktree Review/Commit
  parallelGetState: () => ipcRenderer.invoke('pilot:parallel-get-state'),
  parallelAiSplit: (goalPrompt: string) => ipcRenderer.invoke('pilot:parallel-ai-split', goalPrompt),
  parallelDispatch: (tasks: unknown[]) => ipcRenderer.invoke('pilot:parallel-dispatch', tasks),
  parallelRefreshDiff: (taskId: string) => ipcRenderer.invoke('pilot:parallel-refresh-diff', taskId),
  parallelTestHeal: (taskId: string, testCommand?: string) =>
    ipcRenderer.invoke('pilot:parallel-test-heal', { taskId, testCommand }),
  parallelCommitHunks: (params: {
    taskId: string;
    selectedHunkIds: string[];
    commitMessage: string;
  }) => ipcRenderer.invoke('pilot:parallel-commit-hunks', params),
  parallelMerge: (taskId: string) => ipcRenderer.invoke('pilot:parallel-merge', taskId),
  parallelPushPr: (params: { taskId: string; title?: string; body?: string }) =>
    ipcRenderer.invoke('pilot:parallel-push-pr', params),
  parallelCancel: (taskId: string) => ipcRenderer.invoke('pilot:parallel-cancel', taskId),
  parallelDelete: (taskId: string) => ipcRenderer.invoke('pilot:parallel-delete', taskId),
  parallelClearFinished: () => ipcRenderer.invoke('pilot:parallel-clear-finished'),
  onParallelUpdate: (cb: (state: any) => void) => {
    const handler = (_e: any, data: any) => cb(data);
    ipcRenderer.on('pilot:parallel-updated', handler);
    return () => ipcRenderer.removeListener('pilot:parallel-updated', handler);
  },

  // P2-B: Full-Duplex Realtime Voice + Screen Co-Reading
  realtimeGetState: () => ipcRenderer.invoke('pilot:realtime-get-state'),
  realtimeStart: (opts?: unknown) => ipcRenderer.invoke('pilot:realtime-start', opts),
  realtimeStop: () => ipcRenderer.invoke('pilot:realtime-stop'),
  realtimeUpdateOptions: (patch: unknown) => ipcRenderer.invoke('pilot:realtime-update-options', patch),
  realtimeInterrupt: (isVoiceBargeIn = true) =>
    ipcRenderer.invoke('pilot:realtime-interrupt', isVoiceBargeIn),
  realtimeUtteranceWav: (wavBase64: string) =>
    ipcRenderer.invoke('pilot:realtime-utterance-wav', wavBase64),
  realtimeUtteranceText: (text: string) =>
    ipcRenderer.invoke('pilot:realtime-utterance-text', text),
  realtimeRefreshScreen: () => ipcRenderer.invoke('pilot:realtime-refresh-screen'),
  realtimeClearHistory: () => ipcRenderer.invoke('pilot:realtime-clear-history'),
  onRealtimeUpdate: (cb: (state: any) => void) => {
    const handler = (_e: any, data: any) => cb(data);
    ipcRenderer.on('pilot:realtime-updated', handler);
    return () => ipcRenderer.removeListener('pilot:realtime-updated', handler);
  },

  // Auto-Updater & Distribution
  checkForUpdates: (feedUrl?: string) => ipcRenderer.invoke('pilot:check-updates', feedUrl),
  downloadUpdate: () => ipcRenderer.invoke('pilot:download-update'),
  cancelUpdateDownload: () => ipcRenderer.invoke('pilot:cancel-update-download'),
  installDownloadedUpdate: () => ipcRenderer.invoke('pilot:install-downloaded-update'),
  onUpdaterUpdated: (cb: (state: any) => void) => {
    const handler = (_e: unknown, state: any) => cb(state);
    ipcRenderer.on('pilot:updater-updated', handler);
    return () => ipcRenderer.removeListener('pilot:updater-updated', handler);
  },
  openDistFolder: () => ipcRenderer.invoke('pilot:open-dist-folder'),

  // Offline License Activation
  getLicenseStatus: () => ipcRenderer.invoke('pilot:license-status'),
  importLicenseRevocations: () => ipcRenderer.invoke('pilot:license-import-revocations'),
  activateLicense: (code: string) => ipcRenderer.invoke('pilot:license-activate', code),
  deactivateLicense: () => ipcRenderer.invoke('pilot:license-deactivate'),
  onLicenseUpdate: (cb: (status: any) => void) => {
    const handler = (_e: any, data: any) => cb(data);
    ipcRenderer.on('pilot:license-updated', handler);
    return () => ipcRenderer.removeListener('pilot:license-updated', handler);
  },

  todoAdd: (params: unknown) => ipcRenderer.invoke('pilot:todo-add', params),
  todoToggle: (id: string) => ipcRenderer.invoke('pilot:todo-toggle', id),
  todoDelete: (id: string) => ipcRenderer.invoke('pilot:todo-delete', id),
  clipboardClear: () => ipcRenderer.invoke('pilot:clipboard-clear'),
  copyText: (text: string): Promise<void> => ipcRenderer.invoke('pilot:copy-text', text),
  exportDocument: (params: unknown) => ipcRenderer.invoke('pilot:export-document', params),
  saveArtifactFile: (params: unknown) => ipcRenderer.invoke('pilot:save-artifact-file', params),

  // Agent sessions & execution
  getRemoteChannels: () => ipcRenderer.invoke('pilot:remote-channels'),
  saveRemoteChannel: (params: import('../shared/types').RemoteChannelUpdate) => ipcRenderer.invoke('pilot:save-remote-channel', params),
  startRemotePairing: (params: {
    provider: 'telegram' | 'feishu' | 'wecom';
    appId?: string;
    secret?: string;
    profile?: import('../shared/types').RemoteChannelUpdate['profile'];
    brief?: boolean;
    progressScreens?: boolean;
  }) => ipcRenderer.invoke('pilot:remote-pairing-start', params),
  getRemotePairingStatus: (provider: 'telegram' | 'feishu' | 'wecom') =>
    ipcRenderer.invoke('pilot:remote-pairing-status', provider),
  cancelRemotePairing: (provider: 'telegram' | 'feishu' | 'wecom') =>
    ipcRenderer.invoke('pilot:remote-pairing-cancel', provider),
  getMobileBridgeStatus: () => ipcRenderer.invoke('pilot:mobile-bridge-status'),
  startMobileBridge: (opts?: { port?: number; publicBaseUrl?: string }) =>
    ipcRenderer.invoke('pilot:mobile-bridge-start', opts),
  rotateMobileBridgeToken: () => ipcRenderer.invoke('pilot:mobile-bridge-rotate'),
  stopMobileBridge: () => ipcRenderer.invoke('pilot:mobile-bridge-stop'),
  saveMorningBrief: (params: import('../shared/types').MorningBriefSettings) => ipcRenderer.invoke('pilot:save-morning-brief', params),
  runMorningBrief: (params?: import('../shared/types').MorningBriefSettings) => ipcRenderer.invoke('pilot:run-morning-brief', params),
  getMailConnection: () => ipcRenderer.invoke('pilot:mail-connection'),
  saveMailConnection: (input: import('../shared/types').MailConnectorSettings) => ipcRenderer.invoke('pilot:save-mail-connection', input),
  setSessionGoal: (params: { sessionId?: string; goal: string }) => ipcRenderer.invoke('pilot:set-session-goal', params),
  previewGeneratedImage: (params: { sessionId: string; file: string }) => ipcRenderer.invoke('pilot:preview-generated-image', params),
  revealArtifact: (params: { sessionId: string; file: string }) => ipcRenderer.invoke('pilot:reveal-artifact', params),
  createSession: (title?: string) => ipcRenderer.invoke('pilot:create-session', title),
  deleteSession: (id: string) => ipcRenderer.invoke('pilot:delete-session', id),
  selectSession: (id: string) => ipcRenderer.invoke('pilot:select-session', id),
  archivedSessions: async (cursor?: string) => {
    const page: unknown = await ipcRenderer.invoke('pilot:archived-sessions', cursor);
    if (!isArchivePage(page)) throw new Error('无法读取归档，请稍后重试。');
    return page;
  },
  manageSession: async (change: SessionChange) => {
    const result: unknown = await ipcRenderer.invoke('pilot:manage-session', change);
    if (!isSessionChangeResult(result, change)) throw new Error('会话更新未能确认，请检查列表。');
    return result;
  },
  onSessionsArchived: (callback: (ids: string[]) => void) => {
    const receive = (_event: Electron.IpcRendererEvent, ids: unknown) => {
      if (Array.isArray(ids) && ids.every(isSessionId)) callback(ids);
    };
    ipcRenderer.on('pilot:sessions-archived', receive);
    return () => ipcRenderer.removeListener('pilot:sessions-archived', receive);
  },
  compactSession: (id: string) => ipcRenderer.invoke('pilot:compact-session', id),
  sendAgentPrompt: createPromptSender((channel, params) => ipcRenderer.invoke(channel, params)),
  prepareLocalChat: () => ipcRenderer.invoke('pilot:prepare-local-chat'),
  loadWorkbenchDrafts: () => ipcRenderer.invoke('pilot:load-workbench-drafts'),
  saveWorkbenchDrafts: (archive: unknown, flush?: boolean) => ipcRenderer.invoke('pilot:save-workbench-drafts', archive, flush),
  getPromptReceipt: (params: unknown) => ipcRenderer.invoke('pilot:prompt-receipt', params),
  planResearch: (question: string) => ipcRenderer.invoke('pilot:plan-research', question),
  getCanvas: () => ipcRenderer.invoke('pilot:canvas-get'),
  canvasImage: (id: string) => ipcRenderer.invoke('pilot:canvas-image', id),
  changeCanvas: (change: import('../shared/types').CanvasChange) => ipcRenderer.invoke('pilot:canvas-change', change),
  canvasSelection: (action: 'synthesize' | 'parallel', ids: string[]) => ipcRenderer.invoke('pilot:canvas-selection', action, ids),
  onCanvasUpdate: (cb: (state: import('../shared/types').CanvasState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, value: import('../shared/types').CanvasState) => cb(value);
    ipcRenderer.on('pilot:canvas-update', listener);
    return () => ipcRenderer.removeListener('pilot:canvas-update', listener);
  },
  resumeTask: (sessionId: string, assistantMessageId: string) => ipcRenderer.invoke('pilot:resume-task', { sessionId, assistantMessageId }),
  reopenCheckpointPage: (sessionId: string, assistantMessageId: string) =>
    ipcRenderer.invoke('pilot:reopen-checkpoint-page', { sessionId, assistantMessageId }),
  backgroundTasks: () => ipcRenderer.invoke('pilot:background-tasks'),
  markTaskResultsRead: async (targets: { id: string; sessionId: string; outcomeId: string }[]): Promise<boolean> =>
    (await ipcRenderer.invoke('pilot:mark-task-results-read', targets)) === true,
  getQueuedTurns: (sessionId: string): Promise<QueueResult> => ipcRenderer.invoke('pilot:get-queued-turns', sessionId),
  changeQueuedTurn: (input: QueueChange): Promise<QueueResult> => ipcRenderer.invoke('pilot:change-queued-turn', input),
  onBackgroundTasks: (cb: (tasks: unknown) => void) => {
    const listen = (_: Electron.IpcRendererEvent, tasks: unknown) => cb(tasks);
    ipcRenderer.on('pilot:background-updated', listen);
    return () => ipcRenderer.removeListener('pilot:background-updated', listen);
  },
  cancelBackgroundTask: (id: string, target: TaskStopTarget): Promise<boolean> =>
    ipcRenderer.invoke('pilot:cancel-background-task', id, target),
  personalEventStatus: () => ipcRenderer.invoke('pilot:personal-event-status'),
  pickEventFolder: () => ipcRenderer.invoke('pilot:pick-event-folder'),
  saveEventRule: (rule: unknown) => ipcRenderer.invoke('pilot:save-event-rule', rule),
  deleteEventRule: (id: string) => ipcRenderer.invoke('pilot:delete-event-rule', id),
  recordRegression: (sessionId: string, messageId: string) => ipcRenderer.invoke('pilot:record-regression', { sessionId, messageId }),
  forgetHarnessExperience: (sessionId: string, messageId: string): Promise<boolean> =>
    ipcRenderer.invoke('pilot:forget-harness-experience', { sessionId, messageId }),
  harnessStatus: (): Promise<unknown> => ipcRenderer.invoke('pilot:harness-status'),
  suspendHarnessPolicy: (id: string): Promise<boolean> => ipcRenderer.invoke('pilot:suspend-harness-policy', id),
  clearHarnessPolicies: (): Promise<boolean> => ipcRenderer.invoke('pilot:clear-harness-policies'),
  exportRegressions: () => ipcRenderer.invoke('pilot:export-regressions'),
  auditArtifact: (sessionId: string, file: string) => ipcRenderer.invoke('pilot:audit-artifact', { sessionId, file }),
  editMemory: (id: string, content: string) => ipcRenderer.invoke('pilot:edit-memory', { id, content }),
  restoreMemory: (id: string) => ipcRenderer.invoke('pilot:restore-memory', id),
  flagWrongAction: (sessionId: string, messageId: string, wrong: boolean, toolCallId?: string) =>
    ipcRenderer.invoke('pilot:flag-wrong-action', { sessionId, messageId, wrong, toolCallId }),
  stopAgentRun: (sessionId?: string, assistantMessageId?: string): Promise<boolean> =>
    ipcRenderer.invoke('pilot:stop-run', sessionId, assistantMessageId),
  steerAgentRun: createSteeringSender((channel, input) => ipcRenderer.invoke(channel, input)),
  resolveApproval: async (id: string, approved: boolean, opts?: { rememberPrefix?: boolean; hunkDecisions?: Record<string, unknown> }): Promise<boolean> =>
    (await ipcRenderer.invoke('pilot:resolve-approval', { id, approved, rememberPrefix: opts?.rememberPrefix, hunkDecisions: opts?.hunkDecisions })) === true,
  listExecPolicyRules: () => ipcRenderer.invoke('pilot:execpolicy-list'),
  saveExecPolicyRule: (rule: { prefix: string; effect: 'allow' | 'prompt' | 'deny'; reason?: string; scope?: 'project' | 'user' }) =>
    ipcRenderer.invoke('pilot:execpolicy-save', rule),
  deleteExecPolicyRule: (id: string, scope?: 'project' | 'user') =>
    ipcRenderer.invoke('pilot:execpolicy-delete', { id, scope }),
  listLifecycleHooks: () => ipcRenderer.invoke('pilot:hooks-list'),
  saveLifecycleHook: (rule: {
    id?: string;
    event: 'SessionStart' | 'UserPromptSubmit' | 'PreToolUse' | 'PostToolUse' | 'PreCompact' | 'SubagentStop' | 'Stop' | 'Notification';
    matcher?: string;
    command: string;
    blocking?: boolean;
    scope?: 'project' | 'user';
  }) => ipcRenderer.invoke('pilot:hooks-save', rule),
  deleteLifecycleHook: (id: string, scope?: 'project' | 'user') =>
    ipcRenderer.invoke('pilot:hooks-delete', { id, scope }),
  discoverAgentSkills: (scope?: { sessionId?: string; cwd?: string }) => ipcRenderer.invoke('pilot:skills-discover', scope),
  listClaudeCommands: () => ipcRenderer.invoke('pilot:claude-commands-list'),
  listProjectMemory: () => ipcRenderer.invoke('pilot:project-memory-list'),
  readProjectMemory: (data: { topic: string; scope?: 'user' | 'repo' }) =>
    ipcRenderer.invoke('pilot:project-memory-read', data),
  saveProjectMemory: (data: {
    topic: string;
    title: string;
    summary?: string;
    content: string;
    category?: 'architecture' | 'debugging' | 'preferences' | 'workflow' | 'decision' | 'general';
    scope?: 'user' | 'repo';
  }) => ipcRenderer.invoke('pilot:project-memory-save', data),
  deleteProjectMemory: (data: { topic: string; scope?: 'user' | 'repo' }) =>
    ipcRenderer.invoke('pilot:project-memory-delete', data),
  listTurnCheckpoints: (data: { sessionId: string }) =>
    ipcRenderer.invoke('pilot:turn-checkpoints-list', data),
  recordTurnCheckpoint: (data: { sessionId: string; label: string }) =>
    ipcRenderer.invoke('pilot:turn-checkpoint-record', data),
  rewindTurn: (data: { sessionId: string; messageId: string; mode: 'both' | 'code_only' | 'chat_only' }) =>
    ipcRenderer.invoke('pilot:turn-rewind', data),
  runDoctor: (data?: { cwd?: string }) => ipcRenderer.invoke('pilot:doctor-run', data),
  mapPermissionMode: (data: { mode: string }) => ipcRenderer.invoke('pilot:permission-mode-map', data),
  queryAuditTrail: (data?: { sessionId?: string; category?: string; status?: string; limit?: number }) =>
    ipcRenderer.invoke('pilot:audit-trail-query', data),
  listPatrolJobs: () => ipcRenderer.invoke('pilot:patrol-list'),
  runPatrolJobNow: (id: string) => ipcRenderer.invoke('pilot:patrol-run-now', id),
  togglePatrolJob: (data: { id: string; enabled: boolean }) => ipcRenderer.invoke('pilot:patrol-toggle', data),
  getPatrolDaemonStatus: () => ipcRenderer.invoke('pilot:patrol-daemon-status'),
  listAutomationInbox: (filter?: { status?: string; limit?: number }) =>
    ipcRenderer.invoke('pilot:inbox-list', filter),
  updateAutomationInboxStatus: (data: { id: string; status: string }) =>
    ipcRenderer.invoke('pilot:inbox-status', data),
  mergeAutomationInboxWorktree: (id: string) =>
    ipcRenderer.invoke('pilot:inbox-merge', id),
  savePatrolJob: (data: { id?: string; name: string; schedule: string; prompt: string; workspaceDir?: string; enabled?: boolean; notifyChannel?: string }) =>
    ipcRenderer.invoke('pilot:patrol-save', data),
  deletePatrolJob: (id: string) => ipcRenderer.invoke('pilot:patrol-delete', id),
  cloudSyncPush: (data: { target: string; passphrase: string; sshKey?: string }) =>
    ipcRenderer.invoke('pilot:cloud-sync-push', data),
  cloudSyncPull: (data: { target: string; passphrase: string; sshKey?: string }) =>
    ipcRenderer.invoke('pilot:cloud-sync-pull', data),
  exportSessionHtml: (data: { sessionId: string; outputDir?: string; reveal?: boolean }) =>
    ipcRenderer.invoke('pilot:export-session-html', data),
  compactSessionFocused: (data: { sessionId: string; focus?: string; keepRecentCount?: number }) =>
    ipcRenderer.invoke('pilot:compact-session-focused', data),
  listOfflineModelCatalog: () => ipcRenderer.invoke('pilot:offline-model-catalog'),
  downloadOfflineModel: (data: { id: string; customUrl?: string; expectedSha256?: string }) =>
    ipcRenderer.invoke('pilot:offline-model-download', data),
  cancelOfflineModelDownload: (id: string) => ipcRenderer.invoke('pilot:offline-model-cancel', id),
  onOfflineModelProgress: (cb: (info: any) => void) => {
    const handler = (_e: unknown, info: any) => cb(info);
    ipcRenderer.on('pilot:offline-model-progress', handler);
    return () => ipcRenderer.removeListener('pilot:offline-model-progress', handler);
  },
  listBackgroundSubagents: () => ipcRenderer.invoke('pilot:bg-subagent-list'),
  getBackgroundSubagentOutput: (data: { taskId: string; offset?: number; waitMs?: number }) =>
    ipcRenderer.invoke('pilot:bg-subagent-output', data),
  stopBackgroundSubagent: (taskId: string) => ipcRenderer.invoke('pilot:bg-subagent-stop', taskId),
  prepareHunkReview: (data: { patchText: string; permissionMode?: string }) =>
    ipcRenderer.invoke('pilot:hunk-review-prepare', data),
  applyHunkDecisions: (data: { approvalId?: string; sessionId?: string; messageId?: string; patchText: string; decisions: Record<string, unknown>; cwd?: string; dryRun?: boolean }) =>
    ipcRenderer.invoke('pilot:hunk-review-apply', data),
  startInteractivePty: (data: { command: string; args?: string[]; cwd?: string }) =>
    ipcRenderer.invoke('pilot:pty-interactive-start', data),
  writeInteractivePty: (data: { sessionId: string; input: string; appendNewline?: boolean }) =>
    ipcRenderer.invoke('pilot:pty-interactive-write', data),
  readInteractivePty: (data: { sessionId: string; maxLines?: number }) =>
    ipcRenderer.invoke('pilot:pty-interactive-read', data),
  signalInteractivePty: (data: { sessionId: string; signal?: 'SIGINT' | 'SIGTERM' }) =>
    ipcRenderer.invoke('pilot:pty-interactive-signal', data),
  mcpReadResource: (data: { uri?: string; server?: string }): Promise<string> =>
    ipcRenderer.invoke('pilot:mcp-read-resource', data),
  mcpGetPrompt: (data: { name?: string; arguments?: Record<string, string>; server?: string }): Promise<string> =>
    ipcRenderer.invoke('pilot:mcp-get-prompt', data),
  listMentionFiles: (data?: { query?: string; cwd?: string; sessionId?: string }): Promise<string[]> =>
    ipcRenderer.invoke('pilot:mention-files', data),
  inspectCodexConfig: () => ipcRenderer.invoke('pilot:codex-config-inspect'),
  initCodexProject: (data?: { force?: boolean }) => ipcRenderer.invoke('pilot:codex-project-init', data),
  openAgentSkillsDir: (dir?: string) => ipcRenderer.invoke('pilot:skills-open-dir', dir),
  mergeWorktreePatch: (data: { patchPath: string; worktreePath?: string; threeWay?: boolean; repoDir?: string }) =>
    ipcRenderer.invoke('pilot:worktree-merge', data),
  discardWorktreePatch: (data: { patchPath?: string; worktreePath?: string; repoDir?: string }) =>
    ipcRenderer.invoke('pilot:worktree-discard', data),
  listWorkspaceGitChanges: (data: GitView) => ipcRenderer.invoke('pilot:git-diff-list', data),
  getWorkspaceFileGitDiff: (data: GitView & { file: string }) =>
    ipcRenderer.invoke('pilot:git-diff-file', data),
  revertWorkspaceFile: (data: GitSelection) => ipcRenderer.invoke('pilot:git-diff-revert', data),
  stageWorkspaceFile: (data: GitSelection & { unstage: boolean }) =>
    ipcRenderer.invoke('pilot:git-diff-stage', data),
  forkSession: async (data: ForkRequest) => {
    const result: unknown = await ipcRenderer.invoke('pilot:fork-session', data);
    if (!isBranchOf(result, data)) throw new Error('未能核对分支来源，请检查会话列表。');
    return result;
  },
  createWorktreeSession: (data?: { title?: string; branchSlug?: string; baseDir?: string }) =>
    ipcRenderer.invoke('pilot:session-worktree-create', data),
  inspectSessionWorktree: (sessionId: string) =>
    ipcRenderer.invoke('pilot:session-worktree-inspect', sessionId),
  mergeSessionWorktree: (data: { sessionId: string; cleanupAfterMerge?: boolean; threeWay?: boolean }) =>
    ipcRenderer.invoke('pilot:session-worktree-merge', data),
  removeSessionWorktree: (data: { sessionId: string; deleteBranch?: boolean }) =>
    ipcRenderer.invoke('pilot:session-worktree-remove', data),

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
  onPetHostTick: (cb: (tick: any) => void) => {
    const handler = (_e: any, data: any) => cb(data);
    ipcRenderer.on('pet:host-tick', handler);
    return () => ipcRenderer.removeListener('pet:host-tick', handler);
  },
  onClipboardUpdate: (cb: (items: any[]) => void) => {
    const handler = (_e: any, data: any) => cb(data);
    ipcRenderer.on('pilot:clipboard-updated', handler);
    return () => ipcRenderer.removeListener('pilot:clipboard-updated', handler);
  },
  onPetCommand: (cb: (cmd: any) => void) => {
    const handler = (_e: any, data: any) => cb(data);
    ipcRenderer.on('pet:command', handler);
    return () => ipcRenderer.removeListener('pet:command', handler);
  }
};

contextBridge.exposeInMainWorld('pilotAPI', pilotAPI);
