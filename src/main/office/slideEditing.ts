import type { Document, Element } from '@xmldom/xmldom';
import type { SlideContent, SlideTable, SlideGroup } from '../../shared/presentation';

function parent(node: Element | undefined) {
  const owner = node?.parentNode;
  return owner?.nodeType === 1 ? (owner as Element) : undefined;
}
function first(node: Element, tag: string) {
  return node.getElementsByTagNameNS('*', tag).item(0);
}

function children(node: Element, tag: string) {
  return Array.from(node.childNodes).filter(
    (child): child is Element => child.nodeType === 1 && 'localName' in child && child.localName === tag
  );
}

function hidden(properties: Element | null) {
  return /^(?:1|true)$/iu.test(properties?.getAttribute('hidden') ?? '');
}

/** Only walk an unbroken chain of visible slide groups. Never traverse embedded documents. */
function ancestors(shape: Element) {
  const groups: Element[] = [];
  let owner = parent(shape);
  while (owner?.localName === 'grpSp') {
    const props = children(owner, 'nvGrpSpPr')[0];
    if (!props || hidden(first(props, 'cNvPr'))) return;
    groups.push(owner);
    owner = parent(owner);
  }
  if (owner?.localName === 'spTree') return groups;
  return;
}

function slideTables(slide: Document, positions: Map<Element, number>): SlideTable[] {
  const tables = Array.from(slide.getElementsByTagNameNS('*', 'tbl'));
  return tables.map((table) => {
    const data = parent(table);
    const frame = parent(parent(data));
    const grid = children(table, 'tblGrid')[0];
    const width = grid ? children(grid, 'gridCol').length : 0;
    const elements = children(table, 'tr');
    if (
      !frame ||
      frame.localName !== 'graphicFrame' ||
      !ancestors(frame) ||
      hidden(first(frame, 'cNvPr')) ||
      !width ||
      width > 300 ||
      elements.length > 300 ||
      !elements.length
    )
      return { available: false, rows: [] };
    let available = true;
    const rows = elements.map((row) => {
      const cells = children(row, 'tc');
      if (cells.length !== width) available = false;
      return cells.map((cell) => {
        const body = children(cell, 'txBody')[0];
        const lines = body ? children(body, 'p') : [];
        const paragraphs = lines.flatMap((node) => positions.get(node) ?? []);
        const merged =
          ['gridSpan', 'rowSpan'].some((name) => Number(cell.getAttribute(name) ?? 1) !== 1) ||
          ['hMerge', 'vMerge'].some((name) => /^(?:1|true)$/iu.test(cell.getAttribute(name) ?? ''));
        const editable =
          !merged &&
          lines.length === 1 &&
          paragraphs.length === 1 &&
          !first(lines[0], 'fld') &&
          !first(lines[0], 'br');
        return { paragraphs, merged, editable };
      });
    });
    return { rows, available };
  });
}

/** A text-only preview can still contain ordinary editable shapes alongside pictures or charts. */
export function slideEditing(
  slide: Document,
  rows: Element[],
  text: string[]
): NonNullable<SlideContent['editing']> {
  const tables = slideTables(slide, new Map(rows.map((row, i) => [row, i + 1])));
  const groups = new Map<Element, SlideGroup>();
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
      first(node, 'fld') ||
      first(node, 'br')
    )
      continue;
    const properties = first(shape, 'cNvPr');
    const marker = properties?.getAttribute('name') ?? '';
    const placeholder = first(shape, 'ph')?.getAttribute('type');
    if (hidden(properties) || ['sldNum', 'dt', 'ftr', 'hdr'].includes(placeholder ?? '')) continue;
    const number = i + 1;
    const chain = ancestors(shape);
    if (!chain) continue;
    if (chain.length) {
      for (const group of chain) {
        const name = first(group, 'cNvPr')?.getAttribute('name')?.trim() ?? '';
        const found: SlideGroup = groups.get(group) ?? { name, paragraphs: [] };
        found.paragraphs.push(number);
        groups.set(group, found);
      }
      continue;
    }
    paragraphs.push(number);
    if (i === 0 && /^Intovo Text \d{2}$/u.test(marker)) native = true;
    if (placeholder === 'title' || placeholder === 'ctrTitle') titles.push(number);
    else if (!placeholder && /^(?:Title|标题|主标题)(?:\s+\d+)?$/iu.test(marker.trim())) named.push(number);
  }
  const candidates = titles.length ? titles : named;
  const title = candidates.length === 1 ? candidates[0] : !candidates.length && native ? 1 : undefined;
  return { title, paragraphs, native, tables, groups: [...groups.values()] };
}
