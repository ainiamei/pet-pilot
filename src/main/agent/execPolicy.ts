import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type {
  AIModelConfig,
  ApprovalPolicy,
  ExecPolicyEffect,
  ExecPolicyRule,
  SandboxMode
} from '../../shared/types';
import { evaluateClaudePermission, loadClaudePermissionRules } from './claudeCompatLoader';

export interface ExecPolicyEvaluation {
  effect: ExecPolicyEffect;
  riskLevel: 'low' | 'medium' | 'high';
  reason: string;
  matchedRule?: ExecPolicyRule;
  segments: string[];
  suggestedPrefix: string;
  isReadOnlyCommand: boolean;
}

const BUILTIN_DENY_PATTERNS: Array<{ id: string; regex: RegExp; prefix: string; reason: string }> = [
  { id: 'builtin-deny-rm-root', regex: /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(?:\/(?:\s|$|\*)|~(?:\s|$|\/\*)|\$HOME(?:\s|$|\/\*))/i, prefix: 'rm -rf /', reason: '禁止递归强制删除根目录或主目录' },
  { id: 'builtin-deny-mkfs', regex: /\bmkfs(?:\.[a-z0-9]+)?\b/i, prefix: 'mkfs', reason: '禁止格式化磁盘分区' },
  { id: 'builtin-deny-diskutil-erase', regex: /\bdiskutil\s+(?:eraseDisk|eraseVolume|apfs\s+deleteContainer)\b/i, prefix: 'diskutil erase', reason: '禁止擦除磁盘卷' },
  { id: 'builtin-deny-csrutil', regex: /\bcsrutil\s+disable\b/i, prefix: 'csrutil disable', reason: '禁止关闭系统完整性保护' },
  { id: 'builtin-deny-dd-disk', regex: /\bdd\b[^\n]*\bof=\/dev\/(?:r?disk|sd|nvme)/i, prefix: 'dd of=/dev/', reason: '禁止直接覆写块设备' },
  { id: 'builtin-deny-fork-bomb', regex: /:\(\)\s*\{\s*:\|:\s*&\s*\}\s*;\s*:/, prefix: ':(){ :|:& };:', reason: '拦截 Fork 炸弹' },
  { id: 'builtin-deny-pipe-sh', regex: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh)\b/i, prefix: 'curl | sh', reason: '禁止将远程下载内容直接管道注入 Shell 执行' }
];

const BUILTIN_PROMPT_RULES: ExecPolicyRule[] = [
  { id: 'builtin-prompt-sudo', prefix: 'sudo', effect: 'prompt', reason: '提权命令需要确认', scope: 'builtin' },
  { id: 'builtin-prompt-shutdown', prefix: 'shutdown', effect: 'prompt', reason: '关机命令需要确认', scope: 'builtin' },
  { id: 'builtin-prompt-reboot', prefix: 'reboot', effect: 'prompt', reason: '重启命令需要确认', scope: 'builtin' },
  { id: 'builtin-prompt-git-push-force', prefix: 'git push --force', effect: 'prompt', reason: '强推远端可能覆盖历史', scope: 'builtin' },
  { id: 'builtin-prompt-git-push-f', prefix: 'git push -f', effect: 'prompt', reason: '强推远端可能覆盖历史', scope: 'builtin' },
  { id: 'builtin-prompt-git-reset-hard', prefix: 'git reset --hard', effect: 'prompt', reason: '硬重置会丢失未提交修改', scope: 'builtin' },
  { id: 'builtin-prompt-git-clean-fd', prefix: 'git clean -f', effect: 'prompt', reason: '强制清理未追踪文件不可逆', scope: 'builtin' },
  { id: 'builtin-prompt-rm-rf', prefix: 'rm -rf', effect: 'prompt', reason: '递归强制删除需要确认', scope: 'builtin' },
  { id: 'builtin-prompt-diskutil', prefix: 'diskutil', effect: 'prompt', reason: '磁盘管理工具需要确认', scope: 'builtin' },
  { id: 'builtin-prompt-killall', prefix: 'killall', effect: 'prompt', reason: '批量终止进程需要确认', scope: 'builtin' }
];

