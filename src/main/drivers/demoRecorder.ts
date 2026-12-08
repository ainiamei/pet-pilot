import { setTimeout as wait } from 'node:timers/promises';
import {
  AIModelConfig,
  AppSkillDefinition,
  DemoRecorderState,
  DeterministicMacroStep,
  RecordedDemoEvent
} from '../../shared/types';
import { ModelRouter } from '../agent/modelRouter';
import { OSDriver } from './osDriver';
import { bindMacroParameters, parameterizeMacro } from './macroParameters';

export class DemoRecorder {
  private osDriver: OSDriver;
  private recording = false;
  private synthesizing = false;
  private startedAt = 0;
  private events: RecordedDemoEvent[] = [];
  private lastGeneratedSkill?: AppSkillDefinition;
  private pollTimer: NodeJS.Timeout | null = null;
  private onStateChange?: (st: DemoRecorderState) => void;

  private nativeCapture = false;
  private starting = false;
  private pollPending = false;
  private macroStatus = '';
  private replayAbort?: AbortController;
  private healedTargets = new Map<string, { x: number; y: number }>();

  private lastApp = '';
  private lastWinTitle = '';
  private lastElementSig = '';
  private lastClipboard = '';

  constructor(osDriver: OSDriver, onStateChange?: (st: DemoRecorderState) => void) {
    this.osDriver = osDriver;
    this.onStateChange = onStateChange;
  }

  getState(): DemoRecorderState {
    return {
      recording: this.recording,
      startedAt: this.startedAt || undefined,
      events: this.events,
      synthesizing: this.synthesizing,
      lastGeneratedSkill: this.lastGeneratedSkill,
      macroStatus: this.macroStatus
    };
  }

  isRecording(): boolean {
    return this.recording;
  }

  private emit(): void {
    this.onStateChange?.(this.getState());
  }

  isBusy(): boolean {
    return this.recording || this.starting || this.synthesizing || Boolean(this.replayAbort);
  }

  isReplaying(): boolean {
    return Boolean(this.replayAbort);
  }

  stopReplay(): void {
    this.replayAbort?.abort();
  }

  async replay(skill: AppSkillDefinition, parameters?: unknown, outerSignal?: AbortSignal): Promise<{
    ok: boolean; completed: number; error?: string; learnedSteps?: DeterministicMacroStep[];
  }> {
    const steps = skill.macroSteps;
    if (this.isBusy() || !steps?.length || steps.length > 250 || skill.macroPlatform !== process.platform) {
      return { ok: false, completed: 0, error: '当前平台或录制状态无法运行此宏。' };
    }
    const controller = new AbortController();
    this.replayAbort = controller;
    const signal = outerSignal ? AbortSignal.any([controller.signal, outerSignal]) : controller.signal;
    let completed = 0;
    try {
      const bound = bindMacroParameters(skill, parameters);
      const repairs = new Map<number, { x: number; y: number }>();
      let appId = '';
      let previousAt = steps[0].at;
      for (const [index, step] of bound.entries()) {
        signal.throwIfAborted();
        const delay = Math.max(0, Math.min(5000, step.at - previousAt));
        if (delay) await wait(delay, undefined, { signal });
        if (step.window.id !== appId) {
          appId = step.window.id;
          // Windows may require the user to bring the target forward when foreground activation is denied.
          await this.osDriver.focusMacroApp(appId).catch(() => {});
        }
        const deadline = Date.now() + 4000;
        let result;
        do {
          signal.throwIfAborted();
          const target = await this.rebindMacroTarget(step);
          signal.throwIfAborted();
          result = target ? await this.dispatchMacroStep(target.step, signal) :
            { ok: false, code: 'target_changed', error: '无法在同一窗口中核验录制的控件。' };
          if (result.ok && target?.repair) repairs.set(index, target.repair);
          if (result.ok || result.code !== 'target_changed' || Date.now() >= deadline) break;
          await wait(125, undefined, { signal });
        } while (true);
        if (!result.ok) throw new Error(result.error || '原生驱动未能执行录制动作。');
        completed++;
        previousAt = step.at;
      }
      let learned = false;
      const learnedSteps = steps.map((step, index) => {
        const updated = repairs.get(index);
        if (!updated) return step;
        const key = `${skill.id}:${index}:${step.semanticAnchor?.role}:${step.semanticAnchor?.label}`;
        const previous = this.healedTargets.get(key);
        this.healedTargets.set(key, updated);
        if (!previous || Math.hypot(previous.x - updated.x, previous.y - updated.y) > 5) return step;
        learned = true;
        this.healedTargets.delete(key);
        return { ...step, ...updated };
      });
      if (learned) { this.macroStatus = '技能已自动适应新版界面布局。'; this.emit(); }
      return { ok: true, completed, learnedSteps: learned ? learnedSteps : undefined };
    } catch (error) {
      return { ok: false, completed, error: signal.aborted ? '回放已停止。' : (error as Error).message };
    } finally {
      this.replayAbort = undefined;
    }
  }

