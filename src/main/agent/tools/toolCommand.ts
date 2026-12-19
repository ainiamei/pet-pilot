import type { ToolExecutionContext } from './builtinTools';
import { type CheckEvent, commandKind, emptyTestRun } from '../projectVerification';
import { isPlaceholderScript } from '../projectContext';
import { resolveEffectiveSandboxMode } from '../execPolicy';
import { runCommandWithSandboxEscalation } from '../sandboxEscalation';

export async function runToolCommand(command: string, ctx: ToolExecutionContext, kind?: CheckEvent['kind']) {
  const step = { command, kind, cwd: ctx.currentCwd };
  ctx.signal.throwIfAborted();
  ctx.onProjectCheck?.({ ...step, status: 'pending' });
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
    const res = await runCommandWithSandboxEscalation({
      command,
      signal: ctx.signal,
      cwd: ctx.currentCwd,
      workspaceDir: ctx.workspaceDir,
      sandboxMode,
      allowNetwork,
      runSandboxed: () =>
        ctx.workspaceTools.runCommand(command, ctx.currentCwd, ctx.workspaceDir, {
          mode: sandboxMode,
          allowNetwork,
          signal: ctx.signal
        }),
      runEscalated: () =>
        ctx.workspaceTools.runCommand(command, ctx.currentCwd, ctx.workspaceDir, {
          mode: 'danger-full-access',
          allowNetwork: true,
          signal: ctx.signal
        }),
      requestEscalation: ctx.authorizeSandboxEscalation
    });

    ctx.onTerminalLog({
      id: `term_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      timestamp: Date.now(),
      cwd: res.newCwd,
      command,
      output: res.output,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      sandboxed: res.sandboxed,
      sandboxMode: res.sandboxMode,
      sandboxViolation: res.sandboxViolation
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
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      detail
    });
    return {
      ...res,
      output: detail ? res.output + '\n' + detail : res.output,
      ok,
      sandboxMode: res.sandboxMode ?? sandboxMode,
      allowNetwork
    };
  } catch (error) {
    ctx.onProjectCheck?.({
      ...step,
      status: 'failed',
      detail: ctx.signal.aborted ? '执行已取消。' : '未取得有效的退出状态。'
    });
    throw error;
  }
}
