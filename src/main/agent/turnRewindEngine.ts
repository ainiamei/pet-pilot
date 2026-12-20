import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { writeJsonAtomicSync } from '../store/atomicPersistence';
import { executeGitOpsTool } from './tools/gitOpsTool';

export type RewindMode = 'both' | 'code_only' | 'chat_only';

export interface TurnCheckpoint {
  turnIndex: number;
  label: string;
  createdAt: string;
  messageCount: number;
  gitCheckpointId?: string;
  gitSha?: string;
  /** @deprecated Read only for compatibility with old records. */
  untrackedFiles?: string[];
}

export interface RewindResult<TMessage = unknown> {
  ok: boolean;
  mode: RewindMode;
  turnIndex: number;
  restoredCode: boolean;
  restoredChat: boolean;
  /** @deprecated Rewind never removes untracked files. */
  removedUntrackedFiles: string[];
  restoredMessages?: TMessage[];
  summary: string;
  error?: string;
}

function getGitTopLevel(cwd: string): string | null {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf-8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    }).replace(/\r?\n$/, '');
  } catch {
    return null;
  }
}

export function normalizeRewindMode(raw?: string): RewindMode {
  const v = String(raw === undefined ? 'both' : raw)
    .trim()
    .toLowerCase();
  if (v === 'code' || v === 'code_only' || v === 'code-only') return 'code_only';
  if (v === 'chat' || v === 'chat_only' || v === 'chat-only' || v === 'conversation') return 'chat_only';
  if (v === 'both') return 'both';
  throw new Error('未知的回溯模式，请指定 both、code_only 或 chat_only。');
}

const historyLimit = 60;
const checkpointId = /^cp_[a-zA-Z0-9_-]{1,128}$/;
const gitObject = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function isRecord(data: unknown): data is Record<string, unknown> {
  return typeof data === 'object' && data !== null && !Array.isArray(data);
}

function validDate(value: unknown) {
  return (
    typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
  );
}

function validCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validRow(row: unknown): row is TurnCheckpoint {
  if (
    !isRecord(row) ||
    !validCount(row.turnIndex) ||
    row.turnIndex < 1 ||
    !validCount(row.messageCount) ||
    typeof row.label !== 'string' ||
    !row.label.trim() ||
    row.label.length > 120 ||
    !validDate(row.createdAt)
  )
    return false;
  if (
    row.untrackedFiles !== undefined &&
    (!Array.isArray(row.untrackedFiles) || !row.untrackedFiles.every((item) => typeof item === 'string'))
  )
    return false;
  if (row.gitCheckpointId === undefined && row.gitSha === undefined) return true;
  return (
    typeof row.gitCheckpointId === 'string' &&
    checkpointId.test(row.gitCheckpointId) &&
    typeof row.gitSha === 'string' &&
    gitObject.test(row.gitSha)
  );
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/** A session's chat offsets and tracked working-tree snapshots share one timeline. */
export class TurnRewindManager {
  private readonly workspaceDir: string;
  private readonly filePath: string;

  constructor(
    workspaceDir: string,
    private readonly sessionId: string,
    opts?: { storageDir?: string }
  ) {
    if (!sessionId?.trim()) throw new Error('回溯检查点需要有效的会话编号。');
    this.workspaceDir = path.resolve(workspaceDir || process.cwd());
    const baseDir = opts?.storageDir || path.join(os.homedir(), '.petpilot', 'checkpoints');
    // Only sanitize the file name. The stored session must match the original identifier.
    this.filePath = path.join(baseDir, sessionId.replace(/[^a-zA-Z0-9._-]+/g, '_') + '.json');
  }

  private readFile(): string | undefined {
    const info = fs.lstatSync(this.filePath, { throwIfNoEntry: false });
    if (!info) return;
    if (!info.isFile()) throw new Error('检查点存储路径不是普通文件。');
    return fs.readFileSync(this.filePath, 'utf8');
  }

  private load() {
    const raw = this.readFile();
    const checkpoints: TurnCheckpoint[] = [];
    if (raw === undefined) return { raw, checkpoints };
    const damaged = new Error('检查点文件损坏或版本不支持，已停止回溯并保留原文件。');
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      throw damaged;
    }
    if (
      !isRecord(data) ||
      data.version !== 1 ||
      !validDate(data.updatedAt) ||
      !Array.isArray(data.checkpoints) ||
      data.checkpoints.length > historyLimit
    )
      throw damaged;
    if (data.sessionId !== this.sessionId) throw new Error('检查点属于其他会话，请切回原会话。');
    if (
      data.workspaceDir !== this.workspaceDir ||
      (data.workspaceRealPath !== undefined &&
        data.workspaceRealPath !== fs.realpathSync.native(this.workspaceDir))
    ) {
      throw new Error('当前工作区与检查点不匹配，请切回原工作树。');
    }
    for (const row of data.checkpoints) {
      if (!validRow(row) || row.turnIndex <= (checkpoints.at(-1)?.turnIndex ?? 0)) throw damaged;
      const { turnIndex, label, createdAt, messageCount, gitCheckpointId, gitSha } = row;
      checkpoints.push({ turnIndex, label, createdAt, messageCount, gitCheckpointId, gitSha });
    }
    return { raw, checkpoints };
  }

  listCheckpoints(): TurnCheckpoint[] {
    return this.load().checkpoints;
  }

  private save(checkpoints: TurnCheckpoint[], previous: string | undefined) {
    if (this.readFile() !== previous) throw new Error('检查点记录已变化，请刷新后重试。');
    writeJsonAtomicSync(
      this.filePath,
      {
        version: 1,
        sessionId: this.sessionId,
        workspaceDir: this.workspaceDir,
        workspaceRealPath: fs.realpathSync.native(this.workspaceDir),
        updatedAt: new Date().toISOString(),
        checkpoints: checkpoints.slice(-historyLimit)
      },
      { durable: true, backup: false }
    );
  }

  recordTurnCheckpoint(input: { label: string; messageCount: number; chatOnly?: boolean }): TurnCheckpoint {
    const { raw, checkpoints } = this.load();
    const turnIndex = (checkpoints.at(-1)?.turnIndex ?? 0) + 1;
    if (
      !Number.isSafeInteger(turnIndex) ||
      !validCount(input.messageCount) ||
      typeof input.label !== 'string'
    ) {
      throw new Error('检查点轮次、名称或消息数量无效。');
    }
    let cp: TurnCheckpoint = {
      turnIndex,
      label: input.label.trim().slice(0, 120) || 'Turn #' + turnIndex,
      createdAt: new Date().toISOString(),
      messageCount: input.messageCount
    };
    const repoRoot = input.chatOnly ? null : getGitTopLevel(this.workspaceDir);
    if (repoRoot) {
      const result = executeGitOpsTool(
        { action: 'checkpoint_save', label: 'turn_' + turnIndex + '_' + cp.label.slice(0, 20) },
        repoRoot
      );
      if (result.ok) {
        const candidate = { ...cp, gitCheckpointId: result.data?.checkpointId, gitSha: result.data?.sha };
        if (!validRow(candidate) || !candidate.gitCheckpointId) throw new Error('Git 返回的检查点无效。');
        cp = candidate;
      }
    }
    checkpoints.push(cp);
    this.save(checkpoints, raw);
    return cp;
  }

  rewindToTurn<TMessage = unknown>(
    turnIndex: number,
    mode: RewindMode,
    currentMessages: TMessage[]
  ): RewindResult<TMessage> {
    let restoredCode = false;
    let backup = '';
    const fail = (error: string): RewindResult<TMessage> => ({
      ok: false,
      mode,
      turnIndex,
      restoredCode,
      restoredChat: false,
      removedUntrackedFiles: [],
      summary: (restoredCode ? '代码已回溯，对话未变。' : '') + error + backup,
      error
    });
    if (mode !== 'both' && mode !== 'chat_only' && mode !== 'code_only') return fail('回溯模式无效。');
    try {
      const { raw, checkpoints } = this.load();
      const target = checkpoints.find((row) => row.turnIndex === turnIndex);
      if (!target) return fail('未找到第 ' + turnIndex + ' 轮检查点。');
      const restoreChat = mode !== 'code_only';
      if (restoreChat && (!Array.isArray(currentMessages) || target.messageCount > currentMessages.length)) {
        return fail('检查点的消息数量超出当前对话范围，已停止回溯。');
      }
      if (mode !== 'chat_only') {
        if (!target.gitCheckpointId || !target.gitSha) {
          return fail('该轮没有 Git 代码快照，可选择仅回溯对话。');
        }
        const repoRoot = getGitTopLevel(this.workspaceDir);
        if (!repoRoot) return fail('当前目录已不是 Git 工作树，请切回原工作树。');
        const result = executeGitOpsTool(
          { action: 'checkpoint_restore', checkpointId: target.gitCheckpointId, expectedSha: target.gitSha },
          repoRoot
        );
        const id = result.data?.backupId;
        if (typeof id === 'string' && checkpointId.test(id)) backup = '回溯前备份编号为 ' + id + '。';
        if (!result.ok) {
          if (typeof id === 'string' && result.text.includes(id)) backup = '';
          return fail('代码恢复失败。' + result.text);
        }
        restoredCode = true;
        if (!backup) return fail('未收到有效备份编号，请检查 Git 检查点。');
        backup += '未追踪文件及暂存区均已保留。';
      }

      const restoredMessages = restoreChat ? currentMessages.slice(0, target.messageCount) : undefined;
      if (restoreChat)
        this.save(
          checkpoints.filter((row) => row.turnIndex < turnIndex),
          raw
        );
      const code = restoredCode ? '已恢复跟踪文件到 ' + target.gitSha?.slice(0, 8) + '。' : '';
      const chat = restoreChat ? '对话已回溯至 ' + target.messageCount + ' 条消息。' : '';
      return {
        ok: true,
        mode,
        turnIndex,
        restoredCode,
        restoredChat: restoreChat,
        removedUntrackedFiles: [],
        restoredMessages,
        summary: '⏪ 已回溯至第 ' + turnIndex + ' 轮「' + target.label + '」。' + code + chat + backup
      };
    } catch (error) {
      return fail(messageOf(error));
    }
  }
}

export function formatRewindChecklist(checkpoints: TurnCheckpoint[]): string {
  if (checkpoints.length === 0) {
    return '⏪ 当前会话暂无可回溯的历史轮次检查点。';
  }
  const lines = [
    `⏪ 可回溯的历史检查点（共 ${checkpoints.length} 个，使用 /rewind <编号> [both|code_only|chat_only]）：`
  ];
  for (const cp of checkpoints) {
    const gitTag = cp.gitSha ? `git:${cp.gitSha.slice(0, 7)}` : 'chat-only';
    lines.push(`  #${cp.turnIndex} [${gitTag} | msgs=${cp.messageCount}] ${cp.label}`);
  }
  return lines.join('\n');
}
