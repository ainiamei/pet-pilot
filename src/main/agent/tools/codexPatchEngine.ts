import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface PatchHunk {
  header?: string;
  oldStart?: number;
  lines: Array<{ op: ' ' | '-' | '+'; text: string }>;
}

export interface PatchFileOp {
  kind: 'add' | 'update' | 'delete';
  filePath: string;
  moveTo?: string;
  addLines?: string[];
  hunks?: PatchHunk[];
}

export interface ApplyPatchResult {
  ok: boolean;
  dryRun: boolean;
  added: string[];
  updated: string[];
  deleted: string[];
  moved: Array<{ from: string; to: string }>;
  additions: number;
  deletions: number;
  fuzzyAlignedHunks?: number;
  syntaxWarnings?: string[];
  summary: string;
  error?: string;
}

function assertWithinWorkspace(workspaceDir: string, relOrAbs: string): string {
  const root = path.resolve(workspaceDir);
  const cleaned = relOrAbs.trim().replace(/^[ab]\//, '');
  const resolved = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(root, cleaned);
  const rel = path.relative(root, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`补丁路径越界，已拒绝修改工作区外文件：${relOrAbs}`);
  }
  return resolved;
}

/**
 * Parse BOTH OpenAI Codex `*** Begin Patch` format AND standard Unified Diff (`--- a/...`, `+++ b/...`)
 * into normalized PatchFileOp entries.
 */
export function parseCodexOrUnifiedPatch(rawPatch: string): PatchFileOp[] {
  const lines = rawPatch.replace(/\r\n/g, '\n').split('\n');
  const ops: PatchFileOp[] = [];

  const isCodexFormat = lines.some((l) =>
    /^\*\*\* (?:Begin Patch|Add File:|Update File:|Delete File:)/.test(l)
  );

  if (isCodexFormat) {
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (line.startsWith('*** Begin Patch') || line.trim() === '') {
        i++;
        continue;
      }
      if (line.startsWith('*** End Patch')) break;

      if (line.startsWith('*** Add File:')) {
        const filePath = line.slice('*** Add File:'.length).trim();
        i++;
        const addLines: string[] = [];
        while (i < lines.length && !lines[i].startsWith('*** ')) {
          const l = lines[i];
          if (l.startsWith('+')) addLines.push(l.slice(1));
          else if (l === '') addLines.push('');
          else break;
          i++;
        }
        ops.push({ kind: 'add', filePath, addLines });
        continue;
      }

      if (line.startsWith('*** Delete File:')) {
        const filePath = line.slice('*** Delete File:'.length).trim();
        ops.push({ kind: 'delete', filePath });
        i++;
        continue;
      }

      if (line.startsWith('*** Update File:')) {
        const filePath = line.slice('*** Update File:'.length).trim();
        i++;
        let moveTo: string | undefined;
        if (i < lines.length && lines[i].startsWith('*** Move to:')) {
          moveTo = lines[i].slice('*** Move to:'.length).trim();
          i++;
        }
        const hunks: PatchHunk[] = [];
        let currentHunk: PatchHunk | null = null;
        while (i < lines.length && !lines[i].startsWith('*** ')) {
          const l = lines[i];
          if (l.startsWith('@@')) {
            const oldStartMatch = l.match(/@@\s*-(\d+)/);
            currentHunk = {
              header: l.slice(2).trim(),
              oldStart: oldStartMatch ? Number(oldStartMatch[1]) : undefined,
              lines: []
            };
            hunks.push(currentHunk);
            i++;
            continue;
          }
          if (l === '\\ No newline at end of file') {
            i++;
            continue;
          }
          if (!currentHunk && (l.startsWith(' ') || l.startsWith('-') || l.startsWith('+'))) {
            currentHunk = { lines: [] };
            hunks.push(currentHunk);
          }
          if (currentHunk && (l.startsWith(' ') || l.startsWith('-') || l.startsWith('+'))) {
            currentHunk.lines.push({ op: l[0] as ' ' | '-' | '+', text: l.slice(1) });
            i++;
            continue;
          }
          if (currentHunk && l === '' && i + 1 < lines.length && !lines[i + 1].startsWith('*** ')) {
            currentHunk.lines.push({ op: ' ', text: '' });
            i++;
            continue;
          }
          i++;
        }
        ops.push({ kind: 'update', filePath, moveTo, hunks });
        continue;
      }

      i++;
    }
    return ops;
  }

  // Standard Unified Diff parser (`--- a/file`, `+++ b/file`, `@@ -l,c +l,c @@`)
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith('--- ') && i + 1 < lines.length && lines[i + 1].startsWith('+++ ')) {
      const oldPath = line.slice(4).split('\t')[0].trim();
      const newPath = lines[i + 1].slice(4).split('\t')[0].trim();
      i += 2;
      const hunks: PatchHunk[] = [];
      let currentHunk: PatchHunk | null = null;

      while (
        i < lines.length &&
        !(lines[i].startsWith('--- ') && i + 1 < lines.length && lines[i + 1].startsWith('+++ ')) &&
        !lines[i].startsWith('diff --git ')
      ) {
        const l = lines[i];
        if (l.startsWith('@@')) {
          const m = l.match(/@@\s*-(\d+)/);
          currentHunk = { header: l, oldStart: m ? Number(m[1]) : undefined, lines: [] };
          hunks.push(currentHunk);
        } else if (l === '\\ No newline at end of file') {
          // ignore
        } else if (currentHunk && (l.startsWith(' ') || l.startsWith('-') || l.startsWith('+'))) {
          currentHunk.lines.push({ op: l[0] as ' ' | '-' | '+', text: l.slice(1) });
        }
        i++;
      }

      if (oldPath === '/dev/null') {
        const addLines = hunks.flatMap((h) => h.lines.filter((x) => x.op === '+').map((x) => x.text));
        ops.push({ kind: 'add', filePath: newPath, addLines });
      } else if (newPath === '/dev/null') {
        ops.push({ kind: 'delete', filePath: oldPath });
      } else {
        const cleanOld = oldPath.replace(/^a\//, '');
        const cleanNew = newPath.replace(/^b\//, '');
        ops.push({
          kind: 'update',
          filePath: cleanOld,
          moveTo: cleanOld !== cleanNew ? cleanNew : undefined,
          hunks
        });
      }
      continue;
    }
    i++;
  }

  return ops;
}

