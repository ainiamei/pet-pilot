import { createHash } from 'node:crypto';
import { isTerminalDetail, validDetailText } from '../../shared/terminalDetail';
import type {
  AgentSession,
  FileOutputCheck,
  ProjectCheck,
  TaskCheckpoint,
  TaskCheck
} from '../../shared/types';
import type { TerminalDetailReader } from '../store/terminalDetails';
import { linkedCheckOutput, priorEdits } from './projectEvidence';
import type { SourceTestReport } from './sourceTestScope';
import { assessSourceObligations, captureSourceBaseline, type SourceObligations } from './sourceObligations';

// Do not use a passed test from an earlier revision. In particular, a green
// command run before a new file was added cannot prove its tests executed.
function currentTests(
  session: AgentSession,
  checkpoint: TaskCheckpoint,
  checks: readonly ProjectCheck[],
  details: TerminalDetailReader
) {
  const files = priorEdits(checkpoint);
  const reports: SourceTestReport[] = [];
  if (!files?.length || files.length !== checkpoint.fileOutputs?.length) return reports;
  for (const row of checks) {
    if (row.kind !== 'test' || row.status !== 'passed' || !row.logId) continue;
    const receipt = checkpoint.project?.receipts.find((r) => r.terminalLogId === row.logId);
    if (
      !receipt?.inProject ||
      receipt.withdrawnBy ||
      receipt.uncertain ||
      receipt.exitCode !== 0 ||
      !files.every((file) =>
        receipt.edited?.some((input) => input.path === file.path && input.version === file.version)
      )
    )
      continue;
    const log = linkedCheckOutput(session, receipt)?.log;
    if (!log?.messageId) continue;
    const identity = { command: log.command, cwd: log.cwd };
    if (!log.detail) {
      if (!log.output.includes('…（已省略中间输出）…')) reports.push({ ...identity, output: log.output });
      continue;
    }
    if (!isTerminalDetail(log.detail) || log.detail.truncated) continue;
    try {
      const output = details.read(session, {
        sessionId: session.id,
        messageId: log.messageId,
        logId: log.id
      });
      if (
        !output.truncated &&
        validDetailText(output.text) &&
        createHash('sha256').update(output.text).digest('hex') === log.detail.digest
      )
        reports.push({ ...identity, output: output.text });
    } catch {
      // An expired full report cannot prove uniqueness of a test title.
    }
  }
  return reports;
}

export class SourceReview {
  private attempts = 0;

  constructor(
    private readonly plan: SourceObligations,
    private readonly session: AgentSession,
    private readonly checkpoint: TaskCheckpoint,
    private readonly details: TerminalDetailReader
  ) {}

  capture(output: FileOutputCheck, previous?: FileOutputCheck) {
    if (previous) output.sourceBaseline = previous.sourceBaseline;
    else if (!this.checkpoint.removedFiles?.includes(output.path))
      output.sourceBaseline = captureSourceBaseline(this.plan, this.session.workspaceDir, output);
  }

  assess(passed: readonly TaskCheck[], checks: readonly ProjectCheck[]) {
    const verified = new Set(passed.flatMap((item) => (item.type === 'file_output' ? [item.path] : [])));
    const report =
      this.plan.tests && checks.some((row) => row.kind === 'test')
        ? currentTests(this.session, this.checkpoint, checks, this.details)
        : undefined;
    return assessSourceObligations(
      this.plan,
      this.session.workspaceDir,
      this.checkpoint.fileOutputs ?? [],
      verified,
      report
    );
  }

  /** Scheduling hint only. The regular final review still checks each file
   * and the actual report after the command has run. */
  readyForCheck() {
    const files = this.checkpoint.fileOutputs;
    const requirements = this.checkpoint.requirements;
    if (
      !this.plan.tests ||
      !files?.length ||
      !requirements ||
      requirements.effects.length ||
      requirements.deliveries?.length ||
      requirements.minimumOutputs > files.length ||
      requirements.outputs.some((required) => !files.some((file) => file.path === required.path)) ||
      this.checkpoint.removedFiles?.length ||
      this.checkpoint.workflow
    )
      return false;
    const rows = this.assess(files, []);
    return rows.length > 0 && rows.every((row) => row.passed);
  }

  correction(missing: readonly string[]) {
    if (!missing.length || this.attempts >= 2) return;
    this.attempts++;
    // Labels come from the verifier. Never turn an untrusted test title,
    // filename or console line into a new instruction.
    return [
      '[执行器验收反馈] 这些原始要求仍缺少可核实的结果：' + missing.join('、') + '。',
      '按原要求核对当前源码，先读取再精确修改。只补缺项，不更改原测试或降低验收标准。若要求补测试，添加有断言的具名用例。',
      '最后一次修改后再执行原先要求的检查，核对新用例实际通过。不要重复提交或用相同结果代替缺项。无法核实时说明原因。'
    ].join('\n');
  }
}
