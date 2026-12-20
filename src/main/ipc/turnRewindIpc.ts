import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { BrowserWindow, dialog, ipcMain } from 'electron';
import { isSessionId } from '../../shared/sessionHistory';
import type { AgentSession } from '../../shared/types';
import { mentionDirectory } from '../agent/contextMentions';
import { assertTaskPath } from '../agent/taskPath';
import { captureFileVersion } from '../store/fileVersionGuard';
import { TurnRewindManager, type RewindMode, type TurnCheckpoint } from '../agent/turnRewindEngine';
import type { CodexIpcDeps } from './codexIpc';

interface RewindDeps extends Pick<
  CodexIpcDeps,
  'store' | 'broadcastToAll' | 'ownsSession' | 'canManageSessions'
> {
  storageDir?: string;
  confirm?: (options: Electron.MessageBoxOptions) => Promise<boolean>;
}

const changed = '确认期间会话或文件已变化，未执行回溯。请重新核对。';

function selectedCheckpoint(session: AgentSession, messageId: string, mgr: TurnRewindManager) {
  const index = session.messages.findIndex((item) => item.id === messageId);
  const answer = session.messages[index];
  const request = session.messages[index - 1];
  if (
    !answer ||
    answer.role !== 'assistant' ||
    answer.inherited ||
    !request ||
    request.role !== 'user' ||
    request.inherited
  )
    throw new Error('这条回复没有对应的本地轮次。');
  const label = (request.originalPrompt ?? request.content).slice(0, 80).trim();
  const matches = mgr
    .listCheckpoints()
    .filter((item) => item.messageCount === index - 1 && item.label === label);
  if (matches.length !== 1) throw new Error('无法唯一匹配本轮开始前的检查点，未回溯。');
  return matches[0];
}

