import type { AIModelConfig, AppSettings, ModelProfile, TokenUsage } from '../../shared/types';
import type { ThinkingBlock } from './adaptiveThinking';
import { assertModelResponse, modelFetch, modelStreamReader, streamInterruption } from './modelTransport';
import type { LLMStreamResult, LLMToolCall, LLMToolSpec } from './modelRouter';

export interface AnthropicRequestPayload {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function parseDataUrlImage(url: string): { mediaType: string; data: string } | null {
  const m = /^data:(image\/(?:png|jpeg|gif|webp));base64,(.+)$/i.exec(url.trim());
  if (!m) return null;
  return { mediaType: m[1].toLowerCase(), data: m[2] };
}

function normalizeUserContentToAnthropicBlocks(content: unknown): Array<Record<string, unknown>> {
  if (typeof content === 'string') {
    return content ? [{ type: 'text', text: content }] : [];
  }
  if (!Array.isArray(content)) return [];
  const blocks: Array<Record<string, unknown>> = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string' && part.text) {
      blocks.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url' && typeof part.image_url?.url === 'string') {
      const parsed = parseDataUrlImage(part.image_url.url);
      if (parsed) {
        blocks.push({
          type: 'image',
          source: { type: 'base64', media_type: parsed.mediaType, data: parsed.data }
        });
      }
    }
  }
  return blocks;
}

/**
 * Translates OpenAI-style chat messages + tool specs into a native Anthropic `/v1/messages` request
 * with automatic Prompt Caching (`cache_control: { type: 'ephemeral' }`) on system & tools.
 */
export function buildAnthropicMessagesRequest(
  cfg: AIModelConfig,
  messages: Array<Record<string, any>>,
  tools: LLMToolSpec[],
  overrideModel?: string
): AnthropicRequestPayload {
  const base = (cfg.baseUrl || 'https://api.anthropic.com').replace(/\/+$/, '');
  const url = base.endsWith('/messages')
    ? base
    : base.endsWith('/v1')
      ? `${base}/messages`
      : `${base}/v1/messages`;

  const systemParts: string[] = [];
  const anthropicMessages: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> = [];

  const pushTurn = (role: 'user' | 'assistant', blocks: Array<Record<string, unknown>>) => {
    if (blocks.length === 0) return;
    const prev = anthropicMessages[anthropicMessages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      anthropicMessages.push({ role, content: [...blocks] });
    }
  };

  for (const msg of messages) {
    if (!msg) continue;
    if (msg.role === 'system') {
      const txt = typeof msg.content === 'string' ? msg.content.trim() : '';
      if (txt) systemParts.push(txt);
      continue;
    }

    if (msg.role === 'tool') {
      pushTurn('user', [
        {
          type: 'tool_result',
          tool_use_id: String(msg.tool_call_id || `tool_${anthropicMessages.length}`),
          content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '')
        }
      ]);
      continue;
    }

    if (msg.role === 'assistant') {
      const blocks: Array<Record<string, unknown>> = [];
      // Preserve Extended Thinking + signature blocks verbatim BEFORE text/tool_use as required by Anthropic API
      if (Array.isArray(msg.thinkingBlocks)) {
        for (const tb of msg.thinkingBlocks as ThinkingBlock[]) {
          if (tb?.type === 'thinking' && typeof tb.thinking === 'string') {
            blocks.push({
              type: 'thinking',
              thinking: tb.thinking,
              ...(tb.signature ? { signature: tb.signature } : {})
            });
          } else if (tb?.type === 'redacted_thinking' && typeof tb.data === 'string') {
            blocks.push({ type: 'redacted_thinking', data: tb.data });
          }
        }
      }
      if (typeof msg.content === 'string' && msg.content.trim()) {
        blocks.push({ type: 'text', text: msg.content });
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          let input: Record<string, unknown> = {};
          try {
            const parsed = JSON.parse(tc.function?.arguments || '{}');
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) input = parsed;
          } catch {
            input = {};
          }
          blocks.push({
            type: 'tool_use',
            id: String(tc.id || `toolu_${blocks.length}`),
            name: String(tc.function?.name || ''),
            input
          });
        }
      }
      pushTurn('assistant', blocks);
      continue;
    }

    if (msg.role === 'user') {
      pushTurn('user', normalizeUserContentToAnthropicBlocks(msg.content));
    }
  }

  // Ensure conversation starts with a user message as required by Anthropic API
  if (anthropicMessages.length === 0 || anthropicMessages[0].role !== 'user') {
    anthropicMessages.unshift({ role: 'user', content: [{ type: 'text', text: 'Continue.' }] });
  }

  const anthropicTools = tools.map((t, idx) => ({
    name: t.function.name,
    description: t.function.description || '',
    input_schema: t.function.parameters || { type: 'object', properties: {} },
    ...(idx === tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {})
  }));

  const model = overrideModel || cfg.mainModel || 'claude-sonnet-4-5';
  const maxTokens = cfg.reasoningEffort === 'high' ? 8192 : cfg.reasoningEffort === 'low' ? 2048 : 4096;

  const body: Record<string, unknown> = {
    model,
    max_tokens: maxTokens,
    stream: true,
    messages: anthropicMessages
  };

  if (systemParts.length > 0) {
    body.system = [
      {
        type: 'text',
        text: systemParts.join('\n\n'),
        cache_control: { type: 'ephemeral' }
      }
    ];
  }

  if (anthropicTools.length > 0) {
    body.tools = anthropicTools;
  }

  if (cfg.reasoningEffort === 'high') {
    body.thinking = { type: 'enabled', budget_tokens: 4096 };
  } else {
    body.temperature = tools.length ? 0.2 : 0.4;
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01'
  };
  if (cfg.apiKey) headers['x-api-key'] = cfg.apiKey;

  return { url, headers, body };
}

