import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ReasoningEffort, SandboxMode } from '../../shared/types';

export interface CustomAgentDefinition {
  name: string;
  description: string;
  sourcePath: string;
  scope: 'user' | 'project';
  model?: string;
  reasoningEffort?: ReasoningEffort;
  sandboxMode?: SandboxMode;
  tools?: string[];
  maxRounds?: number;
  instructions: string;
}

function parseAgentFrontmatter(raw: string): {
  meta: Record<string, string | string[]>;
  body: string;
} {
  const normalized = raw.replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  if (!match) return { meta: {}, body: normalized.trim() };

  const fmBlock = match[1];
  const body = match[2].trim();
  const meta: Record<string, string | string[]> = {};
  let currentListKey: string | null = null;

  for (const line of fmBlock.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (currentListKey && trimmed.startsWith('- ')) {
      const val = trimmed.slice(2).trim().replace(/^["']|["']$/g, '');
      const arr = Array.isArray(meta[currentListKey]) ? (meta[currentListKey] as string[]) : [];
      if (val) arr.push(val);
      meta[currentListKey] = arr;
      continue;
    }

    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!kv) {
      currentListKey = null;
      continue;
    }
    const key = kv[1].toLowerCase();
    const rawVal = kv[2].trim();
    if (!rawVal) {
      currentListKey = key;
      meta[key] = [];
      continue;
    }
    currentListKey = null;
    if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      meta[key] = rawVal
        .slice(1, -1)
        .split(',')
        .map((s) => s.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean);
    } else {
      meta[key] = rawVal.replace(/^["']|["']$/g, '');
    }
  }
  return { meta, body };
}

function parseToolsField(val: string | string[] | undefined): string[] | undefined {
  if (!val) return undefined;
  if (Array.isArray(val)) return val.map((s) => s.trim()).filter(Boolean);
  const split = val
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return split.length > 0 ? split : undefined;
}

/**
 * Discovers declarative custom subagent definitions (`.agents/agents/*.md`, `.petpilot/agents/*.md`,
 * `.codex/agents/*.md`, and user-level `~/.petpilot/agents/*.md`, `~/.codex/agents/*.md`).
 * Project-level agents override user-level agents with the same name.
 */
export function discoverCustomAgents(
  workspaceDir: string,
  userHome = os.homedir()
): CustomAgentDefinition[] {
  const root = path.resolve(workspaceDir || process.cwd());
  const searchDirs: Array<{ dir: string; scope: 'user' | 'project' }> = [
    { dir: path.join(userHome, '.codex', 'agents'), scope: 'user' },
    { dir: path.join(userHome, '.petpilot', 'agents'), scope: 'user' },
    { dir: path.join(root, '.codex', 'agents'), scope: 'project' },
    { dir: path.join(root, '.agents', 'agents'), scope: 'project' },
    { dir: path.join(root, '.petpilot', 'agents'), scope: 'project' }
  ];

  const byName = new Map<string, CustomAgentDefinition>();

  for (const { dir, scope } of searchDirs) {
    if (!fs.existsSync(dir)) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.md')) continue;
      const fullPath = path.join(dir, ent.name);
      try {
        const raw = fs.readFileSync(fullPath, 'utf-8');
        const { meta, body } = parseAgentFrontmatter(raw);
        const fallbackName = path.basename(ent.name, '.md');
        const name = (typeof meta.name === 'string' && meta.name.trim()) || fallbackName;
        const description =
          (typeof meta.description === 'string' && meta.description.trim()) ||
          body.split('\n')[0]?.slice(0, 120) ||
          `Custom subagent ${name}`;
        const rawEffort = meta.reasoning_effort ?? meta.model_reasoning_effort ?? meta.effort;
        const reasoningEffort =
          rawEffort === 'low' || rawEffort === 'medium' || rawEffort === 'high' ? rawEffort : undefined;
        const rawSandbox = meta.sandbox_mode ?? meta.sandbox;
        const sandboxMode =
          rawSandbox === 'read-only' || rawSandbox === 'workspace-write' || rawSandbox === 'danger-full-access'
            ? rawSandbox
            : undefined;
        const maxRounds =
          typeof meta.max_rounds === 'string' && Number.isFinite(Number(meta.max_rounds))
            ? Math.max(1, Math.min(20, Number(meta.max_rounds)))
            : undefined;

        byName.set(name.toLowerCase(), {
          name,
          description,
          sourcePath: fullPath,
          scope,
          model: typeof meta.model === 'string' && meta.model.trim() ? meta.model.trim() : undefined,
          reasoningEffort,
          sandboxMode,
          tools: parseToolsField(meta.tools),
          maxRounds,
          instructions: body
        });
      } catch {
        // skip unreadable agent file
      }
    }
  }

  return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function resolveCustomAgentByName(
  workspaceDir: string,
  name: string,
  userHome = os.homedir()
): CustomAgentDefinition | null {
  const key = name.trim().toLowerCase();
  if (!key) return null;
  const all = discoverCustomAgents(workspaceDir, userHome);
  return all.find((a) => a.name.toLowerCase() === key) || null;
}

export function buildCustomAgentsIndexPrompt(
  workspaceDir: string,
  userHome = os.homedir()
): string {
  const agents = discoverCustomAgents(workspaceDir, userHome);
  if (agents.length === 0) return '';
  const lines = [
    '【🤖 已发现团队自定义子代理（Custom Subagents · 可通过 parallel_subagents 按 customAgent 名委派）】',
    ...agents.map((a) => {
      const tags = [
        a.sandboxMode ? `sandbox=${a.sandboxMode}` : '',
        a.model ? `model=${a.model}` : '',
        a.tools?.length ? `tools=${a.tools.join(',')}` : ''
      ]
        .filter(Boolean)
        .join(' · ');
      return `- \`${a.name}\` [${a.scope}]: ${a.description}${tags ? ` (${tags})` : ''}`;
    })
  ];
  return lines.join('\n');
}
