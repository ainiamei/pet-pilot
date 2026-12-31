import type { Element } from '@xmldom/xmldom';
import type { SlideContent } from '../../shared/presentation';

function parent(node: Element | undefined) {
  const owner = node?.parentNode;
  return owner?.nodeType === 1 ? (owner as Element) : undefined;
}
function first(node: Element, tag: string) {
  return node.getElementsByTagNameNS('*', tag).item(0);
}

/** A text-only preview can still contain ordinary editable shapes alongside pictures or charts. */
export function slideEditing(rows: Element[], text: string[]): NonNullable<SlideContent['editing']> {
  const paragraphs: number[] = [];
  const titles: number[] = [];
  const named: number[] = [];
  let native = false;
  for (const [i, node] of rows.entries()) {
    const body = parent(node);
    const shape = parent(body);
    if (
      !text[i].trim() ||
      body?.localName !== 'txBody' ||
      !shape ||
      shape.localName !== 'sp' ||
      parent(shape)?.localName !== 'spTree' ||
      first(node, 'fld') ||
      first(node, 'br')
    )
      continue;
    const properties = first(shape, 'cNvPr');
    const marker = properties?.getAttribute('name') ?? '';
    const placeholder = first(shape, 'ph')?.getAttribute('type');
    if (
      /^(?:1|true)$/iu.test(properties?.getAttribute('hidden') ?? '') ||
      ['sldNum', 'dt', 'ftr', 'hdr'].includes(placeholder ?? '')
    )
      continue;
    const number = i + 1;
    paragraphs.push(number);
    if (i === 0 && /^Intovo Text \d{2}$/u.test(marker)) native = true;
    if (placeholder === 'title' || placeholder === 'ctrTitle') titles.push(number);
    else if (!placeholder && /^(?:Title|标题|主标题)(?:\s+\d+)?$/iu.test(marker.trim())) named.push(number);
  }
  const candidates = titles.length ? titles : named;
  const title = candidates.length === 1 ? candidates[0] : !candidates.length && native ? 1 : undefined;
  return { title, paragraphs, native };
}