function findHunkStartIndex(
  fileLines: string[],
  expectedOld: string[],
  hintStart?: number
): { index: number; fuzzy: boolean } {
  if (expectedOld.length === 0) {
    return {
      index: hintStart ? Math.max(0, Math.min(fileLines.length, hintStart - 1)) : fileLines.length,
      fuzzy: false
    };
  }

  const exactMatchAt = (idx: number): boolean => {
    if (idx < 0 || idx + expectedOld.length > fileLines.length) return false;
    for (let k = 0; k < expectedOld.length; k++) {
      if (fileLines[idx + k] !== expectedOld[k]) return false;
    }
    return true;
  };

  const trimmedEndMatchAt = (idx: number): boolean => {
    if (idx < 0 || idx + expectedOld.length > fileLines.length) return false;
    for (let k = 0; k < expectedOld.length; k++) {
      if (fileLines[idx + k].trimEnd() !== expectedOld[k].trimEnd()) return false;
    }
    return true;
  };

  const indentFuzzyMatchAt = (idx: number): boolean => {
    if (idx < 0 || idx + expectedOld.length > fileLines.length) return false;
    let nonEmptyCompared = 0;
    for (let k = 0; k < expectedOld.length; k++) {
      const a = fileLines[idx + k].trim();
      const b = expectedOld[k].trim();
      if (a !== b) return false;
      if (a.length > 0) nonEmptyCompared++;
    }
    return nonEmptyCompared > 0;
  };

  // 1. Search around hintStart first for best locality
  if (typeof hintStart === 'number' && hintStart >= 1) {
    const base = Math.max(0, Math.min(fileLines.length - expectedOld.length, hintStart - 1));
    for (let delta = 0; delta <= 80; delta++) {
      if (exactMatchAt(base + delta)) return { index: base + delta, fuzzy: false };
      if (delta > 0 && exactMatchAt(base - delta)) return { index: base - delta, fuzzy: false };
    }
  }

  // 2. Full-file exact scan
  for (let idx = 0; idx <= fileLines.length - expectedOld.length; idx++) {
    if (exactMatchAt(idx)) return { index: idx, fuzzy: false };
  }

  // 3. Trailing-whitespace tolerant scan
  for (let idx = 0; idx <= fileLines.length - expectedOld.length; idx++) {
    if (trimmedEndMatchAt(idx)) return { index: idx, fuzzy: true };
  }

  // 4. Indentation-drift tolerant fuzzy alignment (picks closest match to hintStart if multiple)
  const fuzzyHits: number[] = [];
  for (let idx = 0; idx <= fileLines.length - expectedOld.length; idx++) {
    if (indentFuzzyMatchAt(idx)) fuzzyHits.push(idx);
  }
  if (fuzzyHits.length === 1) {
    return { index: fuzzyHits[0], fuzzy: true };
  }
  if (fuzzyHits.length > 1 && typeof hintStart === 'number') {
    const target = hintStart - 1;
    fuzzyHits.sort((a, b) => Math.abs(a - target) - Math.abs(b - target));
    return { index: fuzzyHits[0], fuzzy: true };
  }

  return { index: -1, fuzzy: false };
}

