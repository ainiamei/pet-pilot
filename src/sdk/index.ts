import {
  runHeadlessCodexAgent,
  type HeadlessAgentEvent,
  type HeadlessAgentOptions,
  type HeadlessAgentResult
} from '../main/agent/headlessAgentEngine';
import { mapClaudePermissionModeToCodex, type ClaudePermissionMode } from '../main/agent/execPolicy';

export { runPetPilotDoctor, formatDoctorReport } from '../main/agent/doctorDiagnostics';
export { preparePatchHunkReview, applySelectiveHunkDecisions } from '../main/agent/hunkApprovalEngine';
export { TurnRewindManager } from '../main/agent/turnRewindEngine';
export { BackgroundSubagentManager } from '../main/agent/backgroundSubagentManager';
export { LspBridgeManager, LspStdioClient } from '../main/agent/lspClientBridge';
export { renderInteractiveHtmlReplay } from '../main/agent/htmlSessionReplay';
export type { HeadlessAgentEvent, HeadlessAgentResult };

export interface PetPilotQueryOptions
  extends Omit<HeadlessAgentOptions, 'sandboxMode' | 'onEvent'> {
  permissionMode?: ClaudePermissionMode;
  sandboxMode?: HeadlessAgentOptions['sandboxMode'];
}

/**
 * Programmable TypeScript Agent SDK (`for await (const ev of query({...}))`)
 * mirroring `@anthropic-ai/claude-agent-sdk` and `@openai/codex-sdk`.
 * Yields real-time structured events (`session.started`, `thinking`, `tool.call`,
 * `tool.result`, `patch.applied`, `turn.completed`) and resolves with `HeadlessAgentResult`.
 */
export async function* query(
  opts: PetPilotQueryOptions
): AsyncGenerator<HeadlessAgentEvent, HeadlessAgentResult, void> {
  const mappedSandbox = opts.permissionMode
    ? mapClaudePermissionModeToCodex(opts.permissionMode).sandboxMode
    : opts.sandboxMode || 'workspace-write';

  const queue: HeadlessAgentEvent[] = [];
  let notify: (() => void) | null = null;
  let finished = false;
  let finalResult: HeadlessAgentResult | undefined;
  let fatalError: unknown = null;

  const pushEvent = (ev: HeadlessAgentEvent) => {
    queue.push(ev);
    if (notify) {
      const fn = notify;
      notify = null;
      fn();
    }
  };

  const runPromise = runHeadlessCodexAgent({
    ...opts,
    sandboxMode: mappedSandbox,
    onEvent: pushEvent
  })
    .then((res) => {
      finalResult = res;
    })
    .catch((err) => {
      fatalError = err;
    })
    .finally(() => {
      finished = true;
      if (notify) {
        const fn = notify;
        notify = null;
        fn();
      }
    });

  while (!finished || queue.length > 0) {
    if (queue.length > 0) {
      yield queue.shift()!;
    } else if (!finished) {
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
    }
  }

  await runPromise;
  if (fatalError) throw fatalError;
  return finalResult!;
}

/**
 * Convenience helper that executes `query()` to completion and returns the final
 * structured `HeadlessAgentResult` including cost attribution & events.
 */
export async function runQuery(opts: PetPilotQueryOptions): Promise<HeadlessAgentResult> {
  const gen = query(opts);
  while (true) {
    const step = await gen.next();
    if (step.done) return step.value;
  }
}
