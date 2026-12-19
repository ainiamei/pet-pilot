import { randomUUID } from 'node:crypto';
import type { ToolExecutionContext } from './builtinTools';
import { sanitizeCommandText } from '../commandOutput';
import { type CheckEvent, commandKind, emptyTestRun } from '../projectVerification';
import { isPlaceholderScript } from '../projectContext';
import { resolveEffectiveSandboxMode } from '../execPolicy';
import { runCommandWithSandboxEscalation } from '../sandboxEscalation';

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
    const placeholder = detected && isPlaceholderScript(command, ctx.currentCwd);
    const sandboxMode = resolveEffectiveSandboxMode(ctx.aiConfig);
    const allowNetwork = ctx.aiConfig.sandboxAllowNetwork ?? sandboxMode !== 'read-only';
    const execute = async (escalated: boolean) => {
      ctx.signal.throwIfAborted();
      if (!launched) {
        ctx.onProjectCheck?.({ ...step, status: 'pending' });
        launched = true;
      }
      const live = ctx.beginCommand?.(command, escalated);
      try {
        const result = await ctx.workspaceTools.runCommand(command, ctx.currentCwd, ctx.workspaceDir, {
          mode: escalated ? 'danger-full-access' : sandboxMode,
          allowNetwork: escalated || allowNetwork,
          signal: ctx.signal,
          sanitizeOutput: true,
          onOutputChunk: live?.write
        });
        // The original and any separately approved retry have distinct exit evidence.
        ctx.onTerminalLog({
          id: live?.id ?? randomUUID(),
          timestamp: Date.now(),
          cwd: result.newCwd,
          command: sanitizeCommandText(command),
          output: sanitizeCommandText(result.output),
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          sandboxed: result.sandboxed,
          sandboxMode: result.sandboxMode,
          sandboxViolation: result.sandboxViolation,
          timedOut: result.timedOut,
          aborted: result.aborted,
          escalated
        });
        return result;
      } finally {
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

    const detail = res.timedOut
      ? '执行超时。'
      : res.aborted
        ? '执行已取消。'
        : res.exitCode !== 0
          ? undefined
          : placeholder
            ? '当前脚本只输出文字，没有实际执行检查。'
            : (detected === 'test' || kind === 'test') && emptyTestRun(res.output)
              ? '没有找到可执行的测试。'
              : undefined;
    const ok = res.exitCode === 0 && !detail;
    ctx.onProjectCheck?.({
      ...step,
      status: ok ? 'passed' : 'failed',
      uncertain: Boolean(res.timedOut || res.aborted),
      exitCode: res.exitCode,
      durationMs: res.durationMs,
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
