import type { SlideTable, SlideCell } from './presentation';

export function slideCellAddress(row: number, column: number) {
  let letters = '';
  for (let n = column; n > 0; n = Math.floor((n - 1) / 26))
    letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  return letters + row;
}

export function slideCellText(cell: SlideCell, paragraphs: readonly string[]) {
  return cell.paragraphs.map((id) => paragraphs[id - 1]).join('\n');
}

export function slideCellLocation(tables: SlideTable[], paragraph: number) {
  for (const [i, table] of tables.entries()) {
    if (!table.available) continue;
    for (const [row, cells] of table.rows.entries()) {
      const col = cells.findIndex((cell) => cell.paragraphs.includes(paragraph));
      if (col >= 0) return '第 ' + (i + 1) + ' 张表 ' + slideCellAddress(row + 1, col + 1);
    }
  }
  return undefined;
}
