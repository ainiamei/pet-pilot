import type { Document, Element } from '@xmldom/xmldom';
import type { SlideContent, SlideChart } from '../../shared/presentation';
import { slideGrid } from './slideGrid';

function first(parent: Document | Element | undefined, local: string) {
  return parent?.getElementsByTagNameNS('*', local).item(0) ?? undefined;
}

function fill(parent: Element | undefined) {
  const raw = first(first(parent, 'solidFill'), 'srgbClr')?.getAttribute('val');
  return raw && /^[0-9a-f]{6}$/i.test(raw) ? '#' + raw : undefined;
}

/** Accept our one-series layout only. A different chart uses the text preview. */
export function slideChart(
  frame: Element,
  xml: Document,
  width: number,
  height: number
): SlideChart | undefined {
  const kind = first(xml, 'lineChart')
    ? 'line'
    : first(xml, 'barDir')?.getAttribute('val') === 'col'
      ? 'column'
      : first(xml, 'pieChart')
        ? 'pie'
        : undefined;
  const series = first(xml, 'ser');
  const format = first(first(series, 'dLbls'), 'numFmt')?.getAttribute('formatCode');
  const name = first(first(series, 'tx'), 'v')?.textContent;
  if (
    !series ||
    xml.getElementsByTagNameNS('*', 'ser').length !== 1 ||
    !kind ||
    !name ||
    name.length > 40 ||
    !format ||
    !/^(?:"[¥￥$]")?0(?:\.0{1,6})?%?$/u.test(format)
  )
    return;
  const points = (part: 'cat' | 'val') => {
    const root = first(series, part);
    const rows = Array.from(root?.getElementsByTagNameNS('*', 'pt') ?? []);
    if (
      rows.length !== Number(first(root, 'ptCount')?.getAttribute('val')) ||
      rows.some((pt, i) => pt.getAttribute('idx') !== String(i))
    )
      return [];
    return rows.map((pt) => first(pt, 'v')?.textContent ?? '');
  };
  const labels = points('cat');
  const raw = points('val');
  const values = raw.map(Number);
  if (
    labels.length < 2 ||
    labels.length > 12 ||
    labels.length !== raw.length ||
    labels.some((label) => !label || label.length > 20) ||
    values.some((v, i) => !raw[i].trim() || !Number.isFinite(v) || Math.abs(v) > 1e12) ||
    (kind === 'pie' && (values.length > 8 || values.some((v) => v < 0) || !values.some((v) => v > 0)))
  )
    return;
  const end = labels.length + 1;
  const formulas = Array.from(series.getElementsByTagNameNS('*', 'f')).map((n) => n.textContent);
  if (formulas.join('|') !== 'Sheet1!$B$1|Sheet1!$A$2:$A$' + end + '|Sheet1!$B$2:$B$' + end) return;
  const pos = first(first(frame, 'xfrm'), 'off');
  const ext = first(first(frame, 'xfrm'), 'ext');
  const x = Number(pos?.getAttribute('x')) / width;
  const y = Number(pos?.getAttribute('y')) / height;
  const w = Number(ext?.getAttribute('cx')) / width;
  const h = Number(ext?.getAttribute('cy')) / height;
  if (!(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 1 && y + h <= 1)) return;
  const primary = kind === 'pie' ? undefined : fill(first(series, 'spPr'));
  return { kind, name, labels, values, format, x, y, width: w, height: h, primary };
}

/** Unsupported drawings use the plain-text view. */
export function slideContent(
  doc: Document,
  paragraphs: string[],
  notes: string,
  width: number,
  height: number,
  chart?: SlideChart
): SlideContent {
  const fallback: SlideContent = { paragraphs, notes, background: '#ffffff', blocks: [], textOnly: true };
  const grid = chart ? undefined : slideGrid(doc, width, height);
  if (
    (!chart && !grid && first(doc, 'graphicFrame')) ||
    ['pic', 'grpSp', 'cxnSp', 'oleObj'].some((tag) => first(doc, tag))
  )
    return fallback;
  const shapes = Array.from(doc.getElementsByTagNameNS('*', 'sp'));
  if (!shapes.length || shapes.length > 120) return fallback;
  const blocks: SlideContent['blocks'] = [];
  for (const shape of shapes) {
    const props = first(shape, 'spPr');
    const geometry = first(props, 'prstGeom')?.getAttribute('prst');
    const transform = first(props, 'xfrm');
    const pos = first(transform, 'off');
    const extent = first(transform, 'ext');
    if (
      !props ||
      !pos ||
      !extent ||
      Number(transform?.getAttribute('rot')) ||
      (geometry !== 'rect' && geometry !== 'ellipse' && geometry !== 'chevron')
    )
      return fallback;
    const x = Number(pos.getAttribute('x')) / width;
    const y = Number(pos.getAttribute('y')) / height;
    const w = Number(extent.getAttribute('cx')) / width;
    const h = Number(extent.getAttribute('cy')) / height;
    if (!(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 1.001 && y + h <= 1.001)) return fallback;
    const body = first(shape, 'txBody');
    const run = first(body, 'rPr');
    const alignment = first(body, 'pPr')?.getAttribute('algn');
    const anchor = first(body, 'bodyPr')?.getAttribute('anchor');
    const lines = Array.from(body?.getElementsByTagNameNS('*', 'p') ?? []).map((p) =>
      Array.from(p.getElementsByTagNameNS('*', 't'))
        .map((t) => t.textContent ?? '')
        .join('')
    );
    const text = lines.join('\n');
    const size = (Number(run?.getAttribute('sz')) * 127) / width;
    if (text && !(size > 0 && size <= 0.3)) return fallback;
    if (geometry !== 'rect' && (text || first(props, 'gd'))) return fallback;
    blocks.push({
      geometry,
      x,
      y,
      width: w,
      height: h,
      background: first(props, 'noFill') ? undefined : fill(props),
      text,
      size,
      color: fill(run) ?? '#162839',
      bold: run?.getAttribute('b') === '1',
      align: alignment === 'ctr' ? 'center' : alignment === 'r' ? 'right' : 'left',
      vertical: anchor === 'ctr' ? 'center' : anchor === 'b' ? 'end' : 'start'
    });
  }
  if (grid) blocks.push(...grid.blocks);
  return {
    chart,
    ...(grid && { table: grid.values, tablePart: grid.part }),
    background: fill(first(doc, 'bg')) ?? '#ffffff',
    blocks,
    paragraphs,
    notes,
    textOnly: false
  };
}