/**
 * Lightweight syntax sanity check (JSON validity + balanced brackets outside quotes/comments)
 * to warn immediately if a fuzzy/manual patch breaks basic file structure.
 */
export function checkBasicSyntaxBalance(filePath: string, content: string): string[] {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.json') {
    try {
      JSON.parse(content);
      return [];
    } catch (err: any) {
      return [`${path.basename(filePath)}: JSON 语法错误 (${err?.message || 'parse failed'})`];
    }
  }
  if (!['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.go', '.rs', '.java', '.swift', '.c', '.cpp'].includes(ext)) {
    return [];
  }
  const stack: string[] = [];
  const pairs: Record<string, string> = { ')': '(', '}': '{', ']': '[' };
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;

  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    const next = content[i + 1] || '';
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inSingle || inDouble || inTemplate) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (inSingle && ch === "'") inSingle = false;
      else if (inDouble && ch === '"') inDouble = false;
      else if (inTemplate && ch === '`') inTemplate = false;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '`') { inTemplate = true; continue; }
    if (ch === '(' || ch === '{' || ch === '[') {
      stack.push(ch);
    } else if (ch === ')' || ch === '}' || ch === ']') {
      if (stack.length === 0 || stack[stack.length - 1] !== pairs[ch]) {
        return [`${path.basename(filePath)}: 检测到未配对的闭合符号 '${ch}'`];
      }
      stack.pop();
    }
  }
  if (stack.length > 0) {
    return [`${path.basename(filePath)}: 检测到 ${stack.length} 处未闭合符号（最近：'${stack[stack.length - 1]}'）`];
  }
  return [];
}

