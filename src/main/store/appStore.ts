import { app, safeStorage } from 'electron';
import { TerminalDetails } from './terminalDetails';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentSession, AppSettings, MemoryItem, ScheduledAutomation, TodoItem } from '../../shared/types';
import { containsMemorySecret } from '../memory/memoryEngine';
import { DebouncedJsonWriter, readJsonWithBackupRecovery, writeJsonAtomicSync } from './atomicPersistence';
import { forkAgentSession } from './sessionForkAndHealth';
import type { ForkRequest } from '../../shared/conversationBranch';
import { compactSession, SessionArchive } from './sessionArchive';
import type { SessionChange } from '../../shared/sessionHistory';
import type { ChangeSelection, ReviewFileReceipt } from '../../shared/fileReview';
import { getSharedUndoLedger } from './undoLedger';
import { recordTurnAdjustment, reviewTurnChanges } from './turnReview';
import { applyChangeSelection, beginSnapshot, discardSnapshot, finishSnapshot, restoreSnapshot, restoreReviewFile, reviewSessionChange, type FinishedChange, type PendingSnapshot } from './fileChanges';
import { executeGitOpsTool } from '../agent/tools/gitOpsTool';

const KEYCHAIN_PREFIX = '__KEYCHAIN_ENC__:';

function encryptSecretValue(plain: string): string {
  if (!plain || plain.startsWith(KEYCHAIN_PREFIX)) return plain;
  try {
    if (safeStorage.isEncryptionAvailable()) {
      const enc = safeStorage.encryptString(plain).toString('base64');
      return `${KEYCHAIN_PREFIX}${enc}`;
    }
  } catch {}
  return plain;
}

function decryptSecretValue(stored: string): string {
  if (!stored || !stored.startsWith(KEYCHAIN_PREFIX)) return stored || '';
  try {
    if (safeStorage.isEncryptionAvailable()) {
      const buf = Buffer.from(stored.slice(KEYCHAIN_PREFIX.length), 'base64');
      return safeStorage.decryptString(buf);
    }
  } catch {}
  return '';
}

function encryptPrivateCredential(plain?: string): string | undefined {
  const encrypted = plain && encryptSecretValue(plain);
  return encrypted?.startsWith(KEYCHAIN_PREFIX) ? encrypted : undefined;
}

export class AppStore {
  private dataDir: string;
  private snapshotDir: string;
  private settingsPath: string;
  private sessionsPath: string;
  private sessionWriter: DebouncedJsonWriter;
  private settings!: AppSettings;
  private sessions: AgentSession[] = [];
  private keepSession?: (id: string) => boolean;
  private readonly archive: SessionArchive;
  readonly terminalDetails: TerminalDetails;
  private readonly retired = new WeakSet<AgentSession>();
  private selectedId = '';
  private onArchived?: (ids: string[]) => void;

  constructor() {
    this.dataDir = path.join(app.getPath('userData'), 'petpilot-data');
    this.snapshotDir = path.join(this.dataDir, 'snapshots');
    fs.mkdirSync(this.snapshotDir, { recursive: true });
    this.settingsPath = path.join(this.dataDir, 'settings.json');
    this.sessionsPath = path.join(this.dataDir, 'sessions.json');
    this.terminalDetails = new TerminalDetails(path.join(this.dataDir, 'terminal-details'), safeStorage);
    this.archive = new SessionArchive(path.join(this.dataDir, 'session-archive'));
    this.sessionWriter = new DebouncedJsonWriter(this.sessionsPath, 180);
    this.load();
  }

