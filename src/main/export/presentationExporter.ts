import { randomUUID } from 'node:crypto';
import { link, rename, rm } from 'node:fs/promises';
import { inspectOfficeDelivery, verifyPresentationPages } from '../office/officeFile';
import { designForBrief, paletteFor } from './presentationDesign';
import type { PresentationDesign, SlideSeries } from '../../shared/presentation';
import { addChartPage, writeChartFile } from './presentationChart';
import { addCover, addFolio, addPageLayout, planLayouts } from './presentationLayout';
import { chooseArtwork, type Artwork } from './presentationArtwork';
import { presentationLines } from './presentationLines';
import { addGrid, checkedGrid } from './presentationGrid';
import { parseTablePart } from '../../shared/slideTables';
import PptxGenJS from 'pptxgenjs';
import type { ReportChart } from './documentExporter';

interface Section {
  title: string;
  points: string[];
  table?: string[][];
  tablePart?: string;
  notes?: string;
  source?: string;
}

const PAGE_LIMIT = 48;

function parseSections(markdown: string, deckTitle: string): Section[] {
  const sections: Section[] = [];
  let current: Section = { title: '概览', points: [] };
  for (const line of markdown.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '').split(/\r?\n/)) {
    const text = line.trim();
    if (!text || /^[-| :]{3,}$/.test(text) || /^\x60{3}/.test(text)) continue;
    const heading = text.match(/^#{1,6}\s+(.+)/);
    if (heading) {
      if (current.points.length) sections.push(current);
      current = { title: heading[1] === deckTitle ? '概览' : heading[1], points: [] };
    } else {
      current.points.push(text.replace(/^(?:[-*+]\s+|\d+\.\s+|>\s*)/, '').replace(/\*\*([^*]+)\*\*/g, '$1'));
    }
  }
  if (current.points.length) sections.push(current);
  return sections;
}

function validateSections(input: unknown, markdown: string, title: string): Section[] {
  if (input === undefined || (Array.isArray(input) && !input.length && markdown.trim())) return parseSections(markdown, title);
  if (!Array.isArray(input) || input.length > PAGE_LIMIT) throw new Error('PPT 需要有效的页面数组。');
  return input.map((entry: unknown) => {
    const { title, bullets, notes, source, table } = (entry || {}) as { title?: unknown; bullets?: unknown; notes?: unknown; source?: unknown; table?: unknown };
    if (typeof title !== 'string' || !title.trim() || !Array.isArray(bullets) ||
      !bullets.length || bullets.some((item) => typeof item !== 'string' || !item.trim()) ||
      (notes !== undefined && typeof notes !== 'string') ||
      (source !== undefined && (typeof source !== 'string' || source.length > 100))) {
      throw new Error('每页 PPT 需要标题和至少一条正文。');
    }
    const points = bullets.map((bullet: string) => bullet.trim());
    const tablePart = entry && typeof entry === 'object' && 'tablePart' in entry ? entry.tablePart : undefined;
    const grid = checkedGrid(table, points);
    if (tablePart !== undefined && (!grid || typeof tablePart !== 'string' || !parseTablePart(tablePart)))
      throw Error('分页表格的来源标记无效。');
    return { title: title.trim(), points, notes, source, table: grid, tablePart };
  });
}

export type PresentationPage = Omit<Section, 'points'> & {
  points: string[][];
  chart?: SlideSeries;
  diagramText?: string;
};

