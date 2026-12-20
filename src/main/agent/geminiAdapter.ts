import type { AIModelConfig, TokenUsage } from '../../shared/types';
import type { LLMStreamResult, LLMToolCall, LLMToolSpec } from './modelRouter';
import { assertModelResponse, modelFetch, modelStreamReader, streamInterruption } from './modelTransport';

export interface GeminiRequestPayload {
  endpoint: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/**
 * Gemini's functionDeclaration schema rejects `additionalProperties` and `$schema`.
 * Recursively strips unsupported JSON Schema keywords while preserving types/enums/descriptions.
 */
export function sanitizeSchemaForGemini(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} };
  }
  const src = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === 'additionalProperties' || k === '$schema' || k === 'default' || k === 'const') continue;
    if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
      const cleanProps: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
        cleanProps[pk] = sanitizeSchemaForGemini(pv);
      }
      out.properties = cleanProps;
    } else if (k === 'items' && v && typeof v === 'object') {
      out.items = sanitizeSchemaForGemini(v);
    } else if (k === 'type' && Array.isArray(v)) {
      out.type = v.find((item) => item !== 'null') || 'string';
    } else {
      out[k] = v;
    }
  }
  return out;
}

function normalizeGeminiBaseUrl(raw?: string): string {
  const cleaned = (raw || 'https://generativelanguage.googleapis.com').trim().replace(/\/+$/, '');
  return cleaned.replace(/\/v1beta$/i, '').replace(/\/v1$/i, '');
}

function parseDataUrlImage(url: string): { mimeType: string; data: string } | null {
  const m = /^data:([^;]+);base64,(.+)$/i.exec(url);
  if (!m) return null;
  return { mimeType: m[1], data: m[2] };
}

export function buildGeminiGenerateRequest(
  cfg: Pick<AIModelConfig, 'baseUrl' | 'apiKey' | 'mainModel' | 'reasoningEffort'>,
  messages: any[],
  tools: LLMToolSpec[],
  options?: { overrideModel?: string; stream?: boolean; temperature?: number }
): GeminiRequestPayload {
  const model = (options?.overrideModel || cfg.mainModel || 'gemini-2.5-flash').replace(/^models\//, '');
  const base = normalizeGeminiBaseUrl(cfg.baseUrl);
  const method = options?.stream === false ? 'generateContent' : 'streamGenerateContent?alt=sse';
  const endpoint = `${base}/v1beta/models/${encodeURIComponent(model)}:${method}`;

  const systemParts: string[] = [];
  const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [];
  const callIdToName = new Map<string, string>();

  const pushTurn = (role: 'user' | 'model', parts: Array<Record<string, unknown>>) => {
    if (parts.length === 0) return;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push(...parts);
    } else {
      contents.push({ role, parts });
    }
  };

  for (const msg of messages) {
    if (!msg) continue;
    if (msg.role === 'system') {
      const txt = typeof msg.content === 'string' ? msg.content.trim() : '';
      if (txt) systemParts.push(txt);
      continue;
    }

    if (msg.role === 'assistant') {
      const parts: Array<Record<string, unknown>> = [];
      if (typeof msg.content === 'string' && msg.content.trim()) {
        parts.push({ text: msg.content });
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          const fnName = String(tc?.function?.name || '');
          const tcId = String(tc?.id || '');
          if (tcId && fnName) callIdToName.set(tcId, fnName);
          let parsedArgs: Record<string, unknown> = {};
          try {
            const raw = tc?.function?.arguments;
            parsedArgs = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {});
          } catch {
            parsedArgs = {};
          }
          if (fnName) {
            parts.push({ functionCall: { name: fnName, args: parsedArgs } });
          }
        }
      }
      pushTurn('model', parts);
      continue;
    }

    if (msg.role === 'tool') {
      const fnName = String(msg.name || callIdToName.get(String(msg.tool_call_id || '')) || 'tool_result');
      const outputText = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
      pushTurn('user', [
        {
          functionResponse: {
            name: fnName,
            response: { output: outputText }
          }
        }
      ]);
      continue;
    }

    // User message (string or multimodal array)
    if (typeof msg.content === 'string') {
      pushTurn('user', [{ text: msg.content || ' ' }]);
    } else if (Array.isArray(msg.content)) {
      const parts: Array<Record<string, unknown>> = [];
      for (const item of msg.content) {
        if (item?.type === 'text' && typeof item.text === 'string') {
          parts.push({ text: item.text });
        } else if (item?.type === 'image_url' && typeof item?.image_url?.url === 'string') {
          const parsed = parseDataUrlImage(item.image_url.url);
          if (parsed) {
            parts.push({ inlineData: { mimeType: parsed.mimeType, data: parsed.data } });
          }
        }
      }
      pushTurn('user', parts.length ? parts : [{ text: ' ' }]);
    }
  }

  const generationConfig: Record<string, unknown> = {
    temperature: options?.temperature ?? (tools.length ? 0.2 : 0.4)
  };
  if (/gemini-2\.5|gemini-3/i.test(model) && cfg.reasoningEffort) {
    const budgetMap = { low: 512, medium: 2048, high: 8192 };
    generationConfig.thinkingConfig = {
      thinkingBudget: budgetMap[cfg.reasoningEffort] ?? 2048
    };
  }

  const body: Record<string, unknown> = {
    contents: contents.length ? contents : [{ role: 'user', parts: [{ text: 'Hello' }] }],
    generationConfig
  };
  if (systemParts.length > 0) {
    body.systemInstruction = { parts: [{ text: systemParts.join('\n\n') }] };
  }
  if (tools.length > 0) {
    body.tools = [
      {
        functionDeclarations: tools.map((t) => ({
          name: t.function.name,
          description: t.function.description || '',
          parameters: sanitizeSchemaForGemini(t.function.parameters)
        }))
      }
    ];
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  };
  if (cfg.apiKey?.trim()) {
    headers['x-goog-api-key'] = cfg.apiKey.trim();
  }

  return { endpoint, headers, body };
}