const BUILTIN_READONLY_ALLOW_PREFIXES: string[] = [
  'pwd', 'ls', 'll', 'la', 'cat', 'head', 'tail', 'wc', 'stat', 'file', 'which', 'whereis',
  'echo', 'printf', 'env', 'printenv', 'uname', 'whoami', 'date', 'df', 'du', 'ps', 'uptime',
  'rg', 'grep', 'egrep', 'fgrep', 'find', 'fd', 'tree', 'diff', 'cmp', 'shasum', 'md5',
  'git status', 'git diff', 'git log', 'git show', 'git branch', 'git rev-parse', 'git blame', 'git tag', 'git remote -v',
  'node -v', 'node --version', 'npm -v', 'npm --version', 'pnpm -v', 'yarn -v', 'python3 --version', 'rustc --version', 'go version', 'swift --version',
  'npx tsc --noEmit'
];

export type ClaudePermissionMode = 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions';

export interface MappedPermissionProfile {
  mode: ClaudePermissionMode;
  sandboxMode: SandboxMode;
  approvalPolicy: ApprovalPolicy;
  autoAcceptFileEdits: boolean;
  planOnly: boolean;
  label: string;
  description: string;
}

export function normalizeClaudePermissionMode(raw?: string): ClaudePermissionMode | null {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'default' || v === 'standard') return 'default';
  if (v === 'acceptedits' || v === 'accept-edits' || v === 'accept_edits' || v === 'auto-edit') {
    return 'acceptEdits';
  }
  if (v === 'plan' || v === 'read-only' || v === 'readonly') return 'plan';
  if (v === 'bypasspermissions' || v === 'bypass-permissions' || v === 'bypass' || v === 'yolo' || v === 'danger-full-access') {
    return 'bypassPermissions';
  }
  return null;
}

export function mapClaudePermissionModeToCodex(mode: ClaudePermissionMode): MappedPermissionProfile {
  switch (mode) {
    case 'plan':
      return {
        mode: 'plan',
        sandboxMode: 'read-only',
        approvalPolicy: 'untrusted',
        autoAcceptFileEdits: false,
        planOnly: true,
        label: 'Plan（严格只读规划）',
        description: '禁止修改文件与写操作，仅允许只读分析、检索与生成方案。'
      };
    case 'acceptEdits':
      return {
        mode: 'acceptEdits',
        sandboxMode: 'workspace-write',
        approvalPolicy: 'on-request',
        autoAcceptFileEdits: true,
        planOnly: false,
        label: 'AcceptEdits（自动接受代码编辑）',
        description: '工作区内代码编辑自动放行，敏感 Shell 命令仍按 ExecPolicy 询问确认。'
      };
    case 'bypassPermissions':
      return {
        mode: 'bypassPermissions',
        sandboxMode: 'danger-full-access',
        approvalPolicy: 'never',
        autoAcceptFileEdits: true,
        planOnly: false,
        label: 'BypassPermissions（全权免确认）',
        description: '跳过常规审批（仅保留内置防毁灭硬红线），适用于受控隔离容器或自动化流水线。'
      };
    case 'default':
    default:
      return {
        mode: 'default',
        sandboxMode: 'workspace-write',
        approvalPolicy: 'on-request',
        autoAcceptFileEdits: false,
        planOnly: false,
        label: 'Default（标准安全护栏）',
        description: '工作区沙箱隔离，危险命令与写操作按策略审批确认。'
      };
  }
}

export function resolveEffectiveSandboxMode(ai?: Partial<AIModelConfig>): SandboxMode {
  if (ai?.sandboxMode === 'read-only' || ai?.sandboxMode === 'workspace-write' || ai?.sandboxMode === 'danger-full-access') {
    return ai.sandboxMode;
  }
  return ai?.enableOsSandbox ? 'workspace-write' : 'danger-full-access';
}

export function resolveEffectiveApprovalPolicy(ai?: Partial<AIModelConfig>): ApprovalPolicy {
  if (ai?.approvalPolicy === 'untrusted' || ai?.approvalPolicy === 'on-request' || ai?.approvalPolicy === 'never') {
    return ai.approvalPolicy;
  }
  return ai?.requireApprovalForSensitive === false ? 'never' : 'on-request';
}

