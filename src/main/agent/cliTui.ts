import * as fs from 'node:fs';
import * as path from 'node:path';
import { colorizeUnifiedDiff } from './cliFormatter';

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export type TuiApprovalKeyResult =
  | { decision: 'accept' }
  | { decision: 'reject' }
  | { decision: 'accept_session' }
  | { decision: 'comment' }
  | { decision: 'unknown' };

export function parseTuiApprovalKey(raw: string): TuiApprovalKeyResult {
  const k = String(raw || '').trim().toLowerCase();
  if (k === 'y' || k === 'yes' || k === '1' || k === '') return { decision: 'accept' };
  if (k === 'n' || k === 'no' || k === '2') return { decision: 'reject' };
  if (k === 'a' || k === 'always' || k === 'all' || k === '3') return { decision: 'accept_session' };
  if (k === 'c' || k === 'comment' || k === '4') return { decision: 'comment' };
  return { decision: 'unknown' };
}

/**
 * Renders a Codex-style ANSI inline diff approval card for terminal TUI sessions.
 */
export function renderInlineApprovalPrompt(opts: {
  title: string;
  filePath?: string;
  rawDiff: string;
  additions?: number;
  deletions?: number;
  useColor?: boolean;
}): string {
  const useColor = opts.useColor !== false;
  const dim = useColor ? '\x1b[2m' : '';
  const bold = useColor ? '\x1b[1m' : '';
  const cyan = useColor ? '\x1b[36m' : '';
  const reset = useColor ? '\x1b[0m' : '';
  const stats =
    opts.additions != null || opts.deletions != null
      ? ` (+${opts.additions ?? 0}/-${opts.deletions ?? 0})`
      : '';
  const header = `${bold}${cyan}┌─ 🔍 审批代码变更：${opts.title}${opts.filePath ? ` (${opts.filePath})` : ''}${stats}${reset}`;
  const diffBody = useColor ? colorizeUnifiedDiff(opts.rawDiff) : opts.rawDiff;
  const footer = `${dim}└─ [y] 采纳  [n] 拒绝  [a] 本会话自动放行  [c] 批注打回${reset}`;
  return `${header}\n${diffBody}\n${footer}`;
}

/**
 * Lightweight ANSI live spinner + elapsed-seconds tool status bar for TTY terminals.
 * Automatically degrades to silent/line-buffered output when stdout is not a TTY.
 */
export class CliSpinnerBar {
  private timer: NodeJS.Timeout | null = null;
  private frameIdx = 0;
  private startedAt = 0;
  private status = '';

  constructor(
    private readonly stream: { write: (s: string) => void; isTTY?: boolean } = process.stdout
  ) {}

  start(initialStatus: string): void {
    this.startedAt = Date.now();
    this.status = initialStatus;
    if (!this.stream.isTTY) return;
    this.stop();
    this.render();
    this.timer = setInterval(() => {
      this.frameIdx = (this.frameIdx + 1) % SPINNER_FRAMES.length;
      this.render();
    }, 90);
  }

  update(status: string): void {
    this.status = status;
    if (this.stream.isTTY) this.render();
  }

  private render(): void {
    const elapsed = ((Date.now() - this.startedAt) / 1000).toFixed(1);
    const frame = SPINNER_FRAMES[this.frameIdx];
    this.stream.write(`\r\x1b[2K\x1b[36m${frame}\x1b[0m \x1b[2m[${elapsed}s]\x1b[0m ${this.status.slice(0, 96)}`);
  }

  stop(finalLine?: string): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.stream.isTTY) {
      this.stream.write('\r\x1b[2K');
    }
    if (finalLine) {
      this.stream.write(`${finalLine}\n`);
    }
  }
}

const SKIP_SCAN_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'out',
  'build',
  'release',
  '.next',
  'offline-assets',
  '.local-app',
  'coverage'
]);

function walkWorkspaceFiles(rootDir: string, maxFiles = 600): string[] {
  const results: string[] = [];
  const stack: string[] = [rootDir];
  while (stack.length > 0 && results.length < maxFiles) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (results.length >= maxFiles) break;
      if (ent.name.startsWith('.') && ent.name !== '.claude' && ent.name !== '.petpilot') continue;
      if (SKIP_SCAN_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        results.push(path.relative(rootDir, full).replace(/\\/g, '/'));
      }
    }
  }
  return results;
}

function fuzzyScore(candidate: string, query: string): number {
  const c = candidate.toLowerCase();
  const q = query.toLowerCase();
  if (!q) return 1;
  const base = path.basename(c);
  if (base === q) return 1000;
  if (base.startsWith(q)) return 600 - base.length;
  if (c.includes(q)) return 300 - c.indexOf(q);
  let qi = 0;
  for (let i = 0; i < c.length && qi < q.length; i++) {
    if (c[i] === q[qi]) qi++;
  }
  return qi === q.length ? 100 - c.length * 0.1 : -1;
}

/**
 * Codex-style `@file` fuzzy workspace path matcher for CLI tab completion and prompt expansion.
 */
