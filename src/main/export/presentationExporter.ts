import { randomUUID } from 'node:crypto';
import { rename, rm } from 'node:fs/promises';
import PptxGenJS from 'pptxgenjs';
import type { ReportChart } from './documentExporter';

interface Section {
  title: string;
  points: string[];
  notes?: string;
}

const PAGE_LIMIT = 48;

function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  let used = 0;
  for (const char of text) {
    const units = char.codePointAt(0)! > 0x2e7f ? 2 : 1;
    if (used + units > width) {
      lines.push(line.trimEnd());
      line = '';
      used = 0;
    }
    line += char;
    used += units;
  }
  if (line.trim()) lines.push(line.trim());
  return lines;
}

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
  if (input === undefined) return parseSections(markdown, title);
  if (!Array.isArray(input) || input.length > PAGE_LIMIT) throw new Error('PPT 需要有效的页面数组。');
  return input.map((entry: unknown) => {
    const { title, bullets, notes } = (entry || {}) as { title?: unknown; bullets?: unknown; notes?: unknown };
    if (typeof title !== 'string' || !title.trim() || !Array.isArray(bullets) ||
      !bullets.length || bullets.some((item) => typeof item !== 'string' || !item.trim()) ||
      (notes !== undefined && typeof notes !== 'string')) {
      throw new Error('每页 PPT 需要标题和至少一条正文。');
    }
    return { title: title.trim(), points: bullets.map((bullet: string) => bullet.trim()), notes };
  });
}

export async function writePresentation(options: {
  title: string;
  markdown: string;
  outputPath: string;
  subtitle?: string;
  slides?: unknown;
  charts?: ReportChart[];
}): Promise<void> {
  const title = options.title.trim() || '演示文稿';
  const sections = validateSections(options.slides, options.markdown, title);
  if (!sections.length) throw new Error('没有可导出为 PowerPoint 的正文。');
  const pages = sections.flatMap((section) => {
    const entries = section.points.flatMap((point) => {
      const lines = point.split(/\r?\n/).flatMap((part) => wrap(part, 76));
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
    x: 0.8, y: 1.5, w: 0.08, h: 3.62, fill: { color: '52D6C0' }, line: { transparency: 100 }
  });
  cover.addText(title, {
    x: 1.15, y: 1.65, w: 10.9, h: 2.65, fontFace, color: 'F4F9FD', fontSize: 45, bold: true,
    fit: 'shrink', margin: 0
  });
  if (options.subtitle?.trim()) {
    cover.addText(options.subtitle.trim(), {
      x: 1.15, y: 4.65, w: 10.7, h: 1.1, fontFace, fontSize: 23, color: 'B9D5E5', fit: 'shrink', margin: 0
    });
  }

  pages.forEach((page) => {
    const slide = deck.addSlide();
    slide.background = { color: 'F5F8FA' };
    slide.addShape(deck.ShapeType.rect, {
      x: 0.82, y: 0.55, w: 0.5, h: 0.06, fill: { color: '087B71' }, line: { transparency: 100 }
    });
    slide.addText(page.title, {
      x: 0.82, y: 0.75, w: 11.6, h: 1.15, fontFace, fontSize: 33, bold: true,
      color: '102235', margin: 0, fit: 'shrink'
    });
    let y = 2.02;
    for (const entry of page.points) {
      const height = entry.length * 0.37;
      slide.addShape(deck.ShapeType.ellipse, {
        x: 0.89, y: y + 0.13, w: 0.075, h: 0.075, fill: { color: '087B71' }, line: { transparency: 100 }
      });
      slide.addText(entry.join('\n'), {
        x: 1.14, y, w: 11.25, h: height, fontFace, fontSize: 20, color: '223B4C',
        margin: 0, valign: 'top', fit: 'shrink'
      });
      y += height + 0.16;
    }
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
    await deck.writeFile({ fileName: staging, compression: true });
    await rename(staging, options.outputPath);
  } finally {
    await rm(staging, { force: true }).catch(() => {});
  }
}
