import { AIModelConfig } from '../../shared/types';

export interface LLMToolSpec {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface LLMToolCall {
  id: string;
  name: string;
  argumentsJson: string;
}

export interface LLMStreamResult {
  content: string;
  toolCalls: LLMToolCall[];
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

export class ModelRouter {
  private textOnlyFallbackModels = new Set<string>();

  isModelLikelyMultimodal(modelName: string): boolean {
    if (this.textOnlyFallbackModels.has(modelName)) return false;
    const m = (modelName || '').toLowerCase();
    return (
      m.includes('vl') ||
      m.includes('vision') ||
      m.includes('omni') ||
      m.includes('gpt-4o') ||
      m.includes('gpt-4.1') ||
      m.includes('claude-3') ||
      m.includes('claude-sonnet') ||
      m.includes('claude-opus') ||
      m.includes('gemini') ||
      m.includes('ui-tars')
    );
  }

  private stripImagesFromMessages(messages: any[]): any[] {
    return messages.map((msg) => {
      if (!Array.isArray(msg?.content)) return msg;
      const textParts = msg.content
        .filter((part: any) => part?.type === 'text')
        .map((part: any) => part.text)
        .join('\n');
      return { ...msg, content: textParts || '[图像消息已转为文本摘要]' };
    });
  }

  private resolveChatEndpoint(cfg: AIModelConfig): string {
    let base = (cfg.baseUrl || '').trim().replace(/\/+$/, '');
    if (cfg.provider === 'ollama') {
      base = base || 'http://127.0.0.1:11434';
      return `${base}/v1/chat/completions`;
    }
    base = base || 'https://dashscope.aliyuncs.com/compatible-mode/v1';
    if (base.endsWith('/chat/completions')) return base;
    return `${base}/chat/completions`;
  }

  private buildHeaders(cfg: AIModelConfig): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json'
    };
    if (cfg.apiKey) {
      headers['Authorization'] = `Bearer ${cfg.apiKey}`;
    }
    if (cfg.workspaceId) {
      headers['X-DashScope-WorkSpace'] = cfg.workspaceId;
    }
    return headers;
  }

