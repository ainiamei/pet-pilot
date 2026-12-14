import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ApprovalPolicy, MCPServerConfig, ReasoningEffort, SandboxMode } from '../../shared/types';
import type { HeadlessProvider } from './headlessAgentEngine';

export interface ShellEnvPolicyConfig {
  /** 'core' strips sensitive secret/key/token vars (default); 'all' inherits all; 'none' keeps minimal PATH/HOME */
  inherit?: 'core' | 'all' | 'none';
  ignoreDefaultExcludes?: boolean;
  exclude?: string[];
  includeOnly?: string[];
  set?: Record<string, string>;
}

export interface CodexTomlProfile {
  model?: string;
  modelProvider?: HeadlessProvider;
  baseUrl?: string;
  apiKeyEnv?: string;
  approvalPolicy?: ApprovalPolicy;
  sandboxMode?: SandboxMode;
  reasoningEffort?: ReasoningEffort;
}

export interface ParsedCodexConfig {
  sources: string[];
  model?: string;
  modelProvider?: HeadlessProvider;
  baseUrl?: string;
  apiKeyEnv?: string;
  approvalPolicy?: ApprovalPolicy;
  sandboxMode?: SandboxMode;
  reasoningEffort?: ReasoningEffort;
  sandboxAllowNetwork?: boolean;
  profiles: Record<string, CodexTomlProfile>;
  mcpServers: Record<string, Partial<MCPServerConfig>>;
  shellEnvironmentPolicy: ShellEnvPolicyConfig;
  raw: Record<string, unknown>;
}

function stripTomlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inDouble) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble) return line.slice(0, i);
  }
  return line;
}

