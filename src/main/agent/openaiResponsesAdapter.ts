import type { AIModelConfig, TokenUsage } from '../../shared/types';
import type { ThinkingBlock } from './adaptiveThinking';
import type { LLMStreamResult, LLMToolCall, LLMToolSpec } from './modelRouter';
import { assertModelResponse, modelFetch, modelStreamReader, streamInterruption } from './modelTransport';

export interface OpenAIResponsesRequestOptions {
  overrideModel?: string;
  stream?: boolean;
  previousResponseId?: string;
  promptCacheKey?: string;
  includeEncryptedReasoning?: boolean;
  deltaOnly?: boolean;
  store?: boolean;
}

/**
 * When continuing a stateful OpenAI Responses chain (`previous_response_id`),
 * slices only the trailing delta messages after the last assistant turn so we do not
 * re-send already-persisted conversation history.
 */
export function sliceIncrementalMessagesForResponses(messages: any[]): any[] {
  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'assistant') {
      lastAssistantIdx = i;
      break;
    }
  }
  if (lastAssistantIdx < 0) return messages;
  const systemMsgs = messages.filter((m) => m?.role === 'system');
  const trailing = messages.slice(lastAssistantIdx + 1).filter((m) => m?.role !== 'system');
  return trailing.length > 0 ? [...systemMsgs, ...trailing] : messages;
}

export interface OpenAIResponsesRequestPayload {
  endpoint: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function normalizeResponsesEndpoint(rawBaseUrl?: string): string {
  const base = (rawBaseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
  if (base.endsWith('/responses')) return base;
  if (base.endsWith('/chat/completions')) return base.replace(/\/chat\/completions$/, '/responses');
  if (base.endsWith('/v1')) return `${base}/responses`;
  return `${base}/v1/responses`;
}

function convertUserContentToResponsesParts(content: unknown): Array<Record<string, unknown>> {
  if (typeof content === 'string') {
    return [{ type: 'input_text', text: content || ' ' }];
  }
  if (Array.isArray(content)) {
    const parts: Array<Record<string, unknown>> = [];
    for (const item of content) {
      if (item?.type === 'text' && typeof item.text === 'string') {
        parts.push({ type: 'input_text', text: item.text });
      } else if (item?.type === 'image_url' && typeof item?.image_url?.url === 'string') {
        parts.push({ type: 'input_image', image_url: item.image_url.url });
      }
    }
    return parts.length ? parts : [{ type: 'input_text', text: ' ' }];
  }
  return [{ type: 'input_text', text: String(content ?? '') }];
}

/**
 * Translates OpenAI chat-completions messages + tool definitions into an OpenAI
 * native `/v1/responses` payload (used by Codex CLI for GPT-5 / GPT-5-Codex / o3 / o4-mini).
 */
export function buildOpenAIResponsesRequest(
  cfg: Pick<AIModelConfig, 'baseUrl' | 'apiKey' | 'mainModel' | 'reasoningEffort' | 'workspaceId'>,
  messages: any[],
  tools: LLMToolSpec[],
  options?: OpenAIResponsesRequestOptions
): OpenAIResponsesRequestPayload {
  const endpoint = normalizeResponsesEndpoint(cfg.baseUrl);
  const model = options?.overrideModel || cfg.mainModel || 'gpt-5-codex';

  const effectiveMessages =
    options?.previousResponseId && options?.deltaOnly !== false
      ? sliceIncrementalMessagesForResponses(messages)
      : messages;

  const systemParts: string[] = [];
  const inputItems: Array<Record<string, unknown>> = [];

  for (const msg of effectiveMessages) {
    if (!msg) continue;
    if (msg.role === 'system') {
      const txt = typeof msg.content === 'string' ? msg.content.trim() : '';
      if (txt) systemParts.push(txt);
      continue;
    }

    if (msg.role === 'user') {
      inputItems.push({
        type: 'message',
        role: 'user',
        content: convertUserContentToResponsesParts(msg.content)
      });
      continue;
    }

    if (msg.role === 'assistant') {
      if (Array.isArray(msg.thinkingBlocks)) {
        for (const tb of msg.thinkingBlocks as ThinkingBlock[]) {
          if (tb?.signature && (tb.provider === 'openai' || !tb.provider)) {
            inputItems.push({
              type: 'reasoning',
              encrypted_content: tb.signature,
              ...(tb.thinking ? { summary: [{ type: 'summary_text', text: tb.thinking }] } : { summary: [] })
            });
          }
        }
      }
      if (typeof msg.content === 'string' && msg.content.trim()) {
        inputItems.push({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: msg.content }]
        });
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          const callId = String(tc?.id || `call_${inputItems.length}`);
          const name = String(tc?.function?.name || '');
          const argsStr =
            typeof tc?.function?.arguments === 'string'
              ? tc.function.arguments
              : JSON.stringify(tc?.function?.arguments ?? {});
          if (name) {
            inputItems.push({
              type: 'function_call',
              call_id: callId,
              name,
              arguments: argsStr
            });
          }
        }
      }
      continue;
    }

