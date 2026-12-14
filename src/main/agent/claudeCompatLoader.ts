import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface ClaudePermissionRules {
  allow: string[];
  ask: string[];
  deny: string[];
  sources: string[];
}

export interface ClaudeCommandTemplate {
  name: string;
  description: string;
  scope: 'user' | 'project';
  filePath: string;
  body: string;
}

export interface ClaudePermissionEval {
  matched: boolean;
  effect?: 'allow' | 'ask' | 'deny';
  rule?: string;
}

/**
 * Recursively expands `@path/to/file.md` imports inside `CLAUDE.md` / `AGENTS.md`
 * (Claude Code standard), with cycle protection, depth limit, and workspace confinement.
 */
export function expandInstructionImports(
  content: string,
  baseFileDir: string,
  opts?: { maxDepth?: number; maxTotalChars?: number; visited?: Set<string> }
): { expanded: string; importedFiles: string[] } {
  const maxDepth = opts?.maxDepth ?? 4;
  const maxTotalChars = opts?.maxTotalChars ?? 24_000;
  const visited = opts?.visited ?? new Set<string>();
  const importedFiles: string[] = [];

  const expandText = (text: string, dir: string, depth: number): string => {
    if (depth > maxDepth) return text;
    let inFence = false;
    const outLines: string[] = [];

    for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        outLines.push(line);
        continue;
      }
      if (inFence) {
        outLines.push(line);
        continue;
      }

      // Match standalone `@relative/path.md` or `@~/path.md` import directive
      const m = /^\s*@((?:~\/|\.{0,2}\/)?[A-Za-z0-9_.\-\/]+\.(?:md|txt|json|toml|ya?ml))\s*$/i.exec(line);
      if (!m) {
        outLines.push(line);
        continue;
      }

      const rawRef = m[1];
      const resolved = rawRef.startsWith('~/')
        ? path.join(os.homedir(), rawRef.slice(2))
        : path.resolve(dir, rawRef);

      if (visited.has(resolved) || !fs.existsSync(resolved)) {
        outLines.push(line);
        continue;
      }
      try {
        const stat = fs.statSync(resolved);
        if (!stat.isFile() || stat.size > 128 * 1024) {
          outLines.push(line);
          continue;
        }
        visited.add(resolved);
        importedFiles.push(resolved);
        const importedRaw = fs.readFileSync(resolved, 'utf-8').trim();
        const nested = expandText(importedRaw, path.dirname(resolved), depth + 1);
        outLines.push(`<!-- imported: ${rawRef} -->\n${nested}\n<!-- /imported: ${rawRef} -->`);
      } catch {
        outLines.push(line);
      }
    }

    const joined = outLines.join('\n');
    return joined.length > maxTotalChars
      ? `${joined.slice(0, maxTotalChars)}\n... [导入内容已按预算截断]`
      : joined;
  };

  return {
    expanded: expandText(content, baseFileDir, 0),
    importedFiles
  };
}

/**
 * Loads Claude Code `.claude/settings.json` & `.claude/settings.local.json`
 * (user-level + project-level) permission rules (`allow`, `ask`, `deny`).
 */
