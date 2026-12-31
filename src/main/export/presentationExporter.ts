import { randomUUID } from 'node:crypto';
import { link, rename, rm } from 'node:fs/promises';
import { inspectOfficeDelivery, verifyPresentationPages } from '../office/officeFile';
import type { SlideSeries } from '../../shared/presentation';
import { addChartPage, writeChartFile } from './presentationChart';
import { presentationLines } from './presentationLines';
import PptxGenJS from 'pptxgenjs';
import type { ReportChart } from './documentExporter';

interface Section {
  title: string;
  points: string[];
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
    const { title, bullets, notes, source } = (entry || {}) as { title?: unknown; bullets?: unknown; notes?: unknown; source?: unknown };
    if (typeof title !== 'string' || !title.trim() || !Array.isArray(bullets) ||
      !bullets.length || bullets.some((item) => typeof item !== 'string' || !item.trim()) ||
      (notes !== undefined && typeof notes !== 'string') ||
      (source !== undefined && (typeof source !== 'string' || source.length > 100))) {
      throw new Error('每页 PPT 需要标题和至少一条正文。');
    }
    return { title: title.trim(), points: bullets.map((bullet: string) => bullet.trim()), notes, source };
  });
}

export async function writePresentation(options: {
  title: string;
  markdown: string;
  outputPath: string;
  subtitle?: string;
  slides?: unknown;
  charts?: ReportChart[];
  exclusive?: boolean;
  verifySources?: () => void;
  series?: Array<SlideSeries | undefined>;
  signal?: AbortSignal;
}): Promise<void> {
  const title = options.title.trim() || '演示文稿';
  const sections = validateSections(options.slides, options.markdown, title);
  if (!sections.length) throw new Error('没有可导出为 PowerPoint 的正文。');
  if (options.series && sections.length !== options.series.length) throw new Error('图表与指定页数不符。');
  type Page = Omit<Section, 'points'> & { points: string[][]; chart?: SlideSeries };
  const pages = sections.flatMap<Page>((section, position) => {
    const chart = options.series?.[position];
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

  const deck = new PptxGenJS();
  deck.layout = 'LAYOUT_WIDE';
  deck.title = title;
  const fontFace = process.platform === 'darwin' ? 'Hiragino Sans GB' :
    process.platform === 'win32' ? 'Microsoft YaHei' : 'Noto Sans CJK SC';
  deck.theme = { headFontFace: fontFace, bodyFontFace: fontFace };

  const cover = deck.addSlide();
  cover.background = { color: '102235' };
  cover.addShape(deck.ShapeType.rect, {
    x: 0.92, y: 1.7, w: 1.0, h: 0.065, fill: { color: '52D6C0' }, line: { transparency: 100 }
  });
  cover.addText(title, {
    x: 0.88, y: 2.05, w: 11.5, h: 2.65, fontFace, color: 'F4F9FD', fontSize: title.length <= 15 ? 50 : title.length > 34 ? 31 : 41, bold: true,
    fit: 'shrink', margin: 0
  });
  if (options.subtitle?.trim()) {
    cover.addText(options.subtitle.trim(), {
      x: 0.92, y: 4.86, w: 10.7, h: 1.1, fontFace, fontSize: 23, color: 'B9D5E5', fit: 'shrink', margin: 0
    });
  }

  pages.forEach((page, index) => {
    const slide = deck.addSlide();
    slide.background = { color: 'FCFDFC' };
    slide.addShape(deck.ShapeType.rect, {
      x: 0.82, y: 0.55, w: 0.5, h: 0.06, fill: { color: '087B71' }, line: { transparency: 100 }
    });
    slide.addText(page.title, {
      x: 0.82, y: 0.75, w: 11.6, h: 1.15, fontFace, fontSize: page.title.length > 24 ? 26 : 33, bold: true,
      color: '102235', margin: 0, fit: 'shrink'
    });
    if (page.chart) {
      addChartPage(deck, slide, page.chart, page.points.flat(), fontFace);
    } else {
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
          color: lead ? '06695F' : '263E50', bold: lead, margin: 0, valign: 'middle', fit: 'shrink'
        });
        y += height + gap;
      }
    }
    if (page.source) slide.addText(page.source, {
      x: 0.85, y: 6.78, w: 10.5, h: 0.35, fontFace, fontSize: 13, color: '435E73', margin: 0, fit: 'shrink'
    });
    slide.addText(String(index + 2).padStart(2, '0'), {
      x: 11.65, y: 6.78, w: 0.8, h: 0.35, fontFace, fontSize: 13, color: '435E73', margin: 0, align: 'right'
    });
    if (page.notes?.trim()) slide.addNotes(page.notes.trim());
  });

  for (const chart of options.charts ?? []) {
    const slide = deck.addSlide();
    slide.background = { color: 'F5F8FA' };
    slide.addText(`${chart.title}（${chart.unit}）`, {
      x: 0.82, y: 0.65, w: 11.6, h: 0.9, fontFace, fontSize: 30, color: '102235', bold: true, fit: 'shrink'
    });
    slide.addChart(deck.ChartType.bar, [{ name: chart.unit, labels: chart.points.map((point) => point.label),
      values: chart.points.map((point) => point.value) }], {
      x: 0.95, y: 1.65, w: 11.3, h: 4.8, barDir: 'bar', showLegend: false, showValue: true,
      chartColors: ['087B71'], catAxisLabelFontFace: fontFace, dataLabelFormatCode: '0.##'
    });
    slide.addNotes(chart.points.map((point) => `${point.label} · 来源 ${point.source}`).join('\n'));
  }

  const staging = `${options.outputPath}.${randomUUID()}.pptx`;
  try {
    const data = pages.flatMap(page => page.chart ? [page.chart] : []);
    if (data.length) await writeChartFile(deck, staging, data);
    else await deck.writeFile({ fileName: staging, compression: true });
    options.signal?.throwIfAborted();
    const inspection = await inspectOfficeDelivery(staging);
    await verifyPresentationPages(staging, [
      { text: [title, options.subtitle?.trim() || ''] },
      ...pages.map((page, index) => ({
        text: [page.title, ...page.points.map(lines => lines.join('')), page.source ?? '', String(index + 2).padStart(2, '0')], notes: page.notes, chart: page.chart
      }))
    ]);
    if (inspection.pages.length !== pages.length + (options.charts?.length ?? 0) + 1 ||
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
  } finally {
    await rm(staging, { force: true }).catch(() => {});
  }
}
