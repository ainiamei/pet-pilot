import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { CapturedScreen, MouseClickMode, ObservedDesktopContext } from '../../drivers/osDriver';
import type { SoMAnnotatedResult } from '../../drivers/somAnnotator';
import type { ToolExecutionContext, ToolExecutionOutput } from './builtinTools';

interface Point { x: number; y: number }
type Bounds = CapturedScreen['displayBounds'];

interface VisualObservation {
  id: string;
  index: number;
  shot: CapturedScreen;
  front: ObservedDesktopContext;
  som: SoMAnnotatedResult;
}

export interface VisualActionState {
  observation?: VisualObservation;
  unchangedClick?: { key: string; observation: VisualObservation };
}

class VisualBlocked extends Error {}

export function sameDesktopWindow(before: ObservedDesktopContext, after: ObservedDesktopContext): boolean {
  return Boolean(before.trusted && after.trusted && !before.isSelf && !after.isSelf && before.appName &&
    before.appName === after.appName && before.windowTitle === after.windowTitle &&
    before.windowId === after.windowId);
}

function sameFocus(before: ObservedDesktopContext, after: ObservedDesktopContext): boolean {
  if (before.focusedId || after.focusedId) return Boolean(before.focusedId && before.focusedId === after.focusedId);
  return Boolean(before.focusedRole && before.focusedRole === after.focusedRole && before.focusedLabel === after.focusedLabel);
}

function point(x: unknown, y: unknown, bounds: Bounds, space?: unknown): Point {
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
    throw new VisualBlocked('请输入有效的 x 和 y 坐标。');
  }
  if (space === 'normalized_1000') {
    if (x < 0 || x > 1000 || y < 0 || y > 1000) throw new VisualBlocked('归一化坐标必须在 0 到 1000 之间。');
    return {
      x: bounds.x + Math.round(x * (bounds.width - 1) / 1000),
      y: bounds.y + Math.round(y * (bounds.height - 1) / 1000)
    };
  }
  const px = Math.round(x);
  const py = Math.round(y);
  if (px < bounds.x || px >= bounds.x + bounds.width || py < bounds.y || py >= bounds.y + bounds.height) {
    throw new VisualBlocked('坐标不在所观察的显示器内。请核对坐标系与显示器。');
  }
  return { x: px, y: py };
}