function splitTopLevelCommas(inner: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  let escaped = false;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && inDouble) {
      cur += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      cur += ch;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      cur += ch;
    } else if (!inSingle && !inDouble && (ch === '[' || ch === '{')) {
      depth++;
      cur += ch;
    } else if (!inSingle && !inDouble && (ch === ']' || ch === '}')) {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === ',' && !inSingle && !inDouble && depth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function parseTomlValue(raw: string): unknown {
  const s = raw.trim();
  if (!s) return '';
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1);
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevelCommas(inner).map((item) => parseTomlValue(item));
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim();
    const obj: Record<string, unknown> = {};
    if (!inner) return obj;
    for (const pair of splitTopLevelCommas(inner)) {
      const eq = pair.indexOf('=');
      if (eq < 1) continue;
      const k = pair.slice(0, eq).trim().replace(/^["']|["']$/g, '');
      const v = parseTomlValue(pair.slice(eq + 1));
      obj[k] = v;
    }
    return obj;
  }
  return s;
}

function ensureNestedObject(root: Record<string, unknown>, pathSegments: string[]): Record<string, unknown> {
  let cursor = root;
  for (const seg of pathSegments) {
    if (!cursor[seg] || typeof cursor[seg] !== 'object' || Array.isArray(cursor[seg])) {
      cursor[seg] = {};
    }
    cursor = cursor[seg] as Record<string, unknown>;
  }
  return cursor;
}

/**
 * Zero-dependency parser for Codex-compatible `config.toml` files
 * (tables, dotted keys, inline tables, arrays, booleans, numbers, strings, comments).
 */
export function parseSimpleToml(content: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let currentTable: Record<string, unknown> = root;
  const lines = content.replace(/\r\n/g, '\n').split('\n');

  for (let i = 0; i < lines.length; i++) {
    const cleaned = stripTomlComment(lines[i]).trim();
    if (!cleaned) continue;

    // Section header: [a.b."c"]
    const secMatch = /^\[([^\[\]]+)\]$/.exec(cleaned);
    if (secMatch) {
      const segments = secMatch[1]
        .split('.')
        .map((s) => s.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean);
      currentTable = ensureNestedObject(root, segments);
      continue;
    }

    const eqIdx = cleaned.indexOf('=');
    if (eqIdx < 1) continue;
    const rawKey = cleaned.slice(0, eqIdx).trim();
    let rawVal = cleaned.slice(eqIdx + 1).trim();

    // Support multiline arrays `[ ... ]`
    while (rawVal.startsWith('[') && !rawVal.endsWith(']') && i + 1 < lines.length) {
      i++;
      rawVal += ' ' + stripTomlComment(lines[i]).trim();
    }

    const keyParts = rawKey
      .split('.')
      .map((s) => s.trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean);
    if (keyParts.length === 0) continue;

    const target =
      keyParts.length > 1
        ? ensureNestedObject(currentTable, keyParts.slice(0, -1))
        : currentTable;
    target[keyParts[keyParts.length - 1]] = parseTomlValue(rawVal);
  }

  return root;
}

function deepMergeObjects(
  base: Record<string, unknown>,
  override: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (
      v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      out[k] &&
      typeof out[k] === 'object' &&
      !Array.isArray(out[k])
    ) {
      out[k] = deepMergeObjects(out[k] as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function asProvider(val: unknown): HeadlessProvider | undefined {
  return val === 'openai' || val === 'openai_responses' || val === 'anthropic' || val === 'gemini' || val === 'ollama'
    ? val
    : undefined;
}

function asSandbox(val: unknown): SandboxMode | undefined {
  return val === 'read-only' || val === 'workspace-write' || val === 'danger-full-access' ? val : undefined;
}

function asApproval(val: unknown): ApprovalPolicy | undefined {
  return val === 'untrusted' || val === 'on-request' || val === 'never' ? val : undefined;
}

function asEffort(val: unknown): ReasoningEffort | undefined {
  return val === 'low' || val === 'medium' || val === 'high' ? val : undefined;
}

/**
 * Discovers and merges layered Codex/PetPilot `config.toml` files in precedence order:
 * 1. User global `~/.codex/config.toml`
 * 2. User global `~/.petpilot/config.toml`
 * 3. Project `.codex/config.toml`
 * 4. Project `.petpilot/config.toml` (highest precedence)
 */
export function loadLayeredCodexConfig(
  workspaceDir: string,
  opts?: { userHome?: string; profileName?: string }
): ParsedCodexConfig {
  const home = opts?.userHome ?? os.homedir();
  const root = path.resolve(workspaceDir || process.cwd());
  const candidates = Array.from(
    new Set(
      [
        path.join(home, '.codex', 'config.toml'),
        path.join(home, '.petpilot', 'config.toml'),
        path.join(root, '.codex', 'config.toml'),
        path.join(root, '.petpilot', 'config.toml')
      ].map((p) => path.resolve(p))
    )
  );

  const sources: string[] = [];
  let merged: Record<string, unknown> = {};

  for (const fp of candidates) {
    if (!fs.existsSync(fp)) continue;
    try {
      const parsed = parseSimpleToml(fs.readFileSync(fp, 'utf-8'));
      merged = deepMergeObjects(merged, parsed);
      sources.push(fp);
    } catch {
      // ignore malformed config file rather than crashing startup
    }
  }

  const profilesRaw = (merged.profiles && typeof merged.profiles === 'object' ? merged.profiles : {}) as Record<
    string,
    Record<string, unknown>
  >;
  const profiles: Record<string, CodexTomlProfile> = {};
  for (const [name, p] of Object.entries(profilesRaw)) {
    if (!p || typeof p !== 'object') continue;
    profiles[name] = {
      model: typeof p.model === 'string' ? p.model : undefined,
      modelProvider: asProvider(p.model_provider ?? p.provider),
      baseUrl: typeof (p.base_url ?? p.baseUrl) === 'string' ? String(p.base_url ?? p.baseUrl) : undefined,
      apiKeyEnv: typeof (p.api_key_env ?? p.apiKeyEnv) === 'string' ? String(p.api_key_env ?? p.apiKeyEnv) : undefined,
      approvalPolicy: asApproval(p.approval_policy ?? p.approvalPolicy),
      sandboxMode: asSandbox(p.sandbox_mode ?? p.sandboxMode),
      reasoningEffort: asEffort(p.model_reasoning_effort ?? p.reasoning_effort ?? p.reasoningEffort)
    };
  }

  const mcpRaw = (merged.mcp_servers && typeof merged.mcp_servers === 'object' ? merged.mcp_servers : {}) as Record<
    string,
    Record<string, unknown>
  >;
  const mcpServers: Record<string, Partial<MCPServerConfig>> = {};
  for (const [name, s] of Object.entries(mcpRaw)) {
    if (!s || typeof s !== 'object') continue;
    const url = typeof s.url === 'string' ? s.url : undefined;
    const command = typeof s.command === 'string' ? s.command : undefined;
    mcpServers[name] = {
      id: `toml_${name}`,
      name,
      transport: url ? (url.includes('/sse') ? 'sse' : 'http') : 'stdio',
      command,
      args: Array.isArray(s.args) ? s.args.map(String) : undefined,
      url,
      env: s.env && typeof s.env === 'object' && !Array.isArray(s.env)
        ? Object.fromEntries(Object.entries(s.env as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '')]))
        : undefined,
      enabled: s.enabled !== false
    };
  }

  const envPolRaw = (
    merged.shell_environment_policy && typeof merged.shell_environment_policy === 'object'
      ? merged.shell_environment_policy
      : {}
  ) as Record<string, unknown>;

  const inheritRaw = envPolRaw.inherit;
  const shellEnvironmentPolicy: ShellEnvPolicyConfig = {
    inherit: inheritRaw === 'all' || inheritRaw === 'none' || inheritRaw === 'core' ? inheritRaw : 'core',
    ignoreDefaultExcludes: Boolean(envPolRaw.ignore_default_excludes),
    exclude: Array.isArray(envPolRaw.exclude) ? envPolRaw.exclude.map(String) : undefined,
    includeOnly: Array.isArray(envPolRaw.include_only) ? envPolRaw.include_only.map(String) : undefined,
    set:
      envPolRaw.set && typeof envPolRaw.set === 'object' && !Array.isArray(envPolRaw.set)
        ? Object.fromEntries(Object.entries(envPolRaw.set as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '')]))
        : undefined
  };

  const sandboxWsWrite = (
    merged.sandbox_workspace_write && typeof merged.sandbox_workspace_write === 'object'
      ? merged.sandbox_workspace_write
      : {}
  ) as Record<string, unknown>;

  const activeProfileName = opts?.profileName || (typeof merged.profile === 'string' ? merged.profile : undefined);
  const activeProfile = activeProfileName ? profiles[activeProfileName] : undefined;

  return {
    sources,
    model: activeProfile?.model ?? (typeof merged.model === 'string' ? merged.model : undefined),
    modelProvider: activeProfile?.modelProvider ?? asProvider(merged.model_provider ?? merged.provider),
    baseUrl: activeProfile?.baseUrl ?? (typeof (merged.base_url ?? merged.baseUrl) === 'string' ? String(merged.base_url ?? merged.baseUrl) : undefined),
    apiKeyEnv: activeProfile?.apiKeyEnv ?? (typeof (merged.api_key_env ?? merged.apiKeyEnv) === 'string' ? String(merged.api_key_env ?? merged.apiKeyEnv) : undefined),
    approvalPolicy: activeProfile?.approvalPolicy ?? asApproval(merged.approval_policy ?? merged.approvalPolicy),
    sandboxMode: activeProfile?.sandboxMode ?? asSandbox(merged.sandbox_mode ?? merged.sandboxMode),
    reasoningEffort: activeProfile?.reasoningEffort ?? asEffort(merged.model_reasoning_effort ?? merged.reasoning_effort),
    sandboxAllowNetwork:
      typeof sandboxWsWrite.network_access === 'boolean'
        ? sandboxWsWrite.network_access
        : typeof merged.sandbox_allow_network === 'boolean'
          ? merged.sandbox_allow_network
          : undefined,
    profiles,
    mcpServers,
    shellEnvironmentPolicy,
    raw: merged
  };
}