  async streamChatWithTools(
    cfg: AIModelConfig,
    messages: any[],
    tools: LLMToolSpec[],
    onDelta: (delta: string) => void,
    signal?: AbortSignal,
    overrideModel?: string
  ): Promise<LLMStreamResult> {
    const url = this.resolveChatEndpoint(cfg);
    const model = overrideModel || cfg.mainModel || 'qwen-plus';
    const hasImages = messages.some(
      (m) => Array.isArray(m?.content) && m.content.some((p: any) => p?.type === 'image_url')
    );

    const preparedMessages =
      hasImages && !this.isModelLikelyMultimodal(model)
        ? this.stripImagesFromMessages(messages)
        : messages;

    let currentMessages = preparedMessages;
    let lastError: unknown;

    for (let attempt = 0; attempt < 2; attempt++) {
      const bodyObj: Record<string, unknown> = {
        model,
        stream: true,
        temperature: 0.4,
        messages: currentMessages
      };
      if (cfg.provider === 'openai' && attempt === 0) {
        bodyObj.stream_options = { include_usage: true };
      }
      if (tools.length > 0) {
        bodyObj.tools = tools;
        bodyObj.tool_choice = 'auto';
      }

      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: this.buildHeaders(cfg),
          body: JSON.stringify(bodyObj),
          signal
        });

        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          // If model rejected multimodal image_url blocks, automatically downgrade to text-only & retry immediately!
          if (res.status === 400 && hasImages && !this.textOnlyFallbackModels.has(model)) {
            this.textOnlyFallbackModels.add(model);
            currentMessages = this.stripImagesFromMessages(messages);
            continue;
          }
          throw new Error(`HTTP ${res.status}: ${errText.slice(0, 200)}`);
        }

        if (!res.body) {
          throw new Error('Empty response stream');
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';
        let fullContent = '';
        const toolCallMap = new Map<number, LLMToolCall>();
        let reportedPromptTokens = 0;
        let reportedCompletionTokens = 0;

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (payload === '[DONE]') break;

            try {
              const parsed = JSON.parse(payload);
              if (parsed.usage) {
                reportedPromptTokens = Number(parsed.usage.prompt_tokens) || reportedPromptTokens;
                reportedCompletionTokens =
                  Number(parsed.usage.completion_tokens) || reportedCompletionTokens;
              }
              const choice = parsed.choices?.[0];
              if (!choice) continue;

              const delta = choice.delta || choice.message || {};
              if (typeof delta.content === 'string' && delta.content.length > 0) {
                fullContent += delta.content;
                onDelta(delta.content);
              }

              if (Array.isArray(delta.tool_calls)) {
                for (const tc of delta.tool_calls) {
                  const idx = typeof tc.index === 'number' ? tc.index : 0;
                  const existing = toolCallMap.get(idx) || {
                    id: tc.id || `call_${Date.now()}_${idx}`,
                    name: '',
                    argumentsJson: ''
                  };
                  if (tc.id) existing.id = tc.id;
                  if (tc.function?.name) existing.name += tc.function.name;
                  if (tc.function?.arguments) existing.argumentsJson += tc.function.arguments;
                  toolCallMap.set(idx, existing);
                }
              }
            } catch {
              // Ignore partial SSE comment lines
            }
          }
        }

        const estPrompt =
          reportedPromptTokens ||
          Math.max(20, Math.ceil(JSON.stringify(currentMessages).length / 3.2));
        const estComp =
          reportedCompletionTokens ||
          Math.max(
            5,
            Math.ceil(
              (fullContent.length +
                Array.from(toolCallMap.values()).reduce(
                  (a, t) => a + t.argumentsJson.length,
                  0
                )) /
                2.8
            )
          );

        return {
          content: fullContent,
          toolCalls: Array.from(toolCallMap.values()).filter((t) => t.name.length > 0),
          usage: {
            promptTokens: estPrompt,
            completionTokens: estComp,
            totalTokens: estPrompt + estComp
          }
        };
      } catch (err) {
        if (signal?.aborted) throw err;
        lastError = err;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 350));
        }
      }
    }
    throw lastError;
  }

  // Tier 4 Set-of-Mark (SoM) + Decimal Ruler Vision Grounding:
  // Supports returning either an exact #markId badge OR reading [0..1000] coordinates directly from the outer yellow/cyan rulers!
  async locateTargetOnScreen(
    cfg: AIModelConfig,
    somAnnotatedDataUrl: string,
    targetDescription: string,
    signal?: AbortSignal,
    hasOuterRuler = true
  ): Promise<{ found: boolean; markId?: number; u: number; v: number; reason: string }> {
    const url = this.resolveChatEndpoint(cfg);
    const candidateModels = Array.from(
      new Set([cfg.visionModel, 'qwen-vl-max', 'qwen-vl-plus', cfg.mainModel].filter(Boolean))
    );

    const rulerNote = hasOuterRuler
      ? [
          '【重要读数规则 — Set-of-Mark 标尺校准】：',
          '1. 图像四周黑边上绘制了精确的 [0..1000] 刻度尺（上下黄色为横轴 u，左右青色为纵轴 v），画面内部每 100 单位有虚线网格与 (u,v) 参考点（如 400,200）。请直接对照目标元素与网格线/刻度尺的交点读取内部画面坐标 (u, v)，不要把外圈黑边算进 [0..1000]！',
          '2. 画面中部分控件带有玫红色边框和 `#数字` 角标（如 `#3`、`#12`）。如果目标元素恰好被某个 `#数字` 框住，请优先在 JSON 中返回 `"markId": 数字`！'
        ].join('\n')
      : '请将整张截图左上角视为 (0, 0)，右下角视为 (1000, 1000)，计算目标中心点整数坐标 (u, v)。';

    const prompt = [
      `你是一个高精度桌面 GUI 视觉定位专家。请在画面中找到目标元素：「${targetDescription}」。`,
      rulerNote,
      '只输出严格的 JSON 对象，不要包含 Markdown 代码块，格式如下：',
      '{"found":true,"markId":null,"u":520,"v":340,"reason":"参照网格线 (400,200) 右下方读取刻度"}',
      '如果画面中确实不存在该目标，返回 {"found":false,"markId":null,"u":0,"v":0,"reason":"未找到目标"}。'
    ].join('\n');

    for (const modelName of candidateModels) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: this.buildHeaders(cfg),
          body: JSON.stringify({
            model: modelName,
            temperature: 0.1,
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'image_url', image_url: { url: somAnnotatedDataUrl } },
                  { type: 'text', text: prompt }
                ]
              }
            ]
          }),
          signal
        });

        if (!res.ok) continue;
        const data = (await res.json()) as Record<string, any>;
        const text: string = data.choices?.[0]?.message?.content || '';
        const jsonMatch = text.match(/\{[\s\S]*\}/);
        if (!jsonMatch) continue;
        const parsed = JSON.parse(jsonMatch[0]);
        return {
          found: Boolean(parsed.found),
          markId: typeof parsed.markId === 'number' ? parsed.markId : undefined,
          u: Math.max(0, Math.min(1000, Number(parsed.u) || 0)),
          v: Math.max(0, Math.min(1000, Number(parsed.v) || 0)),
          reason: String(parsed.reason || '')
        };
      } catch (e) {
        if (signal?.aborted) throw e;
      }
    }

    return {
      found: false,
      u: 0,
      v: 0,
      reason: '视觉模型暂未定位到目标（请检查视觉模型名称或屏幕录制权限）'
    };
  }

  // Closed-Loop Visual Verification Coprocessor:
  // Inspects the post-action screenshot and reports UI state, changes, popups, or errors in concise structured text!
  async verifyPostActionScreen(
    cfg: AIModelConfig,
    afterScreenshotDataUrl: string,
    actionDescription: string,
    signal?: AbortSignal
  ): Promise<string> {
    const url = this.resolveChatEndpoint(cfg);
    // Prefer general VLM (qwen-vl-max / qwen-vl-plus) first for rich state description, then configured visionModel
    const candidates = Array.from(
      new Set(['qwen-vl-max', 'qwen-vl-plus', cfg.visionModel].filter(Boolean))
    );

    const prompt = [
      `刚刚在电脑桌面上执行了动作：「${actionDescription}」。`,
      '请仔细观察这张动作执行后的最新屏幕截图，用不超过 120 字简明汇报：',
      '1. 【当前画面状态】：前台激活的是什么窗口/页面？关键文字或数值显示什么？',
      '2. 【动作是否生效】：刚才的动作看起来成功了吗？是否有弹窗遮挡、焦点未选中、按钮置灰或仍在加载？',
      '3. 【纠错提示】：如果未生效，建议下一步怎么调整（如先激活窗口、点哪个位置或按什么快捷键）？'
    ].join('\n');

    for (const modelName of candidates) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: this.buildHeaders(cfg),
          body: JSON.stringify({
            model: modelName,
            temperature: 0.2,
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'image_url', image_url: { url: afterScreenshotDataUrl } },
                  { type: 'text', text: prompt }
                ]
              }
            ]
          }),
          signal
        });
        if (!res.ok) continue;
        const data = (await res.json()) as Record<string, any>;
        const reply = (data.choices?.[0]?.message?.content || '').trim();
        if (reply) return reply;
      } catch (e) {
        if (signal?.aborted) throw e;
      }
    }

    return '';
  }

  // Multimodal Vision Coprocessor for user-pasted screenshots & image attachments!
  async analyzeUserImages(
    cfg: AIModelConfig,
    imageDataUrls: string[],
    userPrompt: string,
    signal?: AbortSignal
  ): Promise<string> {
    if (imageDataUrls.length === 0) return '';
    const url = this.resolveChatEndpoint(cfg);
    const candidates = Array.from(
      new Set(['qwen-vl-max', 'qwen-vl-plus', cfg.visionModel, cfg.mainModel].filter(Boolean))
    );

    const contentParts: any[] = imageDataUrls.slice(0, 4).map((u) => ({
      type: 'image_url',
      image_url: { url: u }
    }));
    contentParts.push({
      type: 'text',
      text: `请全面准确地识读用户粘贴/上传的图像内容（完整提取图中的文字/表格/代码报错/界面状态），以便回答用户请求：「${userPrompt}」。`
    });

    for (const modelName of candidates) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: this.buildHeaders(cfg),
          body: JSON.stringify({
            model: modelName,
            temperature: 0.2,
            messages: [{ role: 'user', content: contentParts }]
          }),
          signal
        });
        if (!res.ok) continue;
        const data = (await res.json()) as Record<string, any>;
        const reply = (data.choices?.[0]?.message?.content || '').trim();
        if (reply) return reply;
      } catch (e) {
        if (signal?.aborted) throw e;
      }
    }
    return '';
  }
}