/** Share composition with design-only revisions. Pagination and copy are already fixed. */
export function composePresentation(
  title: string,
  subtitle: string | undefined,
  pages: PresentationPage[],
  design: PresentationDesign,
  fontFace: string,
  artwork: readonly (Artwork | undefined)[] = chooseArtwork(title, subtitle, pages),
  onlySlide?: number,
  coverNotes?: string
) {
  const deck = new PptxGenJS();
  deck.layout = 'LAYOUT_WIDE';
  deck.title = title;
  deck.theme = { headFontFace: fontFace, bodyFontFace: fontFace };

  const palette = paletteFor(design);
  const layouts = planLayouts(pages, palette);
  if (onlySlide === undefined || onlySlide === 0) {
    const cover = addCover(deck, fontFace, palette, title, subtitle, artwork[0]);
    if (coverNotes?.trim()) cover.addNotes(coverNotes.trim());
  }
  pages.forEach((page, index) => {
    if (onlySlide !== undefined && index + 1 !== onlySlide) return;
    const slide = deck.addSlide();
    const art = artwork[index + 1] ?? artwork[0];
    const composed = addPageLayout(deck, slide, fontFace, page, layouts[index], palette, art);
    if (page.table) {
      addGrid(slide, page.table, fontFace, palette, page.tablePart);
    } else if (page.chart) {
      addChartPage(deck, slide, page.chart, page.points.flat(), fontFace, palette);
    } else if (!composed) {
      const lines = page.points.flat().length;
      const roomy = lines <= 5;
      const lineHeight = roomy ? 0.63 : 0.41;
      const gap = Math.min(0.67, (4.46 - lines * lineHeight) / Math.max(1, page.points.length - 1));
      let y = roomy ? 2.27 : 2.02;
      for (const [position, entry] of page.points.entries()) {
        const height = entry.length * lineHeight;
        const lead = roomy && !position;
        const longest = Math.max(...entry.map(line =>
          Array.from(line).reduce((width, char) => width + (char.codePointAt(0)! > 0x2e7f ? 2 : 1.1), 0)));
        slide.addText(entry.join('\n'), {
          x: 0.83, y, w: 11.65, h: height, fontFace,
          fontSize: Math.min(lead ? 26 : roomy ? 23 : 19, Math.floor(1570 / longest)),
          color: lead ? palette.accent : palette.body, bold: lead, margin: 0, valign: 'middle', fit: 'shrink'
        });
        y += height + gap;
      }
    }
    addFolio(deck, slide, fontFace, page.source, index, pages.length, palette);
    if (page.notes?.trim()) slide.addNotes(page.notes.trim());
  });
  return deck;
}

