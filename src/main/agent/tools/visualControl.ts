import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { CapturedScreen, HitTestedElement, MouseClickMode, ObservedDesktopContext, UIElementNode } from '../../drivers/osDriver';
import type { SoMAnnotatedResult } from '../../drivers/somAnnotator';
import type { ToolExecutionContext, ToolExecutionOutput } from './builtinTools';
import type { ScreenLocation } from '../grounding';
import { desktopAuthGate, TakeoverRequired } from '../takeoverDetector';

interface Point { x: number; y: number }
type Bounds = CapturedScreen['displayBounds'];

interface VisualObservation {
  id: string;
  index: number;
  shot: CapturedScreen;
  front: ObservedDesktopContext;
  som: SoMAnnotatedResult;
  elements: UIElementNode[];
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

function sameLabel(a: string | undefined, b: string | undefined): boolean {
  return Boolean(a?.trim() && b?.trim() && a.trim().normalize('NFKC').toLowerCase() === b.trim().normalize('NFKC').toLowerCase());
}

function belongsToOtherApp(hit: HitTestedElement, front: ObservedDesktopContext): boolean {
  return Boolean(hit.trusted && hit.ok && hit.app?.trim() && front.appName?.trim() && !sameLabel(hit.app, front.appName));
}

function near(target: Point, x: unknown, y: unknown, tolerance = 6): boolean {
  return typeof x === 'number' && typeof y === 'number' && Math.hypot(x - target.x, y - target.y) <= tolerance;
}

function boundedInt(input: unknown, fallback: number, minimum: number, maximum: number): number {
  if (input === undefined) return fallback;
  if (typeof input !== 'number' || !Number.isInteger(input) || input < minimum || input > maximum) {
    throw new VisualBlocked(`参数必须是 ${minimum} 到 ${maximum} 的整数。`);
  }
  return input;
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

  async function addMarks(observation: VisualObservation) {
    const { shot, elements } = observation;
    observation.som = await ctx.somAnnotator.annotate(shot.dataUrl, shot.displayBounds, elements, shot.ocrBlocks ?? [])
      .catch(() => ({ annotatedDataUrl: shot.dataUrl, marks: [], marksLegend: '' }));
    signal.throwIfAborted();
  }

  async function observe(displayIndex: number, baseline?: CapturedScreen, highRes = false, annotate = true) {
    signal.throwIfAborted();
    const before = await driver.observeDesktopContext();
    const settled = baseline ? await driver.captureAfterUiSettle(baseline.dataUrl, windows, displayIndex, true, { signal }) : undefined;
    const shot = settled?.shot ?? await driver.captureScreenClean(windows, highRes, displayIndex, true, passive);
    const after = await driver.observeDesktopContext();
    const front = sameDesktopWindow(before, after) ? after : { trusted: false, isSelf: after.isSelf };
    const tree = front.trusted ? await driver.inspectAppSemanticTree('auto') : { elements: [] };
    const gate = desktopAuthGate([front.windowTitle ?? '', ...tree.elements.map((element) => element.label || element.value),
      ...(shot.ocrBlocks ?? []).map((block) => block.text)], front.appName);
    if (gate) throw new TakeoverRequired(gate);
    const observation: VisualObservation = {
      id: randomUUID(), index: displayIndex, shot, front, elements: tree.elements,
      som: { annotatedDataUrl: shot.dataUrl, marks: [], marksLegend: '' }
    };
    if (annotate) await addMarks(observation);
    signal.throwIfAborted();
    state.observation = observation;
    const diffPercent = settled && baseline && sameDisplay(baseline, shot) ? settled.diffPercent : undefined;
    return { observation, diffPercent };
  }

  function reply(observation: VisualObservation, label: string, outcome: 'observed' | 'dispatched' | 'unchanged',
    target?: Point, extra = '') {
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
    if (output.screenshotDataUrl && (ctx.modelRouter.usesBundledText?.(ctx.aiConfig) ||
        !ctx.modelRouter.isModelLikelyMultimodal(ctx.aiConfig.mainModel))) {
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

  function regionDiff(before: CapturedScreen, after: CapturedScreen, target: Point, width = 64, height = 48) {
    const a = driver.cropScreen(before, target.x, target.y, width, height).dataUrl;
    const b = driver.cropScreen(after, target.x, target.y, width, height).dataUrl;
    return driver.computeVisualDiffPercent(a, b);
  }

  async function verifyPoints(observation: VisualObservation, targets: Point[]) {
    await verifyWindow(observation);
    const current = await driver.captureScreenClean(windows, false, observation.index, false, false);
    if (!sameDisplay(observation.shot, current)) throw new VisualBlocked('显示器布局已变化，请重新截图。');
    for (const target of targets) {
      const hit = await driver.inspectElementAtPoint(target.x, target.y);
      if (hit.isSelf) throw new VisualBlocked('PetPilot 窗口遮挡了目标。请移开窗口后重新截图。');
      if (belongsToOtherApp(hit, observation.front)) {
        throw new VisualBlocked('目标位置被其他应用的窗口遮挡。请移开遮挡后重新截图。');
      }
      const anchors = observation.elements.filter((element) => element.label && element.source !== 'ocr' &&
        near(target, element.x, element.y));
      const anchor = anchors.length === 1 ? anchors[0] : undefined;
      const stable = anchor && hit.ok && hit.trusted && hit.role === anchor.role && sameLabel(hit.label, anchor.label) &&
        near(anchor, hit.x, hit.y);
      const diff = regionDiff(observation.shot, current, target);
      if ((anchor && hit.ok && hit.trusted && !stable) || diff > (stable ? 22 : 4)) {
        throw new VisualBlocked('目标附近画面已变化，请重新截图定位。');
      }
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

  async function locateVisibleLabel(observation: VisualObservation, label: string, within?: Point) {
    const bounds = observation.shot.displayBounds;
    const inScope = (target: Point) => target.x >= bounds.x && target.x < bounds.x + bounds.width &&
      target.y >= bounds.y && target.y < bounds.y + bounds.height &&
      (!within || (Math.abs(target.x - within.x) <= 440 && Math.abs(target.y - within.y) <= 320));
    const candidates = observation.elements.filter((item) => sameLabel(item.label, label) && inScope(item));
    const visible = [];
    for (const candidate of candidates) {
      const hit = await driver.inspectElementAtPoint(candidate.x, candidate.y);
      if (hit.trusted && hit.ok && !hit.isSelf && !belongsToOtherApp(hit, observation.front) &&
          hit.role === candidate.role && sameLabel(hit.label, candidate.label) && near(candidate, hit.x, hit.y)) visible.push(candidate);
    }
    if (visible.length === 1) return point(visible[0].x, visible[0].y, bounds);
    if (visible.length > 1) throw new VisualBlocked(`发现多个「${label}」，请缩小范围。`);
    const blocks = observation.shot.ocrBlocks?.filter((block) => sameLabel(block.text, label) && inScope(block)) ?? [];
    if (blocks.length === 1) {
      const target = point(blocks[0].x, blocks[0].y, bounds);
      const hit = await driver.inspectElementAtPoint(target.x, target.y);
      if (!hit.isSelf && !belongsToOtherApp(hit, observation.front)) return target;
    }
    if (blocks.length > 1) throw new VisualBlocked(`发现多个「${label}」，请缩小范围。`);
    // Relaxed single-match substring fallback for compound labels like "导出 PDF..." or "保存 (⌘S)"
    const wantedLower = label.trim().normalize('NFKC').toLowerCase();
    if (wantedLower.length >= 2) {
      const fuzzy = observation.shot.ocrBlocks?.filter(
        (b) => b.confidence >= 0.78 && b.text.trim().normalize('NFKC').toLowerCase().includes(wantedLower) && inScope(b)
      ) ?? [];
      if (fuzzy.length === 1) {
        const target = point(fuzzy[0].x, fuzzy[0].y, bounds);
        const hit = await driver.inspectElementAtPoint(target.x, target.y);
        if (!hit.isSelf && !belongsToOtherApp(hit, observation.front)) return target;
      }
    }
  }

  function requireUnambiguousLocation(location: ScreenLocation, observation: VisualObservation) {
    if (location.ambiguous) {
      state.observation = undefined;
      throw new TakeoverRequired({ kind: 'ambiguous_target', surface: 'desktop', appName: observation.front.appName });
    }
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
      const result = reply(observation, label, 'observed', undefined, transcript);
      return blocks.length ? result : describeForTextModel(result, label);
    }

    let observation = latest;
    let at: Point | undefined;
    let label = action;
    let before: CapturedScreen | undefined;
    let clickKey: string | undefined;
    if (action === 'smart_click') {
      const target = String(args.target || '').trim();
      if (!target) throw new VisualBlocked('请描述要寻找的控件。');
      observation = (await observe(display.index, undefined, true)).observation;
      await verifyWindow(observation);
      const matches = observation.som.marks.filter((m) => m.label.trim().toLowerCase() === target.toLowerCase());
      if (matches.length > 1) {
        return { ...reply(observation, '画面中有多个同名目标，请根据位置或周围内容选择锚点。', 'observed'), outcome: 'blocked' };
      }
      if (matches.length === 1) {
        at = targetPoint({ markId: matches[0].id }, observation, true).target;
      } else {
        const loc = await ctx.modelRouter.locateTargetOnScreen(ctx.aiConfig, observation.som.annotatedDataUrl, target, signal, true);
        requireUnambiguousLocation(loc, observation);
        if (!loc.found) return { ...reply(observation, `未找到「${target}」。`, 'observed'), outcome: 'blocked' };
        if (loc.markId !== undefined) {
          at = targetPoint({ markId: loc.markId }, observation, true).target;
        } else {
          const coarse = point(loc.u, loc.v, observation.shot.displayBounds, 'normalized_1000');
          await verifyWindow(observation);
          const crop = driver.cropScreen(observation.shot, coarse.x, coarse.y, 380, 280);
          const precise = await ctx.modelRouter.locateTargetOnScreen(ctx.aiConfig, crop.dataUrl, target, signal, false);
          requireUnambiguousLocation(precise, observation);
          if (!precise.found || precise.needsZoom || (precise.confidence !== undefined && precise.confidence < 0.82)) {
            throw new VisualBlocked(`局部画面无法确认「${target}」的位置。请重新观察界面。`);
          }
          at = point(precise.u, precise.v, crop.regionLogical, 'normalized_1000');
        }
      }
      ({ key: clickKey, before } = await click(observation, at, 'left', target, String(args.modifiers || '')));
      label = `已点击「${target}」。`;
    } else if (action === 'click_text_anchor') {
      const targetText = String(args.targetText || args.target || '').trim();
      if (!targetText) throw new VisualBlocked('请提供要点击的可见文字标签（targetText）。');
      observation = (await observe(display.index, undefined, true)).observation;
      await verifyWindow(observation);
      at = await locateVisibleLabel(observation, targetText);
      if (!at) {
        return {
          ...reply(observation, `当前前台画面中未找到唯一文字锚点「${targetText}」，可尝试 scroll_until_visible 滚屏查找或 smart_click。`, 'observed'),
          outcome: 'blocked'
        };
      }
      const mode = (['left', 'double', 'right'].includes(String(args.button)) ? String(args.button) : 'left') as MouseClickMode;
      ({ key: clickKey, before } = await click(observation, at, mode, targetText, String(args.modifiers || '')));
      label = `已通过通用文字锚点${mode === 'double' ? '双击' : mode === 'right' ? '右键点击' : '点击'}「${targetText}」。`;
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
        requireUnambiguousLocation(loc, observation);
        if (!loc.found || loc.needsZoom || (loc.confidence !== undefined && loc.confidence < 0.82)) {
          throw new VisualBlocked(`局部画面无法确认「${target}」的位置。`);
        }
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
      } else if (action === 'hover_and_click') {
        const subTarget = typeof args.subTarget === 'string' ? args.subTarget.trim() : '';
        const holdMs = boundedInt(args.hoverWaitMs, 280, 80, 1200);
        const start = targetPoint({ markId: args.hoverMarkId, x: args.hoverX, y: args.hoverY, coordSpace: args.coordSpace }, observation).target;
        const offset = !subTarget && typeof args.offsetX === 'number' && typeof args.offsetY === 'number'
          ? point(start.x + args.offsetX, start.y + args.offsetY, bounds) : undefined;
        if (!subTarget && (!offset || !near(start, offset.x, offset.y, 440))) {
          throw new VisualBlocked('请指定子菜单的精确标签或邻近偏移。');
        }
        await verifyPoints(observation, [start]);
        await driver.moveMouse(start.x, start.y);
        await delay(holdMs, undefined, { signal });
        await verifyWindow(observation);
        const opened = (await observe(display.index)).observation;
        if (!sameDesktopWindow(observation.front, opened.front)) throw new VisualBlocked('菜单打开期间目标窗口已变化。');
        if (!sameDisplay(observation.shot, opened.shot)) throw new VisualBlocked('菜单打开期间显示器布局已变化。');
        at = subTarget ? await locateVisibleLabel(opened, subTarget, start) : offset;
        if (!at || regionDiff(observation.shot, opened.shot, at) <= 4) {
          throw new VisualBlocked('悬停后未观察到新增的目标子菜单项。');
        }
        const hit = await driver.inspectElementAtPoint(at.x, at.y);
        if (!subTarget && (!hit.ok || !hit.trusted || hit.isSelf || !/menu.?item|button/i.test(hit.role ?? ''))) {
          throw new VisualBlocked('相对位置未命中可核验的菜单项，请使用精确标签。');
        }
        observation = opened;
        ({ key: clickKey, before } = await click(observation, at, 'left', subTarget || hit.label || '', ''));
        label = subTarget ? `已点击展开的菜单项「${subTarget}」。` : '已点击展开的菜单项。';
      } else if (action === 'drag_path') {
        const points = Array.isArray(args.points) ? args.points : [];
        if (points.length < 2 || points.length > 8 || points.some((item) => !item || typeof item !== 'object')) {
          throw new VisualBlocked('拖拽路径须包含 2 至 8 个坐标点。');
        }
        const path = points.map(({ x, y }) => point(x, y, bounds, args.coordSpace));
        const duration = boundedInt(args.durationMs, 400, 80, 1600);
        const modifiers = typeof args.modifiers === 'string' ? args.modifiers.toLowerCase().trim() : '';
        if (modifiers && !/^(?:cmd|shift|alt|ctrl)(?:\+(?:cmd|shift|alt|ctrl))*$/.test(modifiers)) {
          throw new VisualBlocked('请使用有效的拖拽修饰键。');
        }
        before = await verifyPoints(observation, path);
        for (const endpoint of [path[0], path.at(-1)!]) await authorize({ action: 'drag_path', ...endpoint });
        await verifyPoints(observation, path);
        await driver.dragPath(path, duration, modifiers);
        at = path.at(-1);
        label = `已沿 ${path.length} 个点发出拖拽。`;
      } else if (action === 'scroll_until_visible') {
        const targetText = typeof args.targetText === 'string' ? args.targetText.trim() : '';
        if (!targetText || !['down', 'up'].includes(String(args.direction))) throw new VisualBlocked('请提供目标文字和滚动方向。');
        const limit = boundedInt(args.maxScrolls, 8, 1, 16);
        const start = targetPoint(args.x === undefined && args.y === undefined && args.markId === undefined
          ? await driver.getMousePosition() : args, observation).target;
        let count = 0;
        let found = await locateVisibleLabel(observation, targetText);
        while (!found && count < limit) {
          await verifyPoints(observation, [start]);
          const previous = observation;
          await driver.scroll(start.x, start.y, args.direction === 'down' ? -7 : 7);
          await delay(180, undefined, { signal });
          observation = (await observe(display.index, undefined, false, false)).observation;
          if (!sameDesktopWindow(previous.front, observation.front) || !sameDisplay(previous.shot, observation.shot)) {
            throw new VisualBlocked('滚动时目标窗口已切换。');
          }
          count++;
          found = await locateVisibleLabel(observation, targetText);
          if (!found && driver.computeVisualDiffPercent(previous.shot.dataUrl, observation.shot.dataUrl) < 0.1 &&
              regionDiff(previous.shot, observation.shot, start, 192, 144) < 0.1) break;
        }
        if (count) await addMarks(observation);
        if (found && args.clickWhenFound === true) {
          const mode = (['left', 'double', 'right'].includes(String(args.button)) ? String(args.button) : 'left') as MouseClickMode;
          ({ key: clickKey, before } = await click(observation, found, mode, targetText, String(args.modifiers || '')));
          at = found;
          label = `已滚动 ${count} 次找到并点击「${targetText}」。`;
        } else {
          const markId = found && observation.som.marks.find((mark) => sameLabel(mark.label, targetText) && near(found, mark.x, mark.y))?.id;
          const result = reply(observation, found ? `已滚动 ${count} 次，找到「${targetText}」${markId ? `，锚点 #${markId}` : ''}。`
            : `已滚动 ${count} 次，未找到「${targetText}」。`, 'observed', found,
          found ? `目标逻辑坐标 (${found.x}, ${found.y})。` : '');
          return { ...result, ...(!found ? { outcome: 'blocked' as const } : {}), data: { ...result.data, found, markId, count } };
        }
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
      if (error instanceof TakeoverRequired) throw error;
      state.observation = undefined;
      return { text: `${label} 动作后画面未确认，请重新截图再判断结果。`, data: { visualOutcome: 'unknown', completed } };
    }
    const unchanged = after.diffPercent !== undefined && after.diffPercent < 0.15 &&
      sameDesktopWindow(observation.front, after.observation.front) &&
      (!at || regionDiff(observation.shot, after.observation.shot, at) <= 4);
    if (clickKey) state.unchangedClick = unchanged ? { key: clickKey, observation: after.observation } : undefined;
    const modal = after.observation.front.appName === observation.front.appName && after.observation.front.modalRole &&
      (after.observation.front.modalRole !== observation.front.modalRole || after.observation.front.windowId !== observation.front.windowId);
    const closeButtons = modal && after.observation.elements.filter((item) => /button/i.test(item.role) &&
      /^(cancel|close|dismiss|取消|关闭|稍后|返回)$/i.test(item.label.trim())).slice(0, 5)
      .map(({ ref, label }) => ({ ref, label }));
    const hint = modal ? `[UI_MODAL_DETECTED] ${JSON.stringify({ role: after.observation.front.modalRole, closeButtons })}。先核对弹窗是否符合任务。`
      : unchanged ? '未观察到明显画面反馈。请检查焦点、回执或改用语义定位。' : '请核对界面回执或其他验收证据。';
    return describeForTextModel(reply(after.observation, label, unchanged ? 'unchanged' : 'dispatched',
      sameDisplay(observation.shot, after.observation.shot) ? at : undefined, hint), label);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof VisualBlocked)) throw error;
    if (completed) state.observation = undefined;
    return { outcome: 'blocked', text: completed ? `批处理在完成 ${completed} 步后停止。${error.message}` : error.message,
      data: { visualOutcome: 'blocked', completed } };
  }
}