export function loadClaudePermissionRules(
  workspaceDir: string,
  userHome = os.homedir()
): ClaudePermissionRules {
  const root = path.resolve(workspaceDir || process.cwd());
  const candidates = Array.from(
    new Set(
      [
        path.join(userHome, '.claude', 'settings.json'),
        path.join(root, '.claude', 'settings.json'),
        path.join(root, '.claude', 'settings.local.json')
      ].map((p) => path.resolve(p))
    )
  );

  const allow: string[] = [];
  const ask: string[] = [];
  const deny: string[] = [];
  const sources: string[] = [];

  for (const fp of candidates) {
    if (!fs.existsSync(fp)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf-8'));
      const perms = parsed?.permissions;
      if (!perms || typeof perms !== 'object') continue;
      sources.push(fp);
      if (Array.isArray(perms.allow)) allow.push(...perms.allow.map(String));
      if (Array.isArray(perms.ask)) ask.push(...perms.ask.map(String));
      if (Array.isArray(perms.deny)) deny.push(...perms.deny.map(String));
    } catch {
      // skip malformed json
    }
  }

  return { allow, ask, deny, sources };
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '<<GLOBSTAR>>')
    .replace(/\*/g, '[^/]*')
    .replace(/<<GLOBSTAR>>/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

function matchClaudePermissionRule(rule: string, toolKind: 'Bash' | 'Read' | 'Edit' | 'Write' | 'WebFetch', target: string): boolean {
  const trimmed = rule.trim();
  if (!trimmed) return false;
  if (trimmed.toLowerCase() === toolKind.toLowerCase()) return true;

  const m = /^([A-Za-z_]+)\((.+)\)$/.exec(trimmed);
  if (!m) return false;
  const rTool = m[1].toLowerCase();
  if (rTool !== toolKind.toLowerCase()) return false;

  const spec = m[2].trim();
  if (toolKind === 'Bash') {
    // Claude Code syntax: Bash(npm test:*) or Bash(git status)
    const cleanTarget = target.trim();
    if (spec.endsWith(':*')) {
      const prefix = spec.slice(0, -2).trim();
      return cleanTarget === prefix || cleanTarget.startsWith(prefix + ' ');
    }
    if (spec.includes('*')) {
      return globToRegExp(spec).test(cleanTarget);
    }
    return cleanTarget === spec || cleanTarget.startsWith(spec + ' ');
  }

  // File / URL globs (e.g. Read(.env*), Edit(src/**))
  const normTarget = target.replace(/\\/g, '/').replace(/^\.\//, '');
  const normSpec = spec.replace(/\\/g, '/').replace(/^\.\//, '');
  return (
    globToRegExp(normSpec).test(normTarget) ||
    globToRegExp(normSpec).test(path.basename(normTarget))
  );
}

/**
 * Evaluates a tool invocation against Claude Code permission rules with strict precedence:
 * `deny` > `ask` > `allow`.
 */
export function evaluateClaudePermission(
  rules: ClaudePermissionRules,
  toolKind: 'Bash' | 'Read' | 'Edit' | 'Write' | 'WebFetch',
  target: string
): ClaudePermissionEval {
  for (const r of rules.deny) {
    if (matchClaudePermissionRule(r, toolKind, target)) return { matched: true, effect: 'deny', rule: r };
  }
  for (const r of rules.ask) {
    if (matchClaudePermissionRule(r, toolKind, target)) return { matched: true, effect: 'ask', rule: r };
  }
  for (const r of rules.allow) {
    if (matchClaudePermissionRule(r, toolKind, target)) return { matched: true, effect: 'allow', rule: r };
  }
  return { matched: false };
}

/**
 * Discovers custom Markdown slash commands from `.claude/commands/*.md`,
 * `.petpilot/commands/*.md`, `~/.claude/commands/*.md`, and `~/.petpilot/commands/*.md`.
 */
export function discoverClaudeSlashCommands(
  workspaceDir: string,
  userHome = os.homedir()
): ClaudeCommandTemplate[] {
  const root = path.resolve(workspaceDir || process.cwd());
  const dirs: Array<{ dir: string; scope: 'user' | 'project' }> = [
    { dir: path.join(userHome, '.claude', 'commands'), scope: 'user' },
    { dir: path.join(userHome, '.petpilot', 'commands'), scope: 'user' },
    { dir: path.join(root, '.claude', 'commands'), scope: 'project' },
    { dir: path.join(root, '.petpilot', 'commands'), scope: 'project' }
  ];

  const byName = new Map<string, ClaudeCommandTemplate>();
  const walk = (baseDir: string, curDir: string, scope: 'user' | 'project') => {
    if (!fs.existsSync(curDir)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(curDir, ent.name);
      if (ent.isDirectory()) {
        walk(baseDir, full, scope);
      } else if (ent.isFile() && ent.name.endsWith('.md')) {
        const relNoExt = path.relative(baseDir, full).replace(/\.md$/i, '').split(path.sep).join(':');
        const raw = fs.readFileSync(full, 'utf-8').replace(/\r\n/g, '\n');
        let description = '';
        let body = raw.trim();
        const fm = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(raw);
        if (fm) {
          const descLine = fm[1].split('\n').find((l) => /^description\s*:/i.test(l.trim()));
          if (descLine) description = descLine.replace(/^[^:]+:/, '').trim().replace(/^["']|["']$/g, '');
          body = fm[2].trim();
        }
        if (!description) {
          description = body.split('\n').find((l) => l.trim() && !l.startsWith('#'))?.slice(0, 100) || `/${relNoExt}`;
        }
        byName.set(relNoExt.toLowerCase(), {
          name: relNoExt,
          description,
          scope,
          filePath: full,
          body
        });
      }
    }
  };

  for (const { dir, scope } of dirs) {
    walk(dir, dir, scope);
  }
  return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Expands a `/command arg1 arg2` prompt using discovered `.claude/commands/*.md`
 * templates, substituting `$ARGUMENTS`, `$1`, `$2`, ... placeholders.
 */
export function expandClaudeSlashCommand(
  prompt: string,
  workspaceDir: string,
  userHome = os.homedir()
): { matched: boolean; command?: ClaudeCommandTemplate; expandedPrompt: string } {
  const m = /^\/([A-Za-z0-9_:-]+)(?:\s+([\s\S]*))?$/.exec(prompt.trim());
  if (!m) return { matched: false, expandedPrompt: prompt };

  const cmdName = m[1].toLowerCase();
  const argsText = (m[2] || '').trim();
  const all = discoverClaudeSlashCommands(workspaceDir, userHome);
  const found = all.find((c) => c.name.toLowerCase() === cmdName);
  if (!found) return { matched: false, expandedPrompt: prompt };

  const argTokens = argsText ? argsText.split(/\s+/) : [];
  let expanded = found.body.replace(/\$ARGUMENTS\b/g, argsText);
  argTokens.forEach((tok, idx) => {
    expanded = expanded.replace(new RegExp(`\\$${idx + 1}\\b`, 'g'), tok);
  });
  if (!found.body.includes('$ARGUMENTS') && !/\$\d+\b/.test(found.body) && argsText) {
    expanded = `${expanded}\n\n附加参数：${argsText}`;
  }

  return { matched: true, command: found, expandedPrompt: expanded };
}
