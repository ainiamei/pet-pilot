import { createHash } from 'node:crypto';
import { relative } from 'node:path';
import type { TerminalQuote } from '../../shared/sourceQuote';
import { commandResult, terminalRecord } from '../../shared/terminalQuote';
import type {
  AgentSession,
  ChatMessage,
  FileOutputCheck,
  ProjectCheck,
  ProjectReceipt,
  TaskCheckpoint,
  TerminalLogRecord
} from '../../shared/types';
import { captureFileVersion } from '../store/fileVersionGuard';
import { captureCheckInputs, projectPath, terminalDigest } from './projectEvidence';
import { npmInvocation } from './projectContext';
import { assertTaskPath } from './taskPath';
import { failedTests } from './testOutcome';
import type { VerifyCheckKind } from './tools/codexVerifyAndReview';

type Intent = 'repair' | 'rerun';
type Inputs = NonNullable<ProjectReceipt['inputs']>;
type Check = {
  quote: TerminalQuote;
  kind: VerifyCheckKind;
  command: string;
  stamp: string;
  inputs: Inputs;
  before: NonNullable<ProjectCheck['recheck']>;
};

const changed = '原检查的目录、入口文件或执行记录已变化。请核对项目后重新指定要执行的命令。';
const unsupported = '无法从这条记录确认可复验的项目检查。请直接说明要执行的命令和参数。';
const protectedTarget = '复验时只能修正原项目的源码，不能改动验收入口、测试或配置。';

/** Match a direct instruction in the current turn only. Explanations, examples and quoted text never opt in. */
export function quotedCheckIntent(input: string): Intent | undefined {
  if (input.length > 240 || /[\r\n]/u.test(input)) return;
  const text = input
    .trim()
    .normalize('NFKC')
    .replace(/[。.!]+$/u, '');
  const zh = text.replace(/ /g, '').replace(/^(?:请)?(?:帮我)?(?:先)?/u, '');
  const fix =
    /^(?:修复|修正|修好|解决)(?:一下)?(?:这(?:个|些|段|条|次)|该|上述|引用的)?(?:报错|错误|问题|失败的测试|失败用例|代码)?(?:之?后)?[,、]?(?:并且|然后|并|再)?/u.exec(
      zh
    );
  const verify = fix ? zh.slice(fix[0].length) : zh;
  if (
    /^(?:(?:用|按|使用)(?:原来?的?|相同的?)命令)?(?:重新验证|重新检查|复验|重跑|重新运行|重新执行|再跑|再验证)(?:一下|一次|一遍)?(?:原来?的?|上次的?|这(?:个|条|些|次)|该|引用的)?(?:测试|检查|命令|用例|构建|单测)?(?:一次|一遍)?$/u.test(
      verify
    ) ||
    (fix && /^(?:验证|测试)(?:一下)?$/u.test(verify))
  )
    return fix ? 'repair' : 'rerun';
  const en = text.replace(/^please\s+/iu, '');
  const repair =
    /^(?:fix|repair|resolve)(?: (?:this|these|it|the))?(?: (?:errors?|issues?|failures?|failing tests?))?,? (?:and |then |and then )/iu.exec(
      en
    );
  if (
    /^(?:rerun|re-run|retest|recheck|verify)(?: (?:it|this|that|these|the))?(?: (?:original|same|previous|quoted))?(?: (?:tests?|checks?|command|build))?(?: again)?$/iu.test(
      repair ? en.slice(repair[0].length) : en
    )
  )
    return repair ? 'repair' : 'rerun';
}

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
  original: ChatMessage,
  classify: (command: string) => VerifyCheckKind | undefined
) {
  const intent = quotedCheckIntent(original.content);
  const quotes = original.sourceQuotes;
  if (
    !intent ||
    !quotes?.length ||
    !quotes.every((q): q is TerminalQuote => 'kind' in q && q.kind === 'terminal')
  )
    return;
  if (session.tabHandoffOrigin) throw new Error('请先结束标签页接管，再复验项目检查。');
  const cwd = projectPath(session.currentCwd || session.workspaceDir);
  const selected = new Map<string, string>();
  const checks = quotes.map((quote): Check => {
    const { log, inputs, stamp } = resolveCheck(session, quote, cwd);
    const key = npmInvocation(log.command);
    if (selected.has(key) && selected.get(key) !== log.id)
      throw new Error('同一命令选中了多次执行记录，请只保留要复验的那一次。');
    selected.set(key, log.id);
    const kind = classify(log.command);
    if (!kind || (intent === 'repair' && log.exitCode === 0 && !failedTests(log.tests)))
      throw new Error(unsupported);
    return {
      quote,
      kind,
      command: log.command,
      inputs,
      stamp,
      before: { logId: log.id, exitCode: log.exitCode, outcome: commandResult(log).state, tests: log.tests }
    };
  });
  return new QuotedChecks(session, cwd, intent, checks);
}

