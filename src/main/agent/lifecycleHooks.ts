import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export type LifecycleHookEvent =
  | 'SessionStart'
  | 'UserPromptSubmit'
  | 'PreToolUse'
  | 'PostToolUse'
  | 'PreCompact'
  | 'SubagentStop'
  | 'Stop'
  | 'Notification';

export const ALL_LIFECYCLE_HOOK_EVENTS: readonly LifecycleHookEvent[] = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PreCompact',
  'SubagentStop',
  'Stop',
  'Notification'
];

const HOOK_EVENT_SET = new Set<string>(ALL_LIFECYCLE_HOOK_EVENTS);
const DEFAULT_BLOCKING_EVENTS = new Set<LifecycleHookEvent>(['PreToolUse', 'UserPromptSubmit']);

export function isLifecycleHookEvent(v: unknown): v is LifecycleHookEvent {
  return typeof v === 'string' && HOOK_EVENT_SET.has(v);
}

export interface LifecycleHookRule {
  id: string;
  event: LifecycleHookEvent;
  matcher?: string;
  command: string;
  timeoutMs?: number;
  blocking?: boolean;
  enabled?: boolean;
  scope?: 'user' | 'project';
  source?: 'petpilot' | 'claude-settings';
}

export interface LifecycleHookPayload {
  event: LifecycleHookEvent;
  sessionId?: string;
  workspaceDir: string;
  cwd?: string;
  toolName?: string;
  args?: Record<string, unknown>;
  toolResult?: string;
  toolError?: boolean;
  stopReason?: string;
  prompt?: string;
  compactReason?: string;
  messageCount?: number;
  subagentId?: string;
  subagentRole?: string;
  subagentOutput?: string;
  notificationLevel?: 'info' | 'warn' | 'error';
  notificationMessage?: string;
}

export interface LifecycleHookRunItem {
  id: string;
  command: string;
  exitCode: number | null;
  blocked: boolean;
  reason?: string;
  additionalContext?: string;
  durationMs: number;
}

export interface LifecycleHookOutcome {
  blocked: boolean;
  blockReason?: string;
  updatedArgs?: Record<string, unknown>;
  updatedPrompt?: string;
  additionalContext: string[];
  runs: LifecycleHookRunItem[];
}

function readHooksFile(
  filePath: string,
  scope: 'user' | 'project',
  source: 'petpilot' | 'claude-settings' = 'petpilot'
): LifecycleHookRule[] {
  try {
    if (!fs.existsSync(filePath)) return [];
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    const rules: LifecycleHookRule[] = [];

    const pushRule = (event: LifecycleHookEvent, raw: any, idx: number, inheritedMatcher?: string) => {
      if (!raw || typeof raw !== 'object') return;
      // Claude Code nested schema: { matcher?: string, hooks: [{ type: 'command', command: string, timeout?: number }] }
      if (Array.isArray(raw.hooks)) {
        const groupMatcher = typeof raw.matcher === 'string' ? raw.matcher.trim() : inheritedMatcher;
        raw.hooks.forEach((nested: any, subIdx: number) => {
          if (!nested || typeof nested !== 'object') return;
          if (nested.type && nested.type !== 'command') return;
          pushRule(event, nested, idx * 100 + subIdx, groupMatcher);
        });
        return;
      }
      const cmd = String(raw.command || '').trim();
      if (!cmd) return;
      const rawTimeoutMs =
        typeof raw.timeoutMs === 'number'
          ? raw.timeoutMs
          : typeof raw.timeout === 'number'
            ? raw.timeout <= 120
              ? raw.timeout * 1000
              : raw.timeout
            : 10_000;
      rules.push({
        id: String(raw.id || `${source === 'claude-settings' ? 'claude_' : ''}${scope}_${event}_${idx}`),
        event,
        matcher: typeof raw.matcher === 'string' ? raw.matcher.trim() : inheritedMatcher,
        command: cmd,
        timeoutMs: Math.max(500, Math.min(60_000, rawTimeoutMs)),
        blocking: typeof raw.blocking === 'boolean' ? raw.blocking : DEFAULT_BLOCKING_EVENTS.has(event),
        enabled: raw.enabled !== false,
        scope,
        source
      });
    };

    if (Array.isArray(parsed?.hooks)) {
      parsed.hooks.forEach((item: any, idx: number) => {
        if (isLifecycleHookEvent(item?.event)) {
          pushRule(item.event, item, idx);
        }
      });
    } else if (parsed?.hooks && typeof parsed.hooks === 'object') {
      for (const ev of ALL_LIFECYCLE_HOOK_EVENTS) {
        const list = parsed.hooks[ev];
        if (Array.isArray(list)) {
          list.forEach((item: any, idx: number) => pushRule(ev, item, idx));
        }
      }
    } else if (Array.isArray(parsed)) {
      parsed.forEach((item: any, idx: number) => {
        if (isLifecycleHookEvent(item?.event)) {
          pushRule(item.event, item, idx);
        }
      });
    }

    return rules.filter((r) => r.enabled !== false);
  } catch {
    return [];
  }
}