export async function writePresentation(options: {
  title: string;
  markdown: string;
  outputPath: string;
  subtitle?: string;
  coverNotes?: string;
  slides?: unknown;
  charts?: ReportChart[];
  exclusive?: boolean;
  verifySources?: () => void;
  expectedSlideCount?: number;
  presentationDesign?: PresentationDesign;
  series?: Array<SlideSeries | undefined>;
  pageOrder?: readonly number[];
  chartNotes?: ReadonlyMap<number, string>;
  signal?: AbortSignal;
}): Promise<number> {
  const title = options.title.trim() || '演示文稿';
  const sections = validateSections(options.slides, options.markdown, title);
  const coverNotes = options.chartNotes?.get(1) ?? options.coverNotes;
  for (const [page, notes] of options.chartNotes ?? []) {
    if (!options.series || !Number.isInteger(page) || page < 1 || page > sections.length + 1 || !notes.trim())
      throw Error('图表备注的页码已变化，未导出。');
    if (page === 1) continue;
    const section = sections[page - 2];
    section.notes = [notes, section.notes].filter(Boolean).join('\n');
  }
  if (!sections.length) throw new Error('没有可导出为 PowerPoint 的正文。');
  if (options.exclusive && /^(?:封面页?|cover(?: slide| page)?|title slide)$/iu.test(sections[0].title))
    throw new Error('封面会自动生成。请将封面信息放在 title、subtitle 中，slides 从第一张正文页开始。');
  if (options.series && sections.length !== options.series.length) throw new Error('图表与指定页数不符。');
  const pages = sections.flatMap<PresentationPage>((section, position) => {
    const chart = options.series?.[position];
    if (section.table) {
      if (chart) throw Error('数据表和图表不能占用同一页。');
      return [{ ...section, points: [] }];
    }
    if (chart) {
      if (section.points.length !== 4) throw new Error('图表缺少对应的数据说明。');
      return [{ title: section.title, points: section.points.map(point => [point]), source: section.source, notes: section.notes, chart }];
    }
    const entries = section.points.flatMap((point) => {
      const lines = point.split(/\r?\n/).flatMap(presentationLines);
      return Array.from({ length: Math.ceil(lines.length / 3) }, (_, i) => lines.slice(i * 3, i * 3 + 3));
    });
    const parts: string[][][] = [[]];
    let used = 0;
    for (const entry of entries) {
      if (used + entry.length > 9) {
        parts.push([]);
        used = 0;
      }
      parts.at(-1)!.push(entry);
      used += entry.length;
    }
    return parts.map((part, index) => ({
      title: section.title,
      points: part,
      source: section.source,
      chart,
      notes: index === 0 ? section.notes : undefined
    }));
  });
  if (pages.length + (options.charts?.length ?? 0) > PAGE_LIMIT) throw new Error(`内容分页后超过 ${PAGE_LIMIT} 页，请分批导出。`);

  const totalSlides = 1 + pages.length + (options.charts?.length ?? 0);
  if (options.expectedSlideCount !== undefined && totalSlides !== options.expectedSlideCount)
    throw new Error('要求共 ' + options.expectedSlideCount + ' 页，排版后为 ' + totalSlides +
      ' 页。系统会自动添加 1 页封面，请调整正文页数或缩短过长内容后重试。');

  const fontFace = process.platform === 'darwin' ? 'Hiragino Sans GB' :
    process.platform === 'win32' ? 'Microsoft YaHei' : 'Noto Sans CJK SC';
  const design = options.presentationDesign ?? designForBrief(title, !!(options.series || options.charts?.length));
  const palette = paletteFor(design);
  const deck = composePresentation(title, options.subtitle?.trim(), pages, design, fontFace, undefined, undefined, coverNotes);

  for (const chart of options.charts ?? []) {
    const slide = deck.addSlide();
    slide.background = { color: palette.paper };
    slide.addText(`${chart.title}（${chart.unit}）`, {
      x: 0.82, y: 0.65, w: 11.6, h: 0.9, fontFace, fontSize: 30, color: palette.ink, bold: true, fit: 'shrink'
    });
    slide.addChart(deck.ChartType.bar, [{ name: chart.unit, labels: chart.points.map((point) => point.label),
      values: chart.points.map((point) => point.value) }], {
      x: 0.95, y: 1.65, w: 11.3, h: 4.8, barDir: 'bar', showLegend: false, showValue: true,
      chartColors: [palette.accent], catAxisLabelFontFace: fontFace, dataLabelFormatCode: '0.##'
    });
    slide.addNotes(chart.points.map((point) => `${point.label} · 来源 ${point.source}`).join('\n'));
  }

  const staging = `${options.outputPath}.${randomUUID()}.pptx`;
  try {
    const data = pages.flatMap(page => page.chart ? [page.chart] : []);
    if (options.pageOrder && (!data.length || options.charts?.length || totalSlides !== options.pageOrder.length))
      throw Error('图表页数与调整后的页序不一致。');
    if (data.length) await writeChartFile(deck, staging, data, options.pageOrder);
    else await deck.writeFile({ fileName: staging, compression: true });
    options.signal?.throwIfAborted();
    const inspection = await inspectOfficeDelivery(staging);
    const order = options.pageOrder ?? Array.from({ length: pages.length + 1 }, (_, i) => i + 1);
    await verifyPresentationPages(staging, order.map((original, i) => {
      if (original === 1) return { text: [title, options.subtitle?.trim() || ''], notes: coverNotes };
      const page = pages[original - 2];
      return {
        text: [page.title, ...page.points.map(lines => lines.join('')), page.source ?? '', String(i + 1).padStart(2, '0')],
        notes: page.notes, chart: page.chart, table: page.table, tablePart: page.tablePart
      };
    }), options.pageOrder);
    if (inspection.pages.length !== totalSlides ||
        inspection.pages.some(page => page.outsideCanvas || !page.textBlocks)) {
      throw new Error('PowerPoint 回读发现正文缺失、页数不符或文字超出页面，未交付文件。');
    }
    options.signal?.throwIfAborted();
    options.verifySources?.();
    if (options.exclusive) {
      try {
        await link(staging, options.outputPath);
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
          throw new Error('同名演示文稿已存在，请换一个文件名。原文件未改动。');
        }
        throw error;
      }
    } else {
      await rename(staging, options.outputPath);
    }
    return inspection.pages.length;
  } finally {
    await rm(staging, { force: true }).catch(() => {});
  }
}