  private tryImportLegacyDesktopPetConfig(): Partial<AppSettings> {
    try {
      const legacyPath =
        process.platform === 'darwin'
          ? path.join(os.homedir(), 'Library', 'Application Support', 'DesktopPet', 'config.json')
          : path.join(app.getPath('appData'), 'DesktopPet', 'config.json');

      if (!fs.existsSync(legacyPath)) return {};
      const raw = JSON.parse(fs.readFileSync(legacyPath, 'utf-8'));
      const legacyAi = raw.ai || {};
      return {
        ai: {
          provider: legacyAi.provider === 'ollama' ? 'ollama' : 'openai',
          baseUrl: legacyAi.baseUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          apiKey: legacyAi.apiKey || '',
          workspaceId: legacyAi.workspaceId || '',
          mainModel: legacyAi.model || 'qwen-plus',
          coderModel: 'qwen3-coder-flash-2025-07-28',
          visionModel: 'gui-plus-2026-02-26',
          systemPrompt: legacyAi.systemPrompt || '',
          requireApprovalForSensitive: true,
          shakeToTakeover: true,
          enableOsSandbox: false
        },
        pet: {
          currentCharacter: raw.currentCharacter || 'cat',
          behaviorMode: raw.behaviorMode || 'roam',
          petScale: typeof raw.petScale === 'number' ? raw.petScale : 1.0,
          ghostMode: false,
          bubblesEnabled: raw.bubblesEnabled !== false,
          keySyncEnabled: raw.keySyncEnabled !== false,
          voiceSpeakEnabled: false,
          selectionCompanionEnabled: true,
          customCharacters: Array.isArray(raw.customCharacters) ? raw.customCharacters : []
        }
      };
    } catch {
      return {};
    }
  }

  private load(): void {
    const defaultWorkspace = os.homedir();
    const imported = this.tryImportLegacyDesktopPetConfig();

    const defaults: AppSettings = {
      workbenchTheme: 'light',
      workspaceDir: defaultWorkspace,
      ai: imported.ai || {
        provider: 'openai',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: '',
        backgroundExecutionPreferred: true,
        autoMemoryEnabled: true,
        workspaceId: '',
        mainModel: 'qwen-plus',
        coderModel: 'qwen3-coder-flash-2025-07-28',
        visionModel: 'gui-plus-2026-02-26',
        systemPrompt: '',
        requireApprovalForSensitive: true,
        shakeToTakeover: true,
        enableOsSandbox: false
      },
      pet: imported.pet || {
        currentCharacter: 'cat',
        behaviorMode: 'roam',
        petScale: 1.0,
        ghostMode: false,
        bubblesEnabled: true,
        keySyncEnabled: true,
        voiceSpeakEnabled: false,
        selectionCompanionEnabled: true,
        customCharacters: []
      },
      customSkills: [],
      memories: [],
      todos: [],
      automations: [],
      mcpServers: [],
      profileCards: [],
      slashWorkflows: []
    };

    const loadedSettings = readJsonWithBackupRecovery<Record<string, any>>(
      this.settingsPath,
      (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v))
    );
    if (loadedSettings.data) {
      try {
        const parsed = loadedSettings.data;
        const rawApiKey = String(parsed.ai?.apiKey || '');
        const rawGrounderKey = String(parsed.ai?.grounderApiKey || '');
        const rawMailPassword = String(parsed.mail?.appPassword || '');
        const wasPlaintext = Boolean(rawApiKey && !rawApiKey.startsWith(KEYCHAIN_PREFIX));

        const decryptedMcp = Array.isArray(parsed.mcpServers)
          ? parsed.mcpServers.map((srv: any) => {
              if (!srv?.env || typeof srv.env !== 'object') return srv;
              const decEnv: Record<string, string> = {};
              for (const [k, v] of Object.entries(srv.env)) {
                decEnv[k] = decryptSecretValue(String(v ?? ''));
              }
              return { ...srv, env: decEnv };
            })
          : [];

        const decryptedProfiles = Array.isArray(parsed.modelProfiles)
          ? parsed.modelProfiles.map((p: any) => ({
              ...p,
              apiKey: decryptSecretValue(String(p?.apiKey || ''))
            }))
          : [];

        const decryptedKey = decryptSecretValue(rawApiKey);
        const resolvedApiKey = decryptedKey || defaults.ai.apiKey || '';
        const shouldResaveKey =
          (wasPlaintext || (!decryptedKey && Boolean(resolvedApiKey))) && this.isKeychainAvailable();

        this.settings = {
          ...defaults,
          ...parsed,
          workbenchTheme: parsed.workbenchTheme === 'dark' ? 'dark' : defaults.workbenchTheme,
          ai: { ...defaults.ai, ...(parsed.ai || {}), apiKey: resolvedApiKey,
            grounderApiKey: decryptSecretValue(rawGrounderKey) },
          modelProfiles: decryptedProfiles,
          mail: parsed.mail ? { ...parsed.mail, appPassword: decryptSecretValue(rawMailPassword) } : undefined,
          pet: { ...defaults.pet, ...(parsed.pet || {}) },
          memories: Array.isArray(parsed.memories) ? parsed.memories.filter((item: MemoryItem) =>
            typeof item?.content === 'string' && !containsMemorySecret(item.content)) : [],
          todos: Array.isArray(parsed.todos) ? parsed.todos : [],
          automations: Array.isArray(parsed.automations) ? parsed.automations : [],
          mcpServers: decryptedMcp,
          profileCards: Array.isArray(parsed.profileCards) ? parsed.profileCards : [],
          slashWorkflows: Array.isArray(parsed.slashWorkflows) ? parsed.slashWorkflows : []
        };
        if (shouldResaveKey || [rawGrounderKey, rawMailPassword].some((value) => value && !value.startsWith(KEYCHAIN_PREFIX))) this.saveSettings();
      } catch {
        this.settings = defaults;
      }
    } else {
      this.settings = defaults;
      this.saveSettings();
    }

