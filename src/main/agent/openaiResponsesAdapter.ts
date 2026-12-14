import type { AIModelConfig, TokenUsage } from '../../shared/types';
import type { LLMStreamResult, LLMToolCall, LLMToolSpec } from './modelRouter';
import { assertModelResponse, modelFetch, streamInterruption } from './modelTransport';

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
  options?: { overrideModel?: string; stream?: boolean; previousResponseId?: string }
): OpenAIResponsesRequestPayload {
  const endpoint = normalizeResponsesEndpoint(cfg.baseUrl);
  const model = options?.overrideModel || cfg.mainModel || 'gpt-5-codex';

  const systemParts: string[] = [];
  const inputItems: Array<Record<string, unknown>> = [];

  for (const msg of messages) {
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
  if (cfg.reasoningEffort) {
    body.reasoning = {
      effort: cfg.reasoningEffort,
      summary: 'auto'
    };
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
  toolCalls: LLMToolCall[];
  usage: TokenUsage;
} {
  let text = '';
  let reasoningSummary = '';
  const toolCalls: LLMToolCall[] = [];
  const output = Array.isArray(payload?.output) ? payload.output : [];

  for (const item of output) {
    if (item?.type === 'message' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part?.type === 'output_text' && typeof part.text === 'string') {
          text += part.text;
        }
      }
    } else if (item?.type === 'reasoning' && Array.isArray(item.summary)) {
      for (const s of item.summary) {
        if (typeof s?.text === 'string') reasoningSummary += (reasoningSummary ? '\n' : '') + s.text;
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

export async function streamOpenAIResponsesChat(
  cfg: AIModelConfig,
  messages: any[],
  tools: LLMToolSpec[],
  onDelta: (delta: string) => void,
  signal?: AbortSignal,
  overrideModel?: string,
  onAccepted?: () => void,
  headersMs?: number,
  fetchImpl?: typeof fetch
): Promise<LLMStreamResult> {
  const req = buildOpenAIResponsesRequest(cfg, messages, tools, {
    overrideModel,
    stream: true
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

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let content = '';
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
        if (type === 'response.output_text.delta' && typeof ev.delta === 'string') {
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
    usage: latestUsage
  };
}
