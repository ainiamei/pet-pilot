import path from 'node:path';
import { app, ipcMain } from 'electron';
import { isSessionId } from '../../shared/sessionHistory';
import { mentionDirectory } from '../agent/contextMentions';
import type { AppStore } from '../store/appStore';
import {
  getFileGitDiff,
  getWorkspaceGitChanges,
  revertWorkspaceFile,
  stageWorkspaceFile
} from '../agent/gitDiffWorkbench';

interface GitReviewDeps {
  store: Pick<AppStore, 'getSession' | 'getSettings'>;
  canManageSessions?: (event: Electron.IpcMainInvokeEvent) => boolean;
}

export function registerGitReviewIpc(deps: GitReviewDeps): void {
  const { store } = deps;
  function gitView(event: Electron.IpcMainInvokeEvent, data: unknown) {
    if (!deps.canManageSessions?.(event) || !data || typeof data !== 'object' || 'cwd' in data) {
      throw new Error('请从工作台打开本次会话的改动。');
    }
    const id = 'sessionId' in data ? data.sessionId : undefined;
    const session = isSessionId(id) ? store.getSession(id) : undefined;
    if (id !== undefined && !session) throw new Error('会话已变化，请重新打开改动。');
    const cwd = mentionDirectory(session, store.getSettings().workspaceDir);
    const scope = 'scope' in data ? data.scope : undefined;
    if (scope !== 'all' && scope !== 'unstaged' && scope !== 'staged' && scope !== 'base')
      throw new Error('请选择有效的审阅范围。');
    const baseRef = 'baseRef' in data && typeof data.baseRef === 'string' ? data.baseRef : undefined;
    return { cwd, scope, baseRef } as const;
  }

  function gitSelection(event: Electron.IpcMainInvokeEvent, data: unknown) {
    const view = gitView(event, data);
    if (
      !data ||
      typeof data !== 'object' ||
      !('file' in data) ||
      typeof data.file !== 'string' ||
      !('revision' in data) ||
      typeof data.revision !== 'string' ||
      !data.revision ||
      view.scope === 'base'
    )
      throw new Error('请先查看当前文件的改动。');
    return { ...view, file: data.file, revision: data.revision };
  }

  ipcMain.handle('pilot:git-diff-list', (event, data: unknown) => {
    const { cwd, scope, baseRef } = gitView(event, data);
    return getWorkspaceGitChanges(cwd, scope, baseRef);
  });

  ipcMain.handle('pilot:git-diff-file', (event, data: unknown) => {
    const { cwd, scope, baseRef } = gitView(event, data);
    if (!data || typeof data !== 'object' || !('file' in data) || typeof data.file !== 'string')
      throw new Error('请选择需要审阅的文件。');
    return getFileGitDiff(cwd, data.file, scope, baseRef);
  });

  ipcMain.handle('pilot:git-diff-revert', (event, data: unknown) => {
    const { cwd, file, scope, revision } = gitSelection(event, data);
    return revertWorkspaceFile(cwd, file, scope, revision, path.join(app.getPath('userData'), 'git-backups'));
  });

  ipcMain.handle('pilot:git-diff-stage', (event, data: unknown) => {
    const { cwd, file, scope, revision } = gitSelection(event, data);
    if (!data || typeof data !== 'object' || !('unstage' in data) || typeof data.unstage !== 'boolean')
      throw new Error('请选择暂存或取消暂存。');
    return stageWorkspaceFile(cwd, file, data.unstage, scope, revision);
  });
}