function stripLeadingEnvAssignments(segment: string): string {
  let rest = segment.trim();
  while (/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+/.test(rest)) {
    rest = rest.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+/, '').trim();
  }
  return rest;
}

/**
 * Splits a shell command into individual command segments across `&&`, `||`, `;`, `|`, and newlines,
 * and also inspects embedded `$(...)` / backtick subshells so compound commands cannot bypass rules.
 */
export function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let buf = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  const pushBuf = () => {
    const cleaned = stripLeadingEnvAssignments(buf);
    if (cleaned) segments.push(cleaned);
    buf = '';
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1] || '';

    if (escaped) {
      buf += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      buf += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      buf += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      buf += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
        pushBuf();
        i++;
        continue;
      }
      if (ch === ';' || ch === '|' || ch === '\n') {
        pushBuf();
        continue;
      }
    }
    buf += ch;
  }
  pushBuf();

  // Extract simple subshell commands inside $(...) or `...` for additional policy inspection
  const subMatches = [...command.matchAll(/\$\(([^()]+)\)/g), ...command.matchAll(/`([^`]+)`/g)];
  for (const m of subMatches) {
    const inner = (m[1] || '').trim();
    if (inner && inner !== command.trim()) {
      for (const s of splitShellSegments(inner)) {
        if (!segments.includes(s)) segments.push(s);
      }
    }
  }

  return segments.length ? segments : [command.trim()].filter(Boolean);
}

const TWO_TOKEN_COMMANDS = new Set([
  'git', 'npm', 'npx', 'pnpm', 'yarn', 'cargo', 'go', 'docker', 'kubectl', 'brew',
  'pip', 'pip3', 'uv', 'poetry', 'swift', 'gh', 'aws', 'gcloud', 'az', 'systemctl', 'launchctl'
]);

export function suggestCommandPrefix(command: string): string {
  const segs = splitShellSegments(command);
  const first = segs[0] || command.trim();
  const tokens = first.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return '';
  if (tokens.length === 1) return tokens[0];
  const cmd0 = tokens[0].toLowerCase();
  if (TWO_TOKEN_COMMANDS.has(cmd0)) {
    if (cmd0 === 'npm' && tokens[1] === 'run' && tokens[2]) {
      return `${tokens[0]} ${tokens[1]} ${tokens[2]}`;
    }
    if (cmd0 === 'npx' && tokens[1]) {
      return tokens[2] && !tokens[2].startsWith('-') ? `${tokens[0]} ${tokens[1]} ${tokens[2]}` : `${tokens[0]} ${tokens[1]}`;
    }
    return `${tokens[0]} ${tokens[1]}`;
  }
  return tokens[0];
}

function getPolicyFilePath(workspaceDir: string, scope: 'project' | 'user', userHome?: string): string {
  if (scope === 'user') {
    return path.join(userHome || os.homedir(), '.petpilot', 'execpolicy.json');
  }
  return path.join(workspaceDir, '.petpilot', 'execpolicy.json');
}

function readPolicyFile(filePath: string, scope: 'project' | 'user'): ExecPolicyRule[] {
  try {
    if (!fs.existsSync(filePath)) return [];
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    const rawRules: unknown[] = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.rules) ? parsed.rules : [];
    const out: ExecPolicyRule[] = [];
    for (const item of rawRules) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      const prefix = String(r.prefix || '').trim();
      const effect = r.effect === 'allow' || r.effect === 'prompt' || r.effect === 'deny' ? r.effect : null;
      if (!prefix || !effect) continue;
      out.push({
        id: String(r.id || `${scope}-${prefix.replace(/\s+/g, '-')}`),
        prefix,
        effect,
        reason: typeof r.reason === 'string' ? r.reason : undefined,
        createdAt: typeof r.createdAt === 'number' ? r.createdAt : undefined,
        scope
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function loadExecPolicyRules(workspaceDir: string, userHome?: string): ExecPolicyRule[] {
  const userRules = readPolicyFile(getPolicyFilePath(workspaceDir, 'user', userHome), 'user');
  const projectRules = workspaceDir ? readPolicyFile(getPolicyFilePath(workspaceDir, 'project', userHome), 'project') : [];
  return [...projectRules, ...userRules];
}

export function saveExecPolicyRule(
  workspaceDir: string,
  rule: Omit<ExecPolicyRule, 'id' | 'createdAt' | 'scope'>,
  opts?: { scope?: 'project' | 'user'; userHome?: string }
): ExecPolicyRule {
  const scope = opts?.scope || 'project';
  const filePath = getPolicyFilePath(workspaceDir, scope, opts?.userHome);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const existing = readPolicyFile(filePath, scope);
  const normalizedPrefix = rule.prefix.trim();
  const nextRule: ExecPolicyRule = {
    id: `ep_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    prefix: normalizedPrefix,
    effect: rule.effect,
    reason: rule.reason,
    createdAt: Date.now(),
    scope
  };
  const filtered = existing.filter((r) => r.prefix.toLowerCase() !== normalizedPrefix.toLowerCase());
  filtered.push(nextRule);
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, rules: filtered }, null, 2), 'utf-8');
  return nextRule;
}

