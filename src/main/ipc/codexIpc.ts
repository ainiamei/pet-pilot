import { Notification, app, ipcMain, shell } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { discoverAgentSkills } from '../agent/agentSkillsLoader';
import { exportAuditTrailMarkdown, queryAuditTrail, summarizeAuditTrail, type AuditCategory, type AuditStatus } from '../agent/auditTrailStore';
import { AutomationInboxStore, type AutomationInboxStatus } from '../agent/automationInboxStore';
import { PatrolSchedulerDaemon } from '../agent/patrolSchedulerDaemon';
import { runHeadlessCodexAgent } from '../agent/headlessAgentEngine';
import { inspectGitDiffForReview } from '../agent/tools/codexVerifyAndReview';
import { sharedBackgroundSubagentManager } from '../agent/backgroundSubagentManager';
import type { ApprovalRequest } from '../../shared/types';
import { applyProposedPatch } from '../agent/applyProposedPatch';
import { preparePatchHunkReview } from '../agent/hunkApprovalEngine';
import { sharedInteractiveTerminalManager } from '../drivers/interactivePtySession';
import { discoverClaudeSlashCommands } from '../agent/claudeCompatLoader';
import { loadLayeredCodexConfig } from '../agent/codexConfigToml';
import { mentionDirectory } from '../agent/contextMentions';
import { searchMentionFiles } from '../agent/mentionSearch';
import { isSessionId } from '../../shared/sessionHistory';
import { discoverCustomAgents } from '../agent/customAgentsLoader';
import { runPetPilotDoctor } from '../agent/doctorDiagnostics';
import {
  deleteExecPolicyRule,
  loadExecPolicyRules,
  mapClaudePermissionModeToCodex,
  normalizeClaudePermissionMode,
  saveExecPolicyRule
} from '../agent/execPolicy';
import { ScheduledPatrolStore } from '../agent/scheduledPatrolEngine';
import { pullEncryptedSyncFromTarget, pushEncryptedSyncToTarget } from '../store/encryptedCloudSync';
import { compactDesktopSessionWithFocus, exportSessionToInteractiveHtml } from '../agent/sessionReplayAndCompact';
import { sharedOfflineModelDownloadManager } from '../models/offlineModelDownloader';
import {
  deleteProjectMemoryNote,
  listProjectMemoryNotes,
  readProjectMemoryIndex,
  readProjectMemoryNote,
  saveProjectMemoryNote,
  type ProjectMemoryCategory
} from '../agent/projectAutoMemory';
import { scaffoldCodexProject } from '../agent/projectScaffoldInit';
import { normalizeRewindMode, TurnRewindManager, type RewindMode } from '../agent/turnRewindEngine';
import {
  getFileGitDiff,
  getWorkspaceGitChanges,
  revertWorkspaceFile,
  stageWorkspaceFile
} from '../agent/gitDiffWorkbench';
import {
  deleteLifecycleHookRule,
  loadLifecycleHooks,
  saveLifecycleHookRule,
  type LifecycleHookEvent
} from '../agent/lifecycleHooks';
import {
  createSessionWorktree,
  inspectSessionWorktree,
  mergeSessionWorktreeToMain,
  removeSessionWorktree
} from '../agent/sessionWorktree';
import { applyWorktreePatch, discardWorktreeDelivery } from '../agent/worktreeDelivery';
import type { AppStore } from '../store/appStore';

export interface CodexIpcDeps {
  canManageSessions?: (event: Electron.IpcMainInvokeEvent) => boolean;
  ownsSession?: (id: string) => boolean;
  pendingApproval?: () => ApprovalRequest | undefined;
  store: AppStore;
  broadcastToAll: (channel: string, payload: unknown) => void;
}

/**
 * Registers all Codex-grade engineering governance, Git diff workbench,
 * session fork, and isolated Git worktree thread IPC handlers.
 */
