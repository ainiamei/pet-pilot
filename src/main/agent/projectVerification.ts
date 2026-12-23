import { isTerminalDetail, validDetailText } from '../../shared/terminalDetail';
import type { TerminalDetailReader } from '../store/terminalDetails';
import { commandResult } from '../../shared/terminalQuote';
import { testIssue } from '../../shared/testEvidence';
import { failedTests, maskedTestFailure, requiresEveryTest, restoreTestReport } from './testOutcome';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type {
  AgentSession,
  ProjectCheck,
  ProjectReceipt,
  TaskCheckpoint,
  TerminalLogRecord
} from '../../shared/types';
import {
  captureCheckInputs,
  linkedCheckOutput,
  projectPath,
  sameCheckInputs,
  terminalDigest
} from './projectEvidence';
import { steeringLimit } from './steeringLimits';
import { requestedAdditions } from './repairAdditions';
import { checkStamp, stopsRecheck, type BoundChecks } from './quotedChecks';
import { sanitizeCommandText } from './commandOutput';
import { npmInvocation } from './projectContext';
import { checkAmendments, checkCommands, type CheckTarget } from './projectCheckRevisions';
import type { VerifyCheckKind } from './tools/codexVerifyAndReview';

type Kind = ProjectReceipt['kind'];
type CheckState = NonNullable<TaskCheckpoint['project']>;
const MAX_RECHECKS = 3;
const labels: Record<Kind, string> = {
  typecheck: '类型检查',
  build: '项目构建',
  test: '自动化测试',
  lint: '静态检查',
  custom: '自定义验收'
};

export interface CheckEvent {
  withdrawnBy?: string;
  tests?: ProjectCheck['tests'];
  kind?: Kind;
  command: string;
  cwd: string;
  status: 'pending' | 'failed' | 'passed' | 'missing';
  exitCode?: number;
  durationMs?: number;
  detail?: string;
  uncertain?: boolean;
  log?: TerminalLogRecord;
  edited?: ProjectReceipt['edited'];
}