export function deleteExecPolicyRule(
  workspaceDir: string,
  ruleId: string,
  opts?: { scope?: 'project' | 'user'; userHome?: string }
): boolean {
  const scopes: Array<'project' | 'user'> = opts?.scope ? [opts.scope] : ['project', 'user'];
  let removed = false;
  for (const scope of scopes) {
    const filePath = getPolicyFilePath(workspaceDir, scope, opts?.userHome);
    if (!fs.existsSync(filePath)) continue;
    const existing = readPolicyFile(filePath, scope);
    const filtered = existing.filter((r) => r.id !== ruleId);
    if (filtered.length !== existing.length) {
      fs.writeFileSync(filePath, JSON.stringify({ version: 1, rules: filtered }, null, 2), 'utf-8');
      removed = true;
    }
  }
  return removed;
}

function prefixMatches(segment: string, prefix: string): boolean {
  const seg = segment.trim().toLowerCase();
  const pre = prefix.trim().toLowerCase();
  if (!pre) return false;
  if (seg === pre) return true;
  if (!seg.startsWith(pre)) return false;
  const boundary = seg.charAt(pre.length);
  return boundary === ' ' || boundary === '\t' || boundary === '\n';
}

function hasOutputRedirection(segment: string): boolean {
  // Reject file write redirections like `> foo` or `>> foo` when determining read-only status (allow `2>&1` or `>/dev/null`).
  const stripped = segment
    .replace(/\b2>&1\b/g, '')
    .replace(/\b1>&2\b/g, '')
    .replace(/\b[12]?>\s*\/dev\/null\b/g, '');
  return /(?:^|\s)\d*>>?\s*\S/.test(stripped);
}

function isSegmentBuiltinReadOnly(segment: string): boolean {
  if (hasOutputRedirection(segment)) return false;
  if (/\b(?:find|fd)\b[^\n]*(?:-delete|-exec\b|-execdir\b)/i.test(segment)) return false;
  return BUILTIN_READONLY_ALLOW_PREFIXES.some((pre) => prefixMatches(segment, pre));
}

function effectSeverity(effect: ExecPolicyEffect): number {
  if (effect === 'deny') return 3;
  if (effect === 'prompt') return 2;
  return 1;
}

