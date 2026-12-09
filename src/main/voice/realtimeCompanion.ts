import { BrowserWindow, nativeImage } from 'electron';
import { ChildProcess, spawn } from 'child_process';
import {
  AIModelConfig,
  RealtimeCompanionState,
  RealtimeScreenContext,
  RealtimeTurnItem,
  RealtimeVoicePhase
} from '../../shared/types';
import { ModelRouter } from '../agent/modelRouter';
import { DEFAULT_REPLY_LANGUAGE, replyLanguageCue } from '../agent/replyLanguage';
import { ObservedDesktopContext, OSDriver } from '../drivers/osDriver';
import { AppStore } from '../store/appStore';
import {
  buildVoiceActionPrompt,
  classifyVoiceUtterance,
  formatSpokenActionSummary
} from './voiceActionRouter';
import { VoiceAsrEngine } from './voiceEngine';

const WHISPER_SILENCE_ARTIFACTS = new Set([
  '谢谢观看',
  '感谢观看',
  '字幕由amara.org社区提供',
  '请不吝点赞订阅转发打赏支持明镜与点点栏目',
  'you',
  'thank you.',
  '.',
  '。',
  '，',
  '？',
  '！'
]);

function cleanSpeechForTts(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, '，代码片段请看屏幕，')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[*_~#>|-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export class RealtimeScreenCompanion {
  private store: AppStore;
  private osDriver: OSDriver;
  private voiceEngine: VoiceAsrEngine;
  private modelRouter: ModelRouter;
  private getWindowsToEvade: () => Array<BrowserWindow | null | undefined>;
  private onUpdate: (state: RealtimeCompanionState) => void;
  private onPetSpeak: (text: string, opts?: { celebrate?: boolean; isError?: boolean }) => void;
  private executeAction?: (
    enrichedPrompt: string,
    rawUtterance: string
  ) => Promise<{ ok: boolean; reply: string; sessionId?: string }>;
  private onAbortAction?: () => void;

  private state: RealtimeCompanionState = {
    active: false,
    phase: 'idle',
    muted: false,
    coReadScreen: true,
    allowActionDispatch: true,
    displayIndex: 0,
    ttsEnabled: true,
    ttsRate: 1.05,
    statusText: '实时伴读待命（开启后可免按键边看屏幕边语音对话，识别到操作指令还能直接动手执行）',
    turns: [],
    bargeInCount: 0
  };

  private turnEpoch = 0;
  private activeAbort: AbortController | null = null;
  private activeActionRunning = false;
  private activeTtsProc: ChildProcess | null = null;
  private ttsQueue: string[] = [];
  private isDrainingTts = false;

  constructor(deps: {
    store: AppStore;
    osDriver: OSDriver;
    voiceEngine: VoiceAsrEngine;
    modelRouter: ModelRouter;
    getWindowsToEvade: () => Array<BrowserWindow | null | undefined>;
    onUpdate: (state: RealtimeCompanionState) => void;
    onPetSpeak: (text: string, opts?: { celebrate?: boolean; isError?: boolean }) => void;
    executeAction?: (
      enrichedPrompt: string,
      rawUtterance: string
    ) => Promise<{ ok: boolean; reply: string; sessionId?: string }>;
    onAbortAction?: () => void;
  }) {
    this.store = deps.store;
    this.osDriver = deps.osDriver;
    this.voiceEngine = deps.voiceEngine;
    this.modelRouter = deps.modelRouter;
    this.getWindowsToEvade = deps.getWindowsToEvade;
    this.onUpdate = deps.onUpdate;
    this.onPetSpeak = deps.onPetSpeak;
    this.executeAction = deps.executeAction;
    this.onAbortAction = deps.onAbortAction;
  }

  getState(): RealtimeCompanionState {
    return {
      ...this.state,
      turns: [...this.state.turns]
    };
  }

  private emit(): void {
    this.onUpdate(this.getState());
  }

  private setPhase(phase: RealtimeVoicePhase, statusText: string): void {
    this.state.phase = phase;
    this.state.statusText = statusText;
    this.emit();
  }

  async startSession(opts?: {
    coReadScreen?: boolean;
    displayIndex?: number;
    ttsEnabled?: boolean;
    ttsRate?: number;
  }): Promise<RealtimeCompanionState> {
    if (opts?.coReadScreen !== undefined) this.state.coReadScreen = Boolean(opts.coReadScreen);
    if (typeof opts?.displayIndex === 'number') this.state.displayIndex = opts.displayIndex;
    if (opts?.ttsEnabled !== undefined) this.state.ttsEnabled = Boolean(opts.ttsEnabled);
    if (typeof opts?.ttsRate === 'number') {
      this.state.ttsRate = Math.max(0.7, Math.min(1.6, opts.ttsRate));
    }

    this.state.active = true;
    this.state.muted = false;
    this.state.phase = 'listening';
    this.state.statusText = '🎙️ 正在全双工倾听… 直接开口即可对话，随时可插话打断';
    this.emit();

    if (this.state.coReadScreen) {
      void this.refreshScreenPreview().catch(() => {});
    }
    this.onPetSpeak('🎙️ 已开启全双工屏幕伴读，边看屏幕边聊吧！', { celebrate: true });
    return this.getState();
  }

  stopSession(): RealtimeCompanionState {
    this.interrupt(false);
    this.state.active = false;
    this.state.muted = false;
    this.state.phase = 'idle';
    this.state.liveTranscript = undefined;
    this.state.streamingReply = undefined;
    this.state.statusText = '实时伴读已关闭';
    this.emit();
    return this.getState();
  }

  updateOptions(patch: {
    muted?: boolean;
    coReadScreen?: boolean;
    allowActionDispatch?: boolean;
    displayIndex?: number;
    ttsEnabled?: boolean;
    ttsRate?: number;
  }): RealtimeCompanionState {
    if (patch.allowActionDispatch !== undefined) {
      this.state.allowActionDispatch = Boolean(patch.allowActionDispatch);
    }
    if (patch.muted !== undefined) {
      this.state.muted = Boolean(patch.muted);
      if (this.state.active && this.state.phase === 'listening' && this.state.muted) {
        this.state.statusText = '🔇 麦克风已静音（仍可发送文字伴读提问）';
      } else if (this.state.active && !this.state.muted && this.state.phase === 'idle') {
        this.state.phase = 'listening';
        this.state.statusText = '🎙️ 正在全双工倾听…';
      }
    }
    if (patch.coReadScreen !== undefined) {
      this.state.coReadScreen = Boolean(patch.coReadScreen);
      if (this.state.coReadScreen && this.state.active) {
        void this.refreshScreenPreview().catch(() => {});
      }
    }
    if (typeof patch.displayIndex === 'number') {
      this.state.displayIndex = Math.max(0, patch.displayIndex | 0);
      if (this.state.coReadScreen && this.state.active) {
        void this.refreshScreenPreview().catch(() => {});
      }
    }
    if (patch.ttsEnabled !== undefined) {
      this.state.ttsEnabled = Boolean(patch.ttsEnabled);
      if (!this.state.ttsEnabled) this.stopTtsPlayback();
    }
    if (typeof patch.ttsRate === 'number' && Number.isFinite(patch.ttsRate)) {
      this.state.ttsRate = Math.max(0.7, Math.min(1.6, patch.ttsRate));
    }
    this.emit();
    return this.getState();
  }

  clearHistory(): RealtimeCompanionState {
    this.state.turns = [];
    this.state.bargeInCount = 0;
    this.emit();
    return this.getState();
  }

  private stopTtsPlayback(): void {
    this.ttsQueue = [];
    if (this.activeTtsProc) {
      try {
        this.activeTtsProc.kill('SIGTERM');
      } catch {}
      this.activeTtsProc = null;
    }
    this.isDrainingTts = false;
  }

  interrupt(isVoiceBargeIn = true): RealtimeCompanionState {
    this.turnEpoch += 1;

    const wasBusy =
      this.state.phase === 'thinking' ||
      this.state.phase === 'speaking' ||
      this.activeActionRunning ||
      Boolean(this.activeAbort) ||
      Boolean(this.activeTtsProc);

    if (this.activeAbort) {
      try {
        this.activeAbort.abort();
      } catch {}
      this.activeAbort = null;
    }
    if (this.activeActionRunning) {
      this.activeActionRunning = false;
      try {
        this.onAbortAction?.();
      } catch {}
    }
    this.stopTtsPlayback();

    if (this.state.streamingReply && this.state.streamingReply.trim()) {
      const partial = this.state.streamingReply.trim();
      this.state.turns = [
        ...this.state.turns.slice(-29),
        {
          id: `rt_${Date.now()}_int`,
          role: 'assistant',
          text: `${partial} …`,
          createdAt: Date.now(),
          interrupted: true
        }
      ];
      this.state.streamingReply = undefined;
    }

    if (wasBusy && isVoiceBargeIn) {
      this.state.bargeInCount += 1;
    }

    if (this.state.active) {
      this.state.phase = this.state.muted ? 'idle' : 'listening';
      this.state.statusText = isVoiceBargeIn
        ? '⚡ 已响应插话打断 · 正在倾听你的新问题…'
        : this.state.muted
          ? '🔇 已停止播报（麦克风静音中）'
          : '🎙️ 已停止当前播报 · 继续倾听中…';
    } else {
      this.state.phase = 'idle';
    }

    this.emit();
    return this.getState();
  }

  async refreshScreenPreview(): Promise<RealtimeScreenContext | undefined> {
    try {
      const observedPromise = this.osDriver
        .observeDesktopContext()
        .catch((): ObservedDesktopContext => ({
          trusted: false,
          isSelf: true
        }));
      const shotPromise = this.state.coReadScreen
        ? this.osDriver
            .captureScreenClean(this.getWindowsToEvade(), false, this.state.displayIndex, true)
            .catch(() => null)
        : Promise.resolve(null);

      const [obs, shot] = await Promise.all([observedPromise, shotPromise]);

      let thumbnailDataUrl: string | undefined;
      let ocrSummary: string | undefined;

      if (shot) {
        try {
          const thumb = nativeImage
            .createFromDataURL(shot.dataUrl)
            .resize({ width: 640 });
          thumbnailDataUrl = `data:image/jpeg;base64,${thumb.toJPEG(74).toString('base64')}`;
        } catch {
          thumbnailDataUrl = shot.dataUrl;
        }

        if (Array.isArray(shot.ocrBlocks) && shot.ocrBlocks.length > 0) {
          const sorted = [...shot.ocrBlocks]
            .filter((b) => b.text && b.text.trim().length > 0 && (b.confidence ?? 1) >= 0.35)
            .sort((a, b) => (Math.abs(a.y - b.y) > 14 ? a.y - b.y : a.x - b.x));
          ocrSummary = sorted
            .slice(0, 55)
            .map((b) => b.text.trim())
            .join(' | ')
            .slice(0, 2000);
        }
      }

      const ctx: RealtimeScreenContext = {
        capturedAt: Date.now(),
        appName: !obs.isSelf && obs.appName ? obs.appName : obs.appName || '桌面画面',
        windowTitle: obs.windowTitle || undefined,
        focusedLabel: obs.focusedLabel || undefined,
        selectedText: obs.selectedText ? obs.selectedText.slice(0, 800) : undefined,
        ocrSummary,
        thumbnailDataUrl,
        displayIndex: this.state.displayIndex
      };

      this.state.latestScreen = ctx;
      this.emit();
      return ctx;
    } catch {
      return this.state.latestScreen;
    }
  }

  async handleUtteranceWav(
    wavBase64: string
  ): Promise<{ ok: boolean; text?: string; ignored?: boolean; error?: string }> {
    if (!this.state.active || this.state.muted || !wavBase64) {
      return { ok: false, ignored: true };
    }

    // Any new completed user utterance interrupts leftover assistant TTS/stream
    if (this.state.phase === 'speaking' || this.state.phase === 'thinking') {
      this.interrupt(true);
    }

    const epoch = ++this.turnEpoch;
    this.setPhase('transcribing', '🎧 正在极速识别语音并同步捕捉屏幕上下文…');

    const aiConfig = this.store.getSettings().ai;

    // Run ASR transcription AND zero-flicker screen + OCR capture simultaneously for minimum latency!
    const [asrRes, screenCtx] = await Promise.all([
      this.voiceEngine.transcribeWavBase64(wavBase64, aiConfig),
      this.state.coReadScreen ? this.refreshScreenPreview() : Promise.resolve(undefined)
    ]);

    if (epoch !== this.turnEpoch) {
      return { ok: false, ignored: true };
    }

    const text = (asrRes.text || '').trim();
    const normalized = text.toLowerCase().replace(/\s+/g, '');
    if (!asrRes.ok || !text || text.length < 2 || WHISPER_SILENCE_ARTIFACTS.has(normalized)) {
      this.setPhase(
        this.state.muted ? 'idle' : 'listening',
        '🎙️ 正在全双工倾听…（未检测到有效语句）'
      );
      return { ok: false, ignored: true, error: asrRes.error };
    }

    await this.processUserTurn(text, screenCtx, epoch);
    return { ok: true, text };
  }

  async handleTextUtterance(rawText: string): Promise<{ ok: boolean; error?: string }> {
    const text = (rawText || '').trim();
    if (!text) return { ok: false, error: '内容为空' };

    if (!this.state.active) {
      this.state.active = true;
    }
    if (this.state.phase === 'speaking' || this.state.phase === 'thinking') {
      this.interrupt(false);
    }

    const epoch = ++this.turnEpoch;
    this.setPhase('thinking', '👁️ 正在结合当前屏幕上下文思考…');
    const screenCtx = this.state.coReadScreen ? await this.refreshScreenPreview() : undefined;
    if (epoch !== this.turnEpoch) return { ok: false };

    await this.processUserTurn(text, screenCtx, epoch);
    return { ok: true };
  }

  private async processUserTurn(
    userText: string,
    screenCtx: RealtimeScreenContext | undefined,
    epoch: number
  ): Promise<void> {
    const userTurn: RealtimeTurnItem = {
      id: `rt_u_${Date.now()}`,
      role: 'user',
      text: userText,
      createdAt: Date.now(),
      screenApp: screenCtx?.appName,
      screenTitle: screenCtx?.windowTitle,
      thumbnailDataUrl: screenCtx?.thumbnailDataUrl
    };

    this.state.liveTranscript = userText;
    this.state.streamingReply = '';
    this.state.turns = [...this.state.turns.slice(-29), userTurn];

    // Live Screen + Voice Action Copilot: when the user speaks an actionable command
    // ("发给微信上的老王" / "调暗亮度" / "点导出按钮" / "/交互看板"), dispatch directly
    // to the real tool-using AgentOrchestrator with live screen context and read back a concise TTS summary!
    const intent = classifyVoiceUtterance(userText, screenCtx);
    if (
      this.state.allowActionDispatch !== false &&
      this.executeAction &&
      intent.mode === 'action'
    ) {
      this.setPhase('thinking', `⚡ 语音副驾驶正在动手执行「${userText.slice(0, 22)}」…`);
      this.onPetSpeak(`⚡ 收到，正在执行：${userText.slice(0, 32)}`);
      this.activeActionRunning = true;
      try {
        const enrichedPrompt = buildVoiceActionPrompt(userText, screenCtx);
        const actionRes = await this.executeAction(enrichedPrompt, userText);
        this.activeActionRunning = false;
        if (epoch !== this.turnEpoch) return;

        const fullReply = (actionRes.reply || '操作已完成。').trim();
        this.state.turns = [
          ...this.state.turns.slice(-29),
          {
            id: `rt_a_${Date.now()}`,
            role: 'assistant',
            text: fullReply,
            createdAt: Date.now(),
            actionExecuted: true,
            actionSessionId: actionRes.sessionId
          }
        ];
        this.state.streamingReply = undefined;
        this.state.liveTranscript = undefined;

        const spokenSummary = formatSpokenActionSummary(fullReply, 155);
        this.onPetSpeak(spokenSummary.slice(0, 110), {
          celebrate: actionRes.ok,
          isError: !actionRes.ok
        });

        if (this.state.ttsEnabled && spokenSummary) {
          this.setPhase('speaking', '🔊 操作已执行 · 正在播报结果（随时可插话打断）…');
          this.enqueueTts(spokenSummary, epoch);
        } else {
          this.setPhase(
            this.state.active && !this.state.muted ? 'listening' : 'idle',
            this.state.active && !this.state.muted
              ? '🎙️ 操作完成 · 继续全双工倾听中…'
              : '实时伴读待命'
          );
        }
        return;
      } catch (err: any) {
        this.activeActionRunning = false;
        if (epoch !== this.turnEpoch) return;
        const msg = (err?.message || '执行失败').slice(0, 60);
        this.state.turns = [
          ...this.state.turns.slice(-29),
          {
            id: `rt_a_${Date.now()}`,
            role: 'assistant',
            text: `执行遇到问题：${msg}`,
            createdAt: Date.now(),
            actionExecuted: true
          }
        ];
        this.state.streamingReply = undefined;
        this.state.liveTranscript = undefined;
        this.setPhase(
          this.state.active && !this.state.muted ? 'listening' : 'idle',
          `⚠️ 语音执行异常: ${msg}`
        );
        return;
      }
    }

    this.setPhase('thinking', `🧠 正在思考「${userText.slice(0, 22)}」…`);

    const aiConfig: AIModelConfig = this.store.getSettings().ai;
    const controller = new AbortController();
    this.activeAbort = controller;

    // Build concise conversation history (last 8 turns) + live screen co-reading context
    const sysPrompt = [
      '你是 PetPilot 灵爪全双工实时语音屏幕伴读搭档（对标 Muse 实时多模态共创伴侣）。',
      DEFAULT_REPLY_LANGUAGE,
      '你正坐在用户身边，一边实时看着用户的电脑屏幕画面与前台窗口，一边和用户自然语音交谈。',
      '回答原则：',
      '1. 口语化、自然亲切、直击重点，每次回答尽量控制在 2~5 句话以内（除非用户明确要求详细展开或写代码），非常适合直接语音朗读。',
      '2. 充分利用下方提供的【当前实时伴读屏幕上下文】（前台应用、窗口标题、选中文本、屏幕视觉 OCR 文本或图像）精准解答“这页讲了什么”、“这个报错怎么修”、“帮我润色选中的话”等指代性问题。',
      '3. 不要朗读冗长的符号或无意义的客套话。',
      aiConfig.systemPrompt,
      replyLanguageCue(userText, aiConfig.systemPrompt)
    ].filter(Boolean).join('\n');

    const historyMsgs: any[] = [{ role: 'system', content: sysPrompt }];
    const priorTurns = this.state.turns.slice(-9, -1);
    for (const t of priorTurns) {
      historyMsgs.push({
        role: t.role,
        content: t.text
      });
    }

    const screenFacts: string[] = [];
    if (screenCtx) {
      if (screenCtx.appName || screenCtx.windowTitle) {
        screenFacts.push(
          `- 前台应用与窗口: ${[screenCtx.appName, screenCtx.windowTitle].filter(Boolean).join(' · ')}`
        );
      }
      if (screenCtx.focusedLabel) {
        screenFacts.push(`- 焦点控件: ${screenCtx.focusedLabel}`);
      }
      if (screenCtx.selectedText) {
        screenFacts.push(`- 用户当前高亮选中文本:\n${screenCtx.selectedText}`);
      }
      if (screenCtx.ocrSummary) {
        screenFacts.push(`- 屏幕实时识别文字摘要 (Apple Vision OCR):\n${screenCtx.ocrSummary}`);
      }
    }

    const enrichedText = screenFacts.length > 0
      ? `【当前实时伴读屏幕上下文】\n${screenFacts.join('\n')}\n\n【用户刚刚语音说】\n${userText}`
      : userText;

    const chosenModel = aiConfig.mainModel || 'qwen-plus';
    const supportsVision = this.modelRouter.isModelLikelyMultimodal(chosenModel);

    if (supportsVision && screenCtx?.thumbnailDataUrl) {
      historyMsgs.push({
        role: 'user',
        content: [
          { type: 'text', text: enrichedText },
          { type: 'image_url', image_url: { url: screenCtx.thumbnailDataUrl } }
        ]
      });
    } else {
      historyMsgs.push({
        role: 'user',
        content: enrichedText
      });
    }

    let sentenceBuffer = '';
    let lastEmitTs = 0;

    try {
      const res = await this.modelRouter.streamChatWithTools(
        aiConfig,
        historyMsgs,
        [],
        (delta) => {
          if (epoch !== this.turnEpoch) return;
          this.state.streamingReply = (this.state.streamingReply || '') + delta;
          sentenceBuffer += delta;

          // Flush complete spoken sentences immediately so TTS starts in <1s!
          if (this.state.ttsEnabled) {
            const parts = sentenceBuffer.split(/([。！？；.!?\n]+)/);
            if (parts.length >= 3) {
              let completeChunk = '';
              while (parts.length >= 3) {
                completeChunk += (parts.shift() || '') + (parts.shift() || '');
              }
              sentenceBuffer = parts.join('');
              const cleaned = cleanSpeechForTts(completeChunk);
              if (cleaned.length >= 2) {
                if (this.state.phase !== 'speaking') {
                  this.state.phase = 'speaking';
                  this.state.statusText = '🔊 正在语音回应（直接开口即可随时插话打断）…';
                }
                this.enqueueTts(cleaned, epoch);
              }
            }
          }

          const now = Date.now();
          if (now - lastEmitTs >= 120) {
            lastEmitTs = now;
            this.emit();
          }
        },
        controller.signal
      );

      if (epoch !== this.turnEpoch) return;
      this.activeAbort = null;

      const fullReply = (res.content || this.state.streamingReply || '').trim();
      const tailClean = cleanSpeechForTts(sentenceBuffer);
      if (this.state.ttsEnabled && tailClean.length > 0) {
        if (this.state.phase !== 'speaking') {
          this.state.phase = 'speaking';
          this.state.statusText = '🔊 正在语音回应（直接开口即可随时插话打断）…';
        }
        this.enqueueTts(tailClean, epoch);
      }

      if (fullReply) {
        this.state.turns = [
          ...this.state.turns.slice(-29),
          {
            id: `rt_a_${Date.now()}`,
            role: 'assistant',
            text: fullReply,
            createdAt: Date.now()
          }
        ];
        this.onPetSpeak(fullReply.slice(0, 110));
      }
      this.state.streamingReply = undefined;
      this.state.liveTranscript = undefined;

      // If TTS wasn't enabled or nothing queued, return to listening immediately
      if (!this.state.ttsEnabled || (!this.isDrainingTts && this.ttsQueue.length === 0)) {
        this.setPhase(
          this.state.active && !this.state.muted ? 'listening' : 'idle',
          this.state.active && !this.state.muted
            ? '🎙️ 正在全双工倾听… 直接开口即可继续交流'
            : '实时伴读待命'
        );
      } else {
        this.emit();
      }
    } catch (err: any) {
      if (epoch !== this.turnEpoch || controller.signal.aborted) return;
      this.activeAbort = null;
      this.state.streamingReply = undefined;
      this.setPhase(
        this.state.active && !this.state.muted ? 'listening' : 'idle',
        `⚠️ 伴读响应异常: ${(err?.message || '请求失败').slice(0, 48)}`
      );
    }
  }

  private enqueueTts(sentence: string, epoch: number): void {
    this.ttsQueue.push(sentence);
    if (!this.isDrainingTts) {
      void this.drainTtsQueue(epoch);
    }
  }

  private async drainTtsQueue(epoch: number): Promise<void> {
    this.isDrainingTts = true;
    try {
      while (this.ttsQueue.length > 0 && epoch === this.turnEpoch && this.state.ttsEnabled) {
        const nextText = this.ttsQueue.shift()!;
        await this.speakSingleSentenceNative(nextText, epoch);
      }
    } finally {
      if (epoch === this.turnEpoch) {
        this.isDrainingTts = false;
        this.activeTtsProc = null;
        if (this.state.active) {
          this.setPhase(
            this.state.muted ? 'idle' : 'listening',
            this.state.muted
              ? '🔇 播报完成（麦克风静音中）'
              : '🎙️ 正在全双工倾听… 直接开口即可继续对话'
          );
        }
      }
    }
  }

  private speakSingleSentenceNative(text: string, epoch: number): Promise<void> {
    return new Promise((resolve) => {
      if (!text.trim() || epoch !== this.turnEpoch) {
        resolve();
        return;
      }

      if (process.platform === 'darwin') {
        const wpm = Math.round(195 * (this.state.ttsRate || 1.0));
        const proc = spawn('/usr/bin/say', ['-r', String(wpm), text], { stdio: 'ignore' });
        this.activeTtsProc = proc;
        proc.once('close', () => {
          if (this.activeTtsProc === proc) this.activeTtsProc = null;
          resolve();
        });
        proc.once('error', () => {
          if (this.activeTtsProc === proc) this.activeTtsProc = null;
          resolve();
        });
      } else if (process.platform === 'win32') {
        const winRate = Math.max(-4, Math.min(6, Math.round(((this.state.ttsRate || 1) - 1) * 8)));
        const b64 = Buffer.from(text, 'utf-8').toString('base64');
        const psCmd = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.Rate = ${winRate}; $txt = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}')); $s.Speak($txt)`;
        const proc = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', psCmd], {
          stdio: 'ignore',
          windowsHide: true
        });
        this.activeTtsProc = proc;
        proc.once('close', () => {
          if (this.activeTtsProc === proc) this.activeTtsProc = null;
          resolve();
        });
        proc.once('error', () => {
          if (this.activeTtsProc === proc) this.activeTtsProc = null;
          resolve();
        });
      } else {
        resolve();
      }
    });
  }
}
