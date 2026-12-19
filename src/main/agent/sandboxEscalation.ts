import type { ShellRunResult } from '../drivers/statefulShell';
import { saveExecPolicyRule } from './execPolicy';

export type SandboxDenialCategory = 'network' | 'filesystem' | 'permission';

export interface SandboxDenialCheck {
  isSandboxDenial: boolean;
  category?: SandboxDenialCategory;
  evidence?: string;
}

export interface SandboxEscalationRequest {
  command: string;
  cwd: string;
  category: SandboxDenialCategory;
  evidence: string;
  sandboxMode: string;
}

export type SandboxEscalationDecision = 'allow_once' | 'allow_persist' | 'deny';

export type SandboxRunCommandResult = ShellRunResult;

const NETWORK_DENIAL_PATTERNS: RegExp[] = [
  /could not resolve host/i,
  /temporary failure in name resolution/i,
  /network is unreachable/i,
  /failed to connect to/i,
  /EAI_AGAIN|ENOTFOUND|ECONNREFUSED|ENETUNREACH/,
  /nodename nor servname provided/i
];

const FILESYSTEM_DENIAL_PATTERNS: RegExp[] = [
  /read-only file system/i,
  /\bEROFS\b/,
  /sandbox-exec:.*deny/i,
  /cannot create.*operation not permitted/i
];

const PERMISSION_DENIAL_PATTERNS: RegExp[] = [
  /operation not permitted/i,
  /\bEPERM\b/,
  /permission denied/i,
  /\bEACCES\b/
];

/**
 * Classifies whether a failed sandboxed command was blocked by OS sandbox isolation
 * (Seatbelt / Landlock / network deny) rather than a normal application/test error.
 */
export function detectSandboxDenial(
  exitCode: number,
  output: string,
  explicitViolation?: boolean
): SandboxDenialCheck {
  if (exitCode === 0 && !explicitViolation) {
    return { isSandboxDenial: false };
  }
  const text = String(output || '');
  for (const re of NETWORK_DENIAL_PATTERNS) {
    const m = re.exec(text);
    if (m) return { isSandboxDenial: true, category: 'network', evidence: m[0] };
  }
  for (const re of FILESYSTEM_DENIAL_PATTERNS) {
    const m = re.exec(text);
    if (m) return { isSandboxDenial: true, category: 'filesystem', evidence: m[0] };
  }
  for (const re of PERMISSION_DENIAL_PATTERNS) {
    const m = re.exec(text);
    if (m) return { isSandboxDenial: true, category: 'permission', evidence: m[0] };
  }
  if (explicitViolation) {
    return { isSandboxDenial: true, category: 'permission', evidence: 'OS kernel sandbox violation' };
  }
  return { isSandboxDenial: false };
}

function deriveExecPolicyPrefix(command: string): string {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return command.trim();
  if (tokens.length === 1) return tokens[0];
  return `${tokens[0]} ${tokens[1]}`;
}

/**
 * Executes a shell command inside the configured OS sandbox first; when a sandbox denial
 * is detected and an escalation callback is provided, pauses for user confirmation
 * (`allow_once` | `allow_persist` | `deny`) and seamlessly retries outside the sandbox.
 */
export async function runCommandWithSandboxEscalation(opts: {
  command: string;
  cwd: string;
  workspaceDir: string;
  sandboxMode: string;
  allowNetwork: boolean;
  signal?: AbortSignal;
  runSandboxed: () => Promise<SandboxRunCommandResult>;
  runEscalated: () => Promise<SandboxRunCommandResult>;
  requestEscalation?: (req: SandboxEscalationRequest) => Promise<SandboxEscalationDecision>;
  persistPolicyScope?: 'project' | 'user';
}): Promise<
  SandboxRunCommandResult & {
    escalated?: boolean;
    escalationDecision?: SandboxEscalationDecision;
    persistedPrefix?: string;
    denialCategory?: SandboxDenialCategory;
  }
> {
  opts.signal?.throwIfAborted();
  const initial = await opts.runSandboxed();
  // Partial logs can contain denial messages from an earlier step. A cancelled
  // or timed-out command may already have changed the workspace.
  if (initial.aborted || initial.timedOut || initial.exitCode === 130 || initial.exitCode === 124) {
    return initial;
  }
  opts.signal?.throwIfAborted();
  if (!initial.sandboxed && !initial.sandboxViolation) {
    return initial;
  }

  const check = detectSandboxDenial(initial.exitCode, initial.output, initial.sandboxViolation);
  if (!check.isSandboxDenial || !opts.requestEscalation) {
    return initial;
  }

  const decision = await opts.requestEscalation({
    command: opts.command,
    cwd: opts.cwd,
    category: check.category || 'permission',
    evidence: check.evidence || 'sandbox denied',
    sandboxMode: initial.sandboxMode || opts.sandboxMode
  });

  opts.signal?.throwIfAborted();
  if (decision === 'deny') {
    return {
      ...initial,
      escalated: false,
      escalationDecision: 'deny',
      denialCategory: check.category
    };
  }

  let persistedPrefix: string | undefined;
  if (decision === 'allow_persist') {
    persistedPrefix = deriveExecPolicyPrefix(opts.command);
    saveExecPolicyRule(
      opts.workspaceDir,
      {
        prefix: persistedPrefix,
        effect: 'allow',
        reason: `Sandbox escalation approved (${check.category || 'permission'})`
      },
      { scope: opts.persistPolicyScope || 'project' }
    );
  }

  const retried = await opts.runEscalated();
  return {
    ...retried,
    escalated: true,
    escalationDecision: decision,
    persistedPrefix,
    denialCategory: check.category
  };
}