    if (msg.role === 'tool') {
      inputItems.push({
        type: 'function_call_output',
        call_id: String(msg.tool_call_id || `call_${inputItems.length}`),
        output: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '')
      });
    }
  }

  const body: Record<string, unknown> = {
    model,
    stream: options?.stream !== false,
    input: inputItems.length ? inputItems : [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Continue.' }] }]
  };

  if (systemParts.length > 0) {
    body.instructions = systemParts.join('\n\n');
  }
  if (options?.previousResponseId) {
    body.previous_response_id = options.previousResponseId;
  }
  if (options?.promptCacheKey?.trim()) {
    body.prompt_cache_key = options.promptCacheKey.trim();
  }
  if (typeof options?.store === 'boolean') {
    body.store = options.store;
  }
  if (cfg.reasoningEffort) {
    body.reasoning = {
      effort: cfg.reasoningEffort,
      summary: 'auto'
    };
  }
  if (options?.includeEncryptedReasoning || Boolean(cfg.reasoningEffort)) {
    body.include = ['reasoning.encrypted_content'];
  }
  if (tools.length > 0) {
    body.tools = tools.map((t) => ({
      type: 'function',
      name: t.function.name,
      description: t.function.description || '',
      parameters: t.function.parameters || { type: 'object', properties: {} }
    }));
    body.tool_choice = 'auto';
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  };
  if (cfg.apiKey?.trim()) {
    headers.Authorization = `Bearer ${cfg.apiKey.trim()}`;
  }
  if (cfg.workspaceId?.trim()) {
    headers['OpenAI-Project'] = cfg.workspaceId.trim();
  }

  return { endpoint, headers, body };
}

export function extractOpenAIResponsesPayload(payload: any): {
  responseId?: string;
  text: string;
  reasoningSummary: string;
  thinkingBlocks: ThinkingBlock[];
  toolCalls: LLMToolCall[];
  usage: TokenUsage;
} {
  let text = '';
  let reasoningSummary = '';
  const thinkingBlocks: ThinkingBlock[] = [];
  const toolCalls: LLMToolCall[] = [];
  const output = Array.isArray(payload?.output) ? payload.output : [];

  for (const item of output) {
    if (item?.type === 'message' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part?.type === 'output_text' && typeof part.text === 'string') {
          text += part.text;
        }
      }
    } else if (item?.type === 'reasoning') {
      let itemText = '';
      if (Array.isArray(item.summary)) {
        for (const s of item.summary) {
          if (typeof s?.text === 'string') {
            itemText += (itemText ? '\n' : '') + s.text;
            reasoningSummary += (reasoningSummary ? '\n' : '') + s.text;
          }
        }
      }
      if (itemText || typeof item.encrypted_content === 'string') {
        thinkingBlocks.push({
          type: itemText ? 'thinking' : 'redacted_thinking',
          thinking: itemText || undefined,
          signature: typeof item.encrypted_content === 'string' ? item.encrypted_content : undefined,
          provider: 'openai'
        });
      }
    } else if (item?.type === 'function_call' && typeof item.name === 'string') {
      toolCalls.push({
        id: String(item.call_id || item.id || `resp_call_${toolCalls.length}`),
        name: item.name,
        argumentsJson: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {})
      });
    }
  }

  if (!text && typeof payload?.output_text === 'string') {
    text = payload.output_text;
  }

  const u = payload?.usage || {};
  const promptTokens = Number(u.input_tokens) || 0;
  const completionTokens = Number(u.output_tokens) || 0;
  const totalTokens = Number(u.total_tokens) || promptTokens + completionTokens;
  const cachedTokens = Number(u.input_tokens_details?.cached_tokens) || 0;

  return {
    responseId: typeof payload?.id === 'string' ? payload.id : undefined,
    text,
    reasoningSummary,
    thinkingBlocks,
    toolCalls,
    usage: {
      promptTokens,
      completionTokens,
      totalTokens,
      ...(cachedTokens > 0 ? { cachedTokens } : {}),
      estimated: totalTokens === 0
    }
  };
}

/**
 * Invokes OpenAI `/v1/responses/compact` to compress a long stateful response chain server-side.
 * Gracefully returns `{ ok: false }` if the upstream proxy does not support `/responses/compact`.
 */
