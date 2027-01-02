import { slideCellRange } from '../../shared/slideTables';
import type { Document, Element } from '@xmldom/xmldom';
import { bindSlideMerges } from './slideMerges';
import type { SlideCell, SlideContent, SlideTable, SlideGroup } from '../../shared/presentation';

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
  if (/^(?:0|false)$/iu.test(slide.documentElement?.getAttribute('show') ?? '')) return [];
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
    const gridCells = elements.map((row) => children(row, 'tc'));
    if (gridCells.some((row) => row.length !== width)) return { available: false, rows: [] };
    const rows: SlideCell[][] = gridCells.map((cells) =>
      cells.map((cell) => {
        const bodies = children(cell, 'txBody');
        const lines = bodies.length === 1 ? children(bodies[0], 'p') : [];
        const paragraphs = lines.flatMap((node) => positions.get(node) ?? []);
        const editable =
          lines.length === 1 &&
          paragraphs.length === 1 &&
          !first(lines[0], 'fld') &&
          !first(lines[0], 'br') &&
          !first(lines[0], 'hlinkClick') &&
          !first(lines[0], 'hlinkMouseOver');
        return { paragraphs, editable };
      })
    );
    if (!bindSlideMerges(gridCells, rows)) return { available: false, rows: [], invalidMerge: true };
    return { rows, available: true };
  });
}

export interface SlideCellTarget {
  editable: boolean;
  table?: number;
  range?: string;
}

/** Include addresses in Office tool observations and validate the same binding at write time. */
export function slideCellTargets(slide: Document, rows: Element[]) {
  const targets = new Map<number, SlideCellTarget>();
  const positions = new Map(rows.map((node, index) => [node, index + 1]));
  for (const [i, node] of rows.entries()) {
    if (parent(parent(node))?.localName === 'tc') targets.set(i + 1, { editable: false });
  }
  if (!targets.size) return targets;
  for (const [i, table] of slideTables(slide, positions).entries()) {
    if (!table.available) continue;
    for (const [r, row] of table.rows.entries()) {
      for (const [c, cell] of row.entries()) {
        const range = slideCellRange(cell, r + 1, c + 1);
        for (const id of cell.paragraphs) targets.set(id, { table: i + 1, range, editable: cell.editable });
      }
    }
  }
  return targets;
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
  let cover = false;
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
    if (i === 0 && /^Intovo Text (?:50|54)$/u.test(marker)) cover = true;
    if (placeholder === 'title' || placeholder === 'ctrTitle') titles.push(number);
    else if (!placeholder && /^(?:Title|标题|主标题)(?:\s+\d+)?$/iu.test(marker.trim())) named.push(number);
  }
  const candidates = titles.length ? titles : named;
  const title = candidates.length === 1 ? candidates[0] : !candidates.length && native ? 1 : undefined;
  return { title, paragraphs, native, ...(cover && { cover }), tables, groups: [...groups.values()] };
}