  private async dispatchMacroStep(step: DeterministicMacroStep, signal: AbortSignal): Promise<{ ok: boolean; code?: string; error?: string }> {
    if (process.platform !== 'win32' || step.kind !== 'text') return this.osDriver.playMacroStep(step);
    const accepts = async () => {
      const live = await this.osDriver.macroWindow();
      const context = await this.osDriver.observeDesktopContext();
      return Boolean(live && live.id.toLowerCase() === step.window.id.toLowerCase() && live.title === step.window.title &&
        context.trusted && !context.focusedSensitive && !context.isSelf && context.focusedRole &&
        ['Edit', 'Document', 'ComboBox'].includes(context.focusedRole) &&
        (!step.semanticAnchor?.role || context.focusedRole === step.semanticAnchor.role) &&
        (!step.semanticAnchor?.label || context.focusedLabel === step.semanticAnchor.label));
    };
    if (typeof step.text !== 'string' || !await accepts()) return { ok: false, code: 'target_changed', error: '录制文本输入框没有焦点。' };
    await this.osDriver.pasteTextNonDestructive(step.text, signal, accepts);
    return { ok: true };
  }

  private async rebindMacroTarget(step: DeterministicMacroStep): Promise<{
    step: DeterministicMacroStep; repair?: { x: number; y: number };
  } | undefined> {
    const anchor = step.semanticAnchor;
    if (!anchor?.role || !anchor.label || (step.kind !== 'left' && step.kind !== 'right')) return { step };
    const live = await this.osDriver.macroWindow();
    if (!live || live.id !== step.window.id || (step.window.title && live.title !== step.window.title) ||
        typeof step.x !== 'number' || typeof step.y !== 'number' || step.window.width < 1 || step.window.height < 1) return;
    const x = Math.round(live.x + (step.x - step.window.x) * live.width / step.window.width);
    const y = Math.round(live.y + (step.y - step.window.y) * live.height / step.window.height);
    const matches = (hit: { role?: string; label?: string }) => hit.role === anchor.role && hit.label === anchor.label;
    const observed = await this.osDriver.inspectElementAtPoint(x, y);
    if (observed.ok && observed.trusted && !observed.isSelf && matches(observed)) return { step };
    const foreground = await this.osDriver.observeDesktopContext();
    if (foreground.trusted && !foreground.isSelf && foreground.appName) {
      const tree = await this.osDriver.inspectAppSemanticTree(foreground.appName);
      const candidates = tree.elements.filter((node) => matches(node) && node.x >= live.x && node.y >= live.y &&
        node.x < live.x + live.width && node.y < live.y + live.height);
      if (tree.trusted && candidates.length === 1) {
        const target = candidates[0];
        const hit = await this.osDriver.inspectElementAtPoint(target.x, target.y);
        if (hit.ok && hit.trusted && !hit.isSelf && matches(hit)) {
          const repair = {
            x: Math.round(step.window.x + (target.x - live.x) * step.window.width / live.width),
            y: Math.round(step.window.y + (target.y - live.y) * step.window.height / live.height)
          };
          return { step: { ...step, window: live, x: target.x, y: target.y }, repair };
        }
      }
    }

    // Teach-by-Demo 2.0: Vision-OCR text anchor self-healing for self-drawn Electron/Qt/OA/ERP apps where AX tree lacks buttons!
    if (process.platform === 'darwin' && typeof (this.osDriver as Partial<OSDriver>).readWindowText === 'function') {
      const frame = await this.osDriver.readWindowText(live.id).catch(() => undefined);
      if (frame && frame.blocks.length > 0) {
        const normLabel = anchor.label.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
        const ocrHits = frame.blocks.filter(
          (b) =>
            b.confidence >= 0.8 &&
            b.text.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase() === normLabel &&
            b.x >= live.x &&
            b.y >= live.y &&
            b.x < live.x + live.width &&
            b.y < live.y + live.height
        );
        if (ocrHits.length === 1) {
          const ocrTarget = ocrHits[0];
          const repair = {
            x: Math.round(step.window.x + (ocrTarget.x - live.x) * step.window.width / live.width),
            y: Math.round(step.window.y + (ocrTarget.y - live.y) * step.window.height / live.height)
          };
          return { step: { ...step, window: live, x: ocrTarget.x, y: ocrTarget.y }, repair };
        }
      }
    }
    return;
  }