export async function streamAnthropicChat(
  cfg: AIModelConfig,
  messages: Array<Record<string, any>>,
  tools: LLMToolSpec[],
  onDelta: (delta: string) => void,
  signal?: AbortSignal,
  overrideModel?: string,
  onAccepted?: () => void,
  headersMs?: number,
  fetchImpl?: typeof fetch,
  onThinkingDelta?: (thinkingDelta: string) => void
): Promise<LLMStreamResult> {
  const req = buildAnthropicMessagesRequest(cfg, messages, tools, overrideModel);
  const res = fetchImpl
    ? await fetchImpl(req.url, { method: 'POST', headers: req.headers, body: JSON.stringify(req.body), signal })
    : await modelFetch(req.url, { method: 'POST', headers: req.headers, body: JSON.stringify(req.body), signal }, undefined, headersMs);

  await assertModelResponse(res);
  if (!res.body) throw streamInterruption();

  const reader = modelStreamReader(res, signal);
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let fullContent = '';
  let promptTokens = 0;
  let completionTokens = 0;
  let cachedTokens = 0;
  const toolBlocks = new Map<number, LLMToolCall>();
  const thinkingBlockMap = new Map<number, ThinkingBlock>();

  while (true) {
    const { value, done } = await reader.read();
    buffer += done ? decoder.decode() + '\n' : decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;

      try {
        const ev = JSON.parse(payload);
        if (ev.type === 'message_start' && ev.message?.usage) {
          const u = ev.message.usage;
          promptTokens =
            (u.input_tokens || 0) +
            (u.cache_creation_input_tokens || 0) +
            (u.cache_read_input_tokens || 0);
          if (typeof u.cache_read_input_tokens === 'number' && u.cache_read_input_tokens > 0) {
            cachedTokens = u.cache_read_input_tokens;
          }
        } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'thinking') {
          onAccepted?.();
          thinkingBlockMap.set(ev.index, {
            type: 'thinking',
            thinking: typeof ev.content_block.thinking === 'string' ? ev.content_block.thinking : '',
            signature: typeof ev.content_block.signature === 'string' ? ev.content_block.signature : '',
            provider: 'anthropic'
          });
        } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'redacted_thinking') {
          onAccepted?.();
          thinkingBlockMap.set(ev.index, {
            type: 'redacted_thinking',
            data: typeof ev.content_block.data === 'string' ? ev.content_block.data : '',
            provider: 'anthropic'
          });
        } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
          onAccepted?.();
          toolBlocks.set(ev.index, {
            id: String(ev.content_block.id || `toolu_${ev.index}`),
            name: String(ev.content_block.name || ''),
            argumentsJson: ''
          });
        } else if (ev.type === 'content_block_delta') {
          if (ev.delta?.type === 'thinking_delta' && typeof ev.delta.thinking === 'string') {
            onAccepted?.();
            const tb = thinkingBlockMap.get(ev.index);
            if (tb) tb.thinking = (tb.thinking || '') + ev.delta.thinking;
            onThinkingDelta?.(ev.delta.thinking);
          } else if (ev.delta?.type === 'signature_delta' && typeof ev.delta.signature === 'string') {
            const tb = thinkingBlockMap.get(ev.index);
            if (tb) tb.signature = (tb.signature || '') + ev.delta.signature;
          } else if (ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
            onAccepted?.();
            fullContent += ev.delta.text;
            onDelta(ev.delta.text);
          } else if (ev.delta?.type === 'input_json_delta' && typeof ev.delta.partial_json === 'string') {
            const tb = toolBlocks.get(ev.index);
            if (tb) tb.argumentsJson += ev.delta.partial_json;
          }
        } else if (ev.type === 'message_delta' && ev.usage) {
          if (typeof ev.usage.output_tokens === 'number') {
            completionTokens = ev.usage.output_tokens;
          }
        }
      } catch {
        // ignore partial SSE line
      }
    }
    if (done) break;
  }

  const toolCalls = Array.from(toolBlocks.entries())
    .sort(([a], [b]) => a - b)
    .map(([, tc]) => ({ ...tc, argumentsJson: tc.argumentsJson.trim() || '{}' }))
    .filter((tc) => tc.name.length > 0);
  const thinkingBlocks = Array.from(thinkingBlockMap.entries())
    .sort(([a], [b]) => a - b)
    .map(([, tb]) => tb);

  const usage: TokenUsage = {
    promptTokens: promptTokens || Math.ceil(JSON.stringify(messages).length / 3.2),
    completionTokens: completionTokens || Math.max(5, Math.ceil(fullContent.length / 2.8)),
    totalTokens:
      (promptTokens || Math.ceil(JSON.stringify(messages).length / 3.2)) +
      (completionTokens || Math.max(5, Math.ceil(fullContent.length / 2.8))),
    ...(cachedTokens > 0 ? { cachedTokens } : {}),
    estimated: promptTokens === 0 && completionTokens === 0
  };

  return {
    content: fullContent,
    toolCalls,
    usage,
    bundled: false,
    ...(thinkingBlocks.length > 0 ? { thinkingBlocks } : {})
  };
}

