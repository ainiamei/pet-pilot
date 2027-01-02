import { AIModelConfig } from '../../shared/types';

function getElectronNetFetch(): ((input: string, init?: any) => Promise<Response>) | null {
  try {
    if (!process.versions?.electron || process.env.ELECTRON_RUN_AS_NODE) return null;
    const electronMod = require('electron');
    return typeof electronMod?.net?.fetch === 'function' ? electronMod.net.fetch.bind(electronMod.net) : null;
  } catch {
    return null;
  }
}

export function modelBaseUrl(config: AIModelConfig): URL {
  const fallback = config.provider === 'ollama'
    ? 'http://127.0.0.1:11434'
    : 'https://dashscope.aliyuncs.com/compatible-mode/v1';
  try {
    const url = new URL(config.baseUrl?.trim() || fallback);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('invalid base URL');
    }
    url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|models|api\/tags)$/, '');
    return url;
  } catch {
    throw new Error('模型服务地址无效，请在设置中填写完整的 http:// 或 https:// API 地址。');
  }
}

export function compatibleModelEndpoint(config: AIModelConfig, route: string): string {
  const url = modelBaseUrl(config);
  const base = url.pathname.replace(/\/$/, '');
  url.pathname = (config.provider === 'ollama' && !base.endsWith('/v1') ? base + '/v1' : base) + route;
  return url.href;
}

// The runtime may release fetch's abort forwarding after returning headers.
// Keep both the deadline and the merged signal alive until the reader closes.
const streamSignals = new WeakMap<Response, { signal: AbortSignal; timer: AbortSignal }>();

export function modelStreamReader(response: Response, caller?: AbortSignal) {
  if (!response.body) throw streamInterruption();
  const reader = response.body.getReader();
  const transport = streamSignals.get(response);
  const signal = transport?.signal ?? caller;
  const cancel = () => {
    // cancel() closes pending reads synchronously, even if the underlying
    // producer never acknowledges its own shutdown.
    void reader.cancel(signal?.reason).catch(() => {});
  };
  if (signal?.aborted) cancel();
  else if (signal) {
    signal.addEventListener('abort', cancel, { once: true });
    const detach = () => signal.removeEventListener('abort', cancel);
    void reader.closed.then(detach, detach);
  }
  return {
    async read() {
      signal?.throwIfAborted();
      const chunk = await reader.read();
      transport?.timer.throwIfAborted();
      signal?.throwIfAborted();
      return chunk;
    },
    cancel,
    releaseLock: () => reader.releaseLock()
  };
}

export async function modelFetch(url: string, init: RequestInit = {}, timeoutMs = 45000, headersMs?: number): Promise<Response> {
  const timer = AbortSignal.timeout(timeoutMs);
  const headerTimer = new AbortController();
  const deadline = headersMs ? setTimeout(() => headerTimer.abort(), headersMs) : undefined;
  const signal = AbortSignal.any([timer, headerTimer.signal, ...(init.signal ? [init.signal] : [])]);
  const track = (response: Response) => {
    if (response.body) streamSignals.set(response, { signal, timer });
    return response;
  };
  try {
    const hostname = new URL(url).hostname;
    if (hostname === '127.0.0.1' || hostname === '[::1]') {
      return track(await fetch(url, { ...init, signal, redirect: 'error' }));
    }
    const electronNetFetch = getElectronNetFetch();
    if (electronNetFetch) {
      return track(await electronNetFetch(url, { ...init, signal, credentials: 'omit', bypassCustomProtocolHandlers: true }));
    }
    return track(await fetch(url, { ...init, signal, redirect: 'follow' }));
  } catch (error) {
    if (init.signal?.aborted) throw error;
    const host = new URL(url).host;
    const detail = error instanceof Error ? error.message : '';
    const code = detail.match(/ERR_[A-Z0-9_]+/)?.[0];
    const diagnosis = timer.aborted || headerTimer.signal.aborted || code?.includes('TIMED_OUT') ? '连接超时'
      : code?.includes('NAME_NOT_RESOLVED') ? 'DNS 无法解析域名'
      : code?.includes('PROXY') ? '代理连接失败'
      : code?.includes('CERT') || code?.includes('SSL') ? 'TLS 握手或证书校验失败'
      : code?.includes('CONNECTION_REFUSED') ? '服务拒绝连接'
      : code?.includes('CONNECTION_RESET') || code?.includes('CONNECTION_CLOSED') ? '连接在收到 API 响应前断开'
      : '未收到模型服务响应';
    throw Object.assign(new Error(`模型服务 ${host} ${diagnosis}${code ? `（${code}）` : ''}。请检查 API 地址、网络或系统代理，然后重新检测模型。`),
      { transportFailure: true });
  } finally {
    clearTimeout(deadline);
  }
}

