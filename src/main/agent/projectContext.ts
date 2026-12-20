import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildCustomAgentsIndexPrompt } from './customAgentsLoader';
import { expandInstructionImports } from './claudeCompatLoader';
import { buildProjectAutoMemoryPromptBlock } from './projectAutoMemory';

export interface DiscoveredInstructionFile {
  path: string;
  scope: 'global' | 'repo' | 'subdir';
  content: string;
}

export interface ProjectToolchainProfile {
  stacks: string[];
  typecheckCmd?: string;
  buildCmd?: string;
  testCmd?: string;
  lintCmd?: string;
  availableScripts: string[];
  gitBranch?: string;
  gitDirtyCount?: number;
  treeSummary: string[];
}

const INSTRUCTION_CANDIDATES = ['AGENTS.override.md', 'AGENTS.md', 'CLAUDE.md', '.cursorrules'];

const REPO_MAP_SKIP = new Set([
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
  'offline-assets',
  '.local-app'
]);

const MANIFESTS = [
  'package.json',
  'pyproject.toml',
  'requirements.txt',
  'pytest.ini',
  'Cargo.toml',
  'go.mod',
  'Package.swift'
];

// Git rules and the tree summary belong to the repository. Commands belong to
// the nearest project, even when its manifest does not provide a given check.
export function projectDirectory(cwd: string, boundary?: string): string {
  let dir = path.resolve(cwd);
  while (true) {
    if (
      dir === boundary ||
      fs.existsSync(path.join(dir, '.git')) ||
      MANIFESTS.some((file) => fs.existsSync(path.join(dir, file)))
    )
      return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(cwd);
    dir = parent;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readPackage(dir: string) {
  const scripts = new Map<string, string>();
  let typescript = false;
  try {
    const pkg: unknown = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    if (isRecord(pkg)) {
      typescript = isRecord(pkg.devDependencies) && typeof pkg.devDependencies.typescript === 'string';
      if (isRecord(pkg.scripts)) {
        for (const [name, body] of Object.entries(pkg.scripts)) {
          if (typeof body === 'string') scripts.set(name, body.trim());
        }
      }
    }
  } catch {
    // An absent or unreadable package file supplies no runnable scripts.
  }
  return { scripts, typescript };
}

/** Normalize only npm aliases and global display flags. Do not change script arguments. */
export function npmInvocation(command: string): string {
  return command
    .trim()
    .replace(/^npm(?:\.cmd)?[ \t]+(?:(?:--silent|--quiet|-s|-q|--no-progress)[ \t]+)*/, 'npm ')
    .replace(/^npm (?:t|tst)(?=\s|$)/, 'npm test')
    .replace(/^npm run(?:-script)?[ \t]+/, 'npm run ')
    .replace(/^npm run test(?=\s|$)/, 'npm test');
}

export function scriptName(command: string): string | undefined {
  const match = /^(npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:(run|run-script)\s+)?([\w.:-]+)(?:\s|$)/.exec(
    npmInvocation(command)
  );
  if (!match || (!match[2] && match[1] === 'npm' && match[3] !== 'test')) return;
  if (match[1] === 'bun' && !match[2] && match[3] === 'test') return;
  return match[3];
}

function placeholder(
  name: string,
  scripts: ReadonlyMap<string, string>,
  checked = new Map<string, boolean>(),
  depth = 0
): boolean {
  const body = scripts.get(name);
  if (body === undefined) return false;
  const known = checked.get(name);
  if (known !== undefined) return known;
  if (depth > 12) return false;
  // Break recursive script aliases and check shared delegates only once.
  checked.set(name, true);
  // Ignore shell separators inside quoted messages, but keep a real command
  // following a banner such as "echo starting && node tests/unit.cjs".
  const steps = body.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, 'arg').split(/[;&|\r\n]+/);
  const result = steps.every((step) => {
    const text = step.trim();
    if (!text || /^(?:@?echo|printf|write-host|write-output|true|exit|:)(?:\s|$)/i.test(text)) return true;
    const alias = scriptName(text);
    return alias !== undefined && placeholder(alias, scripts, checked, depth + 1);
  });
  checked.set(name, result);
  return result;
}

/** Re-read the active package so a later edit to a placeholder can be verified. */
export function isPlaceholderScript(command: string, cwd: string): boolean {
  const name = scriptName(command);
  if (name) return placeholder(name, readPackage(projectDirectory(cwd)).scripts);
  // Apply the same banner-only check to a command entered directly on the task board.
  return placeholder('', new Map([['', command]]));
}

function findGitRoot(startDir: string): string | undefined {
  let cur = path.resolve(startDir);
  for (let i = 0; i < 10; i++) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return undefined;
}

/**
 * Codex-compatible hierarchical AGENTS.md discovery:
 * 1. Global user coding instructions: ~/.petpilot/AGENTS.md
 * 2. Repository / workspace root down to currentCwd (checking AGENTS.override.md > AGENTS.md > CLAUDE.md > .cursorrules)
 */
export function discoverProjectInstructions(
  workspaceDir: string,
  currentCwd?: string,
  opts?: { homeDir?: string; maxTotalChars?: number }
): { files: DiscoveredInstructionFile[]; combinedPrompt: string } {
  const homeDir = opts?.homeDir || os.homedir();
  const maxTotalChars = opts?.maxTotalChars ?? 4200;
  const files: DiscoveredInstructionFile[] = [];
  const seen = new Set<string>();

  const tryRead = (filePath: string, scope: DiscoveredInstructionFile['scope']) => {
    const abs = path.resolve(filePath);
    if (seen.has(abs) || !fs.existsSync(abs)) return;
    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size === 0 || stat.size > 128_000) return;
      const raw = fs.readFileSync(abs, 'utf-8').trim();
      if (!raw) return;
      seen.add(abs);
      const { expanded } = expandInstructionImports(raw, path.dirname(abs), { visited: new Set([abs]) });
      files.push({ path: abs, scope, content: expanded });
    } catch {}
  };

  // 1. Global ~/.petpilot/AGENTS.md and ~/.claude/CLAUDE.md
  tryRead(path.join(homeDir, '.petpilot', 'AGENTS.md'), 'global');
  tryRead(path.join(homeDir, '.claude', 'CLAUDE.md'), 'global');

  // 2. Walk from repo root (or workspaceDir) down to currentCwd
  const rootDir = findGitRoot(currentCwd || workspaceDir) || path.resolve(workspaceDir);
  const targetDir = path.resolve(currentCwd || workspaceDir);

  const dirsToScan: string[] = [rootDir];
  const rel = path.relative(rootDir, targetDir);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    const segs = rel.split(path.sep).filter(Boolean);
    let cursor = rootDir;
    for (const seg of segs) {
      cursor = path.join(cursor, seg);
      dirsToScan.push(cursor);
    }
  }

  for (let i = 0; i < dirsToScan.length; i++) {
    const dir = dirsToScan[i];
    const scope: DiscoveredInstructionFile['scope'] = i === 0 ? 'repo' : 'subdir';
    for (const candidate of INSTRUCTION_CANDIDATES) {
      const p = path.join(dir, candidate);
      if (fs.existsSync(p)) {
        tryRead(p, scope);
        // If AGENTS.override.md or AGENTS.md exists in this directory, don't duplicate with CLAUDE.md
        if (candidate.startsWith('AGENTS')) break;
      }
    }
    // Always load uncommitted personal CLAUDE.local.md overrides if present
    tryRead(path.join(dir, 'CLAUDE.local.md'), scope);
  }

  if (files.length === 0) {
    return { files: [], combinedPrompt: '' };
  }

  let budget = maxTotalChars;
  const sections: string[] = ['【📜 项目工程规范（自动分层加载 AGENTS.md，下层目录优先级更高）】'];
  for (const f of files) {
    if (budget <= 120) break;
    const relLabel =
      f.scope === 'global'
        ? '~/.petpilot/AGENTS.md'
        : path.relative(rootDir, f.path) || path.basename(f.path);
    const slice = f.content.slice(0, Math.min(budget, 2200));
    sections.push(`--- ${relLabel} ---\n${slice}`);
    budget -= slice.length;
  }

  return {
    files,
    combinedPrompt: sections.join('\n\n')
  };
}