export function upsertModelProfile(
  settings: AppSettings,
  input: Omit<ModelProfile, 'id' | 'updatedAt'> & { id?: string }
): { settings: AppSettings; profile: ModelProfile } {
  const existing = settings.modelProfiles || [];
  const profile: ModelProfile = {
    id: input.id?.trim() || `mp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
    name: input.name.trim() || `${input.provider}:${input.mainModel}`,
    provider: input.provider,
    baseUrl: input.baseUrl.trim(),
    apiKey: input.apiKey,
    mainModel: input.mainModel.trim(),
    coderModel: input.coderModel?.trim() || undefined,
    visionModel: input.visionModel?.trim() || undefined,
    reasoningEffort: input.reasoningEffort,
    updatedAt: Date.now()
  };
  const nextList = [...existing.filter((p) => p.id !== profile.id), profile];
  return {
    profile,
    settings: {
      ...settings,
      modelProfiles: nextList,
      activeModelProfileId: profile.id
    }
  };
}

export function applyModelProfileToSettings(settings: AppSettings, profileId: string): AppSettings {
  const profile = (settings.modelProfiles || []).find((p) => p.id === profileId);
  if (!profile) return settings;
  return {
    ...settings,
    activeModelProfileId: profile.id,
    ai: {
      ...settings.ai,
      provider: profile.provider,
      baseUrl: profile.baseUrl,
      apiKey: profile.apiKey,
      mainModel: profile.mainModel,
      coderModel: profile.coderModel ?? settings.ai.coderModel,
      visionModel: profile.visionModel ?? settings.ai.visionModel,
      reasoningEffort: profile.reasoningEffort ?? settings.ai.reasoningEffort
    }
  };
}

export function deleteModelProfile(settings: AppSettings, profileId: string): AppSettings {
  const nextList = (settings.modelProfiles || []).filter((p) => p.id !== profileId);
  return {
    ...settings,
    modelProfiles: nextList,
    activeModelProfileId: settings.activeModelProfileId === profileId ? undefined : settings.activeModelProfileId
  };
}
