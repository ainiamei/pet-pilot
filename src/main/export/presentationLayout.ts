import type PptxGenJS from 'pptxgenjs';
import type { Palette } from './presentationDesign';
import { drawArtwork, isFigure, type Artwork } from './presentationArtwork';
import { slideTextSize } from './presentationLines';

interface Page {
  title: string;
  points: string[][];
  diagramText?: string;
  source?: string;
  chart?: unknown;
}

type Layout = 'lines' | 'columns' | 'process' | 'checks' | 'focus' | 'split' | 'closing' | 'plain';
type Geometry = 'rect' | 'ellipse' | 'chevron';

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
    private readonly fontFace: string,
    readonly palette: Palette
  ) {}

  shape(type: Geometry, color: string, x: number, y: number, w: number, h: number, objectName?: string) {
    this.slide.addShape(this.deck.ShapeType[type], {
      objectName,
      x,
      y,
      w,
      h,
      fill: { color },
      line: { transparency: 100 }
    });
  }

  artwork(art: Artwork, x: number, y: number, d: number, text?: string) {
    drawArtwork(
      art,
      this.palette,
      (kind, color, left, top, width, height, name) =>
        this.shape(kind, color, x + left * d, y + top * d, width * d, height * d, name),
      text
    );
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

/** Compose an illustration entirely from native shapes. The same primitives
 * are supported by the chat preview and the title-editing round trip. */
function illustration(c: Canvas, x: number, y: number, d: number, art?: Artwork) {
  const { design, ink, paper, tint, accent, highlight, secondary } = c.palette;
  const disk = (color: string, left: number, top: number, size: number) =>
    c.dot(color, x + left * d, y + top * d, size * d);
  const box = (color: string, left: number, top: number, w: number, h: number) =>
    c.rect(color, x + left * d, y + top * d, w * d, h * d);
  if (art) {
    if (design === 'night') {
      disk('153C50', 0.5, 0.5, 1);
      disk('12545F', 0.5, 0.5, 0.82);
    }
    if (design === 'report') disk(tint, 0.5, 0.5, 1);
    c.artwork(art, x, y, d);
    return;
  }
  switch (design) {
    case 'report': {
      // An interlocking modular grid, with no axis or fictitious data.
      const tiles = [accent, ink, highlight, ink, highlight, accent, accent, ink, secondary];
      for (const [i, color] of tiles.entries()) {
        const u = (i % 3) / 3,
          v = Math.floor(i / 3) / 3;
        if (i === 0 || i === 8) disk(color, u + 1 / 6, v + 1 / 6, 0.325);
        else box(color, u + 0.004, v + 0.004, 0.325, 0.325);
      }
      disk(ink, 0.5, 0.5, 0.2);
      disk(paper, 0.5, 0.5, 0.072);
      return;
    }
    case 'guide':
      // A wire-bound field notebook, a page marker and a rising sun.
      box(ink, 0.185, 0.092, 0.71, 0.88);
      box(paper, 0.164, 0.07, 0.71, 0.88);
      box(accent, 0.14, 0.042, 0.71, 0.88);
      box('FFDA86', 0.195, 0.042, 0.655, 0.88);
      box(ink, 0.695, 0.042, 0.074, 0.23);
      disk(accent, 0.507, 0.53, 0.38);
      box('FFDA86', 0.31, 0.535, 0.395, 0.2);
      for (const i of [0, 1, 2, 3]) box(ink, 0.31 + i * 0.027, 0.553 + i * 0.047, 0.395 - i * 0.054, 0.015);
      for (let i = 0; i < 7; i++) {
        disk(ink, 0.243, 0.159 + i * 0.106, 0.039);
        box(ink, 0.084, 0.15 + i * 0.106, 0.159, 0.017);
      }
      return;
    case 'minimal':
      disk(tint, 0.48, 0.52, 0.89);
      disk('E54729', 0.64, 0.34, 0.52);
      disk(ink, 0.385, 0.61, 0.75);
      box(paper, 0, 0.609, 1, 0.391);
      box(ink, 0, 0.625, 1, 0.01);
      box(ink, 0, 0.665, 0.76, 0.01);
      box(ink, 0, 0.705, 0.48, 0.01);
      return;
    case 'night': {
      const tones = ['153C50', '12545F', '0D7375', '0D9488', '40BBA5', '7DE3C4', ink];
      for (const [i, tone] of tones.entries()) disk(tone, 0.5 + i * 0.034, 0.5 - i * 0.027, 1 - i * 0.109);
      disk(secondary, 0.704, 0.338, 0.103);
    }
  }
}

export function addCover(
  deck: PptxGenJS,
  font: string,
  palette: Palette,
  title: string,
  subtitle?: string,
  art?: Artwork
) {
  const c = new Canvas(deck, deck.addSlide(), font, palette);
  const { design, paper, ink, accent, muted, inverse, rule, highlight } = palette;
  const dark = design === 'night';
  const minimal = design === 'minimal';
  const report = design === 'report';
  c.slide.background = { color: dark ? ink : paper };
  const compact = Array.from(title).length > 28;
  const diameter = compact ? 3.35 : report ? 4.9 : 5.08;
  const left = 12.55 - diameter;
  const w = left - inset - 0.22;
  const top = minimal ? 1.03 : report ? 1.26 : 0.88;
  illustration(c, left, 3.73 - diameter / 2, diameter, art);
  if (minimal) {
    c.rect(ink, inset, 0.82, width, 0.025);
    c.rect(ink, inset, 6.62, width, 0.025);
  } else if (report) {
    c.rect(ink, 0, 0, 0.22, 7.5);
    c.rect(accent, inset, 0.84, 1.28, 0.105);
    c.rect(ink, inset + 1.28, 0.84, 0.56, 0.105);
  } else {
    c.rect(dark ? highlight : accent, inset, 0.88, 0.91, 0.07);
    c.rect(dark ? '2F485C' : rule, inset, 6.48, w, 0.018);
    c.dot(dark ? highlight : accent, inset + 0.05, 6.49, 0.1);
  }
  const titleTop = top + 0.39;
  const bottom = subtitle ? 4.78 : 6.25;
  c.text(title, inset, titleTop, w, bottom - titleTop, minimal ? 54 : 50, dark ? 'F7FBFC' : ink, true);
  if (subtitle) {
    c.text(
      subtitle,
      inset,
      4.98,
      w,
      1.15,
      report ? 25 : 22,
      dark ? inverse : report ? accent : muted,
      report
    );
  }
  return c.slide;
}

function columns(c: Canvas, points: string[], process: boolean) {
  const { ink, accent, strong, tint, secondary, rule, alternate } = c.palette;
  const paired = !process && points.length === 4;
  const step = width / (paired ? 2 : points.length);
  const size = points.length === 2 ? 27 : points.length === 3 ? 23 : 20;
  for (const [i, text] of points.entries()) {
    const left = inset + (paired ? i % 2 : i) * step;
    const center = left + step / 2;
    if (process) {
      const y = 2.91;
      if (i + 1 < points.length) {
        c.rect(rule, center, y - 0.018, step, 0.036);
        c.shape('chevron', accent, center + step / 2 - 0.095, y - 0.15, 0.19, 0.3);
      }
      c.dot(i === points.length - 1 ? strong : tint, center, y, 0.72);
      c.dot(i === points.length - 1 ? secondary : accent, center, y, 0.28);
      // Balance Chinese labels across lines without introducing line breaks in the slide XML.
      const available = step - 0.36;
      const columns = Math.floor((available * 72) / size);
      const count = Array.from(text).length;
      const lines = Math.ceil(count / columns);
      const balanced =
        /[\u4e00-\u9fff]/u.test(text) && lines > 1
          ? Math.min(available, ((Math.ceil(count / lines) + 1.48) * size) / 72)
          : available;
      c.text(text, center - balanced / 2, 3.72, balanced, 2.66, size, ink, false, 'center', 'top');
    } else {
      const first = paired ? i % 2 === 0 : i === 0;
      const y = paired ? 2.08 + Math.floor(i / 2) * 2.22 : 2.32;
      const h = paired ? 2.04 : 3.9;
      c.rect(first ? tint : alternate, left + 0.09, y, step - 0.18, h);
      c.rect(first ? accent : ink, left + 0.09, y, step - 0.18, 0.075);
      c.text(text, left + 0.44, y + 0.2, step - 0.88, h - 0.34, size, first ? strong : ink, true);
    }
  }
}

function rows(c: Canvas, points: string[], x: number, y: number, w: number, h: number, checks = false) {
  const { rule, accent, paper, body } = c.palette;
  const step = h / points.length;
  const offset = checks ? 0.6 : 0.43;
  for (const [i, text] of points.entries()) {
    const top = y + i * step;
    const middle = top + step / 2;
    if (i) c.rect(rule, x, top - 0.008, w, 0.016);
    if (checks) {
      c.rect(accent, x, middle - 0.13, 0.26, 0.26);
      c.rect(paper, x + 0.035, middle - 0.095, 0.19, 0.19);
    } else if (c.palette.design === 'minimal') c.rect(accent, x, middle - 0.018, 0.21, 0.036);
    else c.dot(accent, x + 0.09, middle, 0.14);
    c.text(
      text,
      x + offset,
      top + 0.045,
      w - offset,
      step - 0.09,
      points.length <= 3 ? 23 : points.length > 5 ? 18 : 20,
      body
    );
  }
}

/** Plan the sequence as a whole. Only vary interchangeable prose layouts.
 * Keep comparison, sequence, checklist, and chart semantics fixed. */
export function planLayouts(pages: Page[], palette: Palette) {
  const layouts: Layout[] = [];
  for (const [index, page] of pages.entries()) {
    let layout = layoutFor(page, index, pages.length);
    const previous = layouts.at(-1);
    if (layout === 'split' && (previous === 'split' || (palette.design === 'minimal' && index % 2 === 1)))
      layout = 'lines';
    if (layout === 'focus' && previous === 'focus') layout = 'lines';
    if (
      layout === 'plain' &&
      !page.chart &&
      page.points.length >= 2 &&
      page.points.length <= 7 &&
      page.points.every((entry) => entry.length === 1)
    )
      layout = 'lines';
    if (layout === 'split' && !slideTextSize(page.title, 3.54, 2.91, 34)) layout = 'lines';
    layouts.push(layout);
  }
  return layouts;
}

function splitPage(c: Canvas, title: string, points: string[], art?: Artwork) {
  const { design, ink, highlight, tint, accent } = c.palette;
  const light = design === 'minimal' || design === 'guide';
  if (design !== 'minimal') c.rect(light ? tint : ink, 0, 0, 4.72, 6.55);
  else c.rect(ink, 4.71, 0.85, 0.02, 5.25);
  illustration(c, 0.72, 4.39, 1.58, art);
  c.rect(light ? accent : highlight, 0.7, 0.78, 0.72, 0.065);
  c.text(title, 0.68, 1.22, 3.54, 2.91, 34, light ? ink : 'F7FBFC', true, 'left', 'top');
  rows(c, points, 5.26, 0.85, 7.14, 5.25);
}

function focusPage(c: Canvas, points: string[]) {
  const { design, ink, strong, accent, secondary, tint } = c.palette;
  const minimal = design === 'minimal';
  const light = minimal || design === 'guide';
  if (minimal) c.rect(ink, 5.85, 2.16, 0.022, 4.09);
  else c.rect(light ? tint : strong, inset, 2.16, 5.02, 4.09);
  const x = minimal ? inset : 1.21;
  c.rect(light ? accent : secondary, x, 2.6, 0.61, 0.06);
  c.text(points[0], x, 2.87, 4.24, 2.92, 27, light ? ink : 'FFFFFF', true);
  rows(c, points.slice(1), 6.35, 2.12, 6.09, 4.18);
}

/** Surround existing content with visual structure. Leave charts and dense
 * multi-paragraph pages to their original geometry and pagination. */
export function addPageLayout(
  deck: PptxGenJS,
  slide: PptxGenJS.Slide,
  font: string,
  page: Page,
  layout: Layout,
  palette: Palette,
  art?: Artwork
) {
  const c = new Canvas(deck, slide, font, palette);
  const { design, ink, paper, highlight, accent, rule, secondary, body, inverse } = palette;
  const points = page.points.map((entry) => entry[0]);
  const dark = layout === 'closing' && design !== 'minimal';
  slide.background = { color: dark ? ink : paper };
  const figure = art && isFigure(art) && (layout === 'focus' || layout === 'split' || layout === 'lines');
  if (layout === 'split' && !figure) {
    splitPage(c, page.title, points, art);
    return true;
  }
  if (design === 'minimal') c.rect(ink, inset, 0.54, width, 0.023);
  else if (design === 'report') c.rect(dark ? highlight : accent, 0.51, 0.9, 0.095, 0.8);
  else if (design === 'guide') {
    for (const i of [0, 1, 2])
      c.dot(i ? secondary : dark ? highlight : accent, inset + i * 0.22 + 0.06, 0.51, 0.125);
  } else c.rect(dark ? highlight : accent, inset, 0.54, 0.62, 0.065);
  c.text(page.title, inset, 0.74, width, 1.14, 33, dark ? 'F7FBFC' : ink, true);
  if (figure) {
    const right = art === 'questions' || art === 'roles';
    c.artwork(
      art,
      right ? inset + width - 4.52 : inset,
      1.95,
      4.52,
      page.diagramText ?? [page.title, ...points].join('\n')
    );
    rows(c, points, right ? inset : 5.72, 2.02, 6.74, 4.44);
    return true;
  }
  switch (layout) {
    case 'focus':
      focusPage(c, points);
      break;
    case 'columns':
    case 'process':
      columns(c, points, layout === 'process');
      break;
    case 'lines':
    case 'checks':
      rows(c, points, inset, 2.02, width, 4.44, layout === 'checks');
      break;
    case 'closing': {
      const step = 4.43 / points.length;
      for (const [i, text] of points.entries()) {
        const top = 2.05 + i * step;
        if (i) c.rect(dark ? inverse : rule, inset, top, width, 0.012);
        c.shape(
          'chevron',
          dark ? (i ? highlight : secondary) : accent,
          inset,
          top + step / 2 - 0.13,
          0.19,
          0.26
        );
        c.text(
          text,
          1.36,
          top + 0.05,
          11.05,
          step - 0.1,
          i ? 22 : 26,
          dark ? (i ? inverse : highlight) : i ? body : ink,
          !i
        );
      }
      break;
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
  total: number,
  palette: Palette
) {
  const c = new Canvas(deck, slide, font, palette);
  const { ink, muted, rule, highlight, accent, inverse } = palette;
  const dark = slide.background?.color === ink;
  const color = dark ? inverse : muted;
  if (source) c.text(source, 0.85, 6.8, 10.55, 0.36, 13, color);
  else {
    c.rect(dark ? muted : rule, inset, 6.974, 2.08, 0.034);
    c.rect(dark ? highlight : accent, inset, 6.974, (2.08 * (index + 2)) / (total + 1), 0.034);
  }
  c.text(String(index + 2).padStart(2, '0'), 11.66, 6.79, 0.8, 0.38, 13, color, false, 'right');
}