export function fuzzyMatchWorkspaceFiles(cwd: string, query: string, limit = 10): string[] {
  const files = walkWorkspaceFiles(cwd);
  return files
    .map((f) => ({ f, score: fuzzyScore(f, query) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.f);
}

/**
 * Formats a Codex `/status` terminal dashboard showing model, sandbox, token/cache stats, and repo state.
 */
export function formatStatusDashboard(info: {
  threadId: string;
  cwd: string;
  model: string;
  provider: string;
  sandboxMode: string;
  turnCount: number;
  sessionTokens: number;
  sessionCached: number;
  sessionCostUsd: number;
  gitBranch?: string;
  dirtyFiles?: number;
  skillsCount?: number;
  agentsCount?: number;
}): string {
  const cachePct =
    info.sessionTokens > 0 ? Math.round((info.sessionCached / info.sessionTokens) * 100) : 0;
  const lines = [
    '╭─ 🐾 PetPilot Session Status ───────────────────────────────',
    `│ Thread   : ${info.threadId} (${info.turnCount} turns)`,
    `│ Workspace: ${info.cwd}`,
    `│ Model    : ${info.model} (${info.provider})`,
    `│ Sandbox  : ${info.sandboxMode}`,
    `│ Usage    : ${info.sessionTokens.toLocaleString()} tok · cache ${cachePct}% · $${info.sessionCostUsd.toFixed(4)}`,
    ...(info.gitBranch
      ? [`│ Git      : ${info.gitBranch} (${info.dirtyFiles ?? 0} changed files)`]
      : []),
    `│ Assets   : ${info.skillsCount ?? 0} SKILL.md · ${info.agentsCount ?? 0} custom agents`,
    '╰────────────────────────────────────────────────────────────'
  ];
  return lines.join('\n');
}

export interface CliSessionListItem {
  id: string;
  title?: string;
  cwd: string;
  model?: string;
  turnCount?: number;
  updatedAt?: number;
}

export function formatSessionPickerList(threads: CliSessionListItem[]): string {
  if (!threads.length) return '暂无可恢复的历史会话。';
  const rows = threads.slice(0, 15).map((t, idx) => {
    const when = t.updatedAt ? new Date(t.updatedAt).toLocaleString() : '-';
    return `  [${idx + 1}] ${t.id} · ${t.title || path.basename(t.cwd)} (${t.turnCount ?? 0} turns | ${t.model || 'default'} | ${when})`;
  });
  return `📜 历史会话列表（输入 /resume <序号或ID> 切换）：\n${rows.join('\n')}`;
}

export function selectSessionByIndexOrId<T extends { id: string }>(
  threads: T[],
  selector: string
): T | null {
  const s = String(selector || '').trim();
  if (!s) return threads[0] || null;
  if (/^\d+$/.test(s)) {
    const idx = Number(s) - 1;
    return idx >= 0 && idx < threads.length ? threads[idx] : null;
  }
  return threads.find((t) => t.id === s || t.id.startsWith(s)) || null;
}

export function formatMcpStatusSummary(cwd: string): string {
  const candidates = [
    path.join(cwd, '.mcp.json'),
    path.join(cwd, '.claude', 'settings.json'),
    path.join(cwd, '.petpilot', 'config.toml')
  ];
  const found = candidates.filter((p) => fs.existsSync(p));
  const servers: string[] = [];
  for (const fp of found) {
    if (fp.endsWith('.json')) {
      try {
        const parsed = JSON.parse(fs.readFileSync(fp, 'utf-8'));
        const map = parsed?.mcpServers || {};
        for (const name of Object.keys(map)) {
          servers.push(`- ${name} (${path.relative(cwd, fp)})`);
        }
      } catch {
        // ignore invalid json
      }
    }
  }
  if (!servers.length) {
    return '🔌 当前工作区未检测到项目级 MCP 服务器配置（可在 .mcp.json 或 .claude/settings.json 中配置 mcpServers，或运行 `petpilot mcp-serve` 将 PetPilot 暴露为 MCP Server）。';
  }
  return `🔌 已发现 ${servers.length} 个项目级 MCP 服务器：\n${servers.join('\n')}`;
}

export const CLI_REPL_SLASH_COMMANDS = [
  '/help',
  '/status',
  '/diff',
  '/review',
  '/resume',
  '/mcp',
  '/agents',
  '/config',
  '/memory',
  '/rewind',
  '/mode',
  '/doctor',
  '/model',
  '/sandbox',
  '/plan',
  '/init',
  '/export',
  '/cost',
  '/context',
  '/compact',
  '/verify',
  '/exit'
] as const;

export function buildCliCompleter(cwd: string): (line: string) => [string[], string] {
  return (line: string) => {
    const atMatch = /@([^\s]*)$/.exec(line);
    if (atMatch) {
      const q = atMatch[1];
      const matches = fuzzyMatchWorkspaceFiles(cwd, q, 12).map((f) => `@${f}`);
      return [matches, `@${q}`];
    }
    if (line.startsWith('/')) {
      const hits = CLI_REPL_SLASH_COMMANDS.filter((c) => c.startsWith(line));
      return [hits.length ? [...hits] : [...CLI_REPL_SLASH_COMMANDS], line];
    }
    return [[], line];
  };
}
