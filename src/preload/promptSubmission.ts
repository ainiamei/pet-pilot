type Payload = Record<string, unknown>;
type Invoke = (channel: string, input: Payload) => Promise<unknown>;

function record(value: unknown): value is Payload {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim());
}

function matches(input: Payload, result: unknown, lookup: boolean): result is Payload {
  if (
    !record(result) ||
    result.ok !== true ||
    input.requestId !== result.requestId ||
    !nonempty(result.sessionId) ||
    !nonempty(result.executionId)
  )
    return false;
  const isolated = input.mode === 'background' || input.mode === 'deep_research';
  if (input.sessionId && !isolated && input.sessionId !== result.sessionId) return false;
  if (lookup && result.recovered !== true) return false;
  if (result.recovered === true) {
    if (
      typeof result.status !== 'string' ||
      !['queued', 'running', 'waiting', 'completed', 'failed', 'cancelled'].includes(result.status)
    )
      return false;
    if (
      result.session !== undefined &&
      (!record(result.session) ||
        result.session.id !== result.sessionId ||
        !Array.isArray(result.session.messages))
    )
      return false;
  }
  return true;
}

function pending(interrupted = false) {
  return {
    ok: false,
    uncertain: true,
    error: (interrupted ? '提交中断' : '未收到匹配的任务回执') + '，请核对原会话。重试会先查询原任务。'
  };
}

async function bounded(action: Promise<unknown>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      action,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('receipt_timeout')), ms);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

interface Attempt {
  requestId: string;
  active?: Promise<unknown>;
}

interface SubmissionIdentity {
  requestId: string;
  recover: boolean;
}

function validIdentity(value: unknown): value is SubmissionIdentity {
  return (
    record(value) &&
    Object.keys(value).length === 2 &&
    Object.hasOwn(value, 'requestId') &&
    Object.hasOwn(value, 'recover') &&
    typeof value.recover === 'boolean' &&
    typeof value.requestId === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.requestId)
  );
}

/**
 * One logical send owns an ID until acknowledged. A timeout may mean the task
 * is already running. Only a later explicit retry can submit again, with that ID.
 */
export function createPromptSender(invoke: Invoke, timeoutMs = 8000, lookupMs = 3000) {
  const attempts = new Map<string, Attempt>();

  const lookup = async (input: Payload) => {
    try {
      const result = await bounded(invoke('pilot:prompt-receipt', input), lookupMs);
      if (matches(input, result, true)) return result;
      // Only the main process's explicit miss permits another dispatch.
      if (
        record(result) &&
        result.ok === false &&
        result.notFound === true &&
        Object.keys(result).length === 2
      )
        return null;
    } catch {
      // A missing bridge or a timeout cannot be treated as proof of non-delivery.
    }
    return pending(true);
  };

  async function deliver(
    key: string,
    input: Payload,
    lookupFirst: boolean,
    draft: string,
    checkOnly: boolean
  ) {
    const confirm = (receipt: Payload) => {
      if (receipt.sessionMissing === true) {
        return { ok: false, error: '原任务已登记，但会话已删除。没有重新执行，请先核对操作结果。' };
      }
      if (receipt.ok === true) attempts.delete(key);
      return receipt;
    };
    if (lookupFirst) {
      const prior = await lookup(input);
      if (prior) return confirm(prior);
      if (checkOnly)
        return { ok: false, uncertain: true, error: '暂未查到这条消息，没有重新发送。请稍后再查或重试。' };
    } else if (
      draft.startsWith('workbench:') &&
      input.mode !== 'plan' &&
      nonempty(input.sessionId) &&
      typeof input.prompt === 'string' &&
      !/^\/plan(?:\s|$)/i.test(input.prompt.trim())
    ) {
      // Keep the pre-turn rewind snapshot in order, but never create another on lookup.
      void invoke('pilot:turn-checkpoint-record', {
        sessionId: input.sessionId,
        label: input.prompt.slice(0, 80)
      }).catch(() => {});
    }
    let interrupted = false;
    try {
      const result = await bounded(invoke('pilot:send-prompt', input), timeoutMs);
      if (matches(input, result, false)) return confirm(result);
      if (record(result) && result.ok === false && nonempty(result.error) && result.uncertain !== true) {
        attempts.delete(key);
        return result;
      }
    } catch {
      interrupted = true;
    }
    const recovered = await lookup(input);
    return recovered?.ok === true ? confirm(recovered) : pending(interrupted);
  }

  return async (
    params: unknown,
    draft?: string,
    checkOnly = false,
    identity?: SubmissionIdentity
  ): Promise<unknown> => {
    if (!record(params) || typeof checkOnly !== 'boolean') return { ok: false, error: '发送参数无效。' };
    // Existing non-composer clients can supply their own durable request ID.
    if (draft === undefined && !checkOnly && identity === undefined)
      return invoke('pilot:send-prompt', params);
    if (!nonempty(draft) || 'requestId' in params || (identity !== undefined && !validIdentity(identity)))
      return { ok: false, error: '提交标识无效。' };
    const key = JSON.stringify([draft, identity?.requestId, params], (_name, value: unknown) =>
      record(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((name) => [name, value[name]])
          )
        : value
    );
    const prior = attempts.get(key);
    if (checkOnly && !prior && !identity) return { ok: false, error: '未找到待核对的提交，没有重新发送。' };
    if (prior?.active) return prior.active;
    const attempt = prior ?? { requestId: identity?.requestId ?? crypto.randomUUID() };
    attempts.set(key, attempt);
    const input = { ...params, requestId: attempt.requestId };
    const lookupFirst = checkOnly || Boolean(prior) || identity?.recover === true;
    attempt.active = deliver(key, input, lookupFirst, draft, checkOnly);
    try {
      return await attempt.active;
    } finally {
      delete attempt.active;
    }
  };
}
