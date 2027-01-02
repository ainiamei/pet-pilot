import type { Document, Element } from '@xmldom/xmldom';
import type { SlideBlock } from '../../shared/presentation';
import { parseTablePart } from '../../shared/slideTables';

const all = (node: Document | Element, tag: string) => Array.from(node.getElementsByTagNameNS('*', tag));
const first = (node: Element | undefined, tag: string) =>
  node?.getElementsByTagNameNS('*', tag).item(0) ?? undefined;
function color(node?: Element) {
  const value = first(first(node, 'solidFill'), 'srgbClr')?.getAttribute('val');
  if (value && /^[0-9a-f]{6}$/iu.test(value)) return '#' + value;
}

/** Read only our flat, opaque, one-paragraph cells. Other tables keep
 * the existing text preview and cannot silently appear as a blank PDF. */
export function slideGrid(doc: Document, width: number, height: number) {
  const frames = all(doc, 'graphicFrame');
  const frame = frames[0];
  if (
    frames.length !== 1 ||
    !(width > 0 && height > 0) ||
    (frame.parentNode as Element)?.localName !== 'spTree'
  )
    return;
  const identity = first(frame, 'cNvPr');
  const name = identity?.getAttribute('name');
  const part = name?.startsWith('Intovo Table v1 ') ? name.slice('Intovo Table v1 '.length) : undefined;
  const transform = first(frame, 'xfrm');
  const table = first(frame, 'tbl');
  if (
    !table ||
    !transform ||
    !identity ||
    (name !== 'Intovo Table v1' && !parseTablePart(part)) ||
    identity.hasAttribute('hidden') ||
    transform.hasAttribute('rot') ||
    first(frame, 'graphicData')?.getAttribute('uri') !==
      'http://schemas.openxmlformats.org/drawingml/2006/table' ||
    ['blip', 'gradFill', 'alpha', 'fld', 'br', 'hlinkClick', 'hlinkMouseOver'].some((tag) =>
      first(frame, tag)
    )
  )
    return;
  const origin = first(transform, 'off'),
    extent = first(transform, 'ext');
  const x = Number(origin?.getAttribute('x')),
    y = Number(origin?.getAttribute('y'));
  const w = Number(extent?.getAttribute('cx')),
    h = Number(extent?.getAttribute('cy'));
  const widths = all(table, 'gridCol').map((c) => Number(c.getAttribute('w')));
  const rows = all(table, 'tr');
  const heights = rows.map((row) => Number(row.getAttribute('h')));
  const fits = (values: number[], size: number) =>
    values.length > 0 &&
    values.length <= 10 &&
    values.every((n) => Number.isSafeInteger(n) && n > 0) &&
    Math.abs(values.reduce((sum, n) => sum + n, 0) - size) <= values.length;
  if (
    !(x >= 0 && y >= 0 && x + w <= width && y + h <= height && fits(widths, w) && fits(heights, h)) ||
    rows.length < 2
  )
    return;
  const blocks: SlideBlock[] = [];
  const values: string[][] = [];
  let top = y;
  for (const [i, row] of rows.entries()) {
    const cells = all(row, 'tc');
    if (cells.length !== widths.length) return;
    let left = x;
    const line: string[] = [];
    for (const [j, cell] of cells.entries()) {
      if (cell.attributes.length || all(cell, 'p').length !== 1 || all(cell, 't').length > 1) return;
      const props = first(cell, 'tcPr'),
        run = first(cell, 'rPr');
      const background = color(props);
      const text = first(cell, 't')?.textContent ?? '';
      const foreground = color(run);
      const size = (Number(run?.getAttribute('sz')) * 127) / width;
      const mx = Number(props?.getAttribute('marL')),
        my = Number(props?.getAttribute('marT'));
      if (
        !background ||
        props?.getAttribute('anchor') !== 'ctr' ||
        (text && (!foreground || !(size > 0 && size < 0.1))) ||
        !(mx >= 0 && my >= 0 && mx * 2 < widths[j] && my * 2 < heights[i]) ||
        mx !== Number(props.getAttribute('marR')) ||
        my !== Number(props.getAttribute('marB'))
      )
        return;
      line.push(text);
      const base: SlideBlock = {
        geometry: 'rect',
        x: left / width,
        y: top / height,
        width: widths[j] / width,
        height: heights[i] / height,
        background,
        text: '',
        color: '#000000',
        size: 0,
        bold: false,
        align: 'left',
        vertical: 'center'
      };
      blocks.push(base);
      if (text && foreground)
        blocks.push({
          ...base,
          x: (left + mx) / width,
          y: (top + my) / height,
          width: (widths[j] - mx * 2) / width,
          height: (heights[i] - my * 2) / height,
          background: undefined,
          text,
          size,
          color: foreground,
          bold: run?.getAttribute('b') === '1'
        });
      left += widths[j];
    }
    values.push(line);
    top += heights[i];
  }
  return { blocks, values, part, box: { x, y, right: x + w, bottom: y + h } };
}