    const loadedSessions = readJsonWithBackupRecovery<AgentSession[]>(this.sessionsPath, Array.isArray);
    if (loadedSessions.data) {
      try {
        this.sessions = loadedSessions.data;
        let interrupted = false;
        for (const session of this.sessions) {
          for (const message of session.messages ?? []) {
            if (message.runStatus !== 'running') continue;
            delete message.acceptsSteering;
            message.interruptedOnShutdown = true;
            message.runStatus = 'stopped';
            message.failed = true;
            message.content += '\n应用关闭时，本轮任务尚未完成。';
            for (const call of message.toolCalls ?? []) {
              if (call.status !== 'running' && call.status !== 'awaiting_approval') continue;
              call.status = 'error';
              call.result = '应用关闭前未确认此步骤的结果。';
            }
            interrupted = true;
          }
        }
        if (interrupted) {
          try {
            this.saveSessions();
          } catch (error) {
            console.warn('无法保存任务中断状态', (error as Error).message);
          }
        }
      } catch {
        this.sessions = [];
      }
    }
  }

  getWorkflowFile(): string {
    return path.join(this.dataDir, "workflows.json");
  }

  getSettings(): AppSettings {
    return this.settings;
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const grounderKey = patch.ai?.grounderApiKey;
    if (grounderKey && grounderKey !== this.settings.ai.grounderApiKey && !encryptPrivateCredential(grounderKey)) {
      throw new Error('系统钥匙串不可用，无法保存视觉定位密钥。');
    }
    const mailPassword = patch.mail?.appPassword;
    if (mailPassword && mailPassword !== this.settings.mail?.appPassword && !encryptPrivateCredential(mailPassword)) {
      throw new Error('系统钥匙串不可用，无法保存邮箱授权码。');
    }
    const next = {
      ...this.settings,
      ...patch,
      memories: patch.memories ? patch.memories.filter((item) => !containsMemorySecret(item.content)) : this.settings.memories,
      ai: patch.ai ? { ...this.settings.ai, ...patch.ai } : this.settings.ai,
      pet: patch.pet ? { ...this.settings.pet, ...patch.pet } : this.settings.pet
    };
    this.saveSettings(next);
    this.settings = next;
    return next;
  }

  // Long-Term Memory CRUD
  addMemory(category: MemoryItem['category'], content: string, source = '用户保存'): MemoryItem {
    const clean = content.trim();
    if (!clean || containsMemorySecret(clean)) throw new Error('记忆内容为空或包含敏感凭证。');
    const list = [...(this.settings.memories || [])];
    const existingIdx = list.findIndex((m) => m.content === clean);
    const item: MemoryItem = {
      id: existingIdx >= 0 ? list[existingIdx].id : `mem_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      category,
      content: clean,
      updatedAt: Date.now(), source
    };
    if (existingIdx >= 0) list[existingIdx] = item;
    else list.unshift(item);
    this.settings.memories = list;
    this.saveSettings();
    return item;
  }

  deleteMemory(id: string): AppSettings {
    this.settings.memories = (this.settings.memories || []).filter((m) => m.id !== id);
    this.saveSettings();
    return this.settings;
  }

  // Smart Todos & Due-Time Reminders CRUD
  addTodo(params: {
    title: string;
    dueAt?: number;
    priority?: TodoItem['priority'];
  }): TodoItem {
    const item: TodoItem = {
      id: `todo_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      title: params.title.trim(),
      done: false,
      dueAt: params.dueAt,
      notified: false,
      priority: params.priority || 'normal',
      createdAt: Date.now()
    };
    this.settings.todos = [item, ...(this.settings.todos || [])].slice(0, 100);
    this.saveSettings();
    return item;
  }

  toggleTodo(id: string, done?: boolean): AppSettings {
    this.settings.todos = (this.settings.todos || []).map((t) =>
      t.id === id ? { ...t, done: typeof done === 'boolean' ? done : !t.done } : t
    );
    this.saveSettings();
    return this.settings;
  }

  markTodoNotified(id: string): AppSettings {
    this.settings.todos = (this.settings.todos || []).map((t) =>
      t.id === id ? { ...t, notified: true } : t
    );
    this.saveSettings();
    return this.settings;
  }

  deleteTodo(id: string): AppSettings {
    this.settings.todos = (this.settings.todos || []).filter((t) => t.id !== id);
    this.saveSettings();
    return this.settings;
  }

  // Scheduled Automations CRUD
  upsertAutomation(auto: ScheduledAutomation): AppSettings {
    const list = [...(this.settings.automations || [])];
    const idx = list.findIndex((a) => a.id === auto.id);
    if (idx >= 0) list[idx] = auto;
    else list.unshift(auto);
    this.settings.automations = list;
    this.saveSettings();
    return this.settings;
  }

  deleteAutomation(id: string): AppSettings {
    this.settings.automations = (this.settings.automations || []).filter((a) => a.id !== id);
    this.saveSettings();
    return this.settings;
  }

  createFileSnapshot(filePath: string) {
    return beginSnapshot(this.snapshotDir, filePath);
  }

  finishFileSnapshot(snapshot: PendingSnapshot, change: FinishedChange) {
    return finishSnapshot(this.snapshotDir, snapshot, change);
  }

  removeExpiredSnapshots(session: AgentSession) {
    if (session.fileDiffs.length <= 100) return;
    const current = session.fileDiffs[0]?.messageId;
    const expired = session.fileDiffs.findIndex((item, i) => i >= 100 && item.messageId !== current);
    if (expired < 0) return;
    const removed = session.fileDiffs.splice(expired);
    const expiredReplies = new Set(removed.map((item) => item.messageId));
    for (const message of session.messages) {
      if (expiredReplies.has(message.id)) message.changeHistoryTruncated = true;
    }
    for (const item of removed) discardSnapshot(this.snapshotDir, item);
  }

  reviewTurnChanges(sessionId: string, messageId: string) {
    const session = this.getSession(sessionId);
    if (!session) throw new Error('找不到原会话。');
    return reviewTurnChanges(this.snapshotDir, session, messageId);
  }

  reviewFileChange(sessionId: string, diffId: string) {
    const session = this.getSession(sessionId);
    if (!session) throw new Error('找不到此会话的文件变更记录。');
    return reviewSessionChange(this.snapshotDir, session, diffId);
  }

  restoreReviewFile(sessionId: string, userMessageId: string, receipt: ReviewFileReceipt) {
    const session = this.getSession(sessionId);
    if (!session) throw new Error('原始批注会话已失效。');
    return restoreReviewFile(this.snapshotDir, session, userMessageId, receipt);
  }

  revertFileSnapshot(
    sessionId: string,
    diffId: string,
    selection?: ChangeSelection
  ): { ok: boolean; message: string; session?: AgentSession } {
    const session = this.getSession(sessionId);
    const change = session?.fileDiffs.find((item) => item.id === diffId);
    if (!session || !change) return { ok: false, message: '找不到此会话的文件变更记录。' };
    const action = selection?.direction === 'redo' ? '重新应用' : '撤销';
    try {
      if (selection) {
        const receipt = applyChangeSelection(this.snapshotDir, change, selection);
        recordTurnAdjustment(session, change, receipt);
      } else {
        const receipts = restoreSnapshot(this.snapshotDir, change);
        for (const receipt of receipts) recordTurnAdjustment(session, change, receipt);
        change.reverted = true;
        delete change.revertedBlocks;
        change.selectionVersion = (change.selectionVersion ?? 0) + 1;
      }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '无法安全修改，请核对当前文件。' };
    }
    let retired = true;
    try {
      if (change.review?.transactionId) {
        getSharedUndoLedger(this.dataDir).retireTransaction(change.review.transactionId);
      }
    } catch {
      // A secondary history failure must not prevent saving the new selection.
      retired = false;
    }
    try {
      this.upsertSession(session, true);
    } catch {
      return { ok: true, session, message: '已' + action + '文件改动，但记录保存失败，请核对磁盘空间。' };
    }
    if (!retired) return { ok: true, session, message: '已' + action + '文件改动，但历史记录未同步。请核对当前文件。' };
    if (selection) return { ok: true, session, message: '已' + action + ' ' + selection.blockIds.length + ' 处改动。' };
    return { ok: true, session, message: '已撤销 ' + path.basename(change.filePath) + ' 的这次变更。' };
  }

  isKeychainAvailable(): boolean {
    try {
      return safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  private saveSettings(settings = this.settings): void {
    const encryptedMcp = (settings.mcpServers || []).map((srv) => {
      if (!srv.env) return srv;
      const encEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(srv.env)) {
        encEnv[k] = encryptSecretValue(v);
      }
      return { ...srv, env: encEnv };
    });

    const encryptedProfiles = (settings.modelProfiles || []).map((p) => {
      const apiKey = p.apiKey ? encryptPrivateCredential(p.apiKey) : '';
      if (apiKey === undefined) throw new Error('系统钥匙串不可用，无法保存模型档案密钥。');
      return { ...p, apiKey };
    });

    const diskCopy: AppSettings = {
      ...settings,
      ai: {
        ...settings.ai,
        apiKey: encryptSecretValue(settings.ai.apiKey),
        grounderApiKey: encryptPrivateCredential(settings.ai.grounderApiKey)
      },
      modelProfiles: encryptedProfiles,
      mail: settings.mail ? { ...settings.mail, appPassword: encryptPrivateCredential(settings.mail.appPassword) } : undefined,
      mcpServers: encryptedMcp
    };
    writeJsonAtomicSync(this.settingsPath, diskCopy, { backup: true, mode: 0o600 });
  }

  getSessions(): AgentSession[] {
    return this.sessions;
  }

  getSession(id: string): AgentSession | undefined {
    return this.sessions.find((s) => s.id === id);
  }

  preserveTaskSessions(keepSession: (id: string) => boolean): void {
    this.keepSession = keepSession;
  }

  watchArchivedSessions(notify: (ids: string[]) => void): void {
    this.onArchived = notify;
  }

  selectSession(id: string): void {
    this.selectedId = this.getSession(id)?.id ?? '';
  }

  archivedSessions(cursor?: unknown) {
    return this.archive.page(cursor, (id) => Boolean(this.getSession(id)));
  }

  private protectedSession(session: AgentSession) {
    return this.keepSession?.(session.id) || session.messages.some((item) => item.runStatus === 'running');
  }

  // Archive before changing the live snapshot. If a write fails the active
  // copy wins and remains available for a subsequent retry.
  private commitHistory(next: AgentSession[], archived: string[], refreshBackup = false) {
    this.sessionWriter.flushSync(next.map(compactSession), true);
    const retained = new Set(next);
    for (const item of this.sessions) {
      if (!retained.has(item)) this.retired.add(item);
    }
    this.sessions = next;
    if (refreshBackup || archived.length) {
      try {
        fs.copyFileSync(this.sessionsPath, this.sessionsPath + '.bak');
      } catch {
        // An older backup must not resurrect a record after an explicit deletion.
        try { fs.unlinkSync(this.sessionsPath + '.bak'); } catch { /* No backup available. */ }
      }
    }
    if (archived.length) {
      if (archived.includes(this.selectedId)) this.selectedId = '';
      try { this.onArchived?.(archived); } catch { /* The workbench may be closing. */ }
    }
  }

  private insertSession(session: AgentSession, restored = false) {
    const entries = [session, ...this.sessions];
    const archived: string[] = [];
    if (entries.length > 40) {
      const ordinary = entries.filter((item) => !item.pinned && !this.protectedSession(item));
      // Keep the new entry and the most recently used threads, not simply
      // the last 40 created. A user can be reading an older conversation.
      const older = ordinary.filter((item) => item !== session)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(ordinary.includes(session) ? 39 : 40);
      for (const item of older) {
        if (this.selectedId === item.id) continue;
        try {
          this.archive.store(item);
          archived.push(item.id);
        } catch {
          // Storage unavailable or legacy data we cannot restore. Retain it.
        }
      }
    }
    const moved = new Set(archived);
    this.commitHistory(entries.filter(({id}) => !moved.has(id)), archived, restored);
  }

  manageSession(change: SessionChange): AgentSession | undefined {
    const {id, action} = change;
    const session = this.getSession(id);
    if (action === 'deleteArchived' || action === 'restore') {
      if (session) throw new Error('这条会话已经在侧栏中。');
      if (action === 'deleteArchived') {
        const archived = this.archive.read(id);
        this.archive.remove(id);
        this.terminalDetails.removeSession(id);
        for (const item of archived.fileDiffs) discardSnapshot(this.snapshotDir, item);
        return;
      }
      const restored = this.archive.read(id);
      restored.updatedAt = Date.now();
      this.insertSession(restored, true);
      try { this.archive.remove(id); } catch { /* Active snapshot takes precedence. */ }
      return restored;
    }
    if (!session) throw new Error('找不到这条会话，请重新搜索。');
    if (action === 'delete') {
      this.deleteSession(id);
      return;
    }
    if (action === 'archive') {
      if (this.protectedSession(session)) throw new Error('请先处理待执行任务和未发送的草稿，再归档会话。');
      this.archive.store(session);
      this.commitHistory(this.sessions.filter((item) => item.id !== id), [id]);
      return;
    }
    const patch = change.action === 'pin' ? { pinned: change.pinned } :
      { title: change.title, customTitle: true };
    this.sessionWriter.flushSync(this.sessions.map((item) =>
      compactSession(item === session ? { ...item, ...patch } : item)), true);
    // Preserve references held by a worker during a streaming turn.
    Object.assign(session, patch);
    return session;
  }

  createSession(title = '新助手任务', workspaceDir?: string): AgentSession {
    const now = Date.now();
    const session: AgentSession = {
      id: `sess_${now}_${Math.random().toString(36).slice(2, 6)}`,
      title,
      workspaceDir: workspaceDir || this.settings.workspaceDir,
      createdAt: now,
      updatedAt: now,
      messages: [],
      screenActions: [],
      terminalLogs: [],
      fileDiffs: []
    };
    this.insertSession(session);
    return session;
  }

  forkSession(
    sourceSessionId: string,
    opts?: Omit<ForkRequest, 'sessionId'>
  ): AgentSession | null {
    const source = this.getSession(sourceSessionId);
    if (!source) return null;
    const forked = forkAgentSession(source, opts);
    if (!opts?.kind && opts?.saveGitCheckpoint === true && source.workspaceDir) {
      try {
        const cp = executeGitOpsTool(
          { action: 'checkpoint_save', label: `fork-${source.id.slice(-6)}` },
          source.currentCwd || source.workspaceDir
        );
        const m = cp.text.match(/`([^`]+)`/);
        if (cp.ok && m?.[1] && forked.forkedFrom) forked.forkedFrom.checkpointId = m[1];
      } catch {
        // best-effort checkpoint
      }
    }
    this.insertSession(forked);
    return forked;
  }

  upsertSession(session: AgentSession, durable = false): void {
    // A delayed result from before archive/delete cannot revive the removed
    // chat, or overwrite an independently restored copy with the same ID.
    if (this.retired.has(session)) throw new Error('会话已变更，请重新打开后核对结果。');
    session.updatedAt = Date.now();
    const idx = this.sessions.findIndex((s) => s.id === session.id);
    const isNew = idx < 0;
    if (idx >= 0) this.sessions[idx] = session;
    else this.sessions.unshift(session);
    const latestMsg = session.messages?.[session.messages.length - 1];
    const turnSettled = latestMsg?.role === 'assistant' && latestMsg.runStatus && latestMsg.runStatus !== 'running';
    this.saveSessions(durable, durable || isNew || Boolean(turnSettled));
  }

  deleteSession(id: string): void {
    const removed = this.getSession(id);
    if (!removed) return;
    this.archive.remove(id, true);
    this.commitHistory(this.sessions.filter((s) => s.id !== id), [], true);
    this.terminalDetails.removeSession(id);
    if (this.selectedId === id) this.selectedId = '';
    for (const item of removed.fileDiffs) discardSnapshot(this.snapshotDir, item);
  }

  private buildCompactSessions(): AgentSession[] {
    return this.sessions.map(compactSession);
  }

  private saveSessions(durable = false, immediate = durable): void {
    if (immediate || durable) {
      this.sessionWriter.flushSync(this.buildCompactSessions(), durable);
    } else {
      this.sessionWriter.schedule(() => this.buildCompactSessions());
    }
  }

  flushSync(): void {
    this.sessionWriter.flushSync(this.buildCompactSessions(), true);
  }
}
