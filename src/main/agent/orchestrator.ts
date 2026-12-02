import { BrowserWindow, screen } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import {
  AgentPhase,
  AgentSession,
  ApprovalRequest,
  ChatMessage,
  ExecutionMode,
  PetPresenceState,
  PlanStep,
  ToolCallEntry
} from '../../shared/types';
import { SemanticBrowserEngine } from '../drivers/browserEngine';
import { OSDriver } from '../drivers/osDriver';
import { SoMAnnotator } from '../drivers/somAnnotator';
import { StatefulWorkspaceTools } from '../drivers/statefulShell';
import { PluginManager } from '../plugins/pluginManager';
import { LocalKnowledgeBase } from '../rag/localKnowledgeBase';
import { AppStore } from '../store/appStore';
import { matchRelevantAppSkills } from './appSkills';
import { ModelRouter } from './modelRouter';
import { evaluateToolSafety } from './safetyGuard';
import { SubAgentSwarmRunner } from './subAgentSwarm';
import { BUILTIN_TOOL_SPECS, executeBuiltinTool } from './tools/builtinTools';

const MAX_AGENT_ROUNDS = 30;
const MAX_RETAINED_SCREENSHOTS = 2;

export class AgentOrchestrator {
  private store: AppStore;
  private osDriver: OSDriver;
  private somAnnotator: SoMAnnotator;
  private browserEngine: SemanticBrowserEngine;
  private pluginManager: PluginManager;
  private knowledgeBase: LocalKnowledgeBase;
  private swarmRunner: SubAgentSwarmRunner;
  private workspaceTools = new StatefulWorkspaceTools();
  private modelRouter = new ModelRouter();
  private getPetWindow: () => BrowserWindow | null;
  private getWorkbenchWindow: () => BrowserWindow | null;
  private onPresenceChange: (state: PetPresenceState) => void;
  private onSessionUpdate: (session: AgentSession) => void;
  private onSettingsChanged: () => void;
  private onPetSpeak: (text: string, opts?: { celebrate?: boolean; isError?: boolean }) => void;

  private activeAbort: AbortController | null = null;
  private pendingApprovals = new Map<string, (approved: boolean) => void>();
  private shakeTimer: NodeJS.Timeout | null = null;
  private isExecutingPhysicalMouse = false;

  constructor(deps: {
    store: AppStore;
    osDriver: OSDriver;
    somAnnotator: SoMAnnotator;
    browserEngine: SemanticBrowserEngine;
    pluginManager: PluginManager;
    knowledgeBase: LocalKnowledgeBase;
    getPetWindow: () => BrowserWindow | null;
    getWorkbenchWindow: () => BrowserWindow | null;
    onPresenceChange: (state: PetPresenceState) => void;
    onSessionUpdate: (session: AgentSession) => void;
    onSettingsChanged: () => void;
    onPetSpeak: (text: string, opts?: { celebrate?: boolean; isError?: boolean }) => void;
  }) {
    this.store = deps.store;
    this.osDriver = deps.osDriver;
    this.somAnnotator = deps.somAnnotator;
    this.browserEngine = deps.browserEngine;
    this.pluginManager = deps.pluginManager;
    this.knowledgeBase = deps.knowledgeBase;
    this.swarmRunner = new SubAgentSwarmRunner({
      modelRouter: this.modelRouter,
      pluginManager: this.pluginManager,
      knowledgeBase: this.knowledgeBase
    });
    this.getPetWindow = deps.getPetWindow;
    this.getWorkbenchWindow = deps.getWorkbenchWindow;
    this.onPresenceChange = deps.onPresenceChange;
    this.onSessionUpdate = deps.onSessionUpdate;
    this.onSettingsChanged = deps.onSettingsChanged;
    this.onPetSpeak = deps.onPetSpeak;
  }

  isBusy(): boolean {
    return Boolean(this.activeAbort);
  }

  stopActiveRun(reason = '已手动停止当前任务 ⏹'): void {
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    this.stopShakeMonitor();
    for (const [, resolver] of this.pendingApprovals) {
      resolver(false);
    }
    this.pendingApprovals.clear();
    this.onPresenceChange({ phase: 'idle', statusText: '' });
    this.onPetSpeak(reason);
  }