export function evaluateExecPolicy(
  command: string,
  workspaceDir: string,
  opts?: { approvalPolicy?: ApprovalPolicy; userHome?: string }
): ExecPolicyEvaluation {
  const trimmed = command.trim();
  const approvalPolicy: ApprovalPolicy = opts?.approvalPolicy || 'on-request';
  const segments = splitShellSegments(trimmed);
  const suggestedPrefix = suggestCommandPrefix(trimmed);

  // 1. Check catastrophic built-in deny regexes against full command AND every segment first
  for (const pat of BUILTIN_DENY_PATTERNS) {
    if (pat.regex.test(trimmed) || segments.some((seg) => pat.regex.test(seg))) {
      return {
        effect: 'deny',
        riskLevel: 'high',
        reason: pat.reason,
        matchedRule: { id: pat.id, prefix: pat.prefix, effect: 'deny', reason: pat.reason, scope: 'builtin' },
        segments,
        suggestedPrefix,
        isReadOnlyCommand: false
      };
    }
  }

  const customRules = loadExecPolicyRules(workspaceDir, opts?.userHome);
  const claudePerms = loadClaudePermissionRules(workspaceDir, opts?.userHome);
  const allReadOnly = segments.length > 0 && segments.every((seg) => isSegmentBuiltinReadOnly(seg));

  let strictestEffect: ExecPolicyEffect = 'allow';
  let strictestRule: ExecPolicyRule | undefined;
  let strictestReason = '命令允许执行';
  let strictestRisk: 'low' | 'medium' | 'high' = 'low';

  for (const seg of segments) {
    // Evaluate custom rules first (project overrides user; longer prefix wins)
    const matchingCustom = customRules
      .filter((r) => prefixMatches(seg, r.prefix))
      .sort((a, b) => {
        if (a.effect === 'deny' && b.effect !== 'deny') return -1;
        if (b.effect === 'deny' && a.effect !== 'deny') return 1;
        if (a.scope !== b.scope) return a.scope === 'project' ? -1 : 1;
        return b.prefix.length - a.prefix.length;
      });

    let segEffect: ExecPolicyEffect = 'allow';
    let segRule: ExecPolicyRule | undefined;
    let segReason = '';
    let segRisk: 'low' | 'medium' | 'high' = 'low';

    if (matchingCustom.length > 0) {
      segRule = matchingCustom[0];
      segEffect = segRule.effect;
      segReason = segRule.reason || (segEffect === 'deny' ? `被规则禁止 (${segRule.prefix})` : segEffect === 'prompt' ? `命中需确认规则 (${segRule.prefix})` : `命中白名单前缀 (${segRule.prefix})`);
      segRisk = segEffect === 'deny' ? 'high' : segEffect === 'prompt' ? 'medium' : 'low';
    } else {
      const claudeHit = evaluateClaudePermission(claudePerms, 'Bash', seg);
      if (claudeHit.matched && claudeHit.effect) {
        segEffect = claudeHit.effect === 'ask' ? 'prompt' : claudeHit.effect;
        segReason = `命中 .claude/settings.json 权限规则 (${claudeHit.effect}: ${claudeHit.rule})`;
        segRisk = segEffect === 'deny' ? 'high' : segEffect === 'prompt' ? 'medium' : 'low';
        segRule = {
          id: `claude_${claudeHit.rule}`,
          prefix: claudeHit.rule || seg,
          effect: segEffect,
          reason: segReason,
          scope: 'project'
        };
      } else {
        // Check built-in prompt rules
        const matchingBuiltinPrompt = BUILTIN_PROMPT_RULES
          .filter((r) => prefixMatches(seg, r.prefix))
          .sort((a, b) => b.prefix.length - a.prefix.length);

        if (matchingBuiltinPrompt.length > 0) {
          segRule = matchingBuiltinPrompt[0];
          segEffect = approvalPolicy === 'never' ? 'allow' : 'prompt';
          segReason = segRule.reason || `高风险命令 (${segRule.prefix})`;
          segRisk = 'high';
        } else if (isSegmentBuiltinReadOnly(seg)) {
          segEffect = 'allow';
          segReason = '只读安全命令';
          segRisk = 'low';
        } else if (approvalPolicy === 'untrusted') {
          segEffect = 'prompt';
          segReason = 'untrusted 审批模式：非白名单写/变更命令需确认';
          segRisk = 'medium';
        } else {
          segEffect = 'allow';
          segReason = '工作区常规命令';
          segRisk = 'low';
        }
      }
    }

    if (effectSeverity(segEffect) > effectSeverity(strictestEffect)) {
      strictestEffect = segEffect;
      strictestRule = segRule;
      strictestReason = segReason;
      strictestRisk = segRisk;
    }
  }

  return {
    effect: strictestEffect,
    riskLevel: strictestRisk,
    reason: strictestReason,
    matchedRule: strictestRule,
    segments,
    suggestedPrefix,
    isReadOnlyCommand: allReadOnly
  };
}
