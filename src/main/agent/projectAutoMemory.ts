import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export type ProjectMemoryCategory =
  | 'architecture'
  | 'debugging'
  | 'preferences'
  | 'workflow'
  | 'decision'
  | 'general';

export interface ProjectMemoryNoteMeta {
  topic: string;
  title: string;
  summary: string;
  category: ProjectMemoryCategory;
  updatedAt: string;
  scope: 'user' | 'repo';
  filePath: string;
}

export interface ProjectMemoryNote extends ProjectMemoryNoteMeta {
  content: string;
}

export interface SaveProjectMemoryInput {
  topic: string;
  title: string;
  summary?: string;
  content: string;
  category?: ProjectMemoryCategory;
}

function findGitRootOrResolve(workspaceDir: string): string {
  const abs = path.resolve(workspaceDir || process.cwd());
  let cur = abs;
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return abs;
}

/**
 * Computes a collision-free project slug so each repository gets its own isolated
 * persistent auto-memory directory under `~/.petpilot/projects/<slug>/memory/`.
 */
export function computeProjectMemorySlug(workspaceDir: string): string {
  const root = findGitRootOrResolve(workspaceDir);
  const base = path
    .basename(root)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'workspace';
  const hash = crypto.createHash('sha1').update(root).digest('hex').slice(0, 10);
  return `${base}-${hash}`;
}

export function sanitizeMemoryTopic(topic: string): string {
  const cleaned = String(topic || '')
    .trim()
    .toLowerCase()
    .replace(/\.md$/i, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || 'general-note';
}

export function getProjectMemoryDir(
  workspaceDir: string,
  opts?: { scope?: 'user' | 'repo'; userHome?: string }
): string {
  const scope = opts?.scope || 'user';
  const root = findGitRootOrResolve(workspaceDir);
  if (scope === 'repo') {
    return path.join(root, '.petpilot', 'memory');
  }
  const home = opts?.userHome || os.homedir();
  return path.join(home, '.petpilot', 'projects', computeProjectMemorySlug(root), 'memory');
}

function parseNoteFile(filePath: string, scope: 'user' | 'repo'): ProjectMemoryNote | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf-8').replace(/\r\n/g, '\n');
    const topic = path.basename(filePath, '.md');
    let title = topic;
    let summary = '';
    let category: ProjectMemoryCategory = 'general';
    let updatedAt = fs.statSync(filePath).mtime.toISOString();
    let content = raw.trim();

    const fm = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(raw);
    if (fm) {
      const header = fm[1];
      content = fm[2].trim();
      for (const line of header.split('\n')) {
        const m = /^([a-zA-Z0-9_]+)\s*:\s*(.*)$/.exec(line.trim());
        if (!m) continue;
        const key = m[1].toLowerCase();
        const val = m[2].trim().replace(/^["']|["']$/g, '');
        if (key === 'title' && val) title = val;
        if (key === 'summary' && val) summary = val;
        if (key === 'updatedat' && val) updatedAt = val;
        if (
          key === 'category' &&
          ['architecture', 'debugging', 'preferences', 'workflow', 'decision', 'general'].includes(val)
        ) {
          category = val as ProjectMemoryCategory;
        }
      }
    }

    if (!summary) {
      summary = content.split('\n').find((l) => l.trim() && !l.startsWith('#'))?.trim().slice(0, 140) || title;
    }

    return { topic, title, summary, category, updatedAt, scope, filePath, content };
  } catch {
    return null;
  }
}

function rebuildMemoryIndexFile(memDir: string, scope: 'user' | 'repo'): void {
  fs.mkdirSync(memDir, { recursive: true });
  const entries = fs
    .readdirSync(memDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.md') && e.name.toUpperCase() !== 'MEMORY.MD')
    .map((e) => parseNoteFile(path.join(memDir, e.name), scope))
    .filter((n): n is ProjectMemoryNote => Boolean(n))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const lines: string[] = [
    '# Project Auto-Memory Index',
    '',
    '<!-- Managed by PetPilot ProjectAutoMemory. Keep entries concise; details live in topic files. -->',
    ''
  ];

  if (entries.length === 0) {
    lines.push('_No memory notes recorded yet._');
  } else {
    for (const note of entries.slice(0, 120)) {
      const safeSummary = note.summary.replace(/\s+/g, ' ').slice(0, 140);
      lines.push(`- [${note.title}](${note.topic}.md) (${note.category}) — ${safeSummary}`);
    }
  }

  fs.writeFileSync(path.join(memDir, 'MEMORY.md'), `${lines.join('\n')}\n`, 'utf-8');
}

export function saveProjectMemoryNote(
  workspaceDir: string,
  input: SaveProjectMemoryInput,
  opts?: { scope?: 'user' | 'repo'; userHome?: string }
): ProjectMemoryNote {
  const scope = opts?.scope || 'user';
  const memDir = getProjectMemoryDir(workspaceDir, { scope, userHome: opts?.userHome });
  fs.mkdirSync(memDir, { recursive: true });

  const topic = sanitizeMemoryTopic(input.topic);
  const title = (input.title || topic).trim();
  const category: ProjectMemoryCategory = input.category || 'general';
  const content = (input.content || '').trim();
  const summary = (
    input.summary?.trim() ||
    content.split('\n').find((l) => l.trim() && !l.startsWith('#'))?.trim() ||
    title
  ).slice(0, 160);
  const updatedAt = new Date().toISOString();
  const filePath = path.join(memDir, `${topic}.md`);

  const doc = [
    '---',
    `title: ${JSON.stringify(title)}`,
    `category: ${category}`,
    `summary: ${JSON.stringify(summary)}`,
    `updatedAt: ${JSON.stringify(updatedAt)}`,
    '---',
    '',
    content,
    ''
  ].join('\n');

  fs.writeFileSync(filePath, doc, 'utf-8');
  rebuildMemoryIndexFile(memDir, scope);

  return { topic, title, summary, category, updatedAt, scope, filePath, content };
}

export function listProjectMemoryNotes(
  workspaceDir: string,
  opts?: { userHome?: string }
): ProjectMemoryNoteMeta[] {
  const scopes: Array<'user' | 'repo'> = ['user', 'repo'];
  const out: ProjectMemoryNoteMeta[] = [];

  for (const scope of scopes) {
    const dir = getProjectMemoryDir(workspaceDir, { scope, userHome: opts?.userHome });
    if (!fs.existsSync(dir)) continue;
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isFile() || !e.name.endsWith('.md') || e.name.toUpperCase() === 'MEMORY.MD') continue;
        const parsed = parseNoteFile(path.join(dir, e.name), scope);
        if (parsed) {
          const { content: _c, ...meta } = parsed;
          out.push(meta);
        }
      }
    } catch {
      // ignore unreadable dir
    }
  }

  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function readProjectMemoryNote(
  workspaceDir: string,
  topic: string,
  opts?: { scope?: 'user' | 'repo'; userHome?: string }
): ProjectMemoryNote | null {
  const safeTopic = sanitizeMemoryTopic(topic);
  const scopes: Array<'user' | 'repo'> = opts?.scope ? [opts.scope] : ['user', 'repo'];
  for (const scope of scopes) {
    const dir = getProjectMemoryDir(workspaceDir, { scope, userHome: opts?.userHome });
    const fp = path.join(dir, `${safeTopic}.md`);
    const note = parseNoteFile(fp, scope);
    if (note) return note;
  }
  return null;
}

