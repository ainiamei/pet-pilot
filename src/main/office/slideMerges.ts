import type { Element } from '@xmldom/xmldom';
import type { SlideCell, SlideMerge } from '../../shared/presentation';

function span(cell: Element, name: string) {
  const value = cell.getAttribute(name);
  if (value === null) return 1;
  return /^[1-9]\d{0,2}$/.test(value) ? Number(value) : 0;
}

function flag(cell: Element, name: string) {
  const value = cell.getAttribute(name);
  if (value === null || value === '0' || value === 'false') return false;
  if (value === '1' || value === 'true') return true;
  return;
}

/**
 * Validate the complete DrawingML grid before allowing edits. A continuation may
 * repeat the anchor's span in the perpendicular direction or omit it (Impress).
 * Never hide conflicting text under a neighbouring cell.
 */
export function bindSlideMerges(nodes: Element[][], cells: SlideCell[][]) {
  const height = cells.length;
  const width = cells[0].length;
  for (const [r, row] of nodes.entries()) {
    for (const [c, node] of row.entries()) {
      const cell = cells[r][c];
      const across = span(node, 'gridSpan');
      const down = span(node, 'rowSpan');
      const horizontal = flag(node, 'hMerge');
      const vertical = flag(node, 'vMerge');
      if (!across || !down || horizontal === undefined || vertical === undefined) return false;
      if (cell.merge) {
        const rect = cell.merge;
        const right = c + 1 !== rect.column;
        const below = r + 1 !== rect.row;
        if (
          horizontal !== right ||
          vertical !== below ||
          (across !== 1 && (right || across !== rect.columns)) ||
          (down !== 1 && (below || down !== rect.rows))
        )
          return false;
        if (
          node.getElementsByTagNameNS('*', 'fld').length ||
          node.getElementsByTagNameNS('*', 'br').length ||
          Array.from(node.getElementsByTagNameNS('*', 't')).some((t) => t.textContent)
        )
          return false;
        cell.editable = false;
        continue;
      }
      if (horizontal || vertical || r + down > height || c + across > width) return false;
      if (across === 1 && down === 1) continue;
      const rect: SlideMerge = { row: r + 1, column: c + 1, rows: down, columns: across };
      for (let y = r; y < r + down; y++) {
        for (let x = c; x < c + across; x++) {
          const member = cells[y][x];
          if (member.merge) return false;
          member.merge = rect;
        }
      }
    }
  }
  return true;
}
