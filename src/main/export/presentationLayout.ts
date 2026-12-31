import type PptxGenJS from 'pptxgenjs';
import { slideTextSize } from './presentationLines';

interface Page {
  title: string;
  points: string[][];
  source?: string;
  chart?: unknown;
}

type Layout = 'columns' | 'process' | 'checks' | 'focus' | 'split' | 'closing' | 'plain';
type Geometry = 'rect' | 'ellipse' | 'chevron';

const ink = '10263C';
const body = '203E51';
const paper = 'FCFDFB';
const teal = '006D65';
const sea = '0A514F';
const mint = '61DDC0';
const gold = 'FFBE72';
const muted = '476374';
const pale = 'DDF3EB';
const rule = 'C8DAD9';
const inset = 0.83;
const width = 11.66;

/** Keep the original text order. Only give a sequence a direction if the
 * author describes steps. Never imply that a recommendation was completed. */
function layoutFor(page: Page, index: number, total: number): Layout {
  const { title, points } = page;
  if (page.chart || points.length < 2 || points.length > 5 || points.some((item) => item.length !== 1))
    return 'plain';
  // A combined page may include a process and an unrelated conclusion.
  // Do not turn all of its points into steps or competing options.
  if (title.includes(' · ')) return 'plain';
  const count = points.length;
  if (
    count <= 4 &&
    /对比|比较|区别|差异点|优劣|取舍|权衡|不同方案|\b(?:vs\.?|comparison|trade-?offs?)\b/iu.test(title)
  )
    return 'columns';
  if (
    count <= 4 &&
    (/步骤|流程|顺序|阶段|时间线|操作路径|办理过程|\b(?:steps|process|timeline|workflow)\b/iu.test(title) ||
      (/^(?:先|首先|第一步)/u.test(points[0][0]) && /^(?:再|然后|随后|接着|第二步)/u.test(points[1][0])))
  )
    return 'process';
  if (/清单|检查项|注意事项|核对事项|检查要点|准备工作|检查表|\bchecklist\b/iu.test(title)) return 'checks';
  if (index === total - 1 && total > 1 && !page.source) return 'closing';
  if (index === 0 || /核心|重点|结论|关键|判断依据|启示|takeaway/iu.test(title)) return 'focus';
  if (title.length <= 24 && count <= 4) return 'split';
  return 'plain';
}

class Canvas {
  constructor(
    private readonly deck: PptxGenJS,
    readonly slide: PptxGenJS.Slide,
    private readonly fontFace: string
  ) {}

  shape(type: Geometry, color: string, x: number, y: number, w: number, h: number) {
    this.slide.addShape(this.deck.ShapeType[type], {
      x,
      y,
      w,
      h,
      fill: { color },
      line: { transparency: 100 }
    });
  }

  dot(color: string, x: number, y: number, d: number) {
    this.shape('ellipse', color, x - d / 2, y - d / 2, d, d);
  }

  rect(color: string, x: number, y: number, w: number, h: number) {
    this.shape('rect', color, x, y, w, h);
  }

  text(
    value: string,
    x: number,
    y: number,
    w: number,
    h: number,
    preferred: number,
    color: string,
    bold = false,
    align: 'left' | 'right' | 'center' = 'left',
    valign: 'middle' | 'top' = 'middle'
  ) {
    this.slide.addText(value, {
      objectName: 'Intovo Text ' + preferred,
      x,
      y,
      w,
      h,
      fontFace: this.fontFace,
      fontSize: slideTextSize(value, w, h, preferred) ?? 14,
      color,
      bold,
      margin: 0,
      align,
      valign,
      wrap: true,
      fit: 'shrink',
      paraSpaceAfter: 0,
      paraSpaceBefore: 0
    });
  }
}

/** Offset circles form one continuous motif using editable, theme-independent shapes. */
function rings(canvas: Canvas, x: number, y: number, diameter: number) {
  const tones = ['153C50', '12545F', '0D7375', '0D9488', '40BBA5', '7DE3C4', ink];
  for (const [i, tone] of tones.entries()) {
    const d = diameter * (1 - i * 0.109);
    canvas.dot(tone, x + i * diameter * 0.034, y - i * diameter * 0.027, d);
  }
  canvas.dot(gold, x + diameter * 0.204, y - diameter * 0.162, diameter * 0.103);
}

export function addCover(deck: PptxGenJS, font: string, title: string, subtitle?: string) {
  const c = new Canvas(deck, deck.addSlide(), font);
  c.slide.background = { color: ink };
  const compact = title.length > 28;
  const w = compact ? 8.42 : 7.15;
  rings(c, compact ? 11.23 : 10.44, 3.68, compact ? 3.47 : 5.04);
  c.rect(mint, 0.86, 1.15, 0.88, 0.065);
  c.rect('2F485C', 0.86, 6.48, w, 0.018);
  c.dot(gold, 0.91, 6.49, 0.1);
  c.text(title, 0.82, subtitle ? 1.56 : 1.67, w, subtitle ? 3.04 : 4.07, 50, 'F7FBFC', true);
  if (subtitle) c.text(subtitle, 0.86, 4.88, w, 1.18, 22, 'BCD9E2');
}

