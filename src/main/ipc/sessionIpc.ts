import { dialog, ipcMain, shell } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parsePatchTarget, parseTurnTarget } from '../../shared/turnReview';
import type { AgentSession } from '../../shared/types';
import { isSessionId, parseSessionChange, type SessionChangeResult } from '../../shared/sessionHistory';
import type { AppStore } from '../store/appStore';
import { parseChangeSelection, parseChangeTarget } from '../../shared/fileReview';
import { parseForkRequest } from '../../shared/conversationBranch';
import { detailUnavailable, isTerminalDetailTarget } from '../../shared/terminalDetail';
import { parseSourceRequest } from '../../shared/sourceReference';
import { previewPresentation } from '../office/presentationFiles';
import { accessSource } from '../agent/sourceReferences';

export interface SessionIpcStoreLike extends Pick<
  AppStore,
  | 'manageSession'
  | 'archivedSessions'
  | 'selectSession'
  | 'forkSession'
  | 'reviewTurnChanges'
  | 'reviewFileChange'
  | 'revertFileSnapshot'
> {
  terminalDetails?: Pick<AppStore['terminalDetails'], 'read'>;
  createSession: (title?: string) => AgentSession;
  deleteSession: (id: string) => void;
  getSession: (id: string) => AgentSession | undefined;
  upsertSession: (session: AgentSession) => void;
}

export interface SessionIpcDeps {
  store: SessionIpcStoreLike;
  isBusy: () => boolean;
  ownsSession: (id: string) => boolean;
  canManageSessions?: (event: Electron.IpcMainInvokeEvent) => boolean;
  onSessionDeleted?: () => void;
  broadcastToAll: (channel: string, payload: unknown) => void;
  readGeneratedImage: (file: string) => Promise<string | null> | string | null;
  choosePatchFile?: () => Promise<string | undefined>;
  revealFile?: (file: string) => void;
  ipc?: Pick<typeof ipcMain, 'handle'>;
}

export const SESSION_IPC_CHANNELS = [
  'pilot:create-session',
  'pilot:fork-session',
  'pilot:delete-session',
  'pilot:manage-session',
  'pilot:archived-sessions',
  'pilot:select-session',
  'pilot:set-session-goal',
  'pilot:reveal-artifact',
  'pilot:preview-generated-image',
  'pilot:preview-presentation',
  'pilot:read-terminal-detail',
  'pilot:preview-source',
  'pilot:reveal-source',
  'pilot:review-turn-changes',
  'pilot:save-turn-patch',
  'pilot:review-file-change',
  'pilot:apply-change-selection',
  'pilot:revert-snapshot'
] as const;

/**
 * Modular Session Lifecycle & Artifact IPC registry extracted from `src/main/index.ts`.
 */
