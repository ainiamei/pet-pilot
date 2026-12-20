import { randomUUID } from 'node:crypto';
import type { ShellRunResult } from '../../drivers/statefulShell';
import type { CommandStream } from '../liveCommands';
import type { ToolExecutionContext } from './builtinTools';
import { sanitizeCommandText } from '../commandOutput';
import { testIssue } from '../../../shared/testEvidence';
import { failedTests } from '../testOutcome';
import { summarizeTests } from '../testSummary';
import { type CheckEvent, commandKind } from '../projectVerification';
import { isPlaceholderScript } from '../projectContext';
import { resolveEffectiveSandboxMode } from '../execPolicy';
import { runCommandWithSandboxEscalation } from '../sandboxEscalation';

/** The tool result and terminal panel must agree even for a zero exit.
 * Ordinary assertion failures keep the normal diagnostic and repair path. */
function commandIssue(
  result: ShellRunResult,
  withdrawn: boolean,
  placeholder: boolean,
  strict: boolean
): string | undefined {
  if (result.timedOut)
    return result.stopConfirmed === false ? '执行超时，尚未确认命令已停止，请先核对进程。' : '执行超时。';
  if (withdrawn) return '已按补充要求停止原命令，已执行的操作不会自动撤销。';
  if (result.aborted)
    return result.stopConfirmed === false ? '尚未确认命令已停止，请核对后再继续。' : '执行已取消。';
  if (result.exitCode !== 0 && (!result.tests || failedTests(result.tests))) return;
  if (placeholder) return '当前脚本只输出文字，没有实际执行检查。';
  return testIssue(result.tests, strict);
}

export async function runToolCommand(command: string, ctx: ToolExecutionContext, kind?: CheckEvent['kind']) {
  const step = { command, kind, cwd: ctx.currentCwd };
  ctx.signal.throwIfAborted();
  let launched = false;
  try {
    if (kind) {
      const denied = await ctx.authorizeVerification?.(command);
      if (denied) throw new Error(denied);
    }
    ctx.signal.throwIfAborted();
    const detected = commandKind(command);
    // A custom check can wrap a test runner inside a build or lint script.
    // Use the same test evidence for the terminal, task receipt and tool result.
    const collectTests = detected === 'test' || kind === 'test' || kind === 'custom';
    const placeholder = detected && isPlaceholderScript(command, ctx.currentCwd);
    const sandboxMode = resolveEffectiveSandboxMode(ctx.aiConfig);
    const allowNetwork = ctx.aiConfig.sandboxAllowNetwork ?? sandboxMode !== 'read-only';
    let withdrawnBy: string | undefined;
    let detail: string | undefined;
    const execute = async (escalated: boolean) => {
      ctx.signal.throwIfAborted();
      const watch = ctx.watchCommand?.(command, ctx.currentCwd);
      let live: CommandStream | undefined;
      try {
        if (!launched) {
          ctx.onProjectCheck?.({ ...step, status: 'pending' });
          launched = true;
        }
        live = ctx.beginCommand?.(command, escalated, watch?.kind);
        // Only the local terminal sink receives the longer record. Keep it out
        // of tool responses, escalation requests and verification evidence.
        const collectTerminalDetail = ctx.collectTerminalDetail === true;
        const { detailOutput, ...result } = await ctx.workspaceTools.runCommand(
          command,
          ctx.currentCwd,
          ctx.workspaceDir,
          {
            mode: escalated ? 'danger-full-access' : sandboxMode,
            allowNetwork: escalated || allowNetwork,
            signal: watch ? AbortSignal.any([ctx.signal, watch.signal]) : ctx.signal,
            sanitizeOutput: true,
            collectTerminalDetail,
            collectTests,
            onOutputChunk: live?.write
          }
        );
        const tests = collectTests ? (result.tests ?? summarizeTests(result.output)) : undefined;
        // A cancellation request alone is not proof of exit. A timeout or
        // stopping the entire turn never authorizes the replacement check.
        withdrawnBy =
          result.aborted &&
          result.exitCode === 130 &&
          result.stopConfirmed &&
          !result.timedOut &&
          !ctx.signal.aborted
            ? watch?.withdrawnBy
            : undefined;
        detail = commandIssue(
          { ...result, tests },
          Boolean(withdrawnBy),
          Boolean(placeholder),
          !!ctx.requireEveryTest && collectTests
        );
        if (!detail && result.exitCode === 0) detail = ctx.coverageIssue?.(command, tests);
        // The original and any separately approved retry have distinct exit evidence.
        ctx.onTerminalLog(
          {
            id: live?.id ?? randomUUID(),
            timestamp: Date.now(),
            cwd: result.newCwd,
            command: sanitizeCommandText(command),
            output: sanitizeCommandText(result.output),
            tests,
            exitCode: result.exitCode,
            durationMs: result.durationMs,
            firstOutputMs: result.firstOutputMs,
            sandboxed: result.sandboxed,
            sandboxMode: result.sandboxMode,
            sandboxViolation: result.sandboxViolation,
            timedOut: result.timedOut,
            aborted: result.aborted,
            stopConfirmed: result.stopConfirmed,
            ...(withdrawnBy && { withdrawn: true }),
            ...(detail && { verificationIssue: detail }),
            escalated
          },
          collectTerminalDetail ? detailOutput : undefined
        );
        return { ...result, tests };
      } finally {
        watch?.close();
        live?.close();
      }
    };
    const res = await runCommandWithSandboxEscalation({
      command,
      signal: ctx.signal,
      cwd: ctx.currentCwd,
      workspaceDir: ctx.workspaceDir,
      sandboxMode,
      allowNetwork,
      runSandboxed: () => execute(false),
      runEscalated: () => execute(true),
      requestEscalation: ctx.authorizeSandboxEscalation
    });

    const ok = res.exitCode === 0 && !detail;
    ctx.onProjectCheck?.({
      ...step,
      status: ok ? 'passed' : 'failed',
      uncertain: Boolean(res.timedOut || (res.aborted && !withdrawnBy)),
      ...(withdrawnBy && { withdrawnBy }),
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      tests: res.tests,
      detail
    });
    return {
      ...res,
      output: sanitizeCommandText(detail ? res.output + '\n' + detail : res.output),
      ok,
      sandboxMode: res.sandboxMode ?? sandboxMode,
      allowNetwork
    };
  } catch (error) {
    ctx.onProjectCheck?.({
      ...step,
      status: 'failed',
      uncertain: launched,
      detail: !launched ? '命令未启动。' : ctx.signal.aborted ? '执行已取消。' : '未取得有效的退出状态。'
    });
    throw error;
  }
}