/**
 * Inspect workspace manifests and 2-level directory structure to build a compact
 * Codex-style Repo Map + auto-detected verify/build/test/lint toolchain profile.
 */
export function buildWorkspaceRepoMap(workspaceDir: string, currentCwd?: string): ProjectToolchainProfile {
  const rootDir = findGitRoot(currentCwd || workspaceDir) || path.resolve(workspaceDir);
  const project = projectDirectory(currentCwd || workspaceDir, rootDir);
  const stacks: string[] = [];
  let typecheckCmd: string | undefined;
  let buildCmd: string | undefined;
  let testCmd: string | undefined;
  let lintCmd: string | undefined;
  let availableScripts: string[] = [];

  // Node / TypeScript
  const pkgPath = path.join(project, 'package.json');
  if (fs.existsSync(pkgPath)) {
    stacks.push('Node.js');
    const { scripts, typescript } = readPackage(project);
    const checked = new Map<string, boolean>();
    const runnable = (name: string) => scripts.has(name) && !placeholder(name, scripts, checked);
    availableScripts = [...scripts.keys()].filter(runnable).slice(0, 18);
    const typecheck = runnable('typecheck');
    if (typecheck || fs.existsSync(path.join(project, 'tsconfig.json')) || typescript) {
      stacks.push('TypeScript');
      typecheckCmd = typecheck ? 'npm run typecheck' : 'npx tsc --noEmit';
    }
    if (runnable('build')) buildCmd = 'npm run build';
    if (runnable('test')) testCmd = 'npm test';
    else if (runnable('test:unit')) testCmd = 'npm run test:unit';
    if (runnable('lint')) lintCmd = 'npm run lint';
  }

  // Python
  if (
    fs.existsSync(path.join(project, 'pyproject.toml')) ||
    fs.existsSync(path.join(project, 'requirements.txt')) ||
    fs.existsSync(path.join(project, 'pytest.ini'))
  ) {
    stacks.push('Python');
    testCmd ??= 'pytest';
  }

  // Rust
  if (fs.existsSync(path.join(project, 'Cargo.toml'))) {
    stacks.push('Rust');
    typecheckCmd ??= 'cargo check';
    buildCmd ??= 'cargo build';
    testCmd ??= 'cargo test';
  }

  // Go
  if (fs.existsSync(path.join(project, 'go.mod'))) {
    stacks.push('Go');
    buildCmd ??= 'go build ./...';
    testCmd ??= 'go test ./...';
  }

  // Swift
  if (fs.existsSync(path.join(project, 'Package.swift'))) {
    stacks.push('Swift');
    buildCmd ??= 'swift build';
    testCmd ??= 'swift test';
  }

  // Git branch & dirty count (bounded 1.2s timeout)
  let gitBranch: string | undefined;
  let gitDirtyCount: number | undefined;
  if (fs.existsSync(path.join(rootDir, '.git'))) {
    try {
      gitBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: rootDir,
        encoding: 'utf-8',
        timeout: 1200,
        stdio: ['ignore', 'pipe', 'ignore']
      }).trim();
      const statusOut = execFileSync('git', ['status', '--short'], {
        cwd: rootDir,
        encoding: 'utf-8',
        timeout: 1200,
        stdio: ['ignore', 'pipe', 'ignore']
      }).trim();
      gitDirtyCount = statusOut ? statusOut.split('\n').filter(Boolean).length : 0;
    } catch {}
  }

  // 2-level compact directory skeleton (max 32 lines)
  const treeSummary: string[] = [];
  try {
    const top = fs
      .readdirSync(rootDir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith('.') && !REPO_MAP_SKIP.has(e.name))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));

    for (const entry of top.slice(0, 18)) {
      if (entry.isDirectory()) {
        const subDir = path.join(rootDir, entry.name);
        let children: string[] = [];
        try {
          children = fs
            .readdirSync(subDir, { withFileTypes: true })
            .filter((c) => !c.name.startsWith('.') && !REPO_MAP_SKIP.has(c.name))
            .slice(0, 8)
            .map((c) => (c.isDirectory() ? `${c.name}/` : c.name));
        } catch {}
        treeSummary.push(`${entry.name}/${children.length ? ` (${children.join(', ')})` : ''}`);
      } else {
        treeSummary.push(entry.name);
      }
      if (treeSummary.length >= 24) break;
    }
  } catch {}

  return {
    stacks,
    typecheckCmd,
    buildCmd,
    testCmd,
    lintCmd,
    availableScripts,
    gitBranch,
    gitDirtyCount,
    treeSummary
  };
}

