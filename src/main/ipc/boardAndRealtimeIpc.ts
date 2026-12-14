import { ipcMain } from 'electron';
import type { ParallelTaskBoardManager } from '../agent/parallelTaskBoard';
import { containsMemorySecret, restoreMemory } from '../memory/memoryEngine';
import type { AppStore } from '../store/appStore';
import type { RealtimeScreenCompanion } from '../voice/realtimeCompanion';

export interface BoardAndRealtimeIpcDeps {
  store: AppStore;
  parallelBoard: ParallelTaskBoardManager;
  realtimeCompanion: RealtimeScreenCompanion;
  broadcastToAll: (channel: string, payload: unknown) => void;
}

/**
 * Registers IPC handlers for:
 * - Personal Memory & Scheduled Automations CRUD
 * - Parallel Task Board + Git Worktree Hunk Review & Commit
 * - Full-Duplex Realtime Voice + Live Screen Co-Reading
 */
export function registerBoardAndRealtimeIpc(deps: BoardAndRealtimeIpcDeps): void {
  const { store, parallelBoard, realtimeCompanion, broadcastToAll } = deps;

  // Memory & Automations IPC
  ipcMain.handle('pilot:add-memory', (_e, data: { category: any; content: string }) => {
    store.addMemory(data.category, data.content);
    const next = store.getSettings();
    broadcastToAll('pilot:settings-updated', next);
    return next;
  });

  ipcMain.handle('pilot:edit-memory', (_e, { id, content }: { id: string; content: string }) => {
    const clean = typeof content === 'string' ? content.trim().slice(0, 3000) : '';
    if (!clean) return store.getSettings();
    if (containsMemorySecret(clean)) throw new Error('记忆中不能保存敏感凭证。');
    const memories = (store.getSettings().memories ?? []).map((entry) =>
      entry.id === id ? { ...entry, content: clean, embedding: undefined, updatedAt: Date.now() } : entry
    );
    const settings = store.updateSettings({ memories });
    broadcastToAll('pilot:settings-updated', settings);
    return settings;
  });

  ipcMain.handle('pilot:restore-memory', (_e, id: string) => {
    const settings = store.updateSettings({ memories: restoreMemory(store.getSettings().memories ?? [], id) });
    broadcastToAll('pilot:settings-updated', settings);
    return settings;
  });

  ipcMain.handle('pilot:delete-memory', (_e, id: string) => {
    const next = store.deleteMemory(id);
    broadcastToAll('pilot:settings-updated', next);
    return next;
  });

  ipcMain.handle('pilot:upsert-automation', (_e, auto: any) => {
    const next = store.upsertAutomation(auto);
    broadcastToAll('pilot:settings-updated', next);
    return next;
  });

  ipcMain.handle('pilot:delete-automation', (_e, id: string) => {
    const next = store.deleteAutomation(id);
    broadcastToAll('pilot:settings-updated', next);
    return next;
  });

  // Parallel Task Board + Git Worktree Hunk Review & Commit IPC
  ipcMain.handle('pilot:parallel-get-state', () => parallelBoard.getState());
  ipcMain.handle('pilot:parallel-ai-split', (_e, goalPrompt: string) =>
    parallelBoard.aiSplitGoalIntoTasks(goalPrompt)
  );
  ipcMain.handle('pilot:parallel-dispatch', (_e, tasks: any[]) =>
    parallelBoard.dispatchTasks(tasks)
  );
  ipcMain.handle('pilot:parallel-refresh-diff', (_e, taskId: string) =>
    parallelBoard.refreshTaskDiff(taskId)
  );
  ipcMain.handle(
    'pilot:parallel-test-heal',
    (_e, params: { taskId: string; testCommand?: string }) =>
      parallelBoard.runManualTestAndHeal(params?.taskId, params?.testCommand)
  );
  ipcMain.handle(
    'pilot:parallel-commit-hunks',
    (_e, params: { taskId: string; selectedHunkIds: string[]; commitMessage: string }) =>
      parallelBoard.commitSelectedHunks(params)
  );
  ipcMain.handle('pilot:parallel-merge', (_e, taskId: string) =>
    parallelBoard.mergeTaskToWorkspace(taskId)
  );
  ipcMain.handle(
    'pilot:parallel-push-pr',
    (_e, params: { taskId: string; title?: string; body?: string }) =>
      parallelBoard.pushBranchAndCreatePr(params)
  );
  ipcMain.handle('pilot:parallel-cancel', (_e, taskId: string) =>
    parallelBoard.cancelTask(taskId)
  );
  ipcMain.handle('pilot:parallel-delete', (_e, taskId: string) =>
    parallelBoard.deleteTask(taskId, true)
  );
  ipcMain.handle('pilot:parallel-clear-finished', () => parallelBoard.clearFinishedTasks());

  // Full-Duplex Realtime Voice + Live Screen Co-Reading IPC
  ipcMain.handle('pilot:realtime-get-state', () => realtimeCompanion.getState());
  ipcMain.handle('pilot:realtime-start', (_e, opts?: any) => realtimeCompanion.startSession(opts));
  ipcMain.handle('pilot:realtime-stop', () => realtimeCompanion.stopSession());
  ipcMain.handle('pilot:realtime-update-options', (_e, patch: any) =>
    realtimeCompanion.updateOptions(patch || {})
  );
  ipcMain.handle('pilot:realtime-interrupt', (_e, isVoiceBargeIn = true) =>
    realtimeCompanion.interrupt(Boolean(isVoiceBargeIn))
  );
  ipcMain.handle('pilot:realtime-utterance-wav', (_e, wavBase64: string) =>
    realtimeCompanion.handleUtteranceWav(wavBase64)
  );
  ipcMain.handle('pilot:realtime-utterance-text', (_e, text: string) =>
    realtimeCompanion.handleTextUtterance(text)
  );
  ipcMain.handle('pilot:realtime-refresh-screen', () => realtimeCompanion.refreshScreenPreview());
}