function applyHunksToContent(original: string, hunks: PatchHunk[], fileLabel: string): {
  nextContent: string;
  additions: number;
  deletions: number;
  fuzzyAlignedHunks: number;
} {
  const hadTrailingNewline = original.endsWith('\n');
  let fileLines = original.replace(/\r\n/g, '\n').split('\n');
  if (hadTrailingNewline && fileLines[fileLines.length - 1] === '') {
    fileLines.pop();
  }

  let additions = 0;
  let deletions = 0;
  let fuzzyAlignedHunks = 0;
  let runningDelta = 0;

  for (let hIdx = 0; hIdx < hunks.length; hIdx++) {
    const hunk = hunks[hIdx];
    const oldLines = hunk.lines.filter((l) => l.op !== '+').map((l) => l.text);
    const newLines = hunk.lines.filter((l) => l.op !== '-').map((l) => l.text);
    const hint = hunk.oldStart ? hunk.oldStart + runningDelta : undefined;
    const match = findHunkStartIndex(fileLines, oldLines, hint);

    if (match.index < 0) {
      const preview = oldLines.slice(0, 3).join(' \\n ');
      throw new Error(
        `文件 ${fileLabel} 的第 ${hIdx + 1} 个 hunk 无法匹配原文上下文：「${preview.slice(0, 120)}」`
      );
    }

    let replacementLines = newLines;
    if (match.fuzzy) {
      fuzzyAlignedHunks++;
      // Auto-realign uniform leading indentation drift when hunk was matched via trimmed fuzzy alignment
      const firstAnchorIdx = oldLines.findIndex((l) => l.trim().length > 0);
      if (firstAnchorIdx >= 0) {
        const origIndent = /^([ \t]*)/.exec(fileLines[match.index + firstAnchorIdx])?.[1] ?? '';
        const hunkIndent = /^([ \t]*)/.exec(oldLines[firstAnchorIdx])?.[1] ?? '';
        if (origIndent !== hunkIndent) {
          replacementLines = newLines.map((l) => {
            if (!l.trim()) return l;
            if (hunkIndent && l.startsWith(hunkIndent)) return `${origIndent}${l.slice(hunkIndent.length)}`;
            return `${origIndent}${l}`;
          });
        }
      }
    }

    fileLines = [
      ...fileLines.slice(0, match.index),
      ...replacementLines,
      ...fileLines.slice(match.index + oldLines.length)
    ];
    additions += hunk.lines.filter((l) => l.op === '+').length;
    deletions += hunk.lines.filter((l) => l.op === '-').length;
    runningDelta += replacementLines.length - oldLines.length;
  }

  const joined = fileLines.join('\n') + (hadTrailingNewline || fileLines.length > 0 ? '\n' : '');
  return { nextContent: joined, additions, deletions, fuzzyAlignedHunks };
}

/**
 * Atomically validate and apply a multi-file patch inside `workspaceDir`.
 * Two-phase execution: if ANY file/hunk fails validation, ZERO files are written.
 */