export function registerSessionIpc(deps: SessionIpcDeps): void {
  const ipc = deps.ipc || ipcMain;
  const reveal = deps.revealFile || ((file: string) => shell.showItemInFolder(file));

  ipc.handle('pilot:preview-presentation', (event, raw: unknown) => {
    if (
      deps.canManageSessions?.(event) &&
      raw &&
      typeof raw === 'object' &&
      'sessionId' in raw &&
      typeof raw.sessionId === 'string' &&
      'messageId' in raw &&
      typeof raw.messageId === 'string' &&
      'file' in raw &&
      typeof raw.file === 'string' &&
      /\.pptx$/i.test(raw.file)
    ) {
      return previewPresentation(deps.store.getSession(raw.sessionId), raw.messageId, raw.file);
    }
    return { ok: false, message: '请在工作台预览已交付的演示文稿。' };
  });

  ipc.handle('pilot:read-terminal-detail', (event, raw: unknown) => {
    if (deps.canManageSessions?.(event) && isTerminalDetailTarget(raw)) {
      const session = deps.store.getSession(raw.sessionId);
      if (session && deps.store.terminalDetails) {
        try {
          const { text, truncated } = deps.store.terminalDetails.read(session, raw);
          return { ok: true, text, truncated };
        } catch {
          /* Keep paths and OS errors local. */
        }
      }
    }
    return { ok: false, message: detailUnavailable };
  });

  for (const channel of ['pilot:preview-source', 'pilot:reveal-source']) {
    ipc.handle(channel, (event, raw: unknown) => {
      const request = parseSourceRequest(raw);
      if (!request || !deps.canManageSessions?.(event)) {
        return { ok: false, message: '请在工作台中选择有效的引用。' };
      }
      const show = channel === 'pilot:reveal-source';
      const result = accessSource(
        deps.store.getSession(request.sessionId),
        request,
        show ? reveal : undefined
      );
      return show && result.ok ? { ok: true, message: '已显示文件位置。' } : result;
    });
  }

  ipc.handle('pilot:create-session', (_e: unknown, title?: string) => {
    return deps.store.createSession(title);
  });

  ipc.handle('pilot:fork-session', (event, raw: unknown) => {
    if (!deps.canManageSessions?.(event)) throw new Error('请在工作台创建会话分支。');
    const { sessionId, ...options } = parseForkRequest(raw);
    const forked = deps.store.forkSession(sessionId, options);
    if (!forked) throw new Error('原会话已移除或归档，请先打开原会话。');
    try {
      deps.broadcastToAll('pilot:session-updated', forked);
    } catch {
      /* The stored branch can still be returned to the opening workbench. */
    }
    return forked;
  });

  ipc.handle('pilot:delete-session', (event, id: string) => {
    if (
      (deps.canManageSessions && !deps.canManageSessions(event)) ||
      !isSessionId(id) ||
      deps.isBusy() ||
      deps.ownsSession(id)
    )
      return false;
    deps.store.deleteSession(id);
    deps.onSessionDeleted?.();
    return true;
  });

  ipc.handle('pilot:select-session', (event, id: unknown) => {
    if (deps.canManageSessions?.(event) && (id === '' || isSessionId(id))) deps.store.selectSession(id);
  });

  ipc.handle('pilot:archived-sessions', async (event, cursor: unknown) => {
    if (!deps.canManageSessions?.(event)) throw new Error('请在工作台查看归档。');
    const page = await deps.store.archivedSessions(cursor);
    if (!deps.canManageSessions(event)) throw new Error('工作台页面已更改。');
    return page;
  });

  ipc.handle('pilot:manage-session', (event, input: unknown): SessionChangeResult => {
    if (!deps.canManageSessions?.(event)) return { ok: false, error: '请在工作台管理会话。' };
    const change = parseSessionChange(input);
    if (!change) return { ok: false, error: '会话操作无效，请检查会话名称。' };
    const { action, id } = change;
    if ((action === 'delete' || action === 'archive') && (deps.isBusy() || deps.ownsSession(id))) {
      return { ok: false, error: '请等待任务结束后再操作，会话已保留。' };
    }
    let session: AgentSession | undefined;
    try {
      session = deps.store.manageSession(change);
    } catch (error) {
      return {
        ok: false,
        error:
          error instanceof Error && !('code' in error) && !(error instanceof SyntaxError)
            ? error.message
            : '无法更新本地会话，请检查可用空间和文件权限。'
      };
    }
    if (action === 'delete') deps.onSessionDeleted?.();
    if (session) {
      try {
        deps.broadcastToAll('pilot:session-updated', session);
      } catch {
        /* The durable update succeeded. Return it directly to the caller. */
      }
    }
    return { ok: true, session };
  });

  ipc.handle(
    'pilot:set-session-goal',
    (_e: unknown, { sessionId, goal }: { sessionId?: string; goal: string }) => {
      const text = String(goal ?? '')
        .trim()
        .slice(0, 1600);
      const session = sessionId ? deps.store.getSession(sessionId) : deps.store.createSession('目标会话');
      if (!session) throw new Error('请先从历史会话恢复原对话。');
      session.goal = text || undefined;
      deps.store.upsertSession(session);
      deps.broadcastToAll('pilot:session-updated', session);
      return session;
    }
  );

  ipc.handle(
    'pilot:reveal-artifact',
    async (_e: unknown, { sessionId, file }: { sessionId: string; file: string }) => {
      const session = deps.store.getSession(sessionId);
      if (!session?.messages.some((message) => message.artifacts?.includes(file))) return false;
      if (
        !(await fs.promises
          .stat(file)
          .then((entry) => entry.isFile())
          .catch(() => false))
      )
        return false;
      reveal(file);
      return true;
    }
  );

  ipc.handle(
    'pilot:preview-generated-image',
    async (_e: unknown, { sessionId, file }: { sessionId: string; file: string }) => {
      const session = deps.store.getSession(sessionId);
      if (!session?.messages.some((message) => message.artifacts?.includes(file))) return null;
      return deps.readGeneratedImage(file);
    }
  );

  function turnReview(event: Electron.IpcMainInvokeEvent, raw: unknown) {
    if (!deps.canManageSessions?.(event)) throw new Error('请在工作台查看本轮改动。');
    const { sessionId, messageId } = parseTurnTarget(raw);
    if (deps.ownsSession(sessionId)) throw new Error('该会话仍有任务，请在结束后查看。');
    return deps.store.reviewTurnChanges(sessionId, messageId);
  }
  ipc.handle('pilot:review-turn-changes', turnReview);

  let choosing = false;
  ipc.handle('pilot:save-turn-patch', async (event, raw: unknown) => {
    const target = parsePatchTarget(raw);
    const stale = { ok: false, message: '文件或会话已变化，请刷新后重新审阅。' };
    if (choosing) return { ok: false, message: '已有补丁在等待保存。' };
    const original = turnReview(event, target);
    if (!original.patch || original.revision !== target.revision) return stale;
    choosing = true;
    try {
      const file = deps.choosePatchFile
        ? await deps.choosePatchFile()
        : await dialog
            .showSaveDialog({
              title: '保存本轮补丁',
              defaultPath: 'petpilot.patch',
              filters: [{ name: 'Git 补丁', extensions: ['patch'] }]
            })
            .then((result) => (result.canceled ? undefined : result.filePath));
      if (!file) return { ok: false, message: '已取消保存。' };
      if (!path.isAbsolute(file) || path.extname(file).toLowerCase() !== '.patch') {
        return { ok: false, message: '请选择以 .patch 结尾的新文件。' };
      }
      // Dialogs are asynchronous. Never save a different revision or trust a
      // patch body or destination supplied by the renderer.
      const current = turnReview(event, target);
      if (current.revision !== target.revision || current.patch !== original.patch) return stale;
      const session = deps.store.getSession(target.sessionId);
      if (!session) return stale;
      const at = (root: string, name: string) => path.resolve(root, name).normalize('NFC').toLowerCase();
      const workspace = fs.realpathSync.native(session.workspaceDir);
      const dest = at(fs.realpathSync.native(path.dirname(file)), path.basename(file));
      if (current.files.some((item) => at(workspace, item.path) === dest)) {
        return { ok: false, message: '请将补丁保存到本轮改动以外的新路径。' };
      }
      try {
        fs.writeFileSync(file, current.patch, { flag: 'wx', mode: 0o600, flush: true });
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'EEXIST')
          return { ok: false, message: '文件已存在，请选择新名称。' };
        return { ok: false, message: '未能完整保存，请检查目标文件和可用空间。' };
      }
      return { ok: true, message: '已保存补丁。' };
    } catch {
      return { ok: false, message: '未能保存补丁，请重新核对当前会话和文件。' };
    } finally {
      choosing = false;
    }
  });

  ipc.handle('pilot:review-file-change', (event, raw: unknown) => {
    if (!deps.canManageSessions?.(event)) throw new Error('请在工作台审阅文件。');
    const { sessionId, diffId } = parseChangeTarget(raw);
    const review = deps.store.reviewFileChange(sessionId, diffId);
    if (deps.ownsSession(sessionId)) {
      return {
        ...review,
        blocks: undefined,
        revision: undefined,
        canRevert: false,
        notice: '该会话仍有任务，请在结束后刷新并撤销。'
      };
    }
    return review;
  });

  const modify = (event: Electron.IpcMainInvokeEvent, raw: unknown, partial: boolean) => {
    if (!deps.canManageSessions?.(event)) throw new Error('请在工作台撤销文件变更。');
    const { sessionId, diffId } = parseChangeTarget(raw);
    if (deps.ownsSession(sessionId)) return { ok: false, message: '该会话仍有任务，暂不能撤销。' };
    const input = raw && typeof raw === 'object' && 'selection' in raw ? raw.selection : undefined;
    if (!partial && input !== undefined) throw new Error('分段操作请使用勾选确认。');
    const selection = partial ? parseChangeSelection(input) : undefined;
    const { ok, message, session } = deps.store.revertFileSnapshot(sessionId, diffId, selection);
    if (session) {
      try {
        deps.broadcastToAll('pilot:session-updated', session);
      } catch {
        /* The disk result remains authoritative after the window closes. */
      }
    }
    return { ok, message };
  };
  ipc.handle('pilot:revert-snapshot', (event, raw: unknown) => modify(event, raw, false));
  ipc.handle('pilot:apply-change-selection', (event, raw: unknown) => modify(event, raw, true));
}
