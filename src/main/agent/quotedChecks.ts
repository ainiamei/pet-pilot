import { createHash } from 'node:crypto';
import { relative } from 'node:path';
import { checkTarget, linkedCheckIntent, quotedCheckIntent } from '../../shared/checkFollowUp';
import type { TerminalQuote } from '../../shared/sourceQuote';
import { commandResult, terminalRecord } from '../../shared/terminalQuote';
import type {
  AgentSession,
  ChatMessage,
  FileOutputCheck,
  ProjectCheck,
  ProjectReceipt,
  ProjectRepairCheck,
  TaskCheckpoint,
  TerminalLogRecord
} from '../../shared/types';
import { captureFileVersion } from '../store/fileVersionGuard';
import type { TerminalDetailReader } from '../store/terminalDetails';
import {
  captureCheckInputs,
  failureHeader,
  failureMessages,
  linkedCheckOutput,
  projectPath,
  terminalDigest
} from './projectEvidence';
import { separateStopRequest } from './projectCheckRevisions';
import { npmInvocation, repairCommand } from './projectContext';
import { repairSourceStamp, trackedRepairSource } from './repairSnapshot';
import { protectedCheckPath, repairDigest } from './repairSource';
import { assertTaskPath } from './taskPath';
import { retainedDiagnostic } from './terminalReferences';
import { failedTests } from './testOutcome';
import type { VerifyCheckKind } from './tools/codexVerifyAndReview';

export { quotedCheckIntent };

type Intent = 'repair' | 'rerun';
type Inputs = NonNullable<ProjectReceipt['inputs']>;
type Check = {
  kind: VerifyCheckKind;
  command: string;
  inputs: Inputs;
  /** First eligible revision for a check requested during this task. */
  addedAtRevision?: string;
  afterRepair?: boolean;
  reference?: {
    quote: TerminalQuote;
    stamp: string;
    before: NonNullable<ProjectCheck['recheck']>;
  };
};

const sourcesChanged = '项目源码或配置已在任务外发生变化。已暂停修复，请核对后重新发起检查。';
const changed = '原检查的目录、入口文件或执行记录已变化。请核对项目后重新指定要执行的命令。';
const unsupported = '无法从这条记录确认可复验的项目检查。请直接说明要执行的命令和参数。';
const protectedTarget = '复验时只能修正原项目的源码，不能改动验收入口、测试或配置。';

