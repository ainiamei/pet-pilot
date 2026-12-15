import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { redactSecrets } from '../security/securityGuard';

export type AuditCategory = 'fs' | 'shell' | 'browser' | 'im' | 'git' | 'patrol' | 'agent';
export type AuditStatus = 'ok' | 'blocked' | 'error';

export interface AuditTrailEntry {
  id: string;
  ts: number;
  isoTime: string;
  sessionId?: string;
  workspaceDir?: string;
  category: AuditCategory;
  toolName: string;
  summary: string;
  status: AuditStatus;
  durationMs?: number;
  costUsd?: number;
  diffPreview?: string;
  rewindTurnIndex?: number;
}

export interface AuditQueryFilter {
  sessionId?: string;
  category?: AuditCategory;
  status?: AuditStatus;
  sinceMs?: number;
  limit?: number;
  filePath?: string;
}

export interface AuditTrailSummary {
  total: number;
  okCount: number;
  blockedCount: number;
  errorCount: number;
  totalCostUsd: number;
  byCategory: Record<string, number>;
}

export function getDefaultAuditTrailPath(userHome = os.homedir()): string {
  return path.join(userHome, '.petpilot', 'audit', 'audit-trail.jsonl');
}

export function classifyAuditCategory(toolName: string): AuditCategory {
  const n = String(toolName || '').toLowerCase();
  if (/shell|terminal|exec|pty/.test(n)) return 'shell';
  if (/git|worktree|pr_/.test(n)) return 'git';
  if (/browser|web_|url/.test(n)) return 'browser';
  if (/wechat|im_messenger|mail|lark|wecom|dingtalk/.test(n)) return 'im';
  if (/patrol|cron|schedule/.test(n)) return 'patrol';
  if (/file|patch|edit|write|read|grep|glob|office|template/.test(n)) return 'fs';
  return 'agent';
}

export function appendAuditEntry(
  input: Omit<AuditTrailEntry, 'id' | 'ts' | 'isoTime' | 'category'> & {
    id?: string;
    ts?: number;
    category?: AuditCategory;
  },
  opts?: { filePath?: string; userHome?: string }
): AuditTrailEntry {
  const ts = input.ts ?? Date.now();
  const entry: AuditTrailEntry = {
    id: input.id || `aud_${ts.toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    ts,
    isoTime: new Date(ts).toISOString(),
    sessionId: input.sessionId,
    workspaceDir: input.workspaceDir,
    category: input.category || classifyAuditCategory(input.toolName),
    toolName: input.toolName,
    summary: redactSecrets(String(input.summary || '')).slice(0, 600),
    status: input.status,
    durationMs: input.durationMs,
    costUsd: input.costUsd,
    diffPreview: input.diffPreview ? redactSecrets(input.diffPreview).slice(0, 1200) : undefined,
    rewindTurnIndex: input.rewindTurnIndex
  };

  const filePath = opts?.filePath || getDefaultAuditTrailPath(opts?.userHome);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf-8');
  return entry;
}

export function queryAuditTrail(filter: AuditQueryFilter = {}): AuditTrailEntry[] {
  const filePath = filter.filePath || getDefaultAuditTrailPath();
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf-8');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim());
  const out: AuditTrailEntry[] = [];

  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const item = JSON.parse(lines[i]) as AuditTrailEntry;
      if (filter.sessionId && item.sessionId !== filter.sessionId) continue;
      if (filter.category && item.category !== filter.category) continue;
      if (filter.status && item.status !== filter.status) continue;
      if (typeof filter.sinceMs === 'number' && item.ts < filter.sinceMs) continue;
      out.push(item);
      if (filter.limit && out.length >= filter.limit) break;
    } catch {
      // skip malformed JSONL line
    }
  }
  return out;
}

export function summarizeAuditTrail(entries: AuditTrailEntry[]): AuditTrailSummary {
  const byCategory: Record<string, number> = {};
  let okCount = 0;
  let blockedCount = 0;
  let errorCount = 0;
  let totalCostUsd = 0;

  for (const e of entries) {
    byCategory[e.category] = (byCategory[e.category] || 0) + 1;
    if (e.status === 'ok') okCount++;
    else if (e.status === 'blocked') blockedCount++;
    else errorCount++;
    if (typeof e.costUsd === 'number' && Number.isFinite(e.costUsd)) {
      totalCostUsd += e.costUsd;
    }
  }

  return {
    total: entries.length,
    okCount,
    blockedCount,
    errorCount,
    totalCostUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000,
    byCategory
  };
}

export function exportAuditTrailMarkdown(entries: AuditTrailEntry[]): string {
  const sum = summarizeAuditTrail(entries);
  const lines: string[] = [
    '# PetPilot 操作审计时间线 (Audit Trail)',
    '',
    `- 总记录数：**${sum.total}**（✅ ${sum.okCount} · ⛔ ${sum.blockedCount} · ❌ ${sum.errorCount}）`,
    `- 累计模型费用：**$${sum.totalCostUsd.toFixed(4)}**`,
    '',
    '| 时间 | 类别 | 工具 | 状态 | 摘要 |',
    '| --- | --- | --- | --- | --- |'
  ];

  for (const e of entries) {
    const icon = e.status === 'ok' ? '✅' : e.status === 'blocked' ? '⛔' : '❌';
    const safeSummary = e.summary.replace(/\|/g, '\\|').replace(/\n/g, ' ');
    lines.push(`| ${e.isoTime} | ${e.category} | \`${e.toolName}\` | ${icon} ${e.status} | ${safeSummary} |`);
  }
  return `${lines.join('\n')}\n`;
}