export function loadLifecycleHooks(workspaceDir: string, opts?: { userHome?: string }): LifecycleHookRule[] {
  const home = opts?.userHome || os.homedir();
  const userPetFile = path.join(home, '.petpilot', 'hooks.json');
  const userClaudeFile = path.join(home, '.claude', 'settings.json');
  const resolvedWs = workspaceDir ? path.resolve(workspaceDir) : '';
  const projectPetFile = resolvedWs ? path.join(resolvedWs, '.petpilot', 'hooks.json') : '';
  const projectClaudeFile = resolvedWs ? path.join(resolvedWs, '.claude', 'settings.json') : '';
  const projectClaudeLocalFile = resolvedWs ? path.join(resolvedWs, '.claude', 'settings.local.json') : '';

  const seenPaths = new Set<string>();
  const loadOnce = (p: string, scope: 'user' | 'project', source: 'petpilot' | 'claude-settings') => {
    if (!p) return [];
    const abs = path.resolve(p);
    if (seenPaths.has(abs)) return [];
    seenPaths.add(abs);
    return readHooksFile(abs, scope, source);
  };

  return [
    ...loadOnce(userPetFile, 'user', 'petpilot'),
    ...loadOnce(userClaudeFile, 'user', 'claude-settings'),
    ...loadOnce(projectPetFile, 'project', 'petpilot'),
    ...loadOnce(projectClaudeFile, 'project', 'claude-settings'),
    ...loadOnce(projectClaudeLocalFile, 'project', 'claude-settings')
  ];
}

function getHooksFilePath(workspaceDir: string, scope: 'project' | 'user', userHome?: string): string {
  if (scope === 'user') return path.join(userHome || os.homedir(), '.petpilot', 'hooks.json');
  return path.join(path.resolve(workspaceDir), '.petpilot', 'hooks.json');
}

