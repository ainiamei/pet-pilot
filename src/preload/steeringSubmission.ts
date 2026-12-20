import {
  isSteeringRequest,
  parseSteeringReceipt,
  type SteeringRequest,
  type SteeringResult
} from '../shared/steeringReceipt';

type Invoke = (
  channel: 'pilot:steer-run' | 'pilot:steer-receipt',
  input: SteeringRequest
) => Promise<unknown>;

/** A lost acknowledgement may follow a successful write. Only query the same request. */
export function createSteeringSender(invoke: Invoke, timeoutMs = 8000, lookupMs = 3000) {
  const pending = new Map<string, { input: SteeringRequest; result: Promise<SteeringResult> }>();
  async function request(input: SteeringRequest, lookup: boolean) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const reply = await Promise.race([
        invoke(lookup ? 'pilot:steer-receipt' : 'pilot:steer-run', { ...input }),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), lookup ? lookupMs : timeoutMs);
        })
      ]);
      return parseSteeringReceipt(reply, input, lookup);
    } catch {
      // IPC errors can include private main-process paths or payloads.
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  async function lookup(input: SteeringRequest, checkOnly: boolean): Promise<SteeringResult> {
    const found = await request(input, true);
    if (found?.ok || (checkOnly && found?.notFound)) return found;
    return { ok: false, uncertain: true, error: '无法确认补充是否送达，没有重新发送。请稍后核对。' };
  }

  return async (
    sessionId: string,
    instruction: string,
    assistantMessageId: string,
    requestId: string,
    checkOnly = false
  ): Promise<SteeringResult> => {
    const input = { sessionId, instruction, assistantMessageId, requestId };
    if (typeof checkOnly !== 'boolean' || !isSteeringRequest(input))
      return { ok: false, error: '补充内容或目标无效。' };
    if (checkOnly) return lookup(input, true);
    const prior = pending.get(requestId);
    if (prior) {
      if (
        prior.input.sessionId !== sessionId ||
        prior.input.assistantMessageId !== assistantMessageId ||
        prior.input.instruction !== instruction
      ) {
        return { ok: false, error: '这条补充的目标或内容已变化。' };
      }
      return prior.result;
    }
    const result = request(input, false).then((reply) => reply ?? lookup(input, false));
    pending.set(requestId, { input, result });
    try {
      return await result;
    } finally {
      pending.delete(requestId);
    }
  };
}