export async function compactOpenAIResponsesChain(
  cfg: Pick<AIModelConfig, 'baseUrl' | 'apiKey' | 'mainModel' | 'workspaceId'>,
  previousResponseId: string,
  fetchImpl?: typeof fetch
): Promise<{ ok: boolean; responseId?: string; error?: string }> {
  const endpoint = `${normalizeResponsesEndpoint(cfg.baseUrl)}/compact`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cfg.apiKey?.trim()) headers.Authorization = `Bearer ${cfg.apiKey.trim()}`;
  if (cfg.workspaceId?.trim()) headers['OpenAI-Project'] = cfg.workspaceId.trim();
  const doFetch = fetchImpl || fetch;
  try {
    const res = await doFetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: cfg.mainModel || 'gpt-5-codex',
        previous_response_id: previousResponseId
      })
    });
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}` };
    }
    const data: any = await res.json();
    const nextId = typeof data?.id === 'string' ? data.id : undefined;
    return nextId ? { ok: true, responseId: nextId } : { ok: false, error: 'missing compacted response id' };
  } catch (err: any) {
    return { ok: false, error: err?.message || String(err) };
  }
}

export async function streamOpenAIResponsesChat(
  cfg: AIModelConfig,
  messages: any[],
  tools: LLMToolSpec[],
  onDelta: (delta: string) => void,
  signal?: AbortSignal,
  overrideModel?: string,
  onAccepted?: () => void,
  headersMs?: number,
  fetchImpl?: typeof fetch,
  extra?: Pick<OpenAIResponsesRequestOptions, 'previousResponseId' | 'promptCacheKey' | 'includeEncryptedReasoning'>
): Promise<LLMStreamResult> {
  const req = buildOpenAIResponsesRequest(cfg, messages, tools, {
    overrideModel,
    stream: true,
    previousResponseId: extra?.previousResponseId,
    promptCacheKey: extra?.promptCacheKey,
    includeEncryptedReasoning: extra?.includeEncryptedReasoning ?? true
  });

  const res = fetchImpl
    ? await fetchImpl(req.endpoint, {
        method: 'POST',
        headers: req.headers,
        body: JSON.stringify(req.body),
        signal
      })
    : await modelFetch(
        req.endpoint,
        {
          method: 'POST',
          headers: req.headers,
          body: JSON.stringify(req.body),
          signal
        },
        undefined,
        headersMs
      );

  await assertModelResponse(res);
  onAccepted?.();
  if (!res.body) throw streamInterruption();

  const reader = modelStreamReader(res, signal);
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let content = '';
  let responseId: string | undefined;
  let thinkingBlocks: ThinkingBlock[] = [];
  const pendingCalls = new Map<string, { id: string; name: string; args: string }>();
  const finalizedCalls: LLMToolCall[] = [];
  let latestUsage: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, estimated: true };

  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() + '\n' : decoder.decode(value, { stream: true });
      let nlIdx: number;
      while ((nlIdx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nlIdx).trim();
        buffer = buffer.slice(nlIdx + 1);
        if (!line.startsWith('data:')) continue;
        const jsonStr = line.slice(5).trim();
        if (!jsonStr || jsonStr === '[DONE]') continue;
        let ev: any;
        try {
          ev = JSON.parse(jsonStr);
        } catch {
          continue;
        }

        const type = String(ev?.type || '');
        if (type === 'response.created' && typeof ev?.response?.id === 'string') {
          responseId = ev.response.id;
        } else if (type === 'response.output_text.delta' && typeof ev.delta === 'string') {
          content += ev.delta;
          onDelta(ev.delta);
        } else if (type === 'response.output_item.added' && ev.item?.type === 'function_call') {
          const itemId = String(ev.item.id || ev.item.call_id || `fc_${pendingCalls.size}`);
          pendingCalls.set(itemId, {
            id: String(ev.item.call_id || itemId),
            name: String(ev.item.name || ''),
            args: typeof ev.item.arguments === 'string' ? ev.item.arguments : ''
          });
        } else if (type === 'response.function_call_arguments.delta' && typeof ev.delta === 'string') {
          const itemId = String(ev.item_id || '');
          const slot = pendingCalls.get(itemId);
          if (slot) slot.args += ev.delta;
        } else if (type === 'response.output_item.done' && ev.item?.type === 'function_call') {
          const itemId = String(ev.item.id || ev.item.call_id || '');
          const slot = pendingCalls.get(itemId);
          pendingCalls.delete(itemId);
          finalizedCalls.push({
            id: String(ev.item.call_id || slot?.id || itemId || `fc_${finalizedCalls.length}`),
            name: String(ev.item.name || slot?.name || ''),
            argumentsJson:
              typeof ev.item.arguments === 'string' && ev.item.arguments.length > 0
                ? ev.item.arguments
                : slot?.args || '{}'
          });
        } else if (type === 'response.completed' && ev.response) {
          const extracted = extractOpenAIResponsesPayload(ev.response);
          if (extracted.responseId) responseId = extracted.responseId;
          if (extracted.thinkingBlocks.length > 0) thinkingBlocks = extracted.thinkingBlocks;
          if (extracted.usage.totalTokens > 0) latestUsage = extracted.usage;
          if (!content && extracted.text) {
            content = extracted.text;
            onDelta(extracted.text);
          }
          if (finalizedCalls.length === 0 && extracted.toolCalls.length > 0) {
            finalizedCalls.push(...extracted.toolCalls);
          }
        }
      }
      if (done) break;
    }
  } finally {
    reader.releaseLock();
  }

  for (const leftover of pendingCalls.values()) {
    if (leftover.name) {
      finalizedCalls.push({
        id: leftover.id,
        name: leftover.name,
        argumentsJson: leftover.args || '{}'
      });
    }
  }

  return {
    content,
    toolCalls: finalizedCalls,
    usage: latestUsage,
    ...(responseId ? { responseId } : {}),
    ...(thinkingBlocks.length > 0 ? { thinkingBlocks } : {})
  };
}