export function applyCodexPatch(
  patchText: string,
  opts: {
    workspaceDir: string;
    dryRun?: boolean;
    onBeforeFileWrite?: (filePath: string) => void;
    onFileMove?: (fromPath: string, toPath: string) => void;
  }
): ApplyPatchResult {
  const ops = parseCodexOrUnifiedPatch(patchText);
  if (ops.length === 0) {
    return {
      ok: false,
      dryRun: Boolean(opts.dryRun),
      added: [],
      updated: [],
      deleted: [],
      moved: [],
      additions: 0,
      deletions: 0,
      error: '未解析到有效的补丁操作（支持 *** Begin Patch 或标准 Unified Diff 格式）。',
      summary: '未解析到有效的补丁操作。'
    };
  }

  // Phase 1: Validate & stage all mutations in memory
  type StagedAction =
    | { kind: 'write'; targetPath: string; content: string; isNew: boolean }
    | { kind: 'delete'; targetPath: string }
    | { kind: 'move'; fromPath: string; toPath: string; updatedContent?: string };

  const staged: StagedAction[] = [];
  const added: string[] = [];
  const updated: string[] = [];
  const deleted: string[] = [];
  const moved: Array<{ from: string; to: string }> = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  let totalFuzzyAligned = 0;
  const syntaxWarnings: string[] = [];

  try {
    for (const op of ops) {
      const targetPath = assertWithinWorkspace(opts.workspaceDir, op.filePath);
      if (op.kind === 'add') {
        const lines = op.addLines || [];
        const content = lines.join('\n') + (lines.length > 0 ? '\n' : '');
        syntaxWarnings.push(...checkBasicSyntaxBalance(targetPath, content));
        staged.push({ kind: 'write', targetPath, content, isNew: true });
        added.push(path.relative(opts.workspaceDir, targetPath));
        totalAdditions += lines.length;
      } else if (op.kind === 'delete') {
        if (!fs.existsSync(targetPath)) {
          throw new Error(`待删除文件不存在：${op.filePath}`);
        }
        const existingLines = fs.readFileSync(targetPath, 'utf-8').split('\n').length;
        staged.push({ kind: 'delete', targetPath });
        deleted.push(path.relative(opts.workspaceDir, targetPath));
        totalDeletions += existingLines;
      } else if (op.kind === 'update') {
        if (!fs.existsSync(targetPath)) {
          throw new Error(`待更新文件不存在：${op.filePath}`);
        }
        const original = fs.readFileSync(targetPath, 'utf-8');
        const hunks = op.hunks || [];
        let nextContent: string | undefined;
        if (hunks.length > 0) {
          const applied = applyHunksToContent(original, hunks, op.filePath);
          nextContent = applied.nextContent;
          totalAdditions += applied.additions;
          totalDeletions += applied.deletions;
          totalFuzzyAligned += applied.fuzzyAlignedHunks;
          syntaxWarnings.push(...checkBasicSyntaxBalance(targetPath, nextContent));
        }
        if (op.moveTo) {
          const movePath = assertWithinWorkspace(opts.workspaceDir, op.moveTo);
          staged.push({ kind: 'move', fromPath: targetPath, toPath: movePath, updatedContent: nextContent });
          moved.push({
            from: path.relative(opts.workspaceDir, targetPath),
            to: path.relative(opts.workspaceDir, movePath)
          });
        } else if (nextContent !== undefined) {
          staged.push({ kind: 'write', targetPath, content: nextContent, isNew: false });
          updated.push(path.relative(opts.workspaceDir, targetPath));
        }
      }
    }
  } catch (err: any) {
    const msg = err?.message || String(err);
    return {
      ok: false,
      dryRun: Boolean(opts.dryRun),
      added: [],
      updated: [],
      deleted: [],
      moved: [],
      additions: 0,
      deletions: 0,
      error: msg,
      summary: `❌ 补丁原子预检失败（工作区未被改动）：${msg}`
    };
  }

  // Phase 2: Commit staged actions to disk (unless dryRun)
  if (!opts.dryRun) {
    for (const act of staged) {
      if (act.kind === 'write') {
        opts.onBeforeFileWrite?.(act.targetPath);
        fs.mkdirSync(path.dirname(act.targetPath), { recursive: true });
        fs.writeFileSync(act.targetPath, act.content, 'utf-8');
      } else if (act.kind === 'delete') {
        opts.onBeforeFileWrite?.(act.targetPath);
        fs.rmSync(act.targetPath, { force: true });
      } else if (act.kind === 'move') {
        if (act.updatedContent !== undefined) {
          opts.onBeforeFileWrite?.(act.fromPath);
          fs.writeFileSync(act.fromPath, act.updatedContent, 'utf-8');
        }
        fs.mkdirSync(path.dirname(act.toPath), { recursive: true });
        fs.renameSync(act.fromPath, act.toPath);
        opts.onFileMove?.(act.fromPath, act.toPath);
      }
    }
  }

  const fileCount = added.length + updated.length + deleted.length + moved.length;
  const details: string[] = [];
  if (added.length) details.push(`+ 新增: ${added.join(', ')}`);
  if (updated.length) details.push(`~ 修改: ${updated.join(', ')}`);
  if (moved.length) details.push(`→ 重命名: ${moved.map((m) => `${m.from} -> ${m.to}`).join(', ')}`);
  if (deleted.length) details.push(`- 删除: ${deleted.join(', ')}`);

  if (totalFuzzyAligned > 0) details.push(`🩹 模糊锚点自愈对齐: ${totalFuzzyAligned} 个 hunk`);
  if (syntaxWarnings.length) details.push(`⚠️ 语法预检提示: ${syntaxWarnings.join(' ; ')}`);

  return {
    ok: true,
    dryRun: Boolean(opts.dryRun),
    added,
    updated,
    deleted,
    moved,
    additions: totalAdditions,
    deletions: totalDeletions,
    fuzzyAlignedHunks: totalFuzzyAligned,
    syntaxWarnings,
    summary: [
      `${opts.dryRun ? '🧪 [补丁预检通过]' : '✅ 原子多文件补丁已应用'}（涉及 ${fileCount} 个文件，+${totalAdditions} / -${totalDeletions} 行）：`,
      ...details
    ].join('\n')
  };
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .trim()
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '___DOUBLE_STAR___')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/___DOUBLE_STAR___/g, '.*');
  return new RegExp(`(?:^|/)${escaped}$`, 'i');
}

const GREP_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'out',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.venv',
  '__pycache__',
  'target',
  'release',
  'offline-assets'
]);