  async startRecording(target?: { appId: string; windowId: string }): Promise<DemoRecorderState> {
    if (this.isBusy()) return this.getState();
    this.starting = true;
    this.macroStatus = '';
    try {
      await this.osDriver.startMacroCapture(target?.appId);
      this.nativeCapture = true;
    } catch (error) {
      this.nativeCapture = false;
      this.macroStatus = (error as Error).message;
    } finally {
      this.starting = false;
    }
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.recording = true;
    this.synthesizing = false;
    this.startedAt = Date.now();
    this.events = [];
    this.lastApp = '';
    this.lastWinTitle = '';
    this.lastElementSig = '';
    this.lastClipboard = target ? '' : this.osDriver.readClipboard();
    this.emit();

    const captureEvents = this.events;
    this.pollTimer = setInterval(async () => {
      if (!this.recording || this.pollPending) return;
      this.pollPending = true;
      try {
        const ctx = await this.osDriver.observeDesktopContext();
        if (!this.recording || this.events !== captureEvents || ctx.isSelf || !ctx.appName) return;
        if (target && ctx.windowId !== target.windowId) return;

        // 1. Detect App or Window switch
        if (ctx.appName !== this.lastApp || (ctx.windowTitle && ctx.windowTitle !== this.lastWinTitle)) {
          this.lastApp = ctx.appName;
          this.lastWinTitle = ctx.windowTitle || '';
          this.events.push({
            timestamp: Date.now(),
            kind: 'app_focus',
            app: ctx.appName,
            windowTitle: ctx.windowTitle,
            detail: `进入应用「${ctx.appName}」${ctx.windowTitle ? ` · 窗口《${ctx.windowTitle}》` : ''}`
          });
          this.emit();
        }

        // 2. Detect Focused / Clicked Semantic UI Control (@u Role + Label)
        const role = ctx.focusedRole || '';
        const label = ctx.focusedLabel || '';
        const sig = `${ctx.appName}::${role}::${label}`;
        if ((role || label) && sig !== this.lastElementSig) {
          this.lastElementSig = sig;
          this.events.push({
            timestamp: Date.now(),
            kind: 'ui_element',
            app: ctx.appName,
            windowTitle: ctx.windowTitle,
            elementRole: role,
            elementLabel: label,
            detail: `聚焦/点击控件 [${role || 'UI'}] ${label ? `"${label}"` : '(无标题输入框)'}`
          });
          this.emit();
        }

        // 3. Detect Clipboard Copy/Paste Content Change
        const curClip = target ? '' : this.osDriver.readClipboard();
        if (curClip && curClip !== this.lastClipboard) {
          this.lastClipboard = curClip;
          this.events.push({
            timestamp: Date.now(),
            kind: 'clipboard',
            app: ctx.appName,
            detail: '剪贴板内容已更改'
          });
          this.emit();
        }

        if (this.events.length > 80) {
          this.events.splice(0, this.events.length - 80);
        }
      } catch {} finally {
        this.pollPending = false;
      }
    }, 650);

    return this.getState();
  }

  addManualNote(note: string): DemoRecorderState {
    if (!note.trim()) return this.getState();
    this.events.push({
      timestamp: Date.now(),
      kind: 'note',
      app: this.lastApp || '用户备注',
      detail: `人类操作备注：${note.trim()}`
    });
    this.emit();
    return this.getState();
  }