function runGit(cwd: string, ...args: string[]) {
  try {
    return execFileSync('git', ['--no-optional-locks', ...args], {
      cwd,
      timeout: 10000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch {
    throw new Error('无法完整核对 Git 仓库，未执行回溯。');
  }
}

// A Git snapshot may cover a parent repository outside a selected subdirectory.
function reviewRoot(dir: string, workspace: string) {
  const root = realpathSync.native(
    runGit(dir, 'rev-parse', '--show-toplevel')
      .toString()
      .replace(/\r?\n$/, '')
  );
  const relative = path.relative(realpathSync.native(workspace), root);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
    throw new Error('仓库包含当前工作区以外的文件，不能整仓回溯。');
  return root;
}

// Hash the same repository-wide changes being restored, even from a subdirectory.
function reviewCode(dir: string, workspace: string, checkpoint: TurnCheckpoint) {
  const sha = checkpoint.gitSha;
  if (!checkpoint.gitCheckpointId || !sha || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha))
    throw new Error('这轮没有可核验的 Git 快照，可选择仅回溯对话。');
  const root = reviewRoot(dir, workspace);
  const git = (...args: string[]) => runGit(root, ...args);
  const diff = ['diff', '--no-relative', '--no-ext-diff', '--no-textconv', '--no-renames'];
  const files = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    .decode(git(...diff, '--name-only', '-z', sha, '--'))
    .split('\0')
    .filter(Boolean);
  const hash = createHash('sha256')
    .update(git('status', '--porcelain=v2', '--branch', '--untracked-files=no', '-z'))
    .update(git('ls-files', '--stage', '-z', '--full-name', ':/'));
  // Git filters can normalize two different on-disk versions to the same diff.
  for (const file of files) {
    const target = path.resolve(root, file);
    assertTaskPath(root, target);
    hash.update(JSON.stringify(captureFileVersion(target)));
  }
  return { root, files, hash: hash.digest('hex') };
}

function review(
  session: AgentSession,
  directory: string,
  mgr: TurnRewindManager,
  messageId: string,
  mode: RewindMode
) {
  const target = selectedCheckpoint(session, messageId, mgr);
  const code = mode === 'chat_only' ? undefined : reviewCode(directory, session.workspaceDir, target);
  const removed = mode === 'code_only' ? 0 : session.messages.length - target.messageCount;
  const detail = [
    '本轮请求：' + target.label,
    ...(code
      ? [
          '仓库：' + code.root,
          '将恢复 ' +
            code.files.length +
            ' 个跟踪文件，可能包含你手动修改的内容。恢复前会保存 Git 备份。暂存区和未跟踪文件将保留。',
          ...code.files.slice(0, 8).map((file) => '• ' + JSON.stringify(file)),
          ...(code.files.length > 8 ? ['另有 ' + (code.files.length - 8) + ' 个文件。'] : [])
        ]
      : []),
    ...(removed ? ['将从会话移除本轮及后续共 ' + removed + ' 条消息。'] : ['会话内容将保留。'])
  ].join('\n');
  const identity = JSON.stringify([
    directory,
    session.workspaceDir,
    session.updatedAt,
    session.messages.map((m) => [m.id, m.role, m.content]),
    target,
    code
  ]);
  return { target, detail, identity };
}

function discardLaterMessages(session: AgentSession, messages: AgentSession['messages']) {
  session.messages = messages;
  const retained = new Set(messages.map((item) => item.id));
  if (session.checkpoint && !retained.has(session.checkpoint.assistantMessageId)) delete session.checkpoint;
  if (!session.compactedThroughMessageId || !retained.has(session.compactedThroughMessageId)) {
    delete session.rollingSummary;
    delete session.compactedThroughMessageId;
  }
  delete session.plan;
  session.updatedAt = Date.now();
}

export function registerTurnRewindIpc(deps: RewindDeps) {
  const { store } = deps;
  const pending = new Set<string>();
  function lookup(event: Electron.IpcMainInvokeEvent, data: unknown) {
    if (
      !deps.canManageSessions?.(event) ||
      !data ||
      typeof data !== 'object' ||
      'cwd' in data ||
      !('sessionId' in data) ||
      !isSessionId(data.sessionId)
    )
      throw new Error('请在工作台选择当前会话。');
    const session = store.getSession(data.sessionId);
    if (!session || session.id !== data.sessionId) throw new Error('会话已失效。');
    const directory = mentionDirectory(session, store.getSettings().workspaceDir);
    const mgr = new TurnRewindManager(directory, session.id, { storageDir: deps.storageDir });
    return { session, directory, mgr };
  }
  ipcMain.handle('pilot:turn-checkpoints-list', (event, data: unknown) =>
    lookup(event, data).mgr.listCheckpoints()
  );
  ipcMain.handle('pilot:turn-checkpoint-record', (event, data: unknown) => {
    const { session, directory, mgr } = lookup(event, data);
    if (
      !data ||
      typeof data !== 'object' ||
      !('label' in data) ||
      typeof data.label !== 'string' ||
      !data.label.trim()
    )
      throw new Error('检查点需要请求内容。');
    if (deps.ownsSession?.(session.id) || pending.has(session.id))
      throw new Error('已有任务执行中，无法记录稳定的轮次。');
    let chatOnly = false;
    try {
      reviewRoot(directory, session.workspaceDir);
    } catch {
      chatOnly = true;
    }
    return mgr.recordTurnCheckpoint({
      chatOnly,
      label: data.label.slice(0, 80),
      messageCount: session.messages.length
    });
  });
  ipcMain.handle('pilot:turn-rewind', async (event, data: unknown) => {
    const { session, directory, mgr } = lookup(event, data);
    if (
      !data ||
      typeof data !== 'object' ||
      'turnIndex' in data ||
      !('messageId' in data) ||
      !isSessionId(data.messageId) ||
      !('mode' in data) ||
      (data.mode !== 'chat_only' && data.mode !== 'code_only' && data.mode !== 'both')
    )
      throw new Error('请指定这条回复及回溯范围。');
    const { messageId, mode } = data;
    const id = session.id;
    const busy = (item: AgentSession) =>
      deps.ownsSession?.(id) || item.messages.some((m) => m.runStatus === 'running');
    if (pending.has(id) || busy(session)) return { ok: false, error: '请等当前任务或确认结束后再回溯。' };
    pending.add(id);
    try {
      const before = review(session, directory, mgr, messageId, mode);
      const options: Electron.MessageBoxOptions = {
        type: 'warning',
        message: { both: '回溯代码和对话？', chat_only: '仅回溯对话？', code_only: '仅回溯工作区代码？' }[
          mode
        ],
        detail: before.detail,
        buttons: ['取消', '确认回溯'],
        cancelId: 0,
        defaultId: 0,
        noLink: true
      };
      const confirmed = deps.confirm ? await deps.confirm(options) : await confirmRewind(event, options);
      if (!confirmed) return { ok: false, error: '已取消回溯。' };
      const current = lookup(event, data);
      if (
        busy(current.session) ||
        review(current.session, current.directory, current.mgr, messageId, mode).identity !== before.identity
      )
        throw new Error(changed);
      const result = current.mgr.rewindToTurn(before.target.turnIndex, mode, current.session.messages);
      if (!result.ok) return { ok: false, error: result.summary || result.error };
      if (result.restoredChat && result.restoredMessages) {
        discardLaterMessages(current.session, result.restoredMessages);
        store.upsertSession(current.session, true);
        deps.broadcastToAll('pilot:session-updated', current.session);
      }
      return { ok: true, summary: result.summary, session: current.session };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : '回溯未完成。' };
    } finally {
      pending.delete(id);
    }
  });
}

async function confirmRewind(event: Electron.IpcMainInvokeEvent, options: Electron.MessageBoxOptions) {
  const owner = BrowserWindow.fromWebContents(event.sender);
  if (!owner || owner.isDestroyed()) return false;
  return (await dialog.showMessageBox(owner, options)).response === 1;
}