/**
 * Build a concise prompt block combining AGENTS.md instructions + Repo Map
 * for automatic injection into coding turns.
 */
export function buildCodexProjectPromptBlock(
  workspaceDir: string,
  currentCwd?: string,
  opts?: { homeDir?: string }
): string {
  const instructions = discoverProjectInstructions(workspaceDir, currentCwd, { homeDir: opts?.homeDir });
  const map = buildWorkspaceRepoMap(workspaceDir, currentCwd);

  const parts: string[] = [];
  if (instructions.combinedPrompt) {
    parts.push(instructions.combinedPrompt);
  }

  if (map.stacks.length > 0 || map.gitBranch) {
    const lines = ['【🗺️ 工作区代码库画像（Repo Map）】'];
    if (map.stacks.length > 0) lines.push(`- 技术栈: ${map.stacks.join(' / ')}`);
    if (map.gitBranch) {
      lines.push(
        `- Git 分支: ${map.gitBranch}${map.gitDirtyCount ? ` (${map.gitDirtyCount} 处未提交改动)` : ' (干净)'}`
      );
    }
    const cmds = [
      map.typecheckCmd ? `类型检查=\`${map.typecheckCmd}\`` : '',
      map.buildCmd ? `构建=\`${map.buildCmd}\`` : '',
      map.testCmd ? `单测=\`${map.testCmd}\`` : '',
      map.lintCmd ? `Lint=\`${map.lintCmd}\`` : ''
    ].filter(Boolean);
    if (cmds.length > 0) lines.push(`- 推荐验证命令: ${cmds.join(' | ')}`);
    if (map.treeSummary.length > 0) {
      lines.push(`- 核心目录骨架: ${map.treeSummary.slice(0, 14).join(' ; ')}`);
    }
    parts.push(lines.join('\n'));
  }

  const customAgentsBlock = buildCustomAgentsIndexPrompt(workspaceDir);
  if (customAgentsBlock) {
    parts.push(customAgentsBlock);
  }

  const autoMemoryBlock = buildProjectAutoMemoryPromptBlock(workspaceDir, { userHome: opts?.homeDir });
  if (autoMemoryBlock) {
    parts.push(autoMemoryBlock);
  }

  return parts.join('\n\n');
}