export function registerCodexIpc(deps: CodexIpcDeps): void {
  const { store, broadcastToAll } = deps;

  ipcMain.handle('pilot:execpolicy-list', () => {
    return loadExecPolicyRules(store.getSettings().workspaceDir);
  });

  ipcMain.handle(
    'pilot:execpolicy-save',
    (_e, data: { prefix: string; effect: 'allow' | 'prompt' | 'deny'; reason?: string; scope?: 'project' | 'user' }) => {
      return saveExecPolicyRule(
        store.getSettings().workspaceDir,
        {
          prefix: data.prefix,
          effect: data.effect,
          reason: data.reason
        },
        { scope: data.scope || 'project' }
      );
    }
  );

  ipcMain.handle('pilot:execpolicy-delete', (_e, data: { id: string; scope?: 'project' | 'user' }) => {
    return deleteExecPolicyRule(store.getSettings().workspaceDir, data.id, { scope: data.scope });
  });

  ipcMain.handle('pilot:hooks-list', () => {
    return loadLifecycleHooks(store.getSettings().workspaceDir);
  });

  ipcMain.handle(
    'pilot:hooks-save',
    (
      _e,
      data: {
        id?: string;
        event: LifecycleHookEvent;
        matcher?: string;
        command: string;
        blocking?: boolean;
        scope?: 'project' | 'user';
      }
    ) => {
      return saveLifecycleHookRule(
        store.getSettings().workspaceDir,
        {
          id: data.id,
          event: data.event,
          matcher: data.matcher,
          command: data.command,
          blocking: data.blocking
        },
        { scope: data.scope || 'project' }
      );
    }
  );

  ipcMain.handle('pilot:hooks-delete', (_e, data: { id: string; scope?: 'project' | 'user' }) => {
    return deleteLifecycleHookRule(store.getSettings().workspaceDir, data.id, { scope: data.scope });
  });

  function mentionScope(event: Electron.IpcMainInvokeEvent, data: unknown) {
    if (!deps.canManageSessions?.(event) || !data || typeof data !== 'object') throw new Error('请在工作台选择引用。');
    const id = 'sessionId' in data ? data.sessionId : undefined;
    const session = isSessionId(id) ? store.getSession(id) : undefined;
    if (id !== undefined && !session) throw new Error('当前会话已变化。');
    const directory = mentionDirectory(session, store.getSettings().workspaceDir);
    if (!('cwd' in data) || data.cwd !== directory) throw new Error('当前目录已切换，请重新选择。');
    return directory;
  }
  ipcMain.handle('pilot:skills-discover', (event, scope: unknown) => {
    if (scope === undefined) return discoverAgentSkills(store.getSettings().workspaceDir);
    return discoverAgentSkills(mentionScope(event, scope)).map(({ name, description }) => ({ name, description }));
  });

  ipcMain.handle('pilot:claude-commands-list', () => {
    return discoverClaudeSlashCommands(store.getSettings().workspaceDir);
  });

  let search: AbortController | undefined;
  ipcMain.handle('pilot:mention-files', async (event, data: unknown) => {
    const directory = mentionScope(event, data);
    if (!data || typeof data !== 'object' || !('query' in data) ||
        typeof data.query !== 'string' || data.query.length > 1024) return [];
    search?.abort();
    const request = new AbortController();
    search = request;
    try {
      const files = await searchMentionFiles(directory, data.query, 8, request.signal);
      return !request.signal.aborted && mentionScope(event, data) === directory ? files : [];
    } catch (error) {
      if (!request.signal.aborted) throw error;
      return [];
    } finally {
      if (request === search) search = undefined;
    }
  });

  ipcMain.handle('pilot:codex-config-inspect', () => {
    const ws = store.getSettings().workspaceDir;
    return {
      config: loadLayeredCodexConfig(ws),
      customAgents: discoverCustomAgents(ws)
    };
  });

  ipcMain.handle('pilot:codex-project-init', (_e, data?: { force?: boolean }) => {
    return scaffoldCodexProject(store.getSettings().workspaceDir, { force: Boolean(data?.force) });
  });

  ipcMain.handle('pilot:doctor-run', (_e, data?: { cwd?: string }) => {
    return runPetPilotDoctor(data?.cwd || store.getSettings().workspaceDir);
  });

  ipcMain.handle('pilot:permission-mode-map', (_e, data: { mode: string }) => {
    const normalized = normalizeClaudePermissionMode(data.mode);
    if (!normalized) return { ok: false, error: `未知权限模式：${data.mode}` };
    return { ok: true, profile: mapClaudePermissionModeToCodex(normalized) };
  });

  ipcMain.handle('pilot:project-memory-list', () => {
    const ws = store.getSettings().workspaceDir;
    return {
      notes: listProjectMemoryNotes(ws),
      index: readProjectMemoryIndex(ws)
    };
  });

  ipcMain.handle('pilot:project-memory-read', (_e, data: { topic: string; scope?: 'user' | 'repo' }) => {
    return readProjectMemoryNote(store.getSettings().workspaceDir, data.topic, { scope: data.scope });
  });

  ipcMain.handle(
    'pilot:project-memory-save',
    (
      _e,
      data: {
        topic: string;
        title: string;
        summary?: string;
        content: string;
        category?: ProjectMemoryCategory;
        scope?: 'user' | 'repo';
      }
    ) => {
      return saveProjectMemoryNote(
        store.getSettings().workspaceDir,
        {
          topic: data.topic,
          title: data.title,
          summary: data.summary,
          content: data.content,
          category: data.category
        },
        { scope: data.scope }
      );
    }
  );

  ipcMain.handle('pilot:project-memory-delete', (_e, data: { topic: string; scope?: 'user' | 'repo' }) => {
    return { ok: deleteProjectMemoryNote(store.getSettings().workspaceDir, data.topic, { scope: data.scope }) };
  });

  ipcMain.handle('pilot:skills-open-dir', async (_e, targetDir?: string) => {
    const dir =
      targetDir && fs.existsSync(targetDir)
        ? targetDir
        : path.join(app.getPath('home'), '.petpilot', 'skills');
    fs.mkdirSync(dir, { recursive: true });
    await shell.openPath(dir);
    return { ok: true, dir };
  });

  ipcMain.handle(
    'pilot:worktree-merge',
    async (_e, data: { patchPath: string; worktreePath?: string; threeWay?: boolean; repoDir?: string }) => {
      return applyWorktreePatch(data.repoDir || store.getSettings().workspaceDir, data.patchPath, {
        threeWay: Boolean(data.threeWay),
        cleanupWorktreePath: data.worktreePath
      });
    }
  );

  ipcMain.handle(
    'pilot:worktree-discard',
    async (_e, data: { patchPath?: string; worktreePath?: string; repoDir?: string }) => {
      return discardWorktreeDelivery(data.repoDir || store.getSettings().workspaceDir, {
        patchPath: data.patchPath,
        worktreePath: data.worktreePath
      });
    }
  );

  ipcMain.handle(
    'pilot:git-diff-list',
    (_e, data?: { cwd?: string; scope?: 'all' | 'unstaged' | 'staged' | 'base'; baseRef?: string }) => {
      return getWorkspaceGitChanges(data?.cwd || store.getSettings().workspaceDir, data?.scope || 'all', data?.baseRef);
    }
  );

  ipcMain.handle(
    'pilot:git-diff-file',
    (_e, data: { cwd?: string; file: string; scope?: 'all' | 'unstaged' | 'staged' | 'base'; baseRef?: string }) => {
      return getFileGitDiff(
        data.cwd || store.getSettings().workspaceDir,
        data.file,
        data.scope || 'all',
        data.baseRef
      );
    }
  );

  ipcMain.handle('pilot:git-diff-revert', (_e, data: { cwd?: string; file: string }) => {
    return revertWorkspaceFile(data.cwd || store.getSettings().workspaceDir, data.file);
  });

  ipcMain.handle('pilot:git-diff-stage', (_e, data: { cwd?: string; file: string; unstage?: boolean }) => {
    return stageWorkspaceFile(data.cwd || store.getSettings().workspaceDir, data.file, Boolean(data.unstage));
  });

  ipcMain.handle(
    'pilot:session-worktree-create',
    async (_e, data?: { title?: string; branchSlug?: string; baseDir?: string }) => {
      const baseDir = data?.baseDir || store.getSettings().workspaceDir;
      const tempId = `sess_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const wt = await createSessionWorktree(baseDir, { sessionId: tempId, branchSlug: data?.branchSlug });
      if (!wt.ok || !wt.worktreePath || !wt.baseRepoDir || !wt.branch) {
        return { ok: false, error: wt.error || '无法创建隔离 Worktree 线程' };
      }
      const title = (data?.title || `🌿 Worktree · ${wt.branch.replace(/^petpilot\//, '')}`).trim();
      const session = store.createSession(title, wt.worktreePath);
      session.currentCwd = wt.worktreePath;
      session.worktree = {
        baseRepoDir: wt.baseRepoDir,
        worktreePath: wt.worktreePath,
        branch: wt.branch,
        createdAt: Date.now()
      };
      store.upsertSession(session, true);
      broadcastToAll('pilot:session-updated', session);
      return { ok: true, session };
    }
  );

  ipcMain.handle('pilot:session-worktree-inspect', async (_e, sessionId: string) => {
    const session = store.getSession(sessionId);
    if (!session?.worktree) {
      return {
        ok: false,
        exists: false,
        branch: '',
        aheadCommits: 0,
        uncommittedFiles: 0,
        statSummary: '非 Worktree 会话'
      };
    }
    return inspectSessionWorktree(
      session.worktree.baseRepoDir,
      session.worktree.worktreePath,
      session.worktree.branch
    );
  });

  ipcMain.handle(
    'pilot:session-worktree-merge',
    async (_e, data: { sessionId: string; cleanupAfterMerge?: boolean; threeWay?: boolean }) => {
      const session = store.getSession(data.sessionId);
      if (!session?.worktree) return { ok: false, summary: '该会话未绑定 Git Worktree。' };
      const { baseRepoDir, worktreePath, branch } = session.worktree;
      const res = await mergeSessionWorktreeToMain(baseRepoDir, worktreePath, branch, {
        cleanupAfterMerge: Boolean(data.cleanupAfterMerge),
        threeWay: Boolean(data.threeWay)
      });
      if (res.ok) {
        if (data.cleanupAfterMerge) {
          session.workspaceDir = baseRepoDir;
          session.currentCwd = baseRepoDir;
          delete session.worktree;
        } else {
          session.worktree.merged = true;
        }
        store.upsertSession(session, true);
        broadcastToAll('pilot:session-updated', session);
      }
      return { ...res, session };
    }
  );

  ipcMain.handle(
    'pilot:session-worktree-remove',
    async (_e, data: { sessionId: string; deleteBranch?: boolean }) => {
      const session = store.getSession(data.sessionId);
      if (!session?.worktree) return { ok: false, summary: '该会话未绑定 Git Worktree。' };
      const { baseRepoDir, worktreePath, branch } = session.worktree;
      const res = await removeSessionWorktree(baseRepoDir, worktreePath, branch, data.deleteBranch !== false);
      session.workspaceDir = baseRepoDir;
      session.currentCwd = baseRepoDir;
      delete session.worktree;
      store.upsertSession(session, true);
      broadcastToAll('pilot:session-updated', session);
      return { ...res, session };
    }
  );

  ipcMain.handle('pilot:turn-checkpoints-list', (_e, data: { sessionId: string; cwd?: string }) => {
    const session = store.getSession(data.sessionId);
    const ws = data.cwd || session?.currentCwd || session?.workspaceDir || store.getSettings().workspaceDir;
    const mgr = new TurnRewindManager(ws, data.sessionId);
    return mgr.listCheckpoints();
  });

  ipcMain.handle(
    'pilot:turn-checkpoint-record',
    (_e, data: { sessionId: string; label: string; cwd?: string }) => {
      const session = store.getSession(data.sessionId);
      const ws = data.cwd || session?.currentCwd || session?.workspaceDir || store.getSettings().workspaceDir;
      const mgr = new TurnRewindManager(ws, data.sessionId);
      return mgr.recordTurnCheckpoint({
        label: data.label,
        messageCount: session?.messages?.length || 0
      });
    }
  );

  ipcMain.handle(
    'pilot:turn-rewind',
    (_e, data: { sessionId: string; turnIndex: number; mode?: RewindMode; cwd?: string }) => {
      const session = store.getSession(data.sessionId);
      const ws = data.cwd || session?.currentCwd || session?.workspaceDir || store.getSettings().workspaceDir;
      const mgr = new TurnRewindManager(ws, data.sessionId);
      const mode = normalizeRewindMode(data.mode);
      const res = mgr.rewindToTurn(data.turnIndex, mode, session?.messages || []);
      if (res.ok && session && res.restoredChat && Array.isArray(res.restoredMessages)) {
        session.messages = res.restoredMessages;
        session.updatedAt = Date.now();
        store.upsertSession(session, true);
        broadcastToAll('pilot:session-updated', session);
      }
      return { ...res, session };
    }
  );

  ipcMain.handle(
    'pilot:audit-trail-query',
    (_e, data?: { sessionId?: string; category?: AuditCategory; status?: AuditStatus; limit?: number }) => {
      const entries = queryAuditTrail({
        sessionId: data?.sessionId,
        category: data?.category,
        status: data?.status,
        limit: data?.limit ?? 100
      });
      return {
        entries,
        summary: summarizeAuditTrail(entries),
        markdown: exportAuditTrailMarkdown(entries)
      };
    }
  );

  const patrolStore = new ScheduledPatrolStore();
  const inboxStore = new AutomationInboxStore();
  const patrolDaemon = new PatrolSchedulerDaemon({
    patrolStore,
    inboxStore,
    useWorktree: true,
    executor: async (job, execDir) => {
      const ai = store.getSettings().ai;
      if (ai?.apiKey && ai?.baseUrl) {
        const provider =
          ai.provider === 'anthropic'
            ? 'anthropic'
            : ai.provider === 'gemini'
              ? 'gemini'
              : ai.provider === 'openai_responses'
                ? 'openai_responses'
                : 'openai';
        const res = await runHeadlessCodexAgent({
          prompt: job.prompt,
          cwd: execDir,
          provider,
          baseUrl: ai.baseUrl,
          apiKey: ai.apiKey,
          model: ai.mainModel || 'gpt-4o-mini',
          sandboxMode: 'workspace-write',
          maxRounds: 8
        });
        return { ok: res.ok, output: res.ok ? res.finalOutput : res.error || '巡检执行失败' };
      }
      const rev = inspectGitDiffForReview({ workspaceDir: execDir });
      return { ok: rev.ok, output: rev.structured.summary || rev.report.slice(0, 800) };
    },
    onDelivered: (item) => {
      broadcastToAll('pilot:inbox-updated', item);
      try {
        if (Notification.isSupported()) {
          new Notification({
            title: `🛰️ 巡检完成：${item.jobName}`,
            body: item.summary.slice(0, 120)
          }).show();
        }
      } catch {
        // ignore headless notification errors
      }
    }
  });
  patrolDaemon.start(30_000);
  app.once('before-quit', () => patrolDaemon.stop());

  ipcMain.handle('pilot:inbox-list', (_e, filter?: { status?: AutomationInboxStatus; limit?: number }) => ({
    items: inboxStore.listItems(filter),
    unreadCount: inboxStore.unreadCount()
  }));
  ipcMain.handle('pilot:inbox-status', (_e, data: { id: string; status: AutomationInboxStatus }) => ({
    ok: Boolean(inboxStore.updateStatus(data.id, data.status))
  }));
  ipcMain.handle('pilot:inbox-merge', (_e, id: string) => inboxStore.mergeItemWorktree(id));
  ipcMain.handle('pilot:patrol-list', () => patrolStore.listJobs());
  ipcMain.handle('pilot:patrol-run-now', (_e, id: string) => patrolDaemon.runJobNow(id));
  ipcMain.handle('pilot:patrol-toggle', (_e, data: { id: string; enabled: boolean }) => ({
    ok: Boolean(patrolDaemon.toggleJob(data.id, data.enabled))
  }));
  ipcMain.handle('pilot:patrol-daemon-status', () => patrolDaemon.getStatus());
  ipcMain.handle(
    'pilot:patrol-save',
    (
      _e,
      data: {
        id?: string;
        name: string;
        schedule: string;
        prompt: string;
        workspaceDir?: string;
        enabled?: boolean;
        notifyChannel?: 'desktop' | 'wechat' | 'feishu' | 'none';
      }
    ) => {
      return patrolStore.upsertJob({
        ...data,
        workspaceDir: data.workspaceDir || store.getSettings().workspaceDir
      });
    }
  );
  ipcMain.handle('pilot:patrol-delete', (_e, id: string) => ({ ok: patrolStore.deleteJob(id) }));

  ipcMain.handle(
    'pilot:cloud-sync-push',
    (_e, data: { target: string; passphrase: string; sshKey?: string }) => {
      return pushEncryptedSyncToTarget(data.target, data.passphrase, { sshKey: data.sshKey });
    }
  );

  ipcMain.handle(
    'pilot:cloud-sync-pull',
    (_e, data: { target: string; passphrase: string; sshKey?: string }) => {
      return pullEncryptedSyncFromTarget(data.target, data.passphrase, { sshKey: data.sshKey });
    }
  );

  ipcMain.handle('pilot:bg-subagent-list', () => sharedBackgroundSubagentManager.listTasks());
  ipcMain.handle(
    'pilot:bg-subagent-output',
    async (_e, data: { taskId: string; offset?: number; waitMs?: number }) => {
      return sharedBackgroundSubagentManager.getOutput(data.taskId, {
        offset: data.offset,
        waitMs: data.waitMs
      });
    }
  );
  ipcMain.handle('pilot:bg-subagent-stop', (_e, taskId: string) => ({
    ok: sharedBackgroundSubagentManager.stop(taskId)
  }));

  ipcMain.handle(
    'pilot:hunk-review-prepare',
    (_e, data: { patchText: string; permissionMode?: 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions' }) => {
      return preparePatchHunkReview(data.patchText, data.permissionMode || 'default');
    }
  );
  ipcMain.handle('pilot:hunk-review-apply', (event, raw: unknown) => {
    if (!deps.canManageSessions?.(event)) throw new Error('请在工作台审阅补丁。');
    return applyProposedPatch(store, raw, (id) => deps.ownsSession?.(id) ?? true,
      (session) => broadcastToAll('pilot:session-updated', session), deps.pendingApproval?.());
  });
  ipcMain.handle(
    'pilot:pty-interactive-start',
    (_e, data: { command: string; args?: string[]; cwd?: string }) => {
      return sharedInteractiveTerminalManager.startSession({
        command: data.command,
        args: data.args,
        cwd: data.cwd || store.getSettings().workspaceDir
      });
    }
  );
  ipcMain.handle(
    'pilot:pty-interactive-write',
    (_e, data: { sessionId: string; input: string; appendNewline?: boolean }) => ({
      ok: sharedInteractiveTerminalManager.writeStdin(data.sessionId, data.input, data.appendNewline !== false)
    })
  );
  ipcMain.handle(
    'pilot:pty-interactive-read',
    (_e, data: { sessionId: string; maxLines?: number }) =>
      sharedInteractiveTerminalManager.readScreen(data.sessionId, { maxLines: data.maxLines })
  );
  ipcMain.handle(
    'pilot:pty-interactive-signal',
    (_e, data: { sessionId: string; signal?: 'SIGINT' | 'SIGTERM' }) => ({
      ok: sharedInteractiveTerminalManager.sendSignal(data.sessionId, data.signal || 'SIGINT')
    })
  );

  ipcMain.handle(
    'pilot:export-session-html',
    (_e, data: { sessionId: string; outputDir?: string; reveal?: boolean }) => {
      const session = store.getSession(data.sessionId);
      if (!session) return { ok: false, error: '未找到会话。' };
      const res = exportSessionToInteractiveHtml(session, { outputDir: data.outputDir });
      if (res.ok && res.filePath && data.reveal !== false) {
        try {
          shell.showItemInFolder(res.filePath);
        } catch {}
      }
      return res;
    }
  );

  ipcMain.handle(
    'pilot:compact-session-focused',
    (_e, data: { sessionId: string; focus?: string; keepRecentCount?: number }) => {
      const session = store.getSession(data.sessionId);
      if (!session) {
        return { ok: false, compacted: false, summary: '', savedTokens: 0, droppedMessages: 0, error: '未找到会话。' };
      }
      const res = compactDesktopSessionWithFocus(session, data.focus, data.keepRecentCount ?? 4);
      if (res.ok && res.compacted) {
        store.upsertSession(session, true);
        broadcastToAll('pilot:session-updated', session);
      }
      return res;
    }
  );

  ipcMain.handle('pilot:offline-model-catalog', () => {
    const modelsDir = path.join(app.getPath('userData'), 'offline-models');
    return sharedOfflineModelDownloadManager.listCatalog(modelsDir);
  });

  ipcMain.handle(
    'pilot:offline-model-download',
    async (_e, data: { id: string; customUrl?: string; expectedSha256?: string }) => {
      const modelsDir = path.join(app.getPath('userData'), 'offline-models');
      const res = await sharedOfflineModelDownloadManager.startDownload({
        id: data.id,
        modelsDir,
        customUrl: data.customUrl,
        expectedSha256: data.expectedSha256,
        onProgress: (info) => {
          broadcastToAll('pilot:offline-model-progress', info);
        }
      });
      return res;
    }
  );

  ipcMain.handle('pilot:offline-model-cancel', (_e, id: string) => ({
    ok: sharedOfflineModelDownloadManager.cancelDownload(id)
  }));
}
