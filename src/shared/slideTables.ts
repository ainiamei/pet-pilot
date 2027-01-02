import type { SlideTable, SlideCell } from './presentation';

export function parseTablePart(value: unknown) {
  if (typeof value !== 'string') return;
  const match = /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}) ([1-9]\d?)\/([1-9]\d?)$/u.exec(value);
  if (!match) return;
  const index = Number(match[2]);
  const count = Number(match[3]);
  if (count >= 2 && count <= 48 && index <= count) return { id: match[1], index, count };
}

export function slideCellAddress(row: number, column: number) {
  let letters = '';
  for (let n = column; n > 0; n = Math.floor((n - 1) / 26))
    letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  return letters + row;
}

/** Keep the individual cells for highlighting. Collapse only consecutive
 * addresses from one column of one table in the visible citation. */
export function compactSlideRanges(ranges: string[]) {
  if (ranges.length < 3) return ranges;
  const result: string[] = [];
  let i = 0;
  while (i < ranges.length) {
    const first = ranges[i++];
    const start = /^([A-Z]+)(\d+)$/u.exec(first);
    let n = 1;
    if (start) {
      while (ranges[i] === start[1] + (Number(start[2]) + n)) {
        i++;
        n++;
      }
    }
    result.push(n === 1 ? first : first + ':' + ranges[i - 1]);
  }
  return result;
}

export function slideCellOwner(table: SlideTable, cell: SlideCell) {
  const rect = cell.merge;
  return rect ? table.rows[rect.row - 1][rect.column - 1] : cell;
}

export function slideCellRange(cell: SlideCell, row: number, column: number) {
  const rect = cell.merge;
  if (!rect) return slideCellAddress(row, column);
  return (
    slideCellAddress(rect.row, rect.column) +
    ':' +
    slideCellAddress(rect.row + rect.rows - 1, rect.column + rect.columns - 1)
  );
}

export function slideCellText(cell: SlideCell, paragraphs: readonly string[]) {
  return cell.paragraphs.map((id) => paragraphs[id - 1]).join('\n');
}

export function slideCellLocation(tables: SlideTable[], paragraph: number) {
  for (const [i, table] of tables.entries()) {
    if (!table.available) continue;
    for (const [row, cells] of table.rows.entries()) {
      const col = cells.findIndex((cell) => cell.paragraphs.includes(paragraph));
      if (col >= 0) return '第 ' + (i + 1) + ' 张表 ' + slideCellRange(cells[col], row + 1, col + 1);
    }
  }
  return undefined;
}
