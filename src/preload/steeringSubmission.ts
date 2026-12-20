import { isSteeringRequest, type SteeringRequest, type SteeringResult } from '../shared/steeringReceipt';

type Invoke = (
  channel: 'pilot:steer-run' | 'pilot:steer-receipt',
  input: SteeringRequest
) => Promise<unknown>;
const successFields = new Set([
  'ok',
  'requestId',
  'sessionId',
  'assistantMessageId',
  'active',
  'queued',
  'recovered',
  'applied'
]);

function receipt(value: unknown, input: SteeringRequest, lookup: boolean): SteeringResult | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return;
  const fields = Object.keys(value);
  if (!('ok' in value)) return;
  if (value.ok === false) {
    if (!('error' in value) || typeof value.error !== 'string' || !value.error.trim()) return;
    if (!lookup && fields.length === 2) return { ok: false, error: value.error };
    if (lookup && fields.length === 3 && 'notFound' in value && value.notFound === true) {
      return { ok: false, notFound: true, error: '暂未查到这条补充，没有重新发送。' };
    }
    return;
  }
  if (
    value.ok !== true ||
    !fields.every((key) => successFields.has(key)) ||
    !('requestId' in value) ||
    value.requestId !== input.requestId ||
    !('sessionId' in value) ||
    value.sessionId !== input.sessionId ||
    !('assistantMessageId' in value) ||
    value.assistantMessageId !== input.assistantMessageId ||
    !('active' in value) ||
    typeof value.active !== 'boolean' ||
    !('queued' in value) ||
    typeof value.queued !== 'number' ||
    !Number.isSafeInteger(value.queued) ||
    value.queued < 0
  )
    return;
  const recovered = 'recovered' in value ? value.recovered : undefined;
  const applied = 'applied' in value ? value.applied : undefined;
  if ((lookup || !value.active) && recovered !== true) return;
  if (recovered !== undefined && typeof recovered !== 'boolean') return;
  if (applied !== undefined && typeof applied !== 'boolean') return;
  return {
    ok: true,
    requestId: input.requestId,
    sessionId: input.sessionId,
    assistantMessageId: input.assistantMessageId,
    active: value.active,
    queued: value.queued,
    ...(recovered !== undefined && { recovered }),
    ...(applied !== undefined && { applied })
  };
}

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
      return receipt(reply, input, lookup);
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