  resolveApproval(approvalId: string, approved: boolean): void {
    const fn = this.pendingApprovals.get(approvalId);
    if (fn) {
      this.pendingApprovals.delete(approvalId);
      fn(approved);
    }
  }

  private readImageAttachmentAsDataUrl(filePath: string): string | null {
    try {
      const ext = path.extname(filePath).toLowerCase();
      const mimeMap: Record<string, string> = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp',
        '.gif': 'image/gif'
      };
      const mime = mimeMap[ext];
      if (!mime || !fs.existsSync(filePath)) return null;
      const stat = fs.statSync(filePath);
      if (stat.size > 10 * 1024 * 1024) return null;
      const b64 = fs.readFileSync(filePath).toString('base64');
      return `data:${mime};base64,${b64}`;
    } catch {
      return null;
    }
  }

  // Rolling Session Auto-Compact: Summarizes early turns so 50+ turn conversations never lose context!
  async compactSessionHistory(sessionId: string): Promise<AgentSession | null> {
    const session = this.store.getSession(sessionId);
    if (!session || session.messages.length < 4) return session || null;

    const settings = this.store.getSettings();
    const keepRecent = 6;
    const toSummarize = session.messages.slice(0, Math.max(2, session.messages.length - keepRecent));
    const remaining = session.messages.slice(Math.max(2, session.messages.length - keepRecent));

    const transcript = toSummarize
      .map((m) => `[${m.role}]: ${(m.content || '').slice(0, 600)}`)
      .join('\n');

    const prompt = [
      `请将以下早期对话历史浓缩为一份高密度、结构化的上下文备忘摘要（保留核心目标、已完成的文件/系统改动、关键路径、约束条件与结论，350 字以内）：`,
      session.rollingSummary ? `【此前已有摘要】：\n${session.rollingSummary}` : '',
      `【待浓缩对话片段】：\n${transcript}`
    ]
      .filter(Boolean)
      .join('\n\n');

    try {
      const res = await this.modelRouter.streamChatWithTools(
        settings.ai,
        [{ role: 'user', content: prompt }],
        [],
        () => {}
      );
      if (res.content.trim()) {
        session.rollingSummary = res.content.trim();
        session.messages = remaining;
        session.tokenStats = {
          promptTokens: (session.tokenStats?.promptTokens || 0) + res.usage.promptTokens,
          completionTokens: (session.tokenStats?.completionTokens || 0) + res.usage.completionTokens,
          totalTokens: (session.tokenStats?.totalTokens || 0) + res.usage.totalTokens,
          compactedCount: (session.tokenStats?.compactedCount || 0) + 1
        };
        this.store.upsertSession(session);
        this.onSessionUpdate(session);
      }
    } catch {}
    return session;
  }

  private startShakeMonitor(): void {
    this.stopShakeMonitor();
    if (!this.store.getSettings().ai.shakeToTakeover) return;

    let lastPt = screen.getCursorScreenPoint();
    let shakeAccum = 0;

    this.shakeTimer = setInterval(() => {
      // Only trigger physical mouse takeover if a physical visual_screen_fallback action is running!
      if (!this.isExecutingPhysicalMouse) {
        lastPt = screen.getCursorScreenPoint();
        shakeAccum = 0;
        return;
      }
      const cur = screen.getCursorScreenPoint();
      const dist = Math.hypot(cur.x - lastPt.x, cur.y - lastPt.y);
      lastPt = cur;
      if (dist > 220) {
        shakeAccum += dist;
        if (shakeAccum > 850) {
          this.stopActiveRun('🤚 检测到你晃动鼠标主动接管，已暂停物理鼠标操控！');
        }
      } else {
        shakeAccum = Math.max(0, shakeAccum - 90);
      }
    }, 90);
  }

  private stopShakeMonitor(): void {
    if (this.shakeTimer) {
      clearInterval(this.shakeTimer);
      this.shakeTimer = null;
    }
  }

  private phaseForTool(toolName: string): AgentPhase {
    if (toolName === 'browser_control') return 'browsing';
    if (toolName === 'desktop_app_control' || toolName === 'visual_screen_fallback' || toolName === 'os_script') {
      return 'computer_use';
    }
    if (toolName === 'update_plan') return 'planning';
    return 'coding';
  }

  private buildWindowedApiMessages(rawMessages: Record<string, any>[]): Record<string, any>[] {
    let seenVisualFrames = 0;
    const result = new Array(rawMessages.length);

    for (let i = rawMessages.length - 1; i >= 0; i--) {
      const msg = rawMessages[i];
      if (msg._isVisualObservation) {
        seenVisualFrames += 1;
        if (seenVisualFrames <= MAX_RETAINED_SCREENSHOTS) {
          const { _isVisualObservation, _stepRound, ...cleanMsg } = msg;
          result[i] = cleanMsg;
        } else {
          result[i] = {
            role: 'user',
            content: `[第 ${msg._stepRound || '?'} 步历史截图已按滑动窗口自动折叠]`
          };
        }
      } else {
        result[i] = msg;
      }
    }
    return result;
  }

  async sendMessage(params: {
    sessionId?: string;
    prompt: string;
    attachments?: string[];
    mode?: ExecutionMode;
  }): Promise<AgentSession> {
    if (this.activeAbort) {
      this.activeAbort.abort();
    }

    const settings = this.store.getSettings();
    let session = params.sessionId ? this.store.getSession(params.sessionId) : undefined;
    if (!session) {
      const shortTitle = params.prompt.trim().slice(0, 24) || '新助手会话';
      session = this.store.createSession(shortTitle, settings.workspaceDir);
    } else if (session.messages.length === 0) {
      session.title = params.prompt.trim().slice(0, 24) || session.title;
    }
    if (!session.currentCwd) session.currentCwd = session.workspaceDir;
    if (!session.terminalLogs) session.terminalLogs = [];

    const userMsg: ChatMessage = {
      id: `msg_${Date.now()}_u`,
      role: 'user',
      content: params.prompt,
      createdAt: Date.now(),
      attachments: params.attachments
    };
    session.messages.push(userMsg);

    const assistantMsg: ChatMessage = {
      id: `msg_${Date.now()}_a`,
      role: 'assistant',
      content: '',
      createdAt: Date.now(),
      toolCalls: []
    };
    session.messages.push(assistantMsg);
    this.store.upsertSession(session);
    this.onSessionUpdate(session);

    if (settings.ai.provider === 'openai' && !settings.ai.apiKey.trim()) {
      assistantMsg.content =
        '尚未配置大模型 API Key。请打开左侧「⚙️ 模型路由与权限」填入 API Key 或切换至本地 Ollama。';
      this.store.upsertSession(session);
      this.onSessionUpdate(session);
      this.onPresenceChange({ phase: 'error', statusText: '请先配置 API Key', sessionId: session.id });
      this.onPetSpeak('请先在设置页填入 API Key 哦 ⚙️', { isError: true });
      return session;
    }

    const abortController = new AbortController();
    this.activeAbort = abortController;
    this.startShakeMonitor();

    const mode = params.mode || 'auto';
    const baseTools =
      mode === 'safe_code'
        ? BUILTIN_TOOL_SPECS.filter(
            (t) =>
              t.function.name !== 'desktop_app_control' &&
              t.function.name !== 'visual_screen_fallback' &&
              t.function.name !== 'os_script'
          )
        : BUILTIN_TOOL_SPECS;
    const dynamicPluginTools = this.pluginManager.getDynamicToolSpecs();
    const availableTools = [...baseTools, ...dynamicPluginTools];

    const platformName =
      process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux';

    const matchedSkillPrompt = matchRelevantAppSkills(
      params.prompt,
      settings.customSkills || []
    );

    const memories = settings.memories || [];
    const memoryBlock =
      memories.length > 0
        ? `\n【🧠 用户跨会话长期记忆（请直接结合以下已知偏好与事实服务用户）】：\n${memories
            .map((m) => `- [${m.category}] ${m.content}`)
            .join('\n')}`
        : '';

    const pluginHintBlock =
      dynamicPluginTools.length > 0
        ? `\n【🔌 已挂载扩展插件与 MCP 工具（共 ${dynamicPluginTools.length} 个，遇到匹配场景请优先调用）】：\n${dynamicPluginTools
            .map((t) => `- \`${t.function.name}\`: ${t.function.description}`)
            .join('\n')}`
        : '';

    const todos = (settings.todos || []).filter((t) => !t.done);
    const todoBlock =
      todos.length > 0
        ? `\n【📋 用户当前未完成待办事项（共 ${todos.length} 项）】：\n${todos
            .slice(0, 12)
            .map(
              (t) =>
                `- (${t.id}) [${t.priority}] ${t.title}${
                  t.dueAt ? ` (提醒: ${new Date(t.dueAt).toLocaleTimeString()})` : ''
                }`
            )
            .join('\n')}`
        : '';

    const kbStatus = this.knowledgeBase.getStatus();
    let ragBlock = '';
    if (kbStatus.totalChunks > 0) {
      const quickHits = await this.knowledgeBase.search(params.prompt, 3, settings.ai);
      const topFiltered = quickHits.filter((h) => h.score >= 0.25);
      ragBlock = [
        `\n【📚 已挂载本地个人知识库（共 ${kbStatus.totalDocs} 份文档 / ${kbStatus.totalChunks} 个知识片段，可随时调用 \`knowledge_base_search\` 深度检索并标注来源文件名）】：`,
        ...topFiltered.map(
          (h) => `- [预检索命中 ${h.fileName} · ${h.heading}]: ${h.snippet.slice(0, 260)}`
        )
      ].join('\n');
    }

    const sysPrompt = [
      `你是「PetPilot 灵爪超级个人助手」（Codex 级语义优先架构），同时是桌面右下角的具身桌面宠物伙伴。`,
      `当前操作系统：${platformName}，当前会话工作目录：${session.currentCwd}。`,
      `【重要：严禁盲目靠截图猜坐标！必须严格遵循以下 4 级语义优先控制铁律】：`,
      `1. **多步计划与并行子智能体**：遇到 2 步以上的任务先调用 \`update_plan\`；查最新网页资讯优先用毫秒级 \`web_search_and_read\`；设提醒/记待办用 \`todo_ops\`；遇到可拆分为多模块的大任务调用 \`dispatch_subagents\` 并行提速；发现长期偏好调用 \`memory_ops(save)\`；涉及本地资料优先调用 \`knowledge_base_search\`。`,
      `2. **第 1 优先级 — 终端 / 文件 / 原生脚本 / 高频软件快捷键宏 (\`run_shell\`, \`os_script\`, \`execute_gui_macro\`)**：`,
      `   - 读写文件、跑脚本直接用文件工具与 \`run_shell\`；`,
      `   - 操作微信、飞书、钉钉等自绘客户端时，**优先使用 \`execute_gui_macro\` 执行快捷键搜索跳转连招**，绝不肉眼找小图标！`,
      `3. **第 2 优先级 — 网页浏览、跨 iframe/ShadowDOM 与静默附件上传 (\`browser_control\`)**：`,
      `   - 查网页、点链接、填表单、上传本地文件到网页（\`upload_files\`），**一律使用 \`browser_control\`**！`,
      `4. **第 3 优先级 — 原生桌面软件免鼠标操控 (\`desktop_app_control\`)**：`,
      `   - 通过 \`open_or_focus_app\` 获取 [@u1, @u2] 控件树，调用 \`press_element\` / \`set_element_value\` 免鼠标直控。`,
      `5. **第 4 优先级（最后兜底）— SoM 坐标标尺多屏视觉与悬停探针 (\`visual_screen_fallback\`)**：`,
      `   - 遇到陌生专业软件的无文字小图标或二级折叠菜单时，可调用 \`hover_xy\` 悬停 680ms 诱发 Tooltip 文字提示或展开子菜单；跨显示器任务先用 \`list_displays\` 查看副屏序号并传 \`displayIndex\`。`,
      `回答请使用结构清晰的 GitHub 风格 Markdown（善用表格、小标题、代码块与加粗要点）。`,
      memoryBlock,
      todoBlock,
      ragBlock,
      pluginHintBlock,
      matchedSkillPrompt,
      settings.ai.systemPrompt || ''
    ]
      .filter(Boolean)
      .join('\n');

    // Auto-Compact when session exceeds 18 messages so early context is summarized rather than lost!
    if (session.messages.length > 18) {
      await this.compactSessionHistory(session.id);
    }

    const apiMessages: Record<string, any>[] = [{ role: 'system', content: sysPrompt }];
    if (session.rollingSummary) {
      apiMessages.push({
        role: 'system',
        content: `【📌 本会话早期历史自动浓缩摘要】：\n${session.rollingSummary}`
      });
    }

    const historySlice = session.messages.slice(0, -1).slice(-14);
    for (let idx = 0; idx < historySlice.length; idx++) {
      const m = historySlice[idx];
      const isLatestUserTurn = idx === historySlice.length - 1 && m.role === 'user';
      if (m.role === 'user') {
        const attachList = m.attachments || [];
        const attachNote =
          attachList.length > 0
            ? `\n\n[用户投喂/粘贴的本地文件路径]:\n${attachList.map((p) => `- ${p}`).join('\n')}`
            : '';

        const imageUrls = isLatestUserTurn
          ? attachList
              .map((p) => this.readImageAttachmentAsDataUrl(p))
              .filter((u): u is string => Boolean(u))
          : [];

        if (imageUrls.length > 0) {
          if (this.modelRouter.isModelLikelyMultimodal(settings.ai.mainModel)) {
            apiMessages.push({
              role: 'user',
              content: [
                ...imageUrls.map((u) => ({ type: 'image_url', image_url: { url: u } })),
                { type: 'text', text: m.content + attachNote }
              ]
            });
          } else {
            // Main model is text-only -> automatically invoke Vision Coprocessor to OCR & inspect pasted screenshots!
            this.onPresenceChange({
              phase: 'planning',
              statusText: '🖼️ 正在通过多模态视觉引擎识读粘贴的图像…',
              plan: session.plan,
              sessionId: session.id
            });
            const visionReport = await this.modelRouter.analyzeUserImages(
              settings.ai,
              imageUrls,
              m.content,
              abortController.signal
            );
            const enriched = visionReport
              ? `${m.content}${attachNote}\n\n【🖼️ 视觉协处理器对用户所粘贴/上传图像的精确识读结果】：\n${visionReport}`
              : m.content + attachNote;
            apiMessages.push({ role: 'user', content: enriched });
          }
        } else {
          apiMessages.push({ role: 'user', content: m.content + attachNote });
        }
      } else if (m.role === 'assistant' && m.content) {
        apiMessages.push({ role: 'assistant', content: m.content });
      }
    }

    try {
      for (let round = 1; round <= MAX_AGENT_ROUNDS; round++) {
        if (abortController.signal.aborted) break;

        this.onPresenceChange({
          phase: 'planning',
          statusText: round === 1 ? '正在拆解任务…' : `正在推理第 ${round} 步…`,
          stepProgress: `${round}/${MAX_AGENT_ROUNDS}`,
          plan: session.plan,
          sessionId: session.id
        });

        const windowedMessages = this.buildWindowedApiMessages(apiMessages);

        const streamRes = await this.modelRouter.streamChatWithTools(
          settings.ai,
          windowedMessages,
          availableTools,
          (delta) => {
            assistantMsg.content += delta;
            this.onSessionUpdate(session!);
          },
          abortController.signal
        );

        session.tokenStats = {
          promptTokens: (session.tokenStats?.promptTokens || 0) + streamRes.usage.promptTokens,
          completionTokens:
            (session.tokenStats?.completionTokens || 0) + streamRes.usage.completionTokens,
          totalTokens: (session.tokenStats?.totalTokens || 0) + streamRes.usage.totalTokens,
          compactedCount: session.tokenStats?.compactedCount || 0
        };

        if (streamRes.toolCalls.length === 0) {
          // Mark remaining in_progress plan steps done on completion
          if (session.plan && session.plan.length > 0) {
            session.plan = session.plan.map((s) =>
              s.status === 'in_progress' ? { ...s, status: 'done' } : s
            );
          }
          this.store.upsertSession(session);
          this.onSessionUpdate(session);

          const summaryLine = (streamRes.content || assistantMsg.content || '任务已完成！')
            .replace(/[#*`>]/g, '')
            .trim()
            .slice(0, 88);

          this.onPresenceChange({
            phase: 'completed',
            statusText: '任务已完成 ✨',
            plan: session.plan,
            sessionId: session.id
          });
          this.onPetSpeak(`✅ ${summaryLine}`, { celebrate: true });

          setTimeout(() => {
            if (!this.activeAbort) {
              this.onPresenceChange({ phase: 'idle', statusText: '' });
            }
          }, 5000);
          break;
        }

        apiMessages.push({
          role: 'assistant',
          content: streamRes.content || null,
          tool_calls: streamRes.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc.argumentsJson || '{}' }
          }))
        });

        let latestFallbackScreenshot: string | undefined;
        let latestActionDesc = '';

        for (const tc of streamRes.toolCalls) {
          if (abortController.signal.aborted) break;

          let parsedArgs: Record<string, unknown> = {};
          try {
            parsedArgs = JSON.parse(tc.argumentsJson || '{}');
          } catch {
            parsedArgs = {};
          }

          const callEntry: ToolCallEntry = {
            id: tc.id,
            name: tc.name,
            args: parsedArgs,
            status: 'running'
          };
          assistantMsg.toolCalls = assistantMsg.toolCalls || [];
          assistantMsg.toolCalls.push(callEntry);
          this.onSessionUpdate(session);

          const safety = evaluateToolSafety(
            tc.name,
            parsedArgs,
            session.workspaceDir,
            settings.ai.requireApprovalForSensitive
          );

          if (safety.requiresApproval) {
            callEntry.status = 'awaiting_approval';
            const approvalReq: ApprovalRequest = {
              id: `appr_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
              sessionId: session.id,
              toolName: tc.name,
              title: safety.title,
              detail: safety.detail,
              riskLevel: safety.riskLevel === 'high' ? 'high' : 'medium',
              createdAt: Date.now()
            };

            this.onPresenceChange({
              phase: 'approval_needed',
              statusText: safety.title,
              plan: session.plan,
              sessionId: session.id,
              pendingApproval: approvalReq
            });
            this.onSessionUpdate(session);

            const approved = await new Promise<boolean>((resolve) => {
              this.pendingApprovals.set(approvalReq.id, resolve);
            });

            if (!approved) {
              callEntry.status = 'error';
              callEntry.result = '用户拒绝了此次敏感操作执行。';
              apiMessages.push({
                role: 'tool',
                tool_call_id: tc.id,
                content: callEntry.result
              });
              this.onSessionUpdate(session);
              continue;
            }
            callEntry.status = 'running';
          }

          const phase = this.phaseForTool(tc.name);
          const briefLabel =
            tc.name === 'desktop_app_control'
              ? `语义操控: ${String(parsedArgs.app || '')} ${String(parsedArgs.action || '')} ${String(parsedArgs.selector || '')}`
              : tc.name === 'browser_control'
                ? `浏览器 DOM: ${String(parsedArgs.action || '')} ${String(parsedArgs.ref || parsedArgs.url || '')}`
                : tc.name === 'os_script'
                  ? `系统脚本直控 (${String(parsedArgs.language || '')})`
                  : tc.name === 'run_shell'
                    ? `终端: ${String(parsedArgs.command || '').slice(0, 30)}`
                    : tc.name.startsWith('mcp__')
                      ? `🔌 MCP 插件: ${tc.name.replace(/^mcp__/, '')}`
                      : tc.name.startsWith('plugin__')
                        ? `🧩 本地插件: ${tc.name.replace(/^plugin__/, '')}`
                        : `执行 ${tc.name}…`;

          this.onPresenceChange({
            phase,
            statusText: briefLabel,
            stepProgress: `${round}/${MAX_AGENT_ROUNDS}`,
            plan: session.plan,
            sessionId: session.id
          });

          const startTs = Date.now();
          try {
            if (this.pluginManager.isDynamicPluginTool(tc.name)) {
              const pluginText = await this.pluginManager.executeDynamicTool(
                tc.name,
                parsedArgs,
                session.currentCwd || session.workspaceDir
              );
              callEntry.status = 'done';
              callEntry.durationMs = Date.now() - startTs;
              callEntry.result = pluginText;
              apiMessages.push({
                role: 'tool',
                tool_call_id: tc.id,
                content: pluginText
              });
            } else {
              if (tc.name === 'visual_screen_fallback') this.isExecutingPhysicalMouse = true;

              const out = await executeBuiltinTool(tc.name, parsedArgs, {
                store: this.store,
                workspaceDir: session.workspaceDir,
                currentCwd: session.currentCwd || session.workspaceDir,
                setCurrentCwd: (nextCwd) => {
                  session!.currentCwd = nextCwd;
                },
                aiConfig: settings.ai,
                osDriver: this.osDriver,
                somAnnotator: this.somAnnotator,
                browserEngine: this.browserEngine,
                workspaceTools: this.workspaceTools,
                modelRouter: this.modelRouter,
                knowledgeBase: this.knowledgeBase,
                swarmRunner: this.swarmRunner,
                getPetWindow: this.getPetWindow,
                getWorkbenchWindow: this.getWorkbenchWindow,
                onSettingsChanged: () => this.onSettingsChanged(),
                onPlanUpdate: (steps: PlanStep[]) => {
                  session!.plan = steps;
                  this.onPresenceChange({
                    phase: 'planning',
                    statusText: steps.find((s) => s.status === 'in_progress')?.title || '更新执行计划',
                    plan: steps,
                    sessionId: session!.id
                  });
                  this.onSessionUpdate(session!);
                },
                onSwarmProgress: (workers) => {
                  this.onPresenceChange({
                    phase: 'coding',
                    statusText: `🐝 ${workers.filter((w) => w.status === 'done').length}/${workers.length} 子智能体并行执行中…`,
                    plan: session!.plan,
                    sessionId: session!.id,
                    swarmWorkers: workers
                  });
                },
                onScreenAction: (rec) => {
                  session!.screenActions.unshift(rec);
                  if (session!.screenActions.length > 25) {
                    session!.screenActions = session!.screenActions.slice(0, 25);
                  }
                  this.onSessionUpdate(session!);
                },
                onTerminalLog: (log) => {
                  session!.terminalLogs = session!.terminalLogs || [];
                  session!.terminalLogs.unshift(log);
                  if (session!.terminalLogs.length > 30) {
                    session!.terminalLogs = session!.terminalLogs.slice(0, 30);
                  }
                  this.onSessionUpdate(session!);
                },
                onFileDiff: (diff) => {
                  session!.fileDiffs.unshift(diff);
                  if (session!.fileDiffs.length > 25) {
                    session!.fileDiffs = session!.fileDiffs.slice(0, 25);
                  }
                  this.onSessionUpdate(session!);
                },
                signal: abortController.signal
              });

              callEntry.status = 'done';
              callEntry.durationMs = Date.now() - startTs;
              callEntry.result = out.text;
              callEntry.screenshotDataUrl = out.screenshotDataUrl;
              callEntry.targetPoint = out.targetPoint;

              if (tc.name === 'visual_screen_fallback' && out.screenshotDataUrl) {
                latestFallbackScreenshot = out.screenshotDataUrl;
                latestActionDesc = briefLabel;
              }

              apiMessages.push({
                role: 'tool',
                tool_call_id: tc.id,
                content: out.text
              });
            }
          } catch (toolErr: any) {
            callEntry.status = 'error';
            callEntry.durationMs = Date.now() - startTs;
            callEntry.result = `工具执行异常：${toolErr?.message || String(toolErr)}`;
            apiMessages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: callEntry.result
            });
          } finally {
            this.isExecutingPhysicalMouse = false;
            this.store.upsertSession(session);
            this.onSessionUpdate(session);
          }
        }

        if (latestFallbackScreenshot) {
          apiMessages.push({
            role: 'user',
            _isVisualObservation: true,
            _stepRound: round,
            content: [
              {
                type: 'text',
                text: `[第 ${round} 步视觉兜底核验帧：${latestActionDesc}]`
              },
              {
                type: 'image_url',
                image_url: { url: latestFallbackScreenshot }
              }
            ]
          });
        }

        if (assistantMsg.content && !assistantMsg.content.endsWith('\n')) {
          assistantMsg.content += '\n\n';
        }
      }
    } catch (err: any) {
      if (!abortController.signal.aborted) {
        const msg = err?.message || String(err);
        assistantMsg.content += `\n⚠️ 执行中断：${msg}`;
        this.store.upsertSession(session);
        this.onSessionUpdate(session);
        this.onPresenceChange({ phase: 'error', statusText: '执行遇到问题', sessionId: session.id });
        this.onPetSpeak(`⚠️ 哎呀遇到点问题：${msg.slice(0, 50)}`, { isError: true });
      }
    } finally {
      if (this.activeAbort === abortController) {
        this.activeAbort = null;
        this.stopShakeMonitor();
      }
    }

    return session;
  }
}