const readTools = new Set(['read_file', 'find_files', 'grep_search', 'code_symbols', 'update_plan']);
const editTools = new Set(['edit_file', 'apply_patch']);

export function stopsRecheck(text: string) {
  return (
    /^(?:请|先|暂时|现在|这次)*(?:别|不要|取消|停止|无需|不再|不必|不用|禁止|跳过)(?:再)?(?:复验|重新验证|重跑|重新运行|跑|执行原命令|执行这条命令)(?:了)?[。！!]?$/u.test(
      text.trim()
    ) ||
    /^(?:please )?(?:stop|skip|cancel|do not|don't) (?:the )?(?:recheck|rerun|re-run)(?: it)?[.!]?$/iu.test(
      text.trim()
    )
  );
}

/** Bind execution to local records. No command, working directory or approval comes from model text. */
export class QuotedChecks {
  private readonly protectedFiles: Set<string>;
  constructor(
    readonly session: AgentSession,
    readonly cwd: string,
    readonly intent: Intent,
    readonly checks: Check[]
  ) {
    this.protectedFiles = new Set(checks.flatMap((item) => item.inputs.paths.map(projectPath)));
  }

  allows(name: string) {
    return (
      readTools.has(name) ||
      name === 'verify_project' ||
      name === 'run_shell' ||
      (this.intent === 'repair' && editTools.has(name))
    );
  }

  assertCurrent() {
    for (const item of this.checks) {
      if (resolveCheck(this.session, item.quote, this.cwd).stamp !== item.stamp) throw new Error(changed);
    }
  }

  private assertTarget(file: string) {
    const real = projectPath(file);
    assertTaskPath(this.cwd, real);
    const name = relative(this.cwd, real);
    if (
      this.intent !== 'repair' ||
      this.protectedFiles.has(real) ||
      /(?:^|[\\/._-])(?:tests?|__tests__|specs?|fixtures?|snapshots?|__snapshots__|config|node_modules|vendor|git)(?:[\\/._-]|$)/iu.test(
        name
      ) ||
      !/\.(?:[cm]?[jt]sx?|vue|svelte|css|html|py|rs|go|swift|cs|java|kt|rb|php|c|cpp|cc|h|hpp)$/iu.test(name)
    )
      throw new Error(protectedTarget);
  }

  /** Require a real change to an existing source file, even on filesystems with coarse timestamps. */
  prepare(edits: ReadonlyArray<{ path: string; content: string | null }>) {
    this.assertCurrent();
    const before = new Map<string, string>();
    for (const edit of edits) {
      if (edit.content === null) throw new Error(protectedTarget);
      this.assertTarget(edit.path);
      const file = captureFileVersion(edit.path);
      if (!file.digest) throw new Error(protectedTarget);
      before.set(edit.path, file.digest);
    }
    return (proof: FileOutputCheck) => {
      const sha256 = before.get(proof.path);
      if (proof.baseline && sha256) proof.baselineContent ??= { version: proof.baseline, sha256 };
    };
  }

  revision(checkpoint: TaskCheckpoint) {
    if (this.intent === 'rerun') return 'rerun';
    const files = checkpoint.fileOutputs;
    if (
      !files?.length ||
      checkpoint.removedFiles?.length ||
      checkpoint.recentActions.some((row) => row.patch)
    )
      return;
    const versions: string[] = [];
    for (const file of files) {
      this.assertTarget(file.path);
      if (
        !file.content ||
        !file.baselineContent ||
        file.content.sha256 === file.baselineContent.sha256 ||
        captureFileVersion(file.path).digest !== file.content.sha256
      )
        return;
      versions.push(JSON.stringify([file.path, file.content.sha256]));
    }
    return hash(versions.sort());
  }
}
