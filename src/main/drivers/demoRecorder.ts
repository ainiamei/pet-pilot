import {
  AIModelConfig,
  AppSkillDefinition,
  DemoRecorderState,
  DeterministicMacroStep,
  RecordedDemoEvent
} from '../../shared/types';
import { ModelRouter } from '../agent/modelRouter';
import { OSDriver } from './osDriver';

// Convert captured human trace into a deterministic, zero-token replayable macro chain
export function buildMacroStepsFromEvents(events: RecordedDemoEvent[]): DeterministicMacroStep[] {
  const steps: DeterministicMacroStep[] = [];
  let currentApp = '';
  for (const ev of events) {
    if (ev.kind === 'app_focus' && ev.app && ev.app !== currentApp) {
      currentApp = ev.app;
      steps.push({ kind: 'focus_app', value: ev.app, app: ev.app });
      steps.push({ kind: 'wait_ms', value: '450' });
    } else if (ev.kind === 'ui_element' && ev.elementLabel) {
      const role = (ev.elementRole || '').toLowerCase();
      const isInput = role.includes('text') || role.includes('search') || role.includes('combo');
      if (!isInput) {
        steps.push({ kind: 'ax_press', value: ev.elementLabel, app: ev.app || currentApp });
        steps.push({ kind: 'wait_ms', value: '300' });
      }
    } else if (ev.kind === 'clipboard') {
      const m = ev.detail.match(/「([\s\S]*)」/);
      if (m && m[1]) {
        steps.push({ kind: 'paste_text', value: m[1], app: ev.app || currentApp });
        steps.push({ kind: 'wait_ms', value: '250' });
      }
    }
  }
  return steps.slice(0, 60);
}

export async function replayDeterministicMacro(
  osDriver: OSDriver,
  steps: DeterministicMacroStep[],
  signal?: AbortSignal
): Promise<{ ok: boolean; log: string[] }> {
  const log: string[] = [];
  const pasteCombo = process.platform === 'darwin' ? 'cmd+v' : 'ctrl+v';
  for (const st of steps) {
    if (signal?.aborted) {
      log.push('⏹ 已中断');
      return { ok: false, log };
    }
    try {
      if (st.kind === 'focus_app') {
        await osDriver.focusApp(st.value);
        log.push(`✓ 激活 ${st.value}`);
      } else if (st.kind === 'hotkey') {
        await osDriver.pressKey(st.value);
        log.push(`✓ 快捷键 ${st.value}`);
      } else if (st.kind === 'paste_text') {
        osDriver.writeClipboard(st.value);
        await new Promise((r) => setTimeout(r, 60));
        await osDriver.pressKey(pasteCombo);
        log.push(`✓ 粘贴「${st.value.slice(0, 20)}」`);
      } else if (st.kind === 'type_text') {
        await osDriver.typeText(st.value);
        log.push(`✓ 输入「${st.value.slice(0, 20)}」`);
      } else if (st.kind === 'ax_press') {
        const r = await osDriver.performSemanticAction(st.app || 'auto', st.value, 'press');
        log.push(r.ok ? `✓ 点击控件「${st.value}」(${r.method})` : `⚠️ 未找到控件「${st.value}」`);
      } else if (st.kind === 'wait_ms') {
        await new Promise((r) => setTimeout(r, Math.max(50, Math.min(5000, Number(st.value) || 300))));
      }
    } catch (e: any) {
      log.push(`❌ ${st.kind}(${st.value}) 失败：${e?.message || e}`);
    }
  }
  return { ok: true, log };
}

export class DemoRecorder {
  private osDriver: OSDriver;
  private recording = false;
  private synthesizing = false;
  private startedAt = 0;
  private events: RecordedDemoEvent[] = [];
  private lastGeneratedSkill?: AppSkillDefinition;
  private pollTimer: NodeJS.Timeout | null = null;
  private onStateChange?: (st: DemoRecorderState) => void;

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
      lastGeneratedSkill: this.lastGeneratedSkill
    };
  }

  isRecording(): boolean {
    return this.recording;
  }

  private emit(): void {
    this.onStateChange?.(this.getState());
  }

  startRecording(): DemoRecorderState {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.recording = true;
    this.synthesizing = false;
    this.startedAt = Date.now();
    this.events = [];
    this.lastApp = '';
    this.lastWinTitle = '';
    this.lastElementSig = '';
    this.lastClipboard = this.osDriver.readClipboard();
    this.emit();

    this.pollTimer = setInterval(async () => {
      if (!this.recording) return;
      try {
        const ctx = await this.osDriver.observeDesktopContext();
        if (ctx.isSelf || !ctx.appName) return;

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
        const curClip = this.osDriver.readClipboard();
        if (curClip && curClip !== this.lastClipboard) {
          this.lastClipboard = curClip;
          this.events.push({
            timestamp: Date.now(),
            kind: 'clipboard',
            app: ctx.appName,
            detail: `写入剪贴板内容：「${curClip.slice(0, 40)}」`
          });
          this.emit();
        }

        if (this.events.length > 80) {
          this.events = this.events.slice(-80);
        }
      } catch {}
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
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.recording = false;

    if (this.events.length === 0 && !taskHint.trim()) {
      this.emit();
      return {
        ok: false,
        error: '录制期间未捕获到外部桌面软件操作轨迹（请先切换到目标软件点击或按快捷键操作后再结束录制）',
        state: this.getState()
      };
    }

    this.synthesizing = true;
    this.emit();

    const primaryApp =
      this.events.find((e) => e.app && e.app !== '用户备注')?.app || '自定义桌面应用';
    const traceLines = this.events
      .map((e, i) => `${i + 1}. [${e.app}] (${e.kind}) ${e.detail}`)
      .join('\n');

    const fallbackSkill: AppSkillDefinition = {
      id: `demo_skill_${Date.now()}`,
      appName: `${primaryApp} 示范技能`,
      keywords: [primaryApp.toLowerCase(), primaryApp],
      icon: '🎬',
      summary: taskHint.trim() || `由人类操作示范自动录制提炼的「${primaryApp}」操作流程`,
      macPlaybook: `1. 调用 desktop_app_control(open_or_focus_app, app="${primaryApp}") 激活应用并读取 @u 控件树；\n2. 参考人类示范轨迹逐步执行 press_element / execute_gui_macro：\n${traceLines}`,
      winPlaybook: `1. 调用 desktop_app_control(open_or_focus_app, app="${primaryApp}") 激活应用；\n2. 参考人类示范轨迹逐步执行：\n${traceLines}`
    };

    try {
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
      if (this.lastGeneratedSkill) {
        this.lastGeneratedSkill.macroSteps = buildMacroStepsFromEvents(this.events);
      }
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
