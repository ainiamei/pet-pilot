import type { Document, Element } from '@xmldom/xmldom';
import type { SlideContent } from '../../shared/presentation';

function first(parent: Document | Element | undefined, local: string) {
  return parent?.getElementsByTagNameNS('*', local).item(0) ?? undefined;
}

function fill(parent: Element | undefined) {
  const raw = first(first(parent, 'solidFill'), 'srgbClr')?.getAttribute('val');
  return raw && /^[0-9a-f]{6}$/i.test(raw) ? '#' + raw : undefined;
}

/** Native text and rectangles only. Unsupported drawing elements use the plain-text view. */
export function slideContent(
  doc: Document,
  paragraphs: string[],
  notes: string,
  width: number,
  height: number
): SlideContent {
  const fallback: SlideContent = { paragraphs, notes, background: '#ffffff', blocks: [], textOnly: true };
  if (['pic', 'graphicFrame', 'grpSp', 'cxnSp', 'oleObj'].some((tag) => first(doc, tag))) return fallback;
  const shapes = Array.from(doc.getElementsByTagNameNS('*', 'sp'));
  if (!shapes.length || shapes.length > 120) return fallback;
  const blocks: SlideContent['blocks'] = [];
  for (const shape of shapes) {
    const props = first(shape, 'spPr');
    const transform = first(props, 'xfrm');
    const pos = first(transform, 'off');
    const extent = first(transform, 'ext');
    if (
      !props ||
      !pos ||
      !extent ||
      Number(transform?.getAttribute('rot')) ||
      first(props, 'prstGeom')?.getAttribute('prst') !== 'rect'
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
    blocks.push({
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
  return { background: fill(first(doc, 'bg')) ?? '#ffffff', blocks, paragraphs, notes, textOnly: false };
}
