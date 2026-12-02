import { net } from 'electron';
import { AIModelConfig } from '../../shared/types';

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

export async function modelFetch(url: string, init: RequestInit = {}, timeoutMs = 45000): Promise<Response> {
  const timer = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timer]) : timer;
  try {
    return await net.fetch(url, { ...init, signal, credentials: 'omit', bypassCustomProtocolHandlers: true });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    const host = new URL(url).host;
    const detail = error instanceof Error ? error.message : '';
    const code = detail.match(/ERR_[A-Z0-9_]+/)?.[0];
    const diagnosis = timer.aborted || code?.includes('TIMED_OUT') ? '连接超时'
      : code?.includes('NAME_NOT_RESOLVED') ? 'DNS 无法解析域名'
      : code?.includes('PROXY') ? '代理连接失败'
      : code?.includes('CERT') || code?.includes('SSL') ? 'TLS 握手或证书校验失败'
      : code?.includes('CONNECTION_REFUSED') ? '服务拒绝连接'
      : code?.includes('CONNECTION_RESET') || code?.includes('CONNECTION_CLOSED') ? '连接在收到 API 响应前断开'
      : '未收到模型服务响应';
    throw new Error(`模型服务 ${host} ${diagnosis}${code ? `（${code}）` : ''}。请检查 API 地址、网络或系统代理，然后重新检测模型。`);
  }
}

export async function assertModelResponse(response: Response): Promise<void> {
  if (response.ok) return;
  const raw = await response.text().catch(() => '');
  let apiCode = '';
  try {
    const body = JSON.parse(raw);
    apiCode = String(body?.error?.code || body?.error?.type || body?.code || '');
  } catch {}
  const detail = response.status === 401 ? '认证失败，请检查 API Key 与服务地址是否匹配。'
    : /insufficient_quota|arrearage|FreeTierOnly|balance_not_enough/i.test(apiCode) ? '服务额度不足，请检查账户额度。'
    : response.status === 403 ? '访问被拒绝，请检查工作空间和模型权限。'
    : response.status === 404 ? '接口或模型不存在，请检查 API 地址和模型名称。'
    : response.status === 429 ? '服务限流，请稍后重试。'
    : response.status >= 500 ? '模型服务暂时不可用，请稍后重试。'
    : '模型服务拒绝了请求，请检查模型名称及其工具或图像能力。';
  const error = new Error(`HTTP ${response.status} ${detail}`);
  throw Object.assign(error, { status: response.status, apiCode });
}