export function extractGeminiResponsePayload(payload: any): {
  text: string;
  toolCalls: LLMToolCall[];
  usage: TokenUsage;
} {
  let text = '';
  const toolCalls: LLMToolCall[] = [];
  const candidates = Array.isArray(payload?.candidates) ? payload.candidates : [];
  for (const cand of candidates) {
    const parts = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
    for (const part of parts) {
      if (typeof part?.text === 'string' && !part?.thought) {
        text += part.text;
      }
      if (part?.functionCall && typeof part.functionCall.name === 'string') {
        toolCalls.push({
          id: `gem_call_${Date.now()}_${toolCalls.length}`,
          name: part.functionCall.name,
          argumentsJson: JSON.stringify(part.functionCall.args ?? {})
        });
      }
    }
  }
  const um = payload?.usageMetadata || {};
  const promptTokens = Number(um.promptTokenCount) || 0;
  const completionTokens = Number(um.candidatesTokenCount) || 0;
  const totalTokens = Number(um.totalTokenCount) || promptTokens + completionTokens;
  const cachedTokens = Number(um.cachedContentTokenCount) || 0;
  return {
    text,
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

export async function streamGeminiChat(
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
  const req = buildGeminiGenerateRequest(cfg, messages, tools, {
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

  const reader = modelStreamReader(res, signal);
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let content = '';
  const toolCalls: LLMToolCall[] = [];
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
        let parsed: any;
        try {
          parsed = JSON.parse(jsonStr);
        } catch {
          continue;
        }
        const extracted = extractGeminiResponsePayload(parsed);
        if (extracted.text) {
          content += extracted.text;
          onDelta(extracted.text);
        }
        if (extracted.toolCalls.length > 0) {
          for (const tc of extracted.toolCalls) {
            toolCalls.push({ ...tc, id: `gem_call_${Date.now()}_${toolCalls.length}` });
          }
        }
        if (extracted.usage.totalTokens > 0) {
          latestUsage = extracted.usage;
        }
      }
      if (done) break;
    }
  } finally {
    reader.releaseLock();
  }

  return {
    content,
    toolCalls,
    usage: latestUsage
  };
}