export function saveLifecycleHookRule(
  workspaceDir: string,
  rule: Omit<LifecycleHookRule, 'id' | 'scope'> & { id?: string },
  opts?: { scope?: 'project' | 'user'; userHome?: string }
): LifecycleHookRule {
  const scope = opts?.scope || 'project';
  const filePath = getHooksFilePath(workspaceDir, scope, opts?.userHome);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const existing = readHooksFile(filePath, scope);
  const nextRule: LifecycleHookRule = {
    id: rule.id?.trim() || `hk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
    event: rule.event,
    matcher: rule.matcher?.trim() || undefined,
    command: rule.command.trim(),
    timeoutMs: rule.timeoutMs ?? 10_000,
    blocking: typeof rule.blocking === 'boolean' ? rule.blocking : DEFAULT_BLOCKING_EVENTS.has(rule.event),
    enabled: rule.enabled !== false,
    scope
  };
  const filtered = existing.filter((r) => r.id !== nextRule.id);
  filtered.push(nextRule);
  const persisted = filtered.map(({ scope: _s, ...rest }) => rest);
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, hooks: persisted }, null, 2), 'utf-8');
  return nextRule;
}

export function deleteLifecycleHookRule(
  workspaceDir: string,
  ruleId: string,
  opts?: { scope?: 'project' | 'user'; userHome?: string }
): boolean {
  const scopes: Array<'project' | 'user'> = opts?.scope ? [opts.scope] : ['project', 'user'];
  let removed = false;
  for (const scope of scopes) {
    const filePath = getHooksFilePath(workspaceDir, scope, opts?.userHome);
    if (!fs.existsSync(filePath)) continue;
    const existing = readHooksFile(filePath, scope);
    const filtered = existing.filter((r) => r.id !== ruleId);
    if (filtered.length !== existing.length) {
      const persisted = filtered.map(({ scope: _s, ...rest }) => rest);
      fs.writeFileSync(filePath, JSON.stringify({ version: 1, hooks: persisted }, null, 2), 'utf-8');
      removed = true;
    }
  }
  return removed;
}

const CLAUDE_TOOL_ALIASES: Record<string, string[]> = {
  run_shell: ['run_shell', 'Bash'],
  execute_shell: ['execute_shell', 'Bash'],
  apply_patch: ['apply_patch', 'Edit', 'Write', 'MultiEdit'],
  write_file: ['write_file', 'Write', 'Edit'],
  read_file: ['read_file', 'Read'],
  grep_search: ['grep_search', 'Grep'],
  list_files: ['list_files', 'Glob'],
  find_files: ['find_files', 'Glob'],
  web_fetch: ['web_fetch', 'WebFetch'],
  web_search: ['web_search', 'WebSearch']
};

function matchesHookRule(rule: LifecycleHookRule, payload: LifecycleHookPayload): boolean {
  if (rule.event !== payload.event) return false;
  if (!rule.matcher || rule.matcher === '*') return true;
  const targetCandidates = payload.toolName
    ? CLAUDE_TOOL_ALIASES[payload.toolName] || [payload.toolName]
    : payload.subagentRole
      ? [payload.subagentRole]
      : payload.notificationLevel
        ? [payload.notificationLevel]
        : [];
  if (targetCandidates.length === 0) return true;
  try {
    const rx = new RegExp(`^(?:${rule.matcher})$`, 'i');
    return targetCandidates.some((c) => rx.test(c));
  } catch {
    const lower = rule.matcher.toLowerCase();
    return targetCandidates.some((c) => c.toLowerCase() === lower);
  }
}

function runSingleHookCommand(
  rule: LifecycleHookRule,
  payload: LifecycleHookPayload
): Promise<{ exitCode: number | null; stdout: string; stderr: string; durationMs: number }> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const isWin = process.platform === 'win32';
    const cwd = payload.cwd && fs.existsSync(payload.cwd) ? payload.cwd : payload.workspaceDir;
    const child = isWin
      ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', rule.command], {
          cwd,
          windowsHide: true,
          env: {
            ...process.env,
            PETPILOT_HOOK_EVENT: payload.event,
            PETPILOT_TOOL_NAME: payload.toolName || '',
            PETPILOT_WORKSPACE_DIR: payload.workspaceDir,
            CLAUDE_PROJECT_DIR: payload.workspaceDir,
            PETPILOT_SESSION_ID: payload.sessionId || ''
          },
          stdio: ['pipe', 'pipe', 'pipe']
        })
      : spawn(fs.existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/sh', ['-lc', rule.command], {
          cwd,
          env: {
            ...process.env,
            PETPILOT_HOOK_EVENT: payload.event,
            PETPILOT_TOOL_NAME: payload.toolName || '',
            PETPILOT_WORKSPACE_DIR: payload.workspaceDir,
            CLAUDE_PROJECT_DIR: payload.workspaceDir,
            PETPILOT_SESSION_ID: payload.sessionId || ''
          },
          stdio: ['pipe', 'pipe', 'pipe']
        });

    let stdout = '';
    let stderr = '';
    let settled = false;
    const done = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, stdout: stdout.trim(), stderr: stderr.trim(), durationMs: Date.now() - t0 });
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      stderr += `\nHook timed out after ${rule.timeoutMs ?? 10_000}ms`;
      done(124);
    }, rule.timeoutMs ?? 10_000);

    child.stdout?.on('data', (d: Buffer) => {
      if (stdout.length < 16_000) stdout += d.toString('utf-8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < 8_000) stderr += d.toString('utf-8');
    });
    child.once('error', (err) => {
      stderr += err.message;
      done(-1);
    });
    child.once('close', (code) => done(code));

    try {
      child.stdin?.end(JSON.stringify(payload));
    } catch {
      // ignore closed pipe
    }
  });
}

export async function runLifecycleHooks(
  payload: LifecycleHookPayload,
  opts?: { userHome?: string }
): Promise<LifecycleHookOutcome> {
  const allRules = loadLifecycleHooks(payload.workspaceDir, opts);
  const matched = allRules.filter((r) => matchesHookRule(r, payload));
  if (matched.length === 0) {
    return { blocked: false, additionalContext: [], runs: [] };
  }

  let blocked = false;
  let blockReason: string | undefined;
  let updatedArgs = payload.args ? { ...payload.args } : undefined;
  let updatedPrompt = payload.prompt;
  const additionalContext: string[] = [];
  const runs: LifecycleHookRunItem[] = [];

  for (const rule of matched) {
    const currentPayload: LifecycleHookPayload = {
      ...payload,
      args: updatedArgs,
      prompt: updatedPrompt
    };
    const res = await runSingleHookCommand(rule, currentPayload);

    let parsedJson: Record<string, unknown> | null = null;
    if (res.stdout.startsWith('{') && res.stdout.endsWith('}')) {
      try {
        parsedJson = JSON.parse(res.stdout);
      } catch {
        parsedJson = null;
      }
    }

    const hookSpecific =
      parsedJson?.hookSpecificOutput && typeof parsedJson.hookSpecificOutput === 'object'
        ? (parsedJson.hookSpecificOutput as Record<string, unknown>)
        : null;
    const jsonDecision = String(
      parsedJson?.decision || hookSpecific?.permissionDecision || ''
    ).toLowerCase();
    const hookBlocked =
      jsonDecision === 'block' ||
      jsonDecision === 'deny' ||
      parsedJson?.continue === false ||
      res.exitCode === 2;

    const reason =
      (typeof parsedJson?.reason === 'string' && parsedJson.reason.trim()) ||
      (typeof parsedJson?.stopReason === 'string' && parsedJson.stopReason.trim()) ||
      (typeof hookSpecific?.permissionDecisionReason === 'string' && hookSpecific.permissionDecisionReason.trim()) ||
      (hookBlocked ? res.stderr || res.stdout || `Hook "${rule.id}" 拦截了此次操作 (exit=${res.exitCode})` : undefined);

    let ctxNote: string | undefined;
    if (typeof parsedJson?.additionalContext === 'string' && parsedJson.additionalContext.trim()) {
      ctxNote = parsedJson.additionalContext.trim();
    } else if (typeof hookSpecific?.additionalContext === 'string' && hookSpecific.additionalContext.trim()) {
      ctxNote = hookSpecific.additionalContext.trim();
    } else if (!parsedJson && !hookBlocked && res.exitCode === 0 && res.stdout) {
      ctxNote = res.stdout.slice(0, 1200);
    }

    if (
      payload.event === 'PreToolUse' &&
      !hookBlocked &&
      parsedJson?.updatedArgs &&
      typeof parsedJson.updatedArgs === 'object' &&
      !Array.isArray(parsedJson.updatedArgs)
    ) {
      updatedArgs = { ...(updatedArgs || {}), ...(parsedJson.updatedArgs as Record<string, unknown>) };
    }
    if (
      payload.event === 'UserPromptSubmit' &&
      !hookBlocked &&
      typeof parsedJson?.updatedPrompt === 'string' &&
      parsedJson.updatedPrompt.trim()
    ) {
      updatedPrompt = parsedJson.updatedPrompt.trim();
    }

    if (ctxNote) {
      additionalContext.push(`[Hook:${rule.id}] ${ctxNote}`);
    }

    runs.push({
      id: rule.id,
      command: rule.command,
      exitCode: res.exitCode,
      blocked: hookBlocked && rule.blocking !== false,
      reason,
      additionalContext: ctxNote,
      durationMs: res.durationMs
    });

    if (hookBlocked && rule.blocking !== false) {
      blocked = true;
      blockReason = reason;
      break;
    }
  }

  return {
    blocked,
    blockReason,
    updatedArgs,
    updatedPrompt,
    additionalContext,
    runs
  };
}