export function streamInterruption() {
  return Object.assign(new Error('模型响应中断。已收到的工具参数不完整，未执行本轮工具。'), { streamInterrupted: true });
}

export function isModelInterruption(error: unknown): boolean {
  const failure = error as { transportFailure?: boolean; streamInterrupted?: boolean; status?: number } | undefined;
  return Boolean(failure?.transportFailure || failure?.streamInterrupted || Number(failure?.status) >= 500);
}

/** Consume errors once, including HTTP 400 capability negotiation. A cloned
 * response would leave a second branch reading after cancellation. */
export async function modelErrorText(response: Response) {
  if (!response.body) return '';
  const reader = modelStreamReader(response);
  const decoder = new TextDecoder();
  let raw = '';
  let remaining = 64 * 1024;
  try {
    while (remaining > 0) {
      const { value, done } = await reader.read();
      if (done) return raw + decoder.decode();
      raw += decoder.decode(value.subarray(0, remaining), { stream: true });
      remaining -= value.length;
    }
    reader.cancel();
    return raw + decoder.decode();
  } catch {
    streamSignals.get(response)?.signal.throwIfAborted();
    return '';
  } finally {
    reader.releaseLock();
  }
}

export function exceedsContextWindow(detail: string) {
  return /exceed_context_size|context_length_exceeded|maximum context length|available context size|too many tokens|context window|input (?:is )?too long|上下文.{0,20}(?:超|上限|过长)|超出.{0,10}上下文/i.test(detail);
}

export async function assertModelResponse(response: Response, errorText?: string): Promise<void> {
  if (response.ok) return;
  const raw = errorText ?? await modelErrorText(response);
  let apiCode = '';
  try {
    const body = JSON.parse(raw);
    apiCode = String(body?.error?.code || body?.error?.type || body?.code || '');
  } catch {}
  const quotaExhausted = /insufficient.quota|arrearage|FreeTierOnly|balance.not.enough|insufficient.balance|billing.hard.limit|out.of.credits/i
    .test(apiCode) || response.status === 402 || ([400, 403, 429].includes(response.status) &&
      /额度不足|余额不足|免费额度已用完|余额已用尽|exceeded your current quota|out of credits/i.test(raw));
  const contextLengthExceeded =
    response.status === 400 &&
    exceedsContextWindow(raw);
  const detail = response.status === 401 ? '认证失败，请检查 API Key 与服务地址是否匹配。'
    : quotaExhausted ? '服务额度不足，请检查账户额度。'
    : contextLengthExceeded ? '当前会话上下文超出模型窗口上限，请点击「压缩上下文」或新建会话后重试。'
    : response.status === 403 ? '访问被拒绝，请检查工作空间和模型权限。'
    : response.status === 404 ? '接口或模型不存在，请检查 API 地址和模型名称。'
    : response.status === 429 ? '服务限流，请稍后重试。'
    : response.status >= 500 ? '模型服务暂时不可用，请稍后重试。'
    : '模型服务拒绝了请求，请检查模型名称及其工具或图像能力。';
  const error = new Error(`HTTP ${response.status} ${detail}`);
  throw Object.assign(error, { status: response.status, apiCode, quotaExhausted, contextLengthExceeded });
}