  async stopAndSynthesize(
    aiConfig: AIModelConfig,
    modelRouter: ModelRouter,
    taskHint = ''
  ): Promise<{ ok: boolean; skill?: AppSkillDefinition; error?: string; state: DemoRecorderState }> {
    if (!this.recording || this.synthesizing) {
      return { ok: false, error: '当前没有正在进行的录制。', state: this.getState() };
    }
    clearInterval(this.pollTimer ?? undefined);
    this.pollTimer = null;
    this.recording = false;
    this.synthesizing = true;
    this.emit();

    let macroSteps: DeterministicMacroStep[] | undefined;
    if (this.nativeCapture) {
      this.nativeCapture = false;
      try {
        const capture = await this.osDriver.stopMacroCapture();
        if (capture.incomplete) this.macroStatus = '含自由键入或其他无法完整回放的操作。已保留操作说明。';
        else if (capture.steps.length) macroSteps = capture.steps.sort((a, b) => a.at - b.at);
      } catch (error) {
        this.macroStatus = (error as Error).message;
      }
    }

    if (this.events.length === 0 && !taskHint.trim() && !macroSteps?.length) {
      this.synthesizing = false;
      this.emit();
      return {
        ok: false,
        error: '录制期间未捕获到外部桌面软件操作轨迹（请先切换到目标软件点击或按快捷键操作后再结束录制）',
        state: this.getState()
      };
    }

    const primaryApp =
      this.events.find((e) => e.app && e.app !== '用户备注')?.app || macroSteps?.[0]?.window.id || '自定义桌面应用';
    const traceLines = this.events
      .map((e, i) => `${i + 1}. [${e.app}] (${e.kind}) ${e.detail}`)
      .join('\n');

    const parameterized = macroSteps ? parameterizeMacro(macroSteps) : undefined;
    const fallbackSkill: AppSkillDefinition = {
      id: `demo_skill_${Date.now()}`,
      appName: `${primaryApp} 示范技能`,
      keywords: [primaryApp.toLowerCase(), primaryApp],
      icon: '🎬',
      macroSteps: parameterized?.macroSteps,
      parameters: parameterized?.parameters.length ? parameterized.parameters : undefined,
      macroPlatform: macroSteps ? process.platform as AppSkillDefinition['macroPlatform'] : undefined,
      summary: taskHint.trim() || `由人类操作示范自动录制提炼的「${primaryApp}」操作流程`,
      macPlaybook: `1. 调用 desktop_app_control(open_or_focus_app, app="${primaryApp}") 激活应用并读取 @u 控件树；\n2. 参考人类示范轨迹逐步执行 press_element / execute_gui_macro：\n${traceLines}`,
      winPlaybook: `1. 调用 desktop_app_control(open_or_focus_app, app="${primaryApp}") 激活应用；\n2. 参考人类示范轨迹逐步执行：\n${traceLines}`
    };

    if (macroSteps?.length) {
      const playback = `打开 ${primaryApp} 的录制窗口，在技能卡点击「零 Token 极速重放」执行 ${macroSteps.length} 个动作。`;
      const playbook = [playback, traceLines].filter(Boolean).join('\n');
      this.lastGeneratedSkill = { ...fallbackSkill, macPlaybook: playbook, winPlaybook: playbook };
      this.macroStatus = `已记录 ${macroSteps.length} 个可回放动作。`;
      this.synthesizing = false;
      this.emit();
      return { ok: true, skill: this.lastGeneratedSkill, state: this.getState() };
    }

    try {
      if (aiConfig.provider === 'openai' && !aiConfig.apiKey.trim() && !modelRouter.usesBundledText(aiConfig)) throw new Error('No model configured');
      const prompt = [
        `你是一名桌面自动化 RPA 与 Computer Use 技能提炼专家。`,
        `用户刚刚在电脑上亲手操作演示了一遍软件流程，以下是底层无障碍树捕获到的真实操作轨迹：`,
        taskHint ? `【用户补充说明】：${taskHint}` : '',
        `【捕获到的操作事件序列】：\n${traceLines || '(仅用户文字说明)'}`,
        `请将上述人类示范提炼为一张高可靠、可复用的 PetPilot 专属应用技能卡（结合 execute_gui_macro 快捷键连招与 desktop_app_control 的 @u 控件点击），严格只输出如下 JSON 对象（不要输出多余解释）：`,
        `{`,
        `  "appName": "目标软件名与技能名",`,
        `  "keywords": ["触发词1", "触发词2"],`,
        `  "icon": "🎬",`,
        `  "summary": "一句话概括该技能用途",`,
        `  "macPlaybook": "针对 macOS 的分步 SOP 操作指引（写明调用 execute_gui_macro 或 desktop_app_control 的具体参数）",`,
        `  "winPlaybook": "针对 Windows 的分步 SOP 操作指引"`,
        `}`
      ]
        .filter(Boolean)
        .join('\n\n');

      const res = await modelRouter.streamChatWithTools(
        aiConfig,
        [{ role: 'user', content: prompt }],
        [],
        () => {}
      );

      const raw = res.content || '';
      const jsonMatch = raw.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        const generated: AppSkillDefinition = {
          id: `demo_skill_${Date.now()}`,
          appName: String(parsed.appName || fallbackSkill.appName),
          keywords: Array.isArray(parsed.keywords)
            ? parsed.keywords.map(String).filter(Boolean)
            : fallbackSkill.keywords,
          icon: String(parsed.icon || '🎬'),
          summary: String(parsed.summary || fallbackSkill.summary),
          macPlaybook: String(parsed.macPlaybook || fallbackSkill.macPlaybook),
          winPlaybook: String(parsed.winPlaybook || parsed.macPlaybook || fallbackSkill.winPlaybook)
        };
        this.lastGeneratedSkill = generated;
      } else {
        this.lastGeneratedSkill = fallbackSkill;
      }
    } catch {
      this.lastGeneratedSkill = fallbackSkill;
    } finally {
      this.synthesizing = false;
      this.emit();
    }

    return {
      ok: true,
      skill: this.lastGeneratedSkill,
      state: this.getState()
    };
  }
}
