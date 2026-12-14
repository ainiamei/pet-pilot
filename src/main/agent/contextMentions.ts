import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadAgentSkillBody } from './agentSkillsLoader';

export interface ParsedContextMention {
  raw: string;
  kind: 'file' | 'diff' | 'skill';
  target: string;
}

export interface ExpandedMentionResult {
  mentions: ParsedContextMention[];
  contextBlock: string;
  promptWithContext: string;
}

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  'build',
  'release',
  '.local-app',
  'offline-assets',
  '.next',
  'coverage',
  '__pycache__',
  '.venv'
]);

/**
 * Lists workspace-relative files matching an optional fuzzy/substring query
 * for `@` composer autocomplete and command palette quick-jump.
 */
export function listWorkspaceMentionFiles(
  workspaceDir: string,
  query = '',
  limit = 20
): string[] {
  const root = path.resolve(workspaceDir || process.cwd());
  if (!fs.existsSync(root)) return [];

  const q = query.trim().toLowerCase().replace(/^file:/, '');
  const results: Array<{ rel: string; score: number }> = [];
  const maxWalk = 1800;
  let visited = 0;

  const walk = (dir: string, depth: number) => {
    if (visited >= maxWalk || depth > 7) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (visited >= maxWalk) break;
      if (ent.name.startsWith('.') && ent.name !== '.agents' && ent.name !== '.petpilot') continue;
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        walk(path.join(dir, ent.name), depth + 1);
      } else if (ent.isFile()) {
        visited++;
        const rel = path.relative(root, path.join(dir, ent.name)).split(path.sep).join('/');
        const lower = rel.toLowerCase();
        const base = path.basename(lower);
        if (!q) {
          results.push({ rel, score: depth });
        } else if (base.startsWith(q)) {
          results.push({ rel, score: 0 });
        } else if (base.includes(q)) {
          results.push({ rel, score: 1 });
        } else if (lower.includes(q)) {
          results.push({ rel, score: 2 });
        }
      }
    }
  };

  walk(root, 0);
  results.sort((a, b) => a.score - b.score || a.rel.length - b.rel.length || a.rel.localeCompare(b.rel));
  return results.slice(0, Math.max(1, limit)).map((r) => r.rel);
}

/**
 * Parses `@diff`, `@git-diff`, `@skill:<name>`, `@file:<path>`, and `@<rel/path.ext>`
 * mentions from a user prompt. Ignores email addresses (e.g. `user@example.com`).
 */
export function parseContextMentions(prompt: string, workspaceDir?: string): ParsedContextMention[] {
  const mentions: ParsedContextMention[] = [];
  const seen = new Set<string>();
  const re = /(?:^|[\s(（[【])@(diff|git-diff|skill:[^\s,，。;；)）\]】]+|file:[^\s,，。;；)）\]】]+|[A-Za-z0-9_.\-\/]+\.[A-Za-z0-9]{1,8})(?=$|[\s,，。;；)）\]】])/g;
  let m: RegExpExecArray | null;

  while ((m = re.exec(prompt)) !== null) {
    const token = m[1];
    const key = token.toLowerCase();
    if (seen.has(key)) continue;

    if (key === 'diff' || key === 'git-diff') {
      seen.add('diff');
      mentions.push({ raw: `@${token}`, kind: 'diff', target: 'workspace' });
      continue;
    }
    if (key.startsWith('skill:')) {
      const name = token.slice(6).trim();
      if (name) {
        seen.add(key);
        mentions.push({ raw: `@${token}`, kind: 'skill', target: name });
      }
      continue;
    }
    if (key.startsWith('file:')) {
      const rel = token.slice(5).trim();
      if (rel) {
        seen.add(key);
        mentions.push({ raw: `@${token}`, kind: 'file', target: rel });
      }
      continue;
    }
    // Bare @path/file.ext — only accept if workspaceDir exists and file actually exists inside it
    if (workspaceDir) {
      const safe = resolveConfinedFile(workspaceDir, token);
      if (safe && fs.existsSync(safe) && fs.statSync(safe).isFile()) {
        seen.add(`file:${token.toLowerCase()}`);
        mentions.push({ raw: `@${token}`, kind: 'file', target: token });
      }
    }
  }
  return mentions;
}

function resolveConfinedFile(workspaceDir: string, relTarget: string): string | null {
  const root = path.resolve(workspaceDir);
  const resolved = path.resolve(root, relTarget);
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return resolved;
}

/**
 * Resolves `@file:`, `@diff`, and `@skill:` mentions into bounded XML context blocks
 * safely confined to `workspaceDir`.
 */
export function expandPromptContextMentions(
  prompt: string,
  workspaceDir: string,
  opts?: { maxFileChars?: number; maxDiffChars?: number }
): ExpandedMentionResult {
  const mentions = parseContextMentions(prompt, workspaceDir);
  if (mentions.length === 0) {
    return { mentions: [], contextBlock: '', promptWithContext: prompt };
  }

  const maxFileChars = opts?.maxFileChars ?? 8000;
  const maxDiffChars = opts?.maxDiffChars ?? 8000;
  const sections: string[] = [];

  for (const item of mentions.slice(0, 8)) {
    if (item.kind === 'file') {
      const fullPath = resolveConfinedFile(workspaceDir, item.target);
      if (!fullPath || !fs.existsSync(fullPath)) continue;
      try {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) continue;
        const raw = fs.readFileSync(fullPath, 'utf-8');
        const body =
          raw.length > maxFileChars
            ? `${raw.slice(0, maxFileChars)}\n... [已截断，共 ${raw.length} 字符]`
            : raw;
        sections.push(`<referenced_file path="${item.target}">\n${body}\n</referenced_file>`);
      } catch {
        // skip unreadable binary/file
      }
    } else if (item.kind === 'diff') {
      try {
        const diffOut = execFileSync('git', ['diff', 'HEAD'], {
          cwd: workspaceDir,
          encoding: 'utf-8',
          timeout: 4000,
          maxBuffer: 1024 * 1024
        }).trim();
        const body = diffOut
          ? diffOut.length > maxDiffChars
            ? `${diffOut.slice(0, maxDiffChars)}\n... [Diff 已截断]`
            : diffOut
          : '(当前工作区无未提交的 Git 变更)';
        sections.push(`<referenced_git_diff>\n${body}\n</referenced_git_diff>`);
      } catch {
        sections.push('<referenced_git_diff>(当前目录不是 Git 仓库)</referenced_git_diff>');
      }
    } else if (item.kind === 'skill') {
      const skillRes = loadAgentSkillBody(workspaceDir, item.target);
      if (skillRes.ok) {
        sections.push(`<referenced_skill name="${item.target}">\n${skillRes.text}\n</referenced_skill>`);
      }
    }
  }

  if (sections.length === 0) {
    return { mentions, contextBlock: '', promptWithContext: prompt };
  }

  const contextBlock = `<referenced_context>\n${sections.join('\n\n')}\n</referenced_context>`;
  return {
    mentions,
    contextBlock,
    promptWithContext: `${contextBlock}\n\n${prompt}`
  };
}