/**
 * Codex-grade code grep:
 * Uses native `rg` (ripgrep) when available, with a seamless pure-Node recursive fallback
 * supporting regex, file glob filter (`include: "*.ts"`), case sensitivity, and context lines (`-C`).
 */
export async function advancedGrepSearch(opts: {
  dir: string;
  query: string;
  isRegex?: boolean;
  include?: string;
  caseSensitive?: boolean;
  contextLines?: number;
  maxResults?: number;
}): Promise<{ engine: 'rg' | 'node'; hits: string[]; totalMatches: number }> {
  const dir = path.resolve(opts.dir);
  const query = (opts.query || '').trim();
  const maxResults = Math.max(1, Math.min(120, opts.maxResults ?? 60));
  const contextLines = Math.max(0, Math.min(5, opts.contextLines ?? 0));
  if (!query || !fs.existsSync(dir)) {
    return { engine: 'node', hits: [], totalMatches: 0 };
  }

  // Try ripgrep first for instant speed on large repos
  for (const bin of ['/opt/homebrew/bin/rg', '/usr/local/bin/rg', 'rg']) {
    try {
      const rgArgs = ['--no-heading', '--line-number', '--color', 'never', '--max-filesize', '1M'];
      if (!opts.caseSensitive) rgArgs.push('--ignore-case');
      if (!opts.isRegex) rgArgs.push('--fixed-strings');
      if (opts.include?.trim()) rgArgs.push('--glob', opts.include.trim());
      if (contextLines > 0) rgArgs.push('-C', String(contextLines));
      rgArgs.push('--', query, dir);

      const { stdout } = await execFileAsync(bin, rgArgs, {
        timeout: 12_000,
        maxBuffer: 4 * 1024 * 1024
      });
      const lines = stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => (l.startsWith(dir + path.sep) ? l.slice(dir.length + 1) : l));
      return {
        engine: 'rg',
        hits: lines.slice(0, maxResults),
        totalMatches: lines.length
      };
    } catch (err: any) {
      // rg exit code 1 means "ran cleanly, 0 matches"
      if (err?.code === 1) {
        return { engine: 'rg', hits: [], totalMatches: 0 };
      }
      // Otherwise rg missing or errored -> try next candidate / Node fallback
    }
  }

  // Pure-Node fallback with regex, glob, case sensitivity, and context lines
  const flags = opts.caseSensitive ? '' : 'i';
  const matcher = opts.isRegex
    ? new RegExp(query, flags)
    : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
  const includeRe = opts.include?.trim() ? globToRegExp(opts.include.trim()) : null;

  const hits: string[] = [];
  let totalMatches = 0;

  const walk = (current: string, depth: number) => {
    if (depth > 8 || hits.length >= maxResults) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (hits.length >= maxResults) break;
      if (entry.name.startsWith('.') && entry.name !== '.env.example') continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!GREP_SKIP_DIRS.has(entry.name)) walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = path.relative(dir, full);
      if (includeRe && !includeRe.test(rel)) continue;
      try {
        const stat = fs.statSync(full);
        if (stat.size > 1_048_576) continue;
        const buf = fs.readFileSync(full);
        if (buf.subarray(0, 512).includes(0)) continue; // skip binary
        const fileLines = buf.toString('utf-8').split(/\r?\n/);
        for (let i = 0; i < fileLines.length; i++) {
          if (matcher.test(fileLines[i])) {
            totalMatches++;
            if (hits.length >= maxResults) break;
            if (contextLines === 0) {
              hits.push(`${rel}:${i + 1}: ${fileLines[i].slice(0, 220)}`);
            } else {
              const from = Math.max(0, i - contextLines);
              const to = Math.min(fileLines.length - 1, i + contextLines);
              const block = [];
              for (let k = from; k <= to; k++) {
                const sep = k === i ? ':' : '-';
                block.push(`${rel}${sep}${k + 1}${sep} ${fileLines[k].slice(0, 200)}`);
              }
              hits.push(block.join('\n'));
            }
          }
        }
      } catch {}
    }
  };

  walk(dir, 0);
  return { engine: 'node', hits, totalMatches };
}
