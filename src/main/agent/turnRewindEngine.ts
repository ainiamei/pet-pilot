import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { executeGitOpsTool } from './tools/gitOpsTool';

export type RewindMode = 'both' | 'code_only' | 'chat_only';

export interface TurnCheckpoint {
  turnIndex: number;
  label: string;
  createdAt: string;
  messageCount: number;
  gitCheckpointId?: string;
  gitSha?: string;
  untrackedFiles?: string[];
}

export interface RewindResult<TMessage = unknown> {
  ok: boolean;
  mode: RewindMode;
  turnIndex: number;
  restoredCode: boolean;
  restoredChat: boolean;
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
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
  } catch {
    return null;
  }
}

function listUntrackedFiles(repoRoot: string): string[] {
  try {
    const out = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
      cwd: repoRoot,
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function normalizeRewindMode(raw?: string): RewindMode {
  const v = String(raw || 'both').trim().toLowerCase();
  if (v === 'code' || v === 'code_only' || v === 'code-only') return 'code_only';
  if (v === 'chat' || v === 'chat_only' || v === 'chat-only' || v === 'conversation') return 'chat_only';
  return 'both';
}

/**
 * Claude Code-style dual-dimension checkpoint manager (`/rewind`):
 * Captures a zero-disruption Git working-tree snapshot + conversation message offset
 * before each user turn, enabling atomic rollback in `both`, `code_only`, or `chat_only` modes.
 */
export class TurnRewindManager {
  private readonly workspaceDir: string;
  private readonly sessionId: string;
  private readonly filePath: string;

  constructor(workspaceDir: string, sessionId: string, opts?: { storageDir?: string }) {
    this.workspaceDir = path.resolve(workspaceDir || process.cwd());
    this.sessionId = sessionId.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'default';
    const baseDir = opts?.storageDir || path.join(os.homedir(), '.petpilot', 'checkpoints');
    fs.mkdirSync(baseDir, { recursive: true });
    this.filePath = path.join(baseDir, `${this.sessionId}.json`);
  }

  listCheckpoints(): TurnCheckpoint[] {
    try {
      if (!fs.existsSync(this.filePath)) return [];
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf-8'));
      return Array.isArray(parsed?.checkpoints) ? parsed.checkpoints : [];
    } catch {
      return [];
    }
  }

  private saveCheckpoints(checkpoints: TurnCheckpoint[]): void {
    const payload = {
      version: 1,
      sessionId: this.sessionId,
      workspaceDir: this.workspaceDir,
      updatedAt: new Date().toISOString(),
      checkpoints: checkpoints.slice(-60)
    };
    fs.writeFileSync(this.filePath, JSON.stringify(payload, null, 2), 'utf-8');
  }

  recordTurnCheckpoint(input: { label: string; messageCount: number }): TurnCheckpoint {
    const existing = this.listCheckpoints();
    const nextIndex = existing.length > 0 ? existing[existing.length - 1].turnIndex + 1 : 1;
    const repoRoot = getGitTopLevel(this.workspaceDir);

    let gitCheckpointId: string | undefined;
    let gitSha: string | undefined;
    let untrackedFiles: string[] | undefined;

    if (repoRoot) {
      const cpRes = executeGitOpsTool(
        { action: 'checkpoint_save', label: `turn_${nextIndex}_${input.label.slice(0, 20)}` },
        repoRoot
      );
      if (cpRes.ok && cpRes.data) {
        gitCheckpointId = String(cpRes.data.checkpointId || '');
        gitSha = String(cpRes.data.sha || '');
      }
      untrackedFiles = listUntrackedFiles(repoRoot);
    }

    const cp: TurnCheckpoint = {
      turnIndex: nextIndex,
      label: input.label.trim().slice(0, 120) || `Turn #${nextIndex}`,
      createdAt: new Date().toISOString(),
      messageCount: Math.max(0, Math.floor(input.messageCount)),
      gitCheckpointId,
      gitSha,
      untrackedFiles
    };

    existing.push(cp);
    this.saveCheckpoints(existing);
    return cp;
  }

  rewindToTurn<TMessage = unknown>(
    turnIndex: number,
    mode: RewindMode,
    currentMessages: TMessage[]
  ): RewindResult<TMessage> {
    const all = this.listCheckpoints();
    const target = all.find((c) => c.turnIndex === turnIndex);
    if (!target) {
      return {
        ok: false,
        mode,
        turnIndex,
        restoredCode: false,
        restoredChat: false,
        removedUntrackedFiles: [],
        summary: `未找到第 ${turnIndex} 轮检查点。`,
        error: `Checkpoint #${turnIndex} not found`
      };
    }

    let restoredCode = false;
    const removedUntrackedFiles: string[] = [];

    if (mode === 'both' || mode === 'code_only') {
      const repoRoot = getGitTopLevel(this.workspaceDir);
      if (!repoRoot || !target.gitCheckpointId) {
        if (mode === 'code_only') {
          return {
            ok: false,
            mode,
            turnIndex,
            restoredCode: false,
            restoredChat: false,
            removedUntrackedFiles: [],
            summary: `检查点 #${turnIndex} 不包含 Git 代码快照（非 Git 仓库）。`,
            error: 'No Git snapshot recorded for checkpoint'
          };
        }
      } else {
        const restoreRes = executeGitOpsTool(
          { action: 'checkpoint_restore', checkpointId: target.gitCheckpointId },
          repoRoot
        );
        if (!restoreRes.ok) {
          return {
            ok: false,
            mode,
            turnIndex,
            restoredCode: false,
            restoredChat: false,
            removedUntrackedFiles: [],
            summary: `代码检查点恢复失败：${restoreRes.text}`,
            error: restoreRes.text
          };
        }
        restoredCode = true;

        // Clean up untracked files created strictly AFTER this checkpoint
        if (Array.isArray(target.untrackedFiles)) {
          const allowedBefore = new Set(target.untrackedFiles);
          const nowUntracked = listUntrackedFiles(repoRoot);
          for (const rel of nowUntracked) {
            if (allowedBefore.has(rel)) continue;
            const abs = path.resolve(repoRoot, rel);
            const relCheck = path.relative(repoRoot, abs);
            if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck) || relCheck.startsWith('.git')) {
              continue;
            }
            try {
              if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
                fs.unlinkSync(abs);
                removedUntrackedFiles.push(rel);
              }
            } catch {
              // ignore locked files
            }
          }
        }
      }
    }

    let restoredChat = false;
    let restoredMessages: TMessage[] | undefined;

    if (mode === 'both' || mode === 'chat_only') {
      restoredMessages = currentMessages.slice(0, target.messageCount);
      restoredChat = true;
      // Keep checkpoints strictly prior to the rewound turn when rolling back conversation timeline
      this.saveCheckpoints(all.filter((c) => c.turnIndex < turnIndex));
    }

    const modeLabel =
      mode === 'both' ? '代码 + 对话' : mode === 'code_only' ? '仅代码' : '仅对话';
    const details: string[] = [];
    if (restoredCode) {
      details.push(
        `工作区代码已恢复至 ${target.gitSha?.slice(0, 8) || target.gitCheckpointId}${removedUntrackedFiles.length ? `（并清理 ${removedUntrackedFiles.length} 个后续新增未追踪文件）` : ''}`
      );
    }
    if (restoredChat) {
      details.push(`对话消息已回溯至 ${target.messageCount} 条`);
    }

    return {
      ok: true,
      mode,
      turnIndex,
      restoredCode,
      restoredChat,
      removedUntrackedFiles,
      restoredMessages,
      summary: `⏪ 已回溯至第 #${turnIndex} 轮「${target.label}」（模式：${modeLabel}）：${details.join('；')}。`
    };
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
