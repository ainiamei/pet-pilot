import { AsyncLocalStorage } from 'node:async_hooks';
import { assertModelResponse, compatibleModelEndpoint, modelBaseUrl, modelFetch } from './modelTransport';
import { AIModelConfig, TokenUsage } from '../../shared/types';
import { independentGrounder, parseScreenLocation, type ScreenLocation } from './grounding';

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
  usage: TokenUsage;
}

export class ModelRouter {
  private usageListener = new AsyncLocalStorage<(usage: TokenUsage) => void>();

  withUsageListener<T>(listener: (usage: TokenUsage) => void, run: () => Promise<T>): Promise<T> {
    return this.usageListener.run(listener, run);
  }

  private nonStreamingUsage(data: Record<string, any>, prompt: string, reply: string): TokenUsage {
    const promptTokens = data.usage?.prompt_tokens ?? Math.ceil(prompt.length / 3.2);
    const completionTokens = data.usage?.completion_tokens ?? Math.ceil(reply.length / 2.8);
    const usage = {
      promptTokens,
      completionTokens,
      totalTokens: data.usage?.total_tokens ?? promptTokens + completionTokens,
      estimated: data.usage?.prompt_tokens === undefined || data.usage?.completion_tokens === undefined
    };
    this.usageListener.getStore()?.(usage);
    return usage;
  }