function columns(c: Canvas, points: string[], process: boolean) {
  const paired = !process && points.length === 4;
  const step = width / (paired ? 2 : points.length);
  const size = points.length === 2 ? 27 : points.length === 3 ? 23 : 20;
  for (const [i, text] of points.entries()) {
    const left = inset + (paired ? i % 2 : i) * step;
    const center = left + step / 2;
    if (process) {
      const y = 2.91;
      if (i + 1 < points.length) {
        c.rect('83C6BB', center, y - 0.018, step, 0.036);
        c.shape('chevron', teal, center + step / 2 - 0.095, y - 0.15, 0.19, 0.3);
      }
      c.dot(i === points.length - 1 ? sea : pale, center, y, 0.72);
      c.dot(i === points.length - 1 ? gold : teal, center, y, 0.28);
      // Balance Chinese labels across lines without introducing line breaks in the slide XML.
      const available = step - 0.36;
      const columns = Math.floor((available * 72) / size);
      const count = Array.from(text).length;
      const lines = Math.ceil(count / columns);
      const balanced =
        /[\u4e00-\u9fff]/u.test(text) && lines > 1
          ? Math.min(available, ((Math.ceil(count / lines) + 0.6) * size) / 72)
          : available;
      c.text(text, center - balanced / 2, 3.72, balanced, 2.66, size, ink, false, 'center', 'top');
    } else {
      const first = paired ? i % 2 === 0 : i === 0;
      const y = paired ? 2.08 + Math.floor(i / 2) * 2.22 : 2.32;
      const h = paired ? 2.04 : 3.9;
      c.rect(first ? pale : 'EAF0F6', left + 0.09, y, step - 0.18, h);
      c.rect(first ? teal : '3B5A82', left + 0.09, y, step - 0.18, 0.075);
      c.text(text, left + 0.44, y + 0.2, step - 0.88, h - 0.34, size, first ? sea : ink, true);
    }
  }
}

function rows(c: Canvas, points: string[], x: number, y: number, w: number, h: number, checks = false) {
  const step = h / points.length;
  const offset = checks ? 0.6 : 0.43;
  for (const [i, text] of points.entries()) {
    const top = y + i * step;
    const middle = top + step / 2;
    if (i) c.rect(rule, x, top - 0.008, w, 0.016);
    if (checks) {
      c.rect(teal, x, middle - 0.13, 0.26, 0.26);
      c.rect(paper, x + 0.035, middle - 0.095, 0.19, 0.19);
    } else c.dot(teal, x + 0.09, middle, 0.14);
    c.text(text, x + offset, top + 0.045, w - offset, step - 0.09, points.length <= 3 ? 23 : 20, body);
  }
}

/** Surround existing content with visual structure. Leave charts and dense
 * multi-paragraph pages to their original geometry and pagination. */
export function addPageLayout(
  deck: PptxGenJS,
  slide: PptxGenJS.Slide,
  font: string,
  page: Page,
  index: number,
  total: number
) {
  const c = new Canvas(deck, slide, font);
  const layout = layoutFor(page, index, total);
  const points = page.points.map((entry) => entry[0]);
  const closing = layout === 'closing';
  const split = layout === 'split';
  slide.background = { color: closing ? ink : paper };
  if (split) {
    c.rect(ink, 0, 0, 4.72, 6.55);
    rings(c, 1.54, 5.22, 1.51);
    c.rect(mint, 0.7, 0.78, 0.72, 0.065);
    c.text(page.title, 0.68, 1.22, 3.54, 2.91, 34, 'F7FBFC', true, 'left', 'top');
    rows(c, points, 5.26, 0.85, 7.14, 5.25);
  } else {
    c.rect(closing ? mint : teal, inset, 0.54, 0.62, 0.065);
    c.text(page.title, inset, 0.74, width, 1.14, 33, closing ? 'F7FBFC' : ink, true);
    switch (layout) {
      case 'focus':
        c.rect(sea, inset, 2.16, 5.02, 4.09);
        c.rect(gold, 1.21, 2.6, 0.61, 0.06);
        c.text(points[0], 1.21, 2.87, 4.24, 2.92, 27, 'FFFFFF', true);
        rows(c, points.slice(1), 6.35, 2.12, 6.09, 4.18);
        break;
      case 'columns':
      case 'process':
        columns(c, points, layout === 'process');
        break;
      case 'checks':
        rows(c, points, inset, 2.02, width, 4.44, true);
        break;
      case 'closing': {
        const step = 4.43 / points.length;
        for (const [i, text] of points.entries()) {
          const top = 2.05 + i * step;
          if (i) c.rect('325167', inset, top, width, 0.012);
          c.shape('chevron', i ? mint : gold, inset, top + step / 2 - 0.13, 0.19, 0.26);
          c.text(text, 1.36, top + 0.05, 11.05, step - 0.1, i ? 22 : 26, i ? 'E1EDF2' : mint, !i);
        }
        break;
      }
    }
  }
  return layout !== 'plain';
}

export function addFolio(
  deck: PptxGenJS,
  slide: PptxGenJS.Slide,
  font: string,
  source: string | undefined,
  index: number,
  total: number
) {
  const c = new Canvas(deck, slide, font);
  const dark = slide.background?.color === ink;
  const color = dark ? 'BAD2DC' : muted;
  if (source) c.text(source, 0.85, 6.8, 10.55, 0.36, 13, color);
  else {
    c.rect(dark ? '375064' : rule, inset, 6.974, 2.08, 0.034);
    c.rect(dark ? mint : teal, inset, 6.974, (2.08 * (index + 2)) / (total + 1), 0.034);
  }
  c.text(String(index + 2).padStart(2, '0'), 11.66, 6.79, 0.8, 0.38, 13, color, false, 'right');
}