export function deleteProjectMemoryNote(
  workspaceDir: string,
  topic: string,
  opts?: { scope?: 'user' | 'repo'; userHome?: string }
): boolean {
  const safeTopic = sanitizeMemoryTopic(topic);
  const scopes: Array<'user' | 'repo'> = opts?.scope ? [opts.scope] : ['user', 'repo'];
  let deleted = false;
  for (const scope of scopes) {
    const dir = getProjectMemoryDir(workspaceDir, { scope, userHome: opts?.userHome });
    const fp = path.join(dir, `${safeTopic}.md`);
    if (fs.existsSync(fp)) {
      fs.unlinkSync(fp);
      rebuildMemoryIndexFile(dir, scope);
      deleted = true;
    }
  }
  return deleted;
}

/**
 * Reads bounded `MEMORY.md` index (first 200 lines / 4,000 chars) for prompt injection,
 * mirroring Claude Code's persistent per-project auto-memory architecture.
 */
export function readProjectMemoryIndex(
  workspaceDir: string,
  opts?: { userHome?: string; maxLines?: number; maxChars?: number }
): {
  indexText: string;
  truncated: boolean;
  totalLines: number;
  noteCount: number;
  memoryDir: string;
} {
  const maxLines = opts?.maxLines ?? 200;
  const maxChars = opts?.maxChars ?? 4000;
  const userDir = getProjectMemoryDir(workspaceDir, { scope: 'user', userHome: opts?.userHome });
  const repoDir = getProjectMemoryDir(workspaceDir, { scope: 'repo', userHome: opts?.userHome });
  const notes = listProjectMemoryNotes(workspaceDir, { userHome: opts?.userHome });

  const chunks: string[] = [];
  for (const [label, dir] of [
    ['repo', repoDir],
    ['user', userDir]
  ] as const) {
    const idxFile = path.join(dir, 'MEMORY.md');
    if (!fs.existsSync(idxFile)) continue;
    try {
      const raw = fs.readFileSync(idxFile, 'utf-8').trim();
      if (!raw || raw.includes('_No memory notes recorded yet._')) continue;
      chunks.push(`<!-- scope:${label} -->\n${raw}`);
    } catch {
      // ignore
    }
  }

  if (chunks.length === 0) {
    return { indexText: '', truncated: false, totalLines: 0, noteCount: notes.length, memoryDir: userDir };
  }

  const combinedLines = chunks.join('\n\n').split(/\r?\n/);
  const totalLines = combinedLines.length;
  let truncated = false;
  let sliced = combinedLines;
  if (sliced.length > maxLines) {
    sliced = sliced.slice(0, maxLines);
    truncated = true;
  }
  let text = sliced.join('\n');
  if (text.length > maxChars) {
    text = text.slice(0, maxChars);
    truncated = true;
  }

  return {
    indexText: text,
    truncated,
    totalLines,
    noteCount: notes.length,
    memoryDir: userDir
  };
}

export function buildProjectAutoMemoryPromptBlock(
  workspaceDir: string,
  opts?: { userHome?: string }
): string {
  const idx = readProjectMemoryIndex(workspaceDir, opts);
  if (!idx.indexText) return '';
  return [
    `【🧠 项目持久化自动记忆（MEMORY.md，共 ${idx.noteCount} 条专题笔记${idx.truncated ? '，已按 200 行上限截断' : ''}）】`,
    `记忆目录：${idx.memoryDir}`,
    idx.indexText
  ].join('\n');
}