function sameDisplay(before: CapturedScreen, after: CapturedScreen): boolean {
  const a = before.displayBounds;
  const b = after.displayBounds;
  return before.displayId === after.displayId && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

const clickModes: Readonly<Record<string, MouseClickMode>> = {
  click_xy: 'left', double_click_xy: 'double', triple_click_xy: 'triple', middle_click_xy: 'middle', right_click_xy: 'right'
};
const batchKinds = new Set(['click_mark', 'click_xy', 'double_click_xy', 'paste_text', 'type_text', 'press_hotkey', 'wait_ms']);

export async function handleVisualFallback(args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<ToolExecutionOutput> {
  const action = String(args.action || 'screenshot');
  const driver = ctx.osDriver;
  const state = ctx.visualState ??= {};
  const signal = ctx.signal;
  const windows = [ctx.getPetWindow(), ctx.getWorkbenchWindow(), ctx.getSelectionWindow?.(),
    ctx.browserEngine?.getBrowserWindowForEvasion?.()];
  const displays = driver.listDisplays();
  if (action === 'list_displays') {
    return { text: displays.map((d) => `显示器 #${d.index}${d.isPrimary ? '（主屏）' : ''} ${d.label} ${JSON.stringify(d.bounds)}`).join('\n') };
  }

  const latest = state.observation;
  const passive = action === 'screenshot' || action === 'ocr_extract';
  const index = args.displayIndex ?? (!passive ? latest?.index : undefined) ?? displays.find((d) => d.isPrimary)?.index;
  const display = displays.find((d) => d.index === index);
  if (!display) return { outcome: 'blocked', text: '找不到指定显示器，请调用 list_displays。' };

  async function observe(displayIndex: number, baseline?: CapturedScreen, highRes = false) {
    signal.throwIfAborted();
    const before = await driver.observeDesktopContext();
    const settled = baseline ? await driver.captureAfterUiSettle(baseline.dataUrl, windows, displayIndex, true, { signal }) : undefined;
    const shot = settled?.shot ?? await driver.captureScreenClean(windows, highRes, displayIndex, true);
    const after = await driver.observeDesktopContext();
    const front = sameDesktopWindow(before, after) ? after : { trusted: false, isSelf: after.isSelf };
    const tree = front.trusted ? await driver.inspectAppSemanticTree('auto') : { elements: [] };
    const som = await ctx.somAnnotator.annotate(shot.dataUrl, shot.displayBounds, tree.elements, shot.ocrBlocks ?? [])
      .catch(() => ({ annotatedDataUrl: shot.dataUrl, marks: [], marksLegend: '' }));
    signal.throwIfAborted();
    const observation: VisualObservation = { id: randomUUID(), index: displayIndex, shot, front, som };
    state.observation = observation;
    const diffPercent = settled && baseline && sameDisplay(baseline, shot) ? settled.diffPercent : undefined;
    return { observation, diffPercent };
  }

  function reply(observation: VisualObservation, label: string, outcome: 'observed' | 'dispatched' | 'unchanged',
    target?: Point, extra = ''): ToolExecutionOutput {
    const { id, shot, som } = observation;
    const bounds = shot.displayBounds;
    const rx = target && target.x - bounds.x;
    const ry = target && target.y - bounds.y;
    ctx.onScreenAction({
      id: `scr_${id}`, timestamp: Date.now(), action, description: label, tier: 'tier4_vision',
      x: rx, y: ry, displayWidth: bounds.width, displayHeight: bounds.height,
      screenshotDataUrl: som.annotatedDataUrl, semanticDump: som.marksLegend.slice(0, 1400)
    });
    const targetPoint = rx !== undefined && ry !== undefined ? { x: rx, y: ry, w: bounds.width, h: bounds.height } : undefined;
    const text = [label, `observationId=${id}，显示器 #${observation.index}，逻辑范围 ${JSON.stringify(bounds)}。`,
      !observation.front.trusted && '当前截图缺少稳定的前台窗口，请将目标窗口置于前台后重新截图。',
      som.marksLegend, extra].filter(Boolean).join('\n');
    return { text, data: { observationId: id, visualOutcome: outcome }, screenshotDataUrl: som.annotatedDataUrl, targetPoint };
  }

  async function describeForTextModel(output: ToolExecutionOutput, label: string) {
    if (output.screenshotDataUrl && !ctx.modelRouter.isModelLikelyMultimodal(ctx.aiConfig.mainModel)) {
      const note = await ctx.modelRouter.verifyPostActionScreen(ctx.aiConfig, output.screenshotDataUrl, label, signal);
      if (note) output.text += `\n视觉模型观察：${note}`;
    }
    return output;
  }

  async function verifyWindow(observation: VisualObservation, focus?: ObservedDesktopContext) {
    signal.throwIfAborted();
    const front = await driver.observeDesktopContext();
    if (!sameDesktopWindow(observation.front, front) || front.mouseDown ||
        (focus && (!sameDesktopWindow(focus, front) || !sameFocus(focus, front)))) {
      throw new VisualBlocked('目标窗口、输入焦点或鼠标状态已变化。请重新观察后定位。');
    }
    signal.throwIfAborted();
    return front;
  }

  function regionDiff(before: CapturedScreen, after: CapturedScreen, target: Point) {
    const a = driver.cropScreen(before, target.x, target.y, 64, 48).dataUrl;
    const b = driver.cropScreen(after, target.x, target.y, 64, 48).dataUrl;
    return driver.computeVisualDiffPercent(a, b);
  }

  async function verifyPoints(observation: VisualObservation, targets: Point[]) {
    await verifyWindow(observation);
    const current = await driver.captureScreenClean(windows, false, observation.index, false);
    if (!sameDisplay(observation.shot, current)) throw new VisualBlocked('显示器布局已变化，请重新截图。');
    if (targets.some((target) => regionDiff(observation.shot, current, target) > 4)) {
      throw new VisualBlocked('目标附近画面已变化，请重新截图定位。');
    }
    for (const target of targets) {
      const hit = await driver.inspectElementAtPoint(target.x, target.y);
      if (hit.isSelf) throw new VisualBlocked('PetPilot 窗口遮挡了目标。请移开窗口后重新截图。');
    }
    await verifyWindow(observation);
    return current;
  }

  async function authorize(details: Record<string, unknown>) {
    const denied = await ctx.authorizeVisualAction?.(details);
    if (denied) throw new VisualBlocked(denied);
    signal.throwIfAborted();
  }

  async function click(observation: VisualObservation, target: Point, mode: MouseClickMode, label: string, modifiers: string) {
    const key = JSON.stringify([observation.shot.displayId, observation.front.appName, observation.front.windowId,
      target.x, target.y, mode, modifiers]);
    const prior = state.unchangedClick;
    if (prior?.key === key && sameDesktopWindow(prior.observation.front, observation.front) &&
        sameDisplay(prior.observation.shot, observation.shot) &&
        regionDiff(prior.observation.shot, observation.shot, target) <= 4) {
      throw new VisualBlocked('同一位置上次点击后未见反馈。请先核对回执，或改用其他定位方式。');
    }
    const before = await verifyPoints(observation, [target]);
    if (ctx.authorizeVisualAction) {
      await authorize({ action: mode === 'double' ? 'double_click_xy' : mode === 'triple' ? 'triple_click_xy' : 'click_xy',
        ...target, target: label });
      // A confirmation can outlive the screen it was issued for.
      await verifyPoints(observation, [target]);
    }
    await driver.click(target.x, target.y, mode, modifiers);
    return { key, before };
  }

  function targetPoint(input: Record<string, unknown>, observation: VisualObservation, requireMark = false) {
    if (input.markId !== undefined || requireMark) {
      const mark = observation.som.marks.find((m) => m.id === input.markId);
      if (!mark) throw new VisualBlocked('当前观察中没有该锚点，请使用最新截图的编号。');
      return { target: point(mark.x, mark.y, observation.shot.displayBounds), label: mark.label };
    }
    return { target: point(input.x, input.y, observation.shot.displayBounds, input.coordSpace), label: '' };
  }

  async function keyboard(input: Record<string, unknown>, kind: string, observation: VisualObservation, focus?: ObservedDesktopContext) {
    if (kind === 'press_hotkey' && (typeof input.hotkey !== 'string' || !input.hotkey.trim())) {
      throw new VisualBlocked('请指定要按下的快捷键。');
    }
    if (kind !== 'press_hotkey' && typeof input.text !== 'string') throw new VisualBlocked('请提供要输入的文字。');
    const expected = focus ?? observation.front;
    if (!expected.focusedId && !expected.focusedRole && kind !== 'press_hotkey') {
      throw new VisualBlocked('没有可核对的输入焦点，请先定位输入控件。');
    }
    const matchFocus = expected.focusedId || expected.focusedRole ? expected : undefined;
    await verifyWindow(observation, matchFocus);
    await authorize({ action: kind, hotkey: input.hotkey, text: input.text });
    await verifyWindow(observation, matchFocus);
    if (kind === 'press_hotkey') await driver.pressKey(String(input.hotkey));
    else if (kind === 'type_text') await driver.typeText(String(input.text));
    else await driver.pasteTextNonDestructive(String(input.text), signal, async () => {
      await verifyWindow(observation, matchFocus);
      return true;
    });
  }

  let completed = 0;
  try {
    if (passive) {
      const { observation } = await observe(display.index);
      const blocks = action === 'ocr_extract' ? observation.shot.ocrBlocks ?? [] : [];
      const transcript = blocks.slice(0, 80).map((b) => `"${b.text}" (${b.x}, ${b.y})`).join('\n');
      const label = action === 'ocr_extract' ? `端侧 OCR 识别到 ${blocks.length} 处文字。` : '当前桌面画面。';
      return describeForTextModel(reply(observation, label, 'observed', undefined, transcript), label);
    }

    let observation = latest;
    let at: Point | undefined;
    let label = action;
    let before: CapturedScreen | undefined;
    let clickKey: string | undefined;
    if (action === 'smart_click') {
      const target = String(args.target || '').trim();
      if (!target) throw new VisualBlocked('请描述要寻找的控件。');
      observation = (await observe(display.index)).observation;
      await verifyWindow(observation);
      const matches = observation.som.marks.filter((m) => m.label.trim().toLowerCase() === target.toLowerCase());
      if (matches.length > 1) {
        return { ...reply(observation, '画面中有多个同名目标，请根据位置或周围内容选择锚点。', 'observed'), outcome: 'blocked' };
      }
      if (matches.length === 1) {
        at = targetPoint({ markId: matches[0].id }, observation, true).target;
      } else {
        const loc = await ctx.modelRouter.locateTargetOnScreen(ctx.aiConfig, observation.som.annotatedDataUrl, target, signal, true);
        if (!loc.found) return { ...reply(observation, `未找到「${target}」。`, 'observed'), outcome: 'blocked' };
        at = loc.markId !== undefined ? targetPoint({ markId: loc.markId }, observation, true).target :
          point(loc.u, loc.v, observation.shot.displayBounds, 'normalized_1000');
      }
      ({ key: clickKey, before } = await click(observation, at, 'left', target, String(args.modifiers || '')));
      label = `已点击「${target}」。`;
    } else {
      if (!observation || args.observationId !== observation.id || display.id !== observation.shot.displayId) {
        throw new VisualBlocked('请先截图并使用返回的最新 observationId。旧编号和其他显示器的编号不能用于此次操作。');
      }
      const bounds = observation.shot.displayBounds;
      before = observation.shot;
      if (action === 'zoom_click') {
        const target = String(args.target || '').trim();
        if (!target) throw new VisualBlocked('请描述要寻找的控件。');
        const center = targetPoint(args, observation).target;
        const current = await verifyPoints(observation, [center]);
        const crop = driver.cropScreen(current, center.x, center.y, 440, 320);
        const loc = await ctx.modelRouter.locateTargetOnScreen(ctx.aiConfig, crop.dataUrl, target, signal, false);
        if (!loc.found) throw new VisualBlocked(`局部画面未找到「${target}」。`);
        at = point(loc.u, loc.v, crop.regionLogical, 'normalized_1000');
        ({ key: clickKey, before } = await click({ ...observation, shot: current }, at, 'left', target, String(args.modifiers || '')));
        label = `已点击局部画面中的「${target}」。`;
      } else if (action === 'click_mark' || Object.hasOwn(clickModes, action)) {
        const mark = targetPoint(args, observation, action === 'click_mark');
        at = mark.target;
        const button = String(args.button || 'left') as MouseClickMode;
        const mode = action === 'click_mark' && Object.values(clickModes).includes(button) ? button : clickModes[action] ?? 'left';
        ({ key: clickKey, before } = await click(observation, at, mode, mark.label, String(args.modifiers || '')));
        label = `已${mode === 'left' ? '点击' : '发出鼠标操作'}${mark.label ? `「${mark.label}」` : ` (${at.x}, ${at.y})`}。`;
      } else if (action === 'hover_xy' || action === 'drag_xy' || action === 'scroll_wheel') {
        const input = action === 'scroll_wheel' && args.x === undefined && args.y === undefined
          ? await driver.getMousePosition() : args;
        const start = targetPoint(input, observation).target;
        const end = action === 'drag_xy' ? point(args.toX, args.toY, bounds, args.coordSpace) : undefined;
        before = await verifyPoints(observation, end ? [start, end] : [start]);
        at = start;
        if (end) await driver.drag(start.x, start.y, end.x, end.y, String(args.modifiers || ''));
        else if (action === 'hover_xy') await driver.hover(start.x, start.y);
        else {
          const dx = Number(args.deltaX ?? 0);
          const dy = Number(args.deltaY ?? -5);
          if (!Number.isFinite(dx) || !Number.isFinite(dy)) throw new VisualBlocked('滚动量无效。');
          await driver.scroll(start.x, start.y, dy, dx);
        }
        label = `已发出${action === 'drag_xy' ? '拖拽' : action === 'hover_xy' ? '悬停' : '滚动'}操作。`;
      } else if (action === 'batch_actions') {
        const steps = Array.isArray(args.steps) ? args.steps as Array<Record<string, unknown>> : [];
        if (!steps.length || steps.length > 10 || steps.some((step) => !step || !batchKinds.has(String(step.kind)))) {
          throw new VisualBlocked('请提供 1 到 10 步有效的输入动作。');
        }
        const clickAt = steps.findIndex((step) => String(step.kind).includes('click'));
        if (clickAt > 0 || (clickAt === 0 && steps.slice(1).some((step) => String(step.kind).includes('click')))) {
          throw new VisualBlocked('批处理只允许第一步定位一次。后续点击需要查看各步返回的新画面。');
        }
        let focus = observation.front;
        for (const step of steps) {
          signal.throwIfAborted();
          const kind = String(step.kind);
          if (kind === 'wait_ms') {
            await delay(Math.max(40, Math.min(3000, Number(step.waitMs) || 200)), undefined, { signal });
          } else if (kind.includes('click')) {
            const mark = targetPoint({ ...step, coordSpace: args.coordSpace }, observation, kind === 'click_mark');
            await click(observation, mark.target, kind === 'double_click_xy' ? 'double' : 'left', mark.label, '');
            completed++;
            await delay(100, undefined, { signal });
            focus = await verifyWindow(observation);
            continue;
          } else {
            await keyboard(step, kind, observation, focus);
          }
          completed++;
          if (kind !== 'wait_ms') await delay(90, undefined, { signal });
        }
        label = `已执行批处理 ${completed}/${steps.length} 步。`;
      } else if (['press_hotkey', 'paste_text', 'type_text'].includes(action)) {
        await keyboard(args, action, observation);
        label = action === 'press_hotkey' ? '已发出快捷键。' : '已发出文本输入。';
      } else {
        throw new VisualBlocked(`不支持的视觉动作 ${action}。`);
      }
    }

    let after;
    try {
      after = await observe(display.index, before);
    } catch (error) {
      signal.throwIfAborted();
      state.observation = undefined;
      return { text: `${label} 动作后画面未确认，请重新截图再判断结果。`, data: { visualOutcome: 'unknown', completed } };
    }
    const unchanged = after.diffPercent !== undefined && after.diffPercent < 0.15 &&
      sameDesktopWindow(observation.front, after.observation.front) &&
      (!at || regionDiff(observation.shot, after.observation.shot, at) <= 4);
    if (clickKey) state.unchangedClick = unchanged ? { key: clickKey, observation: after.observation } : undefined;
    return describeForTextModel(reply(after.observation, label, unchanged ? 'unchanged' : 'dispatched',
      sameDisplay(observation.shot, after.observation.shot) ? at : undefined,
      unchanged ? '未观察到明显画面反馈。请检查焦点、回执或改用语义定位。' : '请核对界面回执或其他验收证据。'), label);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof VisualBlocked)) throw error;
    if (completed) state.observation = undefined;
    return { outcome: 'blocked', text: completed ? `批处理在完成 ${completed} 步后停止。${error.message}` : error.message,
      data: { visualOutcome: 'blocked', completed } };
  }
}