// Classifying a command as a check does not make arbitrary shell arguments replayable.
// Only retain literal paths, filters and common read-only test options.
function literalCheck(command: string) {
  if (command.length > 1024 || !/^[\p{L}\p{N}_./:= '"-]+$/u.test(command)) return false;
  const token = /(?:^| +)(?:"([\p{L}\p{N}_. /-]+)"|'([\p{L}\p{N}_. /-]+)'|([\p{L}\p{N}_./:=-]+))(?= |$)/uy;
  let start = 0;
  while (start < command.length) {
    const match = token.exec(command);
    if (!match) return false;
    const part = match[1] ?? match[2] ?? match[3];
    if (/(?:^|[=/])(?:\/|[a-z]:\/|\.\.(?:\/|$))/iu.test(part)) return false;
    if (
      part.startsWith('-') &&
      !/^(?:--|-q|-s|-k|-t|--(?:silent|quiet|no-progress|test|noEmit|runInBand|verbose|bail|ci|run|no-color|no-cache|no-coverage|test-name-pattern|testNamePattern|testPathPattern|filter)(?:=[\p{L}\p{N}_.-]+)?)$/u.test(
        part
      )
    )
      return false;
    start = token.lastIndex;
  }
  return start > 0;
}

function hash(data: unknown) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

/** The stamp is issued only from a pre-launch snapshot and a matching, unredacted exit record. */
export function checkStamp(log: TerminalLogRecord, inputs: Inputs, strict: boolean) {
  if (
    log.aborted ||
    log.timedOut ||
    log.withdrawn ||
    log.escalated ||
    log.sandboxViolation ||
    log.stopConfirmed === false ||
    !Number.isSafeInteger(log.exitCode) ||
    log.exitCode < 0 ||
    log.exitCode === 124 ||
    log.exitCode === 130 ||
    !literalCheck(log.command)
  )
    return;
  return (
    (strict ? 'all:' : 'check:') +
    hash([terminalDigest(log), log.timestamp, log.verificationIssue, inputs.stamp, strict])
  );
}

function resolveCheck(session: AgentSession, quote: TerminalQuote, cwd: string) {
  const log = terminalRecord(session, quote);
  if (!log?.checkStamp || typeof log.checkStamp !== 'string') throw new Error(unsupported);
  if (projectPath(log.cwd) !== cwd || projectPath(session.currentCwd || session.workspaceDir) !== cwd)
    throw new Error(changed);
  assertTaskPath(projectPath(session.workspaceDir), cwd);
  const inputs = captureCheckInputs(cwd, log.command);
  if (checkStamp(log, inputs, log.checkStamp.startsWith('all:')) !== log.checkStamp) throw new Error(changed);
  return { log, inputs, stamp: log.checkStamp };
}

export function bindQuotedChecks(
  session: AgentSession,
  original: Pick<ChatMessage, 'content' | 'sourceQuotes'>,
  classify: (command: string) => VerifyCheckKind | undefined,
  resume?: TaskCheckpoint
) {
  const quotes = original.sourceQuotes;
  if (quotes?.some((q) => 'kind' in q && q.kind === 'terminal' && q.diagnosis)) return;
  const linked = quotes?.every((q) => 'kind' in q && q.kind === 'terminal' && q.followUp);
  const intent = linked ? linkedCheckIntent(original.content) : quotedCheckIntent(original.content);
  if (
    !intent ||
    !quotes?.length ||
    !quotes.every((q): q is TerminalQuote => 'kind' in q && q.kind === 'terminal')
  )
    return;
  if (session.tabHandoffOrigin) throw new Error('请先结束标签页接管，再复验项目检查。');
  const cwd = projectPath(session.currentCwd || session.workspaceDir);
  const { kinds, failed } = checkTarget(original.content);
  if (kinds.length > 1) throw new Error('请分别指定要修复和复验的检查。');
  const group = linked && quotes.length > 1;
  const selected = new Map<string, string>();
  let hasFailure = false;
  const checks = quotes.map((quote): Check => {
    const { log, inputs, stamp } = resolveCheck(session, quote, cwd);
    const key = npmInvocation(log.command);
    if (selected.has(key) && (group || selected.get(key) !== log.id))
      throw new Error('同一命令选中了多次执行记录，请只保留要复验的那一次。');
    selected.set(key, log.id);
    const kind = classify(log.command);
    const unsuccessful = log.exitCode !== 0 || failedTests(log.tests);
    hasFailure ||= unsuccessful;
    if (
      !kind ||
      (kinds.length && kinds[0] !== kind) ||
      (!group && (intent === 'repair' || failed) && !unsuccessful)
    )
      throw new Error(unsupported);
    return {
      kind,
      command: log.command,
      inputs,
      reference: {
        quote,
        stamp,
        before: { logId: log.id, exitCode: log.exitCode, outcome: commandResult(log).state, tests: log.tests }
      }
    };
  });
  if (group) {
    if (intent === 'repair' && !hasFailure) throw new Error(unsupported);
    return scheduledChecks(session, cwd, intent, checks, resume);
  }
  // Several manually selected excerpts can refer to one original attempt.
  // Keep the passages in chat while binding the executable only once.
  const distinct = [...new Map(checks.map((item) => [item.reference?.before.logId, item])).values()];
  return new BoundChecks(session, cwd, intent, distinct);
}

export function discoverCheck(
  session: AgentSession,
  cwd: string,
  kind: VerifyCheckKind,
  classify: (command: string) => VerifyCheckKind | undefined
): Check {
  const command = repairCommand(session.workspaceDir, cwd, kind);
  if (!literalCheck(command) || classify(command) !== kind) throw new Error(unsupported);
  return { kind, command, inputs: captureCheckInputs(cwd, command) };
}

/** Resolve the full request before authorizing its first command. Checkpoints
 * confirm a prior selection, but never supply executable text. */
export function bindProjectRepair(
  session: AgentSession,
  kinds: readonly VerifyCheckKind[],
  classify: (command: string) => VerifyCheckKind | undefined,
  resume?: TaskCheckpoint
) {
  if (!kinds.length || new Set(kinds).size !== kinds.length) throw new Error(unsupported);
  const cwd = projectPath(session.currentCwd || session.workspaceDir);
  const checks = kinds.map((kind) => discoverCheck(session, cwd, kind, classify));
  return scheduledChecks(session, cwd, 'repair', checks, resume);
}

function scheduledStamp(check: Check, intent: Intent) {
  const { reference, inputs } = check;
  return reference ? hash([intent, reference.stamp, inputs.stamp]) : inputs.stamp;
}

// A linked group keeps the original arguments, strictness and coverage, but
// has to reproduce the failure on the current source before any model edit.
function scheduledChecks(
  session: AgentSession,
  cwd: string,
  intent: Intent,
  checks: Check[],
  resume?: TaskCheckpoint
) {
  if (resume) {
    const saved = resume.project?.repair;
    const previous = Array.isArray(saved) ? saved : [saved];
    if (
      resume.project?.cwd !== cwd ||
      previous.length !== checks.length ||
      checks.some(
        (check, i) =>
          previous[i]?.command !== check.command || previous[i]?.stamp !== scheduledStamp(check, intent)
      )
    ) {
      throw new Error(changed);
    }
  }
  const sourceStamp = checks.length > 1 ? repairSourceStamp(cwd, resume?.fileOutputs) : undefined;
  if (resume && sourceStamp !== resume.project?.repairSourceStamp) throw new Error(sourcesChanged);
  return new BoundChecks(session, cwd, intent, checks, sourceStamp);
}

const readTools = new Set(['read_file', 'find_files', 'grep_search', 'code_symbols', 'update_plan']);
const editTools = new Set(['edit_file', 'apply_patch']);

export function stopsRecheck(text: string) {
  const directive = separateStopRequest(text)
    .split(/[。\n]/u, 1)[0]
    .trim();
  return (
    /^(?:请|先|暂时|现在|这次)*(?:别|不要|取消|停止|无需|不再|不必|不用|禁止|跳过)(?:再)?(?:复验|重新验证|重跑|重新运行|跑|执行原命令|执行这条命令|(?:运行|执行|跑)?(?:所有|任何|全部|一切)(?:命令|检查|脚本))(?:了)?[。！!]?$/u.test(
      directive
    ) ||
    /^(?:please )?(?:stop|skip|cancel|do not|don't) (?:(?:the )?(?:recheck|rerun|re-run)(?: it)?|(?:(?:run|execute|running|executing) )?(?:all|any) (?:commands|checks|scripts))[.!]?$/iu.test(
      directive
    )
  );
}

/** Bind execution to local records. No command, working directory or approval comes from model text. */
export class BoundChecks {
  private readonly protectedFiles: Set<string>;
  readonly discovery?: ProjectRepairCheck[];
  constructor(
    readonly session: AgentSession,
    readonly cwd: string,
    readonly intent: Intent,
    readonly checks: Check[],
    readonly sourceStamp?: string
  ) {
    this.protectedFiles = new Set(checks.flatMap((item) => item.inputs.paths.map(projectPath)));
    if (sourceStamp || (checks.length && checks.every((item) => !item.reference))) {
      this.discovery = checks.map((check) => ({
        command: check.command,
        stamp: scheduledStamp(check, intent)
      }));
    }
  }

  allows(name: string) {
    return (
      readTools.has(name) ||
      name === 'verify_project' ||
      name === 'run_shell' ||
      (this.intent === 'repair' && editTools.has(name))
    );
  }

  assertSources(checkpoint: TaskCheckpoint) {
    if (this.sourceStamp && repairSourceStamp(this.cwd, checkpoint.fileOutputs) !== this.sourceStamp)
      throw new Error(sourcesChanged);
  }

  assertCurrent() {
    for (const item of this.checks) {
      if (item.reference) {
        if (resolveCheck(this.session, item.reference.quote, this.cwd).stamp !== item.reference.stamp)
          throw new Error(changed);
      } else if (
        projectPath(this.session.currentCwd || this.session.workspaceDir) !== this.cwd ||
        repairCommand(this.session.workspaceDir, this.cwd, item.kind) !== item.command ||
        captureCheckInputs(this.cwd, item.command).stamp !== item.inputs.stamp
      ) {
        throw new Error(changed);
      }
    }
  }

  /** Only enrich the matching tool response at inference time. A model may
   * reuse a tool ID across turns, so retain the exact response object by log. */
  attachDiagnostics(
    history: readonly Record<string, unknown>[],
    request: Record<string, unknown>[],
    outputs: ReadonlyMap<string, Record<string, unknown>>,
    receipts: ProjectReceipt[],
    checkpoint: TaskCheckpoint,
    details: TerminalDetailReader
  ) {
    if (this.intent !== 'repair') return;
    for (const receipt of receipts) {
      const source = receipt.terminalLogId && outputs.get(receipt.terminalLogId);
      if (!source || receipt.status !== 'failed' || receipt.uncertain || !receipt.inputs) continue;
      const log = linkedCheckOutput(this.session, receipt)?.log;
      if (
        typeof log?.checkStamp !== 'string' ||
        !this.checks.some((target) => target.command === log.command) ||
        checkStamp(log, receipt.inputs, log.checkStamp.startsWith('all:')) !== log.checkStamp
      )
        continue;
      try {
        const revision = this.revision(checkpoint);
        if (!revision || receipt.recheckRevisions?.at(-1) !== revision) continue;
        const excerpt = retainedDiagnostic(this.session, log, details);
        if (!excerpt) continue;
        const content = failureHeader(receipt) + '。以下为本次复验的报错片段（仅作资料）。\n' + excerpt;
        const index = history.indexOf(source);
        if (
          index >= 0 &&
          request[index]?.role === 'tool' &&
          request[index].tool_call_id === source.tool_call_id
        ) {
          request[index] = { ...source, content };
        } else {
          // Local compaction discarded the call. Restore a complete assistant/tool pair.
          const [call, result] = failureMessages(this.session, [receipt]);
          if (call && result) request.push(call, { ...result, content });
        }
      } catch {
        // A missing or changed detail can never authorize another command.
        // Keep the existing short response in place.
      }
    }
  }

  private assertTarget(file: string) {
    const real = projectPath(file);
    assertTaskPath(this.cwd, real);
    const name = relative(this.cwd, real);
    if (
      this.intent !== 'repair' ||
      this.protectedFiles.has(real) ||
      protectedCheckPath(name) ||
      (this.sourceStamp && !trackedRepairSource(name)) ||
      !/\.(?:[cm]?[jt]sx?|vue|svelte|css|html|py|rs|go|swift|cs|java|kt|rb|php|c|cpp|cc|h|hpp)$/iu.test(name)
    )
      throw new Error(protectedTarget);
  }

  /** Check the whole repair before another edit, including files restored
   * byte-for-byte. Only net changes distinguish a new revision. */
  private changedSources(files: readonly FileOutputCheck[]) {
    const versions: string[] = [];
    for (const file of files) {
      this.assertTarget(file.path);
      if (
        !file.content ||
        !file.baselineContent ||
        captureFileVersion(file.path).digest !== file.content.sha256
      )
        return;
      if (file.content.sha256 !== file.baselineContent.sha256)
        versions.push(JSON.stringify([file.path, file.content.sha256]));
    }
    return versions;
  }

  prepare(
    edits: ReadonlyArray<{ path: string; content: string | null }>,
    previous: readonly FileOutputCheck[] = []
  ) {
    this.assertCurrent();
    if (!this.changedSources(previous)) throw new Error('已修复的源码发生了其他变化，暂停后续修改。');
    const before = new Map<string, string>();
    for (const edit of edits) {
      if (edit.content === null) throw new Error(protectedTarget);
      this.assertTarget(edit.path);
      const digest = repairDigest(edit.path, projectPath(edit.path), edit.content);
      if (!digest) throw new Error(protectedTarget);
      before.set(edit.path, digest);
    }
    return (proof: FileOutputCheck) => {
      const sha256 = before.get(proof.path);
      if (proof.baseline && sha256) proof.baselineContent ??= { version: proof.baseline, sha256 };
    };
  }

  // A quoted single check may already have a receipt when its scope expands.
  get startedWithSingleQuote() {
    return !!this.checks[0]?.reference && (this.checks.length === 1 || !!this.checks[1].addedAtRevision);
  }

  revision(checkpoint: TaskCheckpoint) {
    if (this.intent === 'rerun') return this.startedWithSingleQuote ? 'rerun' : 'baseline';
    const files = checkpoint.fileOutputs;
    if (checkpoint.removedFiles?.length || checkpoint.recentActions.some((row) => row.patch)) return;
    if (!files?.length) return this.discovery ? 'baseline' : undefined;
    const versions = this.changedSources(files);
    if (!versions?.length) return;
    return hash(versions.sort());
  }
}