  isModelLikelyMultimodal(modelName: string): boolean {
    const m = (modelName || '').toLowerCase();
    return (
      m.includes('vl') ||
      m.includes('vision') ||
      m.includes('omni') ||
      m.includes('gpt-4o') ||
      m.includes('gpt-4.1') ||
      m.includes('gpt-5') ||
      m.includes('llava') ||
      m.includes('gemma3') ||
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

  async detectModels(config: AIModelConfig): Promise<string[]> {
    const base = modelBaseUrl(config);
    const isLocal = config.provider === 'ollama';
    if (isLocal) base.pathname = base.pathname.replace(/\/$|\/v1$/g, '') + '/api/tags';
    const res = await modelFetch(isLocal ? base.href : compatibleModelEndpoint(config, '/models'), {
      headers: this.buildHeaders(config)
    }, 12000);
    await assertModelResponse(res);
    const data = await res.json() as { models?: { name?: string }[]; data?: { id?: string }[] };
    return (isLocal ? data.models?.map((m) => m.name) : data.data?.map((m) => m.id))
      ?.filter((name): name is string => Boolean(name)) ?? [];
  }

  async streamChatWithTools(
    cfg: AIModelConfig,
    messages: any[],
    tools: LLMToolSpec[],
    onDelta: (delta: string) => void,
    signal?: AbortSignal,
    overrideModel?: string,
    options?: { interactive?: boolean }
  ): Promise<LLMStreamResult> {
    const url = compatibleModelEndpoint(cfg, '/chat/completions');
    const model = overrideModel || cfg.mainModel || 'qwen-plus';
    const cleanMessages = this.stripImagesFromMessages(messages);
    let includeUsage = true;
    let fastLocalToolStep = cfg.provider === 'ollama' && options?.interactive === true && tools.length > 0;

    for (let attempt = 0; attempt < 3; attempt++) {
      const bodyObj: Record<string, unknown> = {
        model,
        stream: true,
        temperature: 0.4,
        messages
      };
      if (fastLocalToolStep) bodyObj.reasoning_effort = 'none';
      if (includeUsage) {
        bodyObj.stream_options = { include_usage: true };
      }
      if (tools.length > 0) {
        bodyObj.tools = tools;
        bodyObj.tool_choice = 'auto';
      }

      const res = await modelFetch(url, {
        method: 'POST',
        headers: this.buildHeaders(cfg),
        body: JSON.stringify(bodyObj),
        signal
      }, cfg.provider === 'ollama' ? 120000 : undefined);

      if ((includeUsage || fastLocalToolStep) && res.status === 400) {
        const errorText = await res.clone().text().catch(() => '');
        if (fastLocalToolStep && /reasoning.effort|thinking/i.test(errorText)) {
          await res.body?.cancel();
          fastLocalToolStep = false;
          continue;
        }
        if (includeUsage && /stream_options|include_usage/i.test(errorText)) {
          await res.body?.cancel();
          includeUsage = false;
          continue;
        }
      }
      await assertModelResponse(res);

      if (!res.body) {
        throw new Error('Empty response stream');
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let fullContent = '';
      const toolCallMap = new Map<number, LLMToolCall>();
      let reportedPromptTokens: number | undefined;
      let reportedCompletionTokens: number | undefined;

      while (true) {
        const { value, done } = await reader.read();
        buffer += done ? decoder.decode() + '\n' : decoder.decode(value, { stream: true });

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
              reportedPromptTokens = parsed.usage.prompt_tokens ?? reportedPromptTokens;
              reportedCompletionTokens =
                parsed.usage.completion_tokens ?? reportedCompletionTokens;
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
        if (done) break;
      }

      const estPrompt =
        reportedPromptTokens ??
        Math.ceil(JSON.stringify([cleanMessages, tools]).length / 3.2);
      const estComp =
        reportedCompletionTokens ??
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

      const usage: TokenUsage = {
        promptTokens: estPrompt,
        completionTokens: estComp,
        totalTokens: estPrompt + estComp,
        estimated: reportedPromptTokens === undefined || reportedCompletionTokens === undefined
      };
      this.usageListener.getStore()?.(usage);
      return {
        content: fullContent,
        toolCalls: Array.from(toolCallMap.values()).filter((t) => t.name.length > 0),
        usage
      };
    }
    throw new Error('模型服务不支持流式请求。');
  }

  // Tier 4 Set-of-Mark (SoM) + Decimal Ruler Vision Grounding:
  // Supports returning either an exact #markId badge OR reading [0..1000] coordinates directly from the outer yellow/cyan rulers!
  private screenModelCandidates(config: AIModelConfig, models: string[]) {
    const grounder = independentGrounder(config);
    // A designated Grounder has separate credentials. Its failure can fall back to the configured vision model.
    const fallback = Array.from(new Set((grounder ? [config.visionModel] : models).filter(Boolean)))
      .map((model) => ({ config, model }));
    return grounder ? [grounder, ...fallback] : fallback;
  }

  async testGrounderConnection(config: AIModelConfig, image: string): Promise<void> {
    const grounder = independentGrounder(config);
    if (!grounder) throw new Error('请选择独立视觉定位模型。');
    const response = await modelFetch(compatibleModelEndpoint(grounder.config, '/chat/completions'), {
      method: 'POST', headers: this.buildHeaders(grounder.config), body: JSON.stringify({
        model: grounder.model,
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: image } },
          { type: 'text', text: 'Locate the black square in this image. Return its center as a normalized [x,y] pair (0–1000).' }] }]
      })
    }, 20000);
    await assertModelResponse(response);
    const body = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
    if (!body.choices?.[0]?.message?.content?.trim()) throw new Error('接口没有返回视觉响应，请检查模型名称和图片支持。');
  }

  async locateTargetOnScreen(
    cfg: AIModelConfig,
    somAnnotatedDataUrl: string,
    targetDescription: string,
    signal?: AbortSignal,
    hasOuterRuler = true
  ): Promise<ScreenLocation> {
    const candidates = this.screenModelCandidates(cfg, [cfg.visionModel, 'qwen-vl-max', 'qwen-vl-plus', cfg.mainModel]);

    const rulerNote = hasOuterRuler
      ? [
          '【重要读数规则 — 1:1 零畸变 Set-of-Mark + OCR 锚点校准】：',
          '1. 图像尺寸与真实屏幕显示区域 1:1 严格对齐（无任何外框黑边！整图左上角即为 (0,0)，右下角为 (1000,1000)），画面内绘有 100..900 虚线网格与刻度参考点（黄色横轴 u，青色纵轴 v）。',
          '2. 画面中控件与文字带有玫红色（无障碍控件）或翠绿色（端侧 OCR 文本）边框及 `#数字` 角标（如 `#3`、`#18`）。如果目标元素恰好被某个 `#数字` 框住，请务必优先在 JSON 中返回 `"markId": 数字`！'
        ].join('\n')
      : '请将整张截图左上角视为 (0, 0)，右下角视为 (1000, 1000)，计算目标中心点整数坐标 (u, v)。';

    const prompt = [
      `你是一个高精度桌面 GUI 视觉定位专家。请在画面中找到目标元素：「${targetDescription}」。`,
      rulerNote,
      '只输出严格的 JSON 对象，不要包含 Markdown 代码块，格式如下：',
      '{"found":true,"markId":null,"u":520,"v":340,"confidence":0.9,"needsZoom":false,"reason":"目标在屏幕中部"}',
      '如果画面中确实不存在该目标，返回 {"found":false,"markId":null,"u":0,"v":0,"reason":"未找到目标"}。'
    ].join('\n');

    for (const { config, model } of candidates) {
      try {
        const res = await modelFetch(compatibleModelEndpoint(config, '/chat/completions'), {
          method: 'POST',
          headers: this.buildHeaders(config),
          body: JSON.stringify({
            model,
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
        this.nonStreamingUsage(data, prompt, text);
        const location = parseScreenLocation(text, hasOuterRuler);
        if (location) return location;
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
    const candidates = this.screenModelCandidates(cfg, [cfg.visionModel, 'qwen-vl-max', 'qwen-vl-plus']);

    const prompt = [
      `刚刚在电脑桌面上执行了动作：「${actionDescription}」。`,
      '请仔细观察这张动作执行后的最新屏幕截图，用不超过 120 字简明汇报：',
      '1. 【当前画面状态】：前台激活的是什么窗口/页面？关键文字或数值显示什么？',
      '2. 【动作是否生效】：刚才的动作看起来成功了吗？是否有弹窗遮挡、焦点未选中、按钮置灰或仍在加载？',
      '3. 【纠错提示】：如果未生效，建议下一步怎么调整（如先激活窗口、点哪个位置或按什么快捷键）？'
    ].join('\n');

    for (const { config, model } of candidates) {
      try {
        const res = await modelFetch(compatibleModelEndpoint(config, '/chat/completions'), {
          method: 'POST',
          headers: this.buildHeaders(config),
          body: JSON.stringify({
            model,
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
        this.nonStreamingUsage(data, prompt, reply);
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
  ): Promise<{ content: string; usage: TokenUsage }> {
    const url = compatibleModelEndpoint(cfg, '/chat/completions');
    const candidates = Array.from(
      new Set([cfg.visionModel, cfg.mainModel, ...(new URL(url).hostname.endsWith('.aliyuncs.com') ? ['qwen-vl-max'] : [])].filter(Boolean))
    );

    const contentParts: any[] = imageDataUrls.slice(0, 4).map((u) => ({
      type: 'image_url',
      image_url: { url: u }
    }));
    contentParts.push({
      type: 'text',
      text: `请全面准确地识读用户粘贴/上传的图像内容（完整提取图中的文字/表格/代码报错/界面状态），以便回答用户请求：「${userPrompt}」。`
    });

    let lastError: unknown;
    for (const modelName of candidates) {
      try {
        const res = await modelFetch(url, {
          method: 'POST',
          headers: this.buildHeaders(cfg),
          body: JSON.stringify({
            model: modelName,
            temperature: 0.2,
            messages: [{ role: 'user', content: contentParts }]
          }),
          signal
        });
        await assertModelResponse(res);
        const data = (await res.json()) as Record<string, any>;
        const reply = (data.choices?.[0]?.message?.content || '').trim();
        const usage = this.nonStreamingUsage(data, userPrompt, reply);
        if (reply) return { content: reply, usage };
      } catch (e) {
        if (signal?.aborted) throw e;
        lastError = e;
        if (typeof (e as { status?: number }).status !== 'number' || [401, 429].includes((e as { status: number }).status)) throw e;
      }
    }
    throw lastError ?? new Error('视觉模型未返回图像识读结果，请检查设置中的视觉模型。');
  }
}