// Never accept a textual mention of a test command or the exit code of a trailing command.
export function commandKind(command: string): VerifyCheckKind | undefined {
  const text = command.trim();
  if (/[;&|<>\r\n$\x60]/.test(text)) return;
  if (
    /\s['"]?(?:-[hVvC]|--(?:help|version|collect-only|dry-run|if-present|listTests|list|listFilesOnly|showConfig|prefix|workspace|dir|cwd|passWithNoTests|no-tests))['"]?(?:=|\s|$)/i.test(
      text
    )
  )
    return;
  if (/\s(?:-C\S+|-w(?:\s|=)|--workspace(?:s)?\b|['"]?(?:\/|[a-z]:[\\/]|\.\.[\\/]))/i.test(text)) return;
  return invocationKind(npmInvocation(text));
}

// An invocation can run a withdrawn check even if redirection or flags would
// prevent it from being accepted as evidence.
function invocationKind(text: string): VerifyCheckKind | undefined {
  const script =
    /^(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run(?:-script)?\s+)?(test|build|typecheck|lint)(?::[\w.-]+)?(?:\s|$)/.exec(
      text
    );
  if (script) {
    switch (script[1]) {
      case 'test':
        return 'test';
      case 'build':
        return 'build';
      case 'lint':
        return 'lint';
      case 'typecheck':
        return 'typecheck';
    }
  }
  if (
    /^(?:node --test|(?:python3? -m )?(?:pytest|unittest)|(?:npx )?(?:jest|vitest(?: run)?)|(?:go|cargo|swift|dotnet) test)(?:\s|$)/.test(
      text
    )
  )
    return 'test';
  if (/^(?:(?:npx )?tsc --noEmit|cargo check)(?:\s|$)/.test(text)) return 'typecheck';
  if (/^(?:go|cargo|swift|dotnet) build(?:\s|$)/.test(text)) return 'build';
  if (/^(?:npx )?(?:eslint|biome lint)(?:\s|$)/.test(text)) return 'lint';
}

function keyFor(cwd: string, command: string): string {
  // Normalize the npm invocation only. Quoted spaces and test filters must
  // remain part of the identity of the original user-requested check.
  const normalized = npmInvocation(command);
  return createHash('sha256')
    .update(JSON.stringify([resolve(cwd), normalized]))
    .digest('hex');
}

// Only a standalone run-and-report request can be proven by a script exit.
// Never infer the target from the model's command, stdout or a loose filename.
function requestedScript(prompt: string) {
  if (prompt.length > 2048 || /[\r\n]/.test(prompt)) return;
  const request = prompt.trim().replace(/[。.!！]$/, '');
  const prefix =
    /^(?:请\s*)?(?:帮我\s*)?(?:在(工作区)(?:里|内|中)?\s*)?(?:运行|执行|跑)(?:一次|一下)?\s*(?:(工作区)的\s*)?|^(?:please\s+)?(?:run|execute)\s+/i.exec(
      request
    );
  if (!prefix) return;
  let command = request
    .slice(prefix[0].length)
    .replace(
      /\s*(?:[，,]\s*)?(?:(?:再|并|然后)?(?:汇报|报告|告诉我|返回|展示)(?:执行|运行)?(?:结果|输出|退出码)|\band report (?:the )?(?:result|output|exit code))$/i,
      ''
    )
    .trim();
  if (command.startsWith('\x60') && command.endsWith('\x60')) command = command.slice(1, -1).trim();
  if (commandKind(command) || /(?:^|\s)(?:-h|--help|--version|--dry-run)(?:\s|$)/i.test(command)) return;
  // Single workspace-relative script and literal options only. Keep case and
  // argument boundaries intact and leave shell expressions to normal review.
  const [runner, target, ...args] = command.split(/\s+/);
  if (!target || !/^(?:node|python3?|bash|sh|zsh|ruby|bun)$/.test(runner)) return;
  if (!/^(?:\.\/)?(?:[\w-]+\/)*[\w][\w.-]*\.(?:[cm]?js|ts|py|sh|zsh|rb)$/.test(target)) return;
  if (args.some((arg) => !/^(?:--?[\w-]+(?:=[\w./-]+)?|\d+|[\w/-]+\.[\w.-]+)$/.test(arg))) return;
  return { command, workspace: Boolean(prefix[1] || prefix[2]) };
}

interface Requirement {
  kind: Kind;
  key?: string;
}

// Interpret only directives addressed to the current script. A mention, example or
// a formatting request cannot select a new executable. Reuse the original literal
// command parser for replacements, including its restrictions on shell syntax.
function scriptAmendment(instruction: string, current: string, checkCancellationOnly = false) {
  const [runner, file] = current.split(/\s+/);
  const target = runner + ' ' + file;
  const refersToCurrent = (text: string) => {
    const value = text.trim().replace(/^\x60([^\x60]+)\x60$/u, '$1');
    return (
      value === current ||
      value === target ||
      value === file ||
      /^(?:(?:原来?的?|旧的?|之前的?|当前的?|这个|这条|该|上一个|任何|所有|一切)?(?:脚本|命令)|anything|(?:the )?(?:original |previous |current |any )?(?:scripts?|commands?))$/iu.test(
        value
      )
    );
  };
  let cancelled = false;
  let replacement: ReturnType<typeof requestedScript>;
  let invalid = false;
  const directives = instruction
    .replace(/\x60{3}[\s\S]*?(?:\x60{3}|$)|[“"「『‘][^\n”"」』’]+[”"」』’]/gu, '…')
    .replace(/(?:例如|比如|举例|假如|如果|示例|\b(?:if|example)\b(?![./_-]))[^。！？\n]*/giu, '…');
  for (const raw of directives.split(/[，,。\n]/u)) {
    const part = raw
      .trim()
      .replace(/^(?:请|先|现在|这次|暂时|please\s+)+/iu, '')
      .replace(/[.！!]$/u, '');
    if (!part || /[?？]|解释|\bexplain\b/iu.test(part)) continue;
    const stop =
      /^(?:(?:取消|停止|暂停|终止|别|不要|不用|不再|无需|禁止)(?:再)?(?:执行|运行|启动|跑)?|(?:cancel|stop|do not|don't|never)\b(?:\s+(?:run|execute|running))?)\s*(.*?)(?:了)?$/iu.exec(
        part
      );
    if (stop) {
      if (!stop[1] || refersToCurrent(stop[1])) {
        cancelled = true;
        replacement = undefined;
      }
      continue;
    }
    const change =
      /^(?:把|将)?(.*?)(?:改为|改成|改回|换成|换为|改用|改跑)\s*(.+)$/u.exec(part) ??
      /^(?:replace|change|switch)\s+(?:(.*?)\s+)?(?:with|to)\s+(.+)$/iu.exec(part);
    let command = part.replace(/\s+instead$/iu, '');
    if (change) {
      const source = change[1]?.trim();
      if (source && source !== '参数' && !refersToCurrent(source)) continue;
      command = source === '参数' ? target + ' ' + change[2] : change[2];
    }
    const parsed = requestedScript(command) ?? (change && requestedScript('run ' + command));
    if (parsed) {
      if (replacement && replacement.command !== parsed.command) invalid = true;
      replacement = parsed;
    } else if (
      change &&
      /^(?:执行|运行|跑|run\b|execute\b|\x60?(?:node|python3?|bash|sh|zsh|ruby|bun)\b)/iu.test(command)
    ) {
      invalid = true;
    }
  }
  if (checkCancellationOnly) return cancelled ? 'cancelled' : undefined;
  if (invalid || (cancelled && replacement?.command === current)) return 'ambiguous';
  if (replacement) return replacement;
  if (cancelled) return 'cancelled';
}

function requestedChecks(prompt: string, cwd: string): Requirement[] {
  const checks: Requirement[] = [];
  for (const clause of prompt.split(/[，,。！？；;!?\n]/)) {
    if (
      /不要|无需|不必|不用|禁止|别(?:再)?(?:跑|运行|执行)|不(?:执行|运行|跑)|如何|怎么(?:才能)?(?:跑|运行|执行)|解释|\b(?:don't|do not|without|skip|explain|how (?:do|to|can)|what does)\b/i.test(
        clause
      )
    )
      continue;
    const add = (kind: VerifyCheckKind, command?: string) => {
      const key = command ? keyFor(cwd, command) : undefined;
      if (!checks.some((item) => item.kind === kind && (!key || item.key === key)))
        checks.push({ kind, key });
    };
    const text = clause.trim();
    if (
      /为什么|什么意思|是什么|有何区别|哪个|有必要|要不要|是否|怎么|能否解释|如何|\b(?:why|what|does|should|how|meaning|example|difference)\b/i.test(
        text
      )
    )
      continue;
    const commands =
      /\b(?:npm(?:\.cmd)?[ \t]+(?:(?:--silent|--quiet|-s|-q|--no-progress)[ \t]+)*(?:tst|t)(?=\s|$|[，。！？.,;])|(?:npm|yarn|pnpm|bun)(?:\.cmd)?[ \t]+(?:(?:--silent|--quiet|-s|-q|--no-progress)[ \t]+)*(?:run(?:-script)?[ \t]+)?(?:test|typecheck|build|lint))(?::[\w.-]+)?\b|\b(?:node --test|npx tsc --noEmit|pytest|cargo test|go test \.\/\.\.\.)/g;
    for (const match of text.matchAll(commands)) {
      const kind = commandKind(match[0]);
      if (!kind) continue;
      const before = text.slice(0, match.index);
      if (
        !/^(?:[\s`"'“「]*)$/.test(before) &&
        !/(?:执行|运行|通过|跑|复验|验证|\b(?:run|execute|pass|rerun)\b)/i.test(before)
      )
        continue;
      const rest = text.slice(match.index);
      const quote = before.at(-1);
      const closing = quote === '“' ? '”' : quote === '「' ? '」' : quote;
      const quoted =
        closing && ['`', '"', "'", '”', '」'].includes(closing) ? rest.split(closing, 1)[0] : undefined;
      const args =
        rest
          .slice(match[0].length)
          .match(/^(?:\s+(?:-{1,2}[\w.=-]*|(?:\.{0,2}\/)?[\w./-]+\.[a-z0-9]+|["'][^"']+["']))*/i)?.[0] ?? '';
      const exact = quoted ?? match[0] + args;
      if (commandKind(exact) === kind) add(kind, exact);
    }
    if (
      /(?:运行|执行|跑(?:一遍|一下|通)?|通过|重跑|复跑|跑完|跑下|跑全)\s*(?:所有|项目|全部|现有|相关|自动化|单元|集成|回归|代码|的|全量|一遍|一下|以下|该|次|再|完|下|一轮|\s)*(?:测试|单测)|\b(?:run|pass|rerun|execute) (?:all |the |unit |project |integration |regression )*(?:tests?|test suite)\b/i.test(
        text
      )
    )
      add('test');
    if (
      /(?:类型检查|类型校验|\btype-?check(?:ing)?\b)/i.test(text) &&
      /运行|执行|通过|跑|检查|校验|\b(?:run|pass|execute|type-?check)\b/i.test(text)
    )
      add('typecheck');
    if (
      /(?:运行|执行|通过|跑|完成)(?:项目)?构建|构建(?:当前)?项目|\b(?:run (?:the )?build|build the project)\b/i.test(
        text
      )
    )
      add('build');
    if (/(?:运行|执行|跑|通过|\b(?:run|pass|execute)\s+)\s*(?:eslint|lint|静态检查)/i.test(text)) add('lint');
  }
  return checks;
}

export interface CommandWatch {
  kind: Kind;
  signal: AbortSignal;
  withdrawnBy?: string;
  close: () => void;
}

interface RunningCheck {
  command: string;
  watch: CommandWatch;
  controller: AbortController;
}

// Only a rejected run can use the complete local record to recover a clipped
// transcript. Never infer a passing result or statistics from a partial log.
function restoreReport(
  receipt: ProjectReceipt,
  log: TerminalLogRecord,
  session: AgentSession,
  details?: TerminalDetailReader
) {
  if (restoreTestReport(receipt, log)) return true;
  if (
    !details ||
    receipt.kind !== 'test' ||
    receipt.status !== 'failed' ||
    log.exitCode <= 0 ||
    log.tests !== undefined ||
    !log.output.includes('…（已省略中间输出）…') ||
    !log.messageId ||
    !receipt.inputs ||
    typeof log.checkStamp !== 'string' ||
    checkStamp(log, receipt.inputs, log.checkStamp.startsWith('all:')) !== log.checkStamp ||
    !isTerminalDetail(log.detail) ||
    log.detail.truncated
  )
    return false;
  try {
    const detail = details.read(session, { sessionId: session.id, messageId: log.messageId, logId: log.id });
    if (
      detail.truncated !== false ||
      !validDetailText(detail.text) ||
      detail.text.length !== log.detail.length ||
      createHash('sha256').update(detail.text).digest('hex') !== log.detail.digest
    )
      return false;
    if (!restoreTestReport(receipt, { ...log, output: detail.text })) return false;
    return !testIssue(receipt.tests) || failedTests(receipt.tests);
  } catch {
    return false;
  }
}

/** Only process exit records from the current turn or its checkpoint can satisfy a check. */
export class ProjectVerification {
  private readonly required: Requirement[];
  private readonly bound = new Map<string, BoundChecks['checks'][number]>();
  private recheck?: { targets: BoundChecks; checkpoint: TaskCheckpoint };
  private recheckIssue?: string;
  private checksOnly = false;
  private suspended = false;

  get repairSuspended() {
    return this.suspended;
  }

  get selectedChecksOnly() {
    return this.checksOnly && !this.suspended;
  }
  private running?: RunningCheck;
  requireEveryTest: boolean;
  private readonly revisedKinds = new Set<Kind>();
  private readonly reused = new Set<string>();
  private readonly previousFailures = new Map<string, number>();
  private readonly script?: { command: string; key: string; revision: number; stopped?: string };
  constructor(
    private readonly state: CheckState,
    prompt: string,
    workspaceDir?: string
  ) {
    this.requireEveryTest = requiresEveryTest(prompt);
    const script = requestedScript(prompt);
    state.cwd = projectPath(script?.workspace && workspaceDir ? workspaceDir : state.cwd);
    this.script = script && { command: script.command, key: keyFor(state.cwd, script.command), revision: 0 };
    this.required = this.script
      ? [{ kind: 'custom', key: this.script.key }]
      : requestedChecks(prompt, state.cwd);
    for (const receipt of state.receipts) {
      if (receipt.status === 'pending') {
        receipt.status = 'failed';
        receipt.uncertain = true;
        receipt.detail = '上次执行已中断，未收到退出状态。';
      }
    }
  }

  bindRecheck(targets: BoundChecks, checkpoint: TaskCheckpoint) {
    if (targets.cwd !== this.state.cwd || this.script) throw new Error('无法核对原检查的工作目录。');
    this.recheck = { targets, checkpoint };
    for (const item of targets.checks) {
      const key = keyFor(this.state.cwd, item.command);
      // Only the note that added a check activates it. Rebinding must not
      // restore previously withdrawn siblings, including during replay.
      const known = this.bound.has(key);
      this.bound.set(key, item);
      if (known || item.addedAtRevision) continue;
      if (item.reference?.stamp.startsWith('all:')) this.requireEveryTest = true;
      const generic = this.required.findIndex((row) => row.kind === item.kind && !row.key);
      if (generic >= 0) this.required.splice(generic, 1);
      this.requireCheck({ kind: item.kind, key });
    }
  }

  private activeRecheck(key: string) {
    return this.required.some((row) => row.key === key) && this.bound.get(key);
  }

  private checkLimit(revisions: readonly string[]) {
    // Only an actual baseline is free. A check introduced after an edit
    // cannot grant a fourth repair attempt.
    return MAX_RECHECKS + (revisions[0] === 'baseline' ? 1 : 0);
  }

  private immediatePassed() {
    const immediate = this.required.filter(({ key }) => !key || !this.bound.get(key)?.afterRepair);
    return (
      immediate.length > 0 &&
      immediate.every(
        ({ key }) =>
          key &&
          this.activeRecheck(key) &&
          this.state.receipts.some((row) => row.key === key && row.status === 'passed' && !row.uncertain)
      )
    );
  }

  private deferred(key: string) {
    return (
      this.bound.get(key)?.afterRepair &&
      (!this.recheck?.checkpoint.fileOutputs?.length || !this.immediatePassed())
    );
  }

  untriggeredCommands() {
    if (this.recheck?.checkpoint.fileOutputs?.length || !this.immediatePassed()) return [];
    return [...this.bound]
      .filter(([key, item]) => item.afterRepair && this.activeRecheck(key))
      .map(([, item]) => item.command);
  }

  activeRepairCommands() {
    return [...this.bound]
      .filter(([key]) => this.activeRecheck(key) && !this.deferred(key))
      .map(([, item]) => item.command);
  }

  progressLabel(command?: string) {
    if (!command || !this.recheck?.targets.discovery) return;
    const commands = this.activeRepairCommands();
    const index = commands.indexOf(command);
    if (index < 0) return;
    const phase = this.recheck.checkpoint.fileOutputs?.length ? '修改后复验' : '首次检查';
    return `${phase} ${index + 1}/${commands.length} · ${command}`;
  }

  canRepair(session: AgentSession) {
    if (this.suspended || this.checksOnly) return false;
    const failures = new Set(this.confirmedFailures(session));
    if (!failures.size) return false;
    // A failed command cannot authorize an edit while another check is missing,
    // refused, on a different revision or out of retries.
    return this.required.every(({ key }) => {
      if (!key || !this.activeRecheck(key)) return false;
      const row = this.state.receipts.find((item) => item.key === key);
      if (this.deferred(key) && (!row || row.status === 'stale') && !row?.uncertain) return true;
      return (
        row?.recheckRevisions &&
        row.recheckRevisions.length < this.checkLimit(row.recheckRevisions) &&
        (row.status === 'passed' || failures.has(row))
      );
    });
  }

  private recheckVersion(key: string) {
    const binding = this.recheck;
    if (!binding || !this.activeRecheck(key) || this.deferred(key) || this.recheckIssue) return;
    binding.targets.assertCurrent();
    const revisions = this.state.receipts.find((row) => row.key === key)?.recheckRevisions ?? [];
    const revision = binding.targets.revision(binding.checkpoint);
    if (revision && revisions.length < this.checkLimit(revisions) && !revisions.includes(revision))
      return revision;
  }

  coverageIssue(command: string, tests: CheckEvent['tests']) {
    const key = keyFor(this.state.cwd, command);
    const target = this.bound.get(key);
    if (!target) return;
    const receipt = this.state.receipts.find((row) => row.key === key);
    const reports = [
      target.reference?.before.tests,
      ...(receipt?.priorRechecks ?? []).map((row) => row.tests),
      receipt?.tests
    ];
    for (const prior of reports) {
      if (
        prior &&
        !prior.incomplete &&
        (!tests ||
          tests.passed + tests.failed < prior.passed + prior.failed ||
          tests.skipped > prior.skipped ||
          tests.todo > prior.todo)
      )
        return '复验用例统计缺失、实际执行数量减少或新增了跳过项。';
    }
  }

  /** Re-link each previous revision to the same command before using its coverage on restart. */
  private restoreRechecks(
    row: ProjectReceipt,
    command: string,
    session: AgentSession,
    details?: TerminalDetailReader
  ) {
    const previous = row.priorRechecks ?? [];
    const revisions = row.recheckRevisions;
    const target = this.bound.get(row.key);
    const first =
      target?.addedAtRevision ?? (this.recheck?.targets.startedWithSingleQuote ? undefined : 'baseline');
    if (
      !Array.isArray(previous) ||
      !Array.isArray(revisions) ||
      revisions.length > this.checkLimit(revisions) ||
      new Set(revisions).size !== revisions.length ||
      (target?.afterRepair
        ? !/^[a-f0-9]{64}$/u.test(revisions[0])
        : this.recheck?.targets.discovery && first && revisions[0] !== first) ||
      previous.length !== revisions.length - 1
    )
      return false;
    // A second edit can invalidate the latest attempt just before a disconnect.
    // Its result no longer proves success, but its test counts still matter.
    const stale = row.status === 'stale';
    const ids = new Set(stale ? [] : [row.terminalLogId]);
    for (const item of stale ? [...previous, row] : previous) {
      if (!item?.terminalLogId || ids.has(item.terminalLogId) || !Number.isSafeInteger(item.exitCode))
        return false;
      ids.add(item.terminalLogId);
      const prior: ProjectReceipt = {
        ...row,
        terminalLogId: item.terminalLogId,
        outputDigest: item.outputDigest,
        exitCode: item.exitCode,
        tests: item.tests,
        status: item.exitCode === 0 ? 'passed' : 'failed'
      };
      const linked = linkedCheckOutput(session, prior);
      if (
        !linked ||
        linked.log.command !== command ||
        projectPath(linked.log.cwd) !== this.state.cwd ||
        !restoreReport(prior, linked.log, session, details)
      )
        return false;
      item.tests = prior.tests;
    }
    return true;
  }

  /** Exact, unfiltered final check on a local coding request. Never infer
   * an executable from model output, examples or a prefix of a shell line. */
  postEditCommand(prompt: string, cwd: string) {
    if (
      this.required.length !== 1 ||
      this.script ||
      this.hasRevisions ||
      this.suspended ||
      this.state.cwd !== projectPath(cwd) ||
      this.state.receipts.length !== 0
    )
      return;
    if (
      /[?？]|如果|除非|仅当|示例|例如|举例|比如|假如|假设|确认|同意|批准|审批|授权|允许|许可|等(?!于)|先问|先说|再说|稍后|暂|请示|不要|不必|不准|不自动|不可以|禁止|只读|无需|别跑|别执行|别运行|不用|取消|不执行|不运行|手动|说明如何|\b(?:if|only|when|once|after|before|until|wait|later|ask|approv\w*|permit\w*|permission|confirm\w*|unless|example|assume|suppose|explain|never|without|skip|don['’]t|not|no|manual\w*|pause|hold)\b/iu.test(
        prompt
      )
    )
      return;
    const match =
      /(?:^|[，,。；;\n]|\band\s+)\s*(?:(?:再|然后|最后|并且?|接着)\s*|(?:finally|then)\s+)?(?:执行|运行|跑|(?:run|execute)\s+)\s*(\x60?)((?:npm|pnpm|yarn|bun)(?: run)? (?:test|lint|build|typecheck)|node --test|pytest|go test \.\/\.\.\.|cargo test)\1[。.!！]?\s*$/iu.exec(
        prompt
      );
    const command = match?.[2];
    if (
      command &&
      this.required[0].key === keyFor(this.state.cwd, command) &&
      this.required[0].kind === commandKind(command) &&
      !this.withdrawnCommand(command)
    )
      return command;
  }

  nextRecheck() {
    if (this.suspended || !this.recheck || this.recheckIssue || this.reviewInputs()) return;
    for (const [key, item] of this.bound) {
      if (!this.activeRecheck(key) || this.deferred(key)) continue;
      const prior = this.state.receipts.find((row) => row.key === key);
      if (this.recheck.targets.discovery && prior?.status === 'failed' && prior.exitCode === undefined)
        return;
      if (prior && prior.status !== 'stale' && prior.status !== 'missing') continue;
      if (this.recheckVersion(key)) return item.command;
    }
  }

  /** Bind steering to this attempt only, never to a command printed by a tool. */
  watchCommand(command: string, cwd: string): CommandWatch | undefined {
    if (projectPath(cwd) !== this.state.cwd) return;
    const kind = this.singleScript
      ? this.matchesScript(command, cwd)
        ? 'custom'
        : undefined
      : commandKind(command);
    if (!kind) return;
    const controller = new AbortController();
    const watch: CommandWatch = {
      kind,
      signal: controller.signal,
      close: () => {
        if (this.running?.watch === watch) this.running = undefined;
      }
    };
    this.running = { command, watch, controller };
    return watch;
  }

  /** A restriction cannot introduce an executable. The only exception to
   * pausing is a named subset of the checks already pinned to this repair. */
  private pauseChecks(instruction: string) {
    if (this.suspended) return true;
    const limit = steeringLimit(instruction);
    if (!limit) return false;
    if (limit === 'readOnly' || !this.recheck) return true;
    const changes = checkAmendments(instruction, commandKind);
    const only = changes.filter((item) => item.action === 'replace' && item.only);
    const selected = only[0];
    if (
      only.length !== 1 ||
      selected.action !== 'replace' ||
      changes.some((item) => item.action === 'add' || (item.action === 'replace' && !item.only))
    )
      return true;
    const { kind, command } = selected.target;
    return (
      [...this.bound].filter(
        ([key, item]) =>
          item.kind === kind &&
          this.activeRecheck(key) &&
          (!command || keyFor(this.state.cwd, command) === key)
      ).length !== 1
    );
  }

  withdrawRunning(instruction: string, noteId: string): boolean {
    const active = this.running;
    if (!active || active.controller.signal.aborted || requestedAdditions(instruction)) return false;
    const { command, watch, controller } = active;
    if (this.pauseChecks(instruction)) {
      watch.withdrawnBy = noteId;
      controller.abort();
      return true;
    }
    if (watch.kind === 'custom') {
      // A changed script is a different operation. Only an explicit stop can
      // interrupt an already started script. It never approves its replacement.
      if (scriptAmendment(instruction, command, true) !== 'cancelled') return false;
    } else {
      const key = keyFor(this.state.cwd, command);
      const matches = (target: CheckTarget, allowWholeSuite = false) => {
        if (target.kind !== watch.kind) return false;
        if (!target.command || keyFor(this.state.cwd, target.command) === key) return true;
        if (!allowWholeSuite) return false;
        // Withdrawing a runner by name can stop its active filtered invocation.
        // A different named test or a different filter cannot.
        const runner = npmInvocation(target.command);
        return (
          commandKind(runner) === watch.kind &&
          /^(?:(?:npm|pnpm|yarn|bun) (?:run )?[\w.:-]+|node --test|(?:npx )?(?:jest|vitest)|(?:go|cargo|swift|dotnet) test|pytest)$/u.test(
            runner
          ) &&
          npmInvocation(command).startsWith(runner + ' ')
        );
      };
      if (
        !(this.recheck && stopsRecheck(instruction)) &&
        !checkAmendments(instruction, commandKind).some((item) => {
          if (item.action === 'withdrawActive') return true;
          if (item.action === 'withdraw') return matches(item.target, true);
          return (
            item.action === 'replace' &&
            (!item.previous || matches(item.previous, true)) &&
            !matches(item.target)
          );
        })
      )
        return false;
    }
    watch.withdrawnBy = noteId;
    controller.abort();
    return true;
  }

  get hasWithdrawnCheck() {
    return (
      !this.singleScript &&
      this.state.receipts.some((row) => row.withdrawnBy && !row.uncertain && this.withdrawn(row))
    );
  }

  get hasRevisions() {
    return !!this.recheck || this.revisedKinds.size > 0;
  }

  addRequirements(instruction: string, workspaceDir?: string, noteId?: string) {
    if (!this.requireEveryTest && requiresEveryTest(instruction)) {
      this.requireEveryTest = true;
      for (const receipt of this.state.receipts) {
        if (receipt.status !== 'passed' || (receipt.kind !== 'test' && receipt.kind !== 'custom')) continue;
        const reason = testIssue(receipt.tests, true);
        if (reason) {
          receipt.status = 'failed';
          receipt.detail = reason;
        }
      }
    }
    const script = this.script;
    if (script) {
      const change = scriptAmendment(instruction, script.command);
      if (change === 'cancelled') {
        script.stopped = '已按补充要求取消脚本执行。';
      } else if (
        change === 'ambiguous' ||
        (change?.workspace && workspaceDir && projectPath(workspaceDir) !== this.state.cwd)
      ) {
        script.stopped = '无法确认新的脚本、参数或工作目录，已停止执行。';
      } else if (change && change.command !== script.command) {
        // Replay the ordered, durable user notes on restart. Distinguish A → B → A
        // from a run of A that finished before either change was received.
        script.command = change.command;
        script.key = keyFor(this.state.cwd, script.command + '\0' + ++script.revision);
        script.stopped = undefined;
        this.required[0].key = script.key;
      }
      for (const item of requestedChecks(instruction, this.state.cwd)) this.requireCheck(item);
      return;
    }
    if (this.recheck && (this.pauseChecks(instruction) || stopsRecheck(instruction))) {
      this.suspended = true;
      for (const [key, { kind }] of this.bound) {
        // Keep completed evidence available for explanation. A withdrawn
        // command, pending approval or never-started sibling is not a failure.
        const receipt = this.state.receipts.find((item) => item.key === key);
        if (!receipt?.terminalLogId || receipt.withdrawnBy) this.withdrawCheck({ kind, key });
      }
      return;
    }
    const additions = requestedAdditions(instruction);
    if (additions) {
      for (const { kind, command } of additions) {
        const bound = [...this.bound].find(([, item]) => item.kind === kind);
        this.requireCheck({
          kind,
          key: bound?.[0] ?? (command ? keyFor(this.state.cwd, command) : undefined)
        });
      }
      return;
    }
    const interrupted = noteId ? this.state.receipts.find((row) => row.withdrawnBy === noteId) : undefined;
    if (interrupted) this.withdrawCheck(interrupted);
    const requirement = ({ kind, command }: CheckTarget): Requirement => ({
      kind,
      key: command ? keyFor(this.state.cwd, command) : undefined
    });
    for (const amendment of checkAmendments(instruction, commandKind)) {
      if (amendment.action === 'withdrawActive') {
        if (this.recheck && !interrupted && (this.bound.size === 1 || this.recheck.targets.discovery)) {
          // There is no exit to identify a command cancelled during approval.
          // Never guess which other command may now run.
          for (const [key, { kind }] of this.bound) this.withdrawCheck({ kind, key });
        }
        // Resolve "this check" only against the attempt paired with this note.
        // A later task must never acquire the cancelled attempt's identity.
        continue;
      }
      if (amendment.action === 'other') {
        for (const item of requestedChecks(amendment.clause, this.state.cwd)) {
          // Mentioning a withdrawn command cannot restore permission to run it.
          if (!this.revisedKinds.has(item.kind)) this.requireCheck(item);
        }
        continue;
      }
      const item = requirement(amendment.target);
      if (amendment.action === 'withdraw') {
        this.withdrawCheck(item);
        continue;
      }
      if (amendment.action === 'replace' && amendment.only && this.recheck) {
        this.checksOnly = true;
        // A narrower request during approval revokes all other checks, including
        // ones which have not launched. A generic name keeps the pinned command.
        for (const [key, { kind }] of this.bound) {
          if (item.kind !== kind || (item.key && item.key !== key)) this.withdrawCheck({ kind, key });
          else item.key = key;
        }
      } else if (amendment.action === 'replace') {
        const previous = amendment.previous
          ? requirement(amendment.previous)
          : (interrupted ?? (this.required.length === 1 ? this.required[0] : undefined));
        if (previous) this.withdrawCheck(previous);
      }
      if (!item.key) this.revisedKinds.delete(item.kind);
      this.requireCheck(item);
    }
  }

  private requireCheck(item: Requirement) {
    if (!this.required.some((prior) => prior.kind === item.kind && (!item.key || prior.key === item.key)))
      this.required.push(item);
  }

  private withdrawCheck({ kind, key }: Requirement) {
    // Restrict the affected runner to the explicitly retained checks. This
    // prevents swapping npm test for another spelling or a filtered rerun.
    this.revisedKinds.add(kind);
    for (let i = this.required.length - 1; i >= 0; i--) {
      const row = this.required[i];
      if (row.kind === kind && (!key || !row.key || row.key === key)) this.required.splice(i, 1);
    }
  }

  private withdrawn({ kind, key }: Requirement) {
    return (
      this.revisedKinds.has(kind) &&
      !this.required.some((row) => row.kind === kind && (!row.key || row.key === key))
    );
  }

  withdrawnCommand(command: string) {
    if (!this.revisedKinds.size) return false;
    return checkCommands(command).some((segment) => {
      const kind = invocationKind(segment);
      return kind && this.withdrawn({ kind, key: keyFor(this.state.cwd, segment) });
    });
  }

  assertAllowedCommand(command: string) {
    if (this.suspended) throw new Error('已按补充要求停止后续命令。');
    if (this.recheck) {
      const target = this.activeRecheck(keyFor(this.state.cwd, command));
      if (!target || target.command !== command)
        throw new Error('只允许按原参数执行已确认的检查，未执行替代命令。');
    }
    if (this.withdrawnCommand(command)) {
      throw new Error('用户已撤回这项工程检查，命令未执行。请只运行最新要求的检查。');
    }
  }

  assertAllowedTool(name: string, args: Record<string, unknown>) {
    if ((this.suspended || this.checksOnly) && (name === 'edit_file' || name === 'apply_patch'))
      throw new Error('已按补充要求改为仅执行检查，不再修改源码。');
    if (this.recheck) {
      if (!this.recheck.targets.allows(name) || (name === 'verify_project' && args.action === 'review_diff'))
        throw new Error('本轮仅允许针对已确认的检查核对、修复和复验。');
      if (name === 'run_shell' || name === 'verify_project') {
        const command = name === 'run_shell' ? args.command : args.customCommand;
        if (typeof command === 'string') this.assertAllowedCommand(command);
        else if (
          !Array.isArray(args.checks) ||
          !args.checks.length ||
          args.checks.some(
            (kind) =>
              !this.required.some((item) => item.kind === kind && item.key && this.activeRecheck(item.key))
          )
        ) {
          throw new Error('请使用原项目检查，执行器会按原参数复验。');
        }
      }
    }
    if (!this.revisedKinds.size) return;
    if (name === 'run_shell' || (name === 'background_process' && args.action === 'start')) {
      if (typeof args.command === 'string') this.assertAllowedCommand(args.command);
    } else if (name === 'verify_project' && args.action !== 'review_diff') {
      if (typeof args.customCommand === 'string') this.assertAllowedCommand(args.customCommand);
      if (Array.isArray(args.checks)) {
        for (const kind of this.revisedKinds) {
          if (args.checks.includes(kind) && !this.required.some((row) => row.kind === kind)) {
            throw new Error('用户已撤回这项工程检查，本批未执行。请只运行最新要求的检查。');
          }
        }
      }
    }
  }

  get singleScript() {
    return Boolean(this.script);
  }

  /** Recheck unedited files only at execution boundaries, never on each
   * inference read. Edited files are validated separately by revision(). */
  reviewRevision() {
    return this.reviewInputs(undefined, undefined, true);
  }

  /** Unknown exits block the entire batch, even if another tool uses a command alias. */
  reviewInputs(restarting?: AgentSession, details?: TerminalDetailReader, includeSources = false) {
    if (this.script) return false;
    if (this.recheck) {
      try {
        this.recheck.targets.assertCurrent();
        if (includeSources) this.recheck.targets.assertSources(this.recheck.checkpoint);
        for (const row of this.state.receipts) {
          const target = this.activeRecheck(row.key);
          if (!target) continue;
          if (
            restarting &&
            row.exitCode !== undefined &&
            !this.restoreRechecks(row, target.command, restarting, details)
          ) {
            throw new Error('先前复验记录缺失或用例统计不匹配，请核对后重试。');
          }
          const reproduction =
            this.recheck.targets.discovery &&
            row.status === 'failed' &&
            row.exitCode !== undefined &&
            !row.withdrawnBy;
          if (row.status !== 'passed' && !reproduction) continue;
          const { targets, checkpoint } = this.recheck;
          const revision = targets.revision(checkpoint);
          const linked = linkedCheckOutput(restarting ?? targets.session, row);
          if (
            !linked ||
            !linked.log.checkStamp ||
            !row.inputs ||
            linked.log.checkStamp !==
              checkStamp(linked.log, row.inputs, linked.log.checkStamp.startsWith('all:')) ||
            (row.status === 'passed' && this.coverageIssue(linked.log.command, linked.log.tests)) ||
            !revision ||
            row.recheckRevisions?.at(-1) !== revision ||
            linked.log.command !== target.command
          ) {
            throw new Error('复验结果与修复后的文件或命令记录不匹配。');
          }
        }
      } catch (error) {
        this.recheckIssue = error instanceof Error ? error.message : '原检查已变化，请核对后重试。';
        for (const row of this.state.receipts) {
          if (!this.activeRecheck(row.key)) continue;
          row.status = 'stale';
          row.uncertain = true;
          row.detail = this.recheckIssue;
        }
        return true;
      }
    }
    for (const receipt of this.state.receipts) {
      if (
        restarting &&
        receipt.inProject &&
        !receipt.uncertain &&
        (receipt.status === 'passed' || (receipt.status === 'failed' && receipt.exitCode !== undefined))
      ) {
        const linked = linkedCheckOutput(restarting, receipt);
        if (!receipt.inputs || !linked || !restoreReport(receipt, linked.log, restarting, details)) {
          receipt.status = 'stale';
          receipt.uncertain = true;
          receipt.detail = '原执行日志与检查记录不匹配，已暂停自动重试。';
        } else if (receipt.status === 'passed') {
          const issue = testIssue(
            receipt.tests,
            this.requireEveryTest && (receipt.kind === 'test' || receipt.kind === 'custom')
          );
          if (issue) {
            receipt.status = 'failed';
            receipt.detail = issue;
          } else {
            this.reused.add(receipt.key);
          }
        }
      }
      if (receipt.inProject && receipt.inputs && !sameCheckInputs(this.state.cwd, receipt.inputs)) {
        receipt.status = 'stale';
        receipt.uncertain = true;
        receipt.detail = '项目目录、配置或验收脚本已变化，请核对后重新发起检查。';
      }
    }
    return this.state.receipts.some((row) => row.uncertain);
  }

  disposition(cwd: string, command: string) {
    this.assertAllowedCommand(command);
    const dir = projectPath(cwd);
    if (dir !== this.state.cwd || this.reviewInputs()) return 'uncertain';
    const receipt = this.state.receipts.find((row) => row.key === keyFor(dir, command));
    if (receipt?.status === 'passed' && receipt.exitCode === 0) return 'passed';
    if (this.recheck && !this.recheckVersion(keyFor(dir, command))) return 'failed';
    if (receipt?.status === 'failed')
      return receipt.exitCode === undefined && receipt.uncertain === false ? 'run' : 'failed';
    if (receipt?.status === 'pending') return 'uncertain';
    return 'run';
  }

  confirmedFailures(session: AgentSession) {
    if (this.script || this.reviewInputs()) return [];
    return this.state.receipts.filter(
      (row) =>
        row.inProject &&
        row.kind !== 'custom' &&
        row.status === 'failed' &&
        ((!row.detail &&
          row.exitCode !== undefined &&
          row.exitCode > 0 &&
          (!testIssue(row.tests) || failedTests(row.tests))) ||
          maskedTestFailure(row)) &&
        this.required.some((req) => req.kind === row.kind && (!req.key || req.key === row.key)) &&
        linkedCheckOutput(session, row)
    );
  }

  get revisedScriptFile() {
    if (this.script?.revision && !this.scriptBlockedReason && !this.scriptReceipt)
      return this.script.command.split(/\s+/)[1];
  }

  get scriptBlockedReason(): string | undefined {
    if (!this.script) return;
    const prior = this.state.receipts.find((row) => row.kind === 'custom' && row.status !== 'missing');
    if (!prior) return this.script.stopped;
    if (prior.key === this.script.key && !this.script.stopped) return;
    const result = prior.exitCode === undefined ? '未确认退出状态' : '退出码 ' + prior.exitCode;
    return (
      (this.script.stopped ? '已停止后续脚本执行。' : '变更后的脚本尚未执行。') +
      '原脚本已有操作记录（' +
      result +
      '），请核对记录后另行发起，避免重复执行。'
    );
  }

  get scriptReceipt() {
    return this.script && !this.script.stopped
      ? this.state.receipts.find((row) => row.key === this.script?.key && row.status !== 'missing')
      : undefined;
  }

  matchesScript(command: unknown, cwd: string) {
    return (
      typeof command === 'string' &&
      command.trim() === this.script?.command &&
      !this.scriptBlockedReason &&
      projectPath(cwd) === this.state.cwd
    );
  }

  record(event: CheckEvent): boolean {
    const kind = this.script ? 'custom' : (commandKind(event.command) ?? event.kind);
    if (!kind) return false;
    const cwd = projectPath(event.cwd);
    const key = this.script?.key ?? keyFor(cwd, event.command || 'missing:' + kind);
    if (this.withdrawn({ kind, key })) return false;
    if (this.recheck && !this.activeRecheck(key)) return false;
    const prior = this.state.receipts.find((row) => row.key === key);
    if (!this.script && prior?.uncertain) return false;
    // Merely planning the next batch cannot replace evidence from a real execution.
    if (prior?.exitCode !== undefined && event.status === 'missing') return false;
    this.reused.delete(key);
    if (prior?.exitCode !== undefined && prior.exitCode > 0 && !prior.uncertain) {
      this.previousFailures.set(key, prior.exitCode);
    }
    if (this.script) {
      if (!this.matchesScript(event.command, cwd)) return false;
      const previous = this.scriptReceipt;
      if (
        previous &&
        (previous.status !== 'pending' || event.status === 'missing' || event.status === 'pending')
      )
        return false;
    }
    const target = this.bound.get(key);
    let revisions = prior?.recheckRevisions;
    if (target && event.status === 'pending') {
      const revision = this.recheckVersion(key);
      if (cwd !== this.state.cwd || target.command !== event.command || !revision || prior?.uncertain)
        throw new Error('原检查或修改后的文件无法确认，未重复运行。');
      revisions = [...(revisions ?? []), revision];
    }
    const tests = event.tests;
    const issue =
      event.status === 'passed'
        ? testIssue(tests, this.requireEveryTest && (kind === 'test' || kind === 'custom'))
        : undefined;
    const coverageIssue =
      target && event.status === 'passed' ? this.coverageIssue(event.command, tests) : undefined;
    const status =
      event.status === 'passed' && (event.exitCode !== 0 || issue || coverageIssue) ? 'failed' : event.status;
    let priorRechecks = prior?.priorRechecks;
    if (target && prior?.exitCode !== undefined) {
      const { terminalLogId, outputDigest, exitCode, tests } = prior;
      priorRechecks = [...(priorRechecks ?? []), { terminalLogId, outputDigest, exitCode, tests }];
    }
    const receipt: ProjectReceipt = {
      key,
      inProject: cwd === this.state.cwd,
      kind,
      status,
      label: this.script ? '指定脚本' : labels[kind],
      exitCode: event.exitCode,
      durationMs: event.durationMs,
      tests,
      ...(revisions && { recheckRevisions: revisions }),
      ...(priorRechecks && { priorRechecks }),
      detail: issue ?? coverageIssue ?? event.detail
    };
    const { log } = event;
    if (
      log &&
      log.exitCode === event.exitCode &&
      log.command === sanitizeCommandText(event.command) &&
      projectPath(log.cwd) === cwd &&
      (!log.aborted ||
        (event.withdrawnBy &&
          log.stopConfirmed &&
          log.withdrawn &&
          log.exitCode === 130 &&
          event.status === 'failed')) &&
      !log.timedOut
    ) {
      if (event.withdrawnBy && log.withdrawn && log.aborted) receipt.withdrawnBy = event.withdrawnBy;
      receipt.terminalLogId = log.id;
      receipt.outputDigest = terminalDigest(log, receipt.withdrawnBy);
    }
    if (!this.script && event.command && receipt.inProject) {
      if (event.status === 'missing' || event.status === 'pending') {
        receipt.inputs = captureCheckInputs(cwd, event.command);
      } else {
        receipt.inputs = prior?.inputs;
      }
      receipt.edited = event.status === 'pending' ? event.edited : prior?.edited;
      receipt.uncertain = event.uncertain;
      if (
        log &&
        receipt.outputDigest &&
        receipt.inputs &&
        prior?.status === 'pending' &&
        log.command === event.command &&
        !event.uncertain &&
        commandKind(event.command)
      ) {
        const stamp = checkStamp(log, receipt.inputs, this.requireEveryTest);
        if (stamp) log.checkStamp = stamp;
      }
    }
    const receipts = this.state.receipts;
    const index = receipts.findIndex((row) => row.key === key);
    if (index >= 0) receipts[index] = receipt;
    else receipts.push(receipt);
    if (event.command)
      this.state.receipts = receipts.filter(
        (row) => row.key !== keyFor(cwd, 'missing:' + kind) && row.key !== keyFor(cwd, 'missing:custom')
      );
    return true;
  }

  invalidate(editing = false) {
    for (const receipt of this.state.receipts) {
      if (
        receipt.status === 'passed' ||
        (editing &&
          !receipt.uncertain &&
          receipt.status === 'failed' &&
          receipt.exitCode !== undefined &&
          (!receipt.detail || maskedTestFailure(receipt)) &&
          receipt.kind !== 'custom')
      ) {
        receipt.status = 'stale';
        receipt.detail = '验收后文件又有改动，需要重新检查。';
      }
    }
  }

  private comparison(row: ProjectReceipt): Pick<ProjectCheck, 'recheck'> {
    const target = this.bound.get(row.key);
    if (target?.reference) return { recheck: target.reference.before };
    const first = row.priorRechecks?.[0];
    if (!target || !this.recheck || !first || row.recheckRevisions?.[0] !== 'baseline') return {};
    const linked = linkedCheckOutput(this.recheck.targets.session, {
      ...row,
      ...first,
      status: first.exitCode === 0 ? 'passed' : 'failed',
      withdrawnBy: undefined
    });
    if (!linked || linked.log.command !== target.command) return {};
    const { log } = linked;
    return {
      recheck: {
        source: 'initial',
        logId: log.id,
        exitCode: log.exitCode,
        outcome: commandResult(log).state,
        tests: log.tests
      }
    };
  }

  rows(): ProjectCheck[] {
    const blocked = this.scriptBlockedReason;
    const receipts = this.script
      ? this.state.receipts.filter((row) => row.key === this.script?.key && !blocked)
      : this.state.receipts.filter((row) => row.uncertain || !this.withdrawn(row));
    const rows: ProjectCheck[] = receipts.map((row) => {
      const {
        key,
        label,
        status,
        exitCode,
        durationMs,
        detail,
        tests,
        kind,
        terminalLogId,
        inProject,
        uncertain
      } = row;
      return {
        label,
        kind,
        ...(inProject && !uncertain && terminalLogId && { logId: terminalLogId }),
        ...this.comparison(row),
        tests,
        status,
        exitCode,
        durationMs,
        detail:
          detail ??
          (status !== 'passed'
            ? undefined
            : this.reused.has(key)
              ? '已核对上次通过的记录，本轮未重复执行。'
              : this.previousFailures.has(key)
                ? '复验已通过，上次退出码 ' + this.previousFailures.get(key) + '。'
                : undefined)
      };
    });
    for (const { kind, key } of this.required) {
      if (
        receipts.some(
          (row) =>
            row.inProject &&
            row.kind === kind &&
            (!key || row.key === key || (!this.recheck && row.status === 'missing'))
        )
      )
        continue;
      if (key && this.bound.get(key)?.afterRepair && this.untriggeredCommands().length) continue;
      rows.push({
        kind,
        label: key && key === this.script?.key ? '指定脚本' : labels[kind],
        status: 'missing',
        ...(key && this.bound.get(key)?.reference && { recheck: this.bound.get(key)?.reference?.before }),
        detail:
          this.recheckIssue ??
          (key && this.deferred(key)
            ? '等待修复并通过原检查。'
            : key && key === this.script?.key && blocked
              ? blocked
              : key
                ? '还未在原项目执行指定命令。'
                : '还未取得原项目的检查结果。')
      });
    }
    return rows;
  }
}
