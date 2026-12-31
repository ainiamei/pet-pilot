/** A table selection is resolved against a single source before interpreting values. */
export interface ChartSelection {
  range?: string;
  category?: string;
  metrics?: string[];
}

/** One-based addresses in the original table, in chart order (category first). */
export interface ChartLocation {
  headerRow: number;
  columns: number[];
}

export function columnName(column: number) {
  if (!Number.isInteger(column) || column < 1 || column > 26) throw Error('制图范围限于 A 至 Z 列。');
  return String.fromCharCode(64 + column);
}

function rectangle(range: string) {
  const match = /^([A-Z])([1-9]\d{0,2}):([A-Z])([1-9]\d{0,2})$/u.exec(range);
  const invalid = () => Error('制图范围需在 A1:Z501 内，首行为表头，至少包含两列和两行数据。');
  if (!match) throw invalid();
  const left = match[1].charCodeAt(0) - 64;
  const right = match[3].charCodeAt(0) - 64;
  const top = Number(match[2]);
  const bottom = Number(match[4]);
  if (right <= left || bottom < top + 2 || bottom > 501) throw invalid();
  return { left, right, top, bottom };
}

function normalized(text: string) {
  return text.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

/** Select only named cells, retaining originals for formula evaluation and source references. */
export function selectChartCells<T>(
  selection: ChartSelection,
  entries: Iterable<T>,
  locate: (item: T) => { row: number; col: number },
  display: (item: T) => string
) {
  const area = selection.range ? rectangle(selection.range) : undefined;
  const headerRow = area?.top ?? 1;
  const left = area?.left ?? 1;
  let last = headerRow;
  let right = left;
  const grid = new Map<number, Map<number, T>>();
  for (const entry of entries) {
    const { row, col } = locate(entry);
    if (area && (row < area.top || row > area.bottom || col < area.left || col > area.right)) continue;
    if (!display(entry).trim()) continue;
    if (col > 26 || row > 501) throw Error('制图范围超出 A1:Z501，请指定较小的范围。');
    let cells = grid.get(row);
    if (!cells) {
      cells = new Map();
      grid.set(row, cells);
    }
    cells.set(col, entry);
    last = Math.max(last, row);
    right = Math.max(right, col);
  }
  const header = grid.get(headerRow);
  if (!header || last < headerRow + 2 || (area && (area.bottom !== last || area.right !== right)))
    throw Error('制图范围超出原表或没有表头和两行完整数据。');
  const lookup = (name: string) => {
    const matches = [...header].filter(([, entry]) => normalized(display(entry)) === normalized(name));
    if (matches.length !== 1)
      throw Error('制图字段「' + name + '」没有唯一匹配的表头，请核对名称、单位及所选范围。');
    return matches[0][0];
  };
  const category = selection.category ? lookup(selection.category) : left;
  const metrics =
    selection.metrics?.map(lookup) ??
    Array.from({ length: right - left + 1 }, (_, i) => left + i).filter((col) => col !== category);
  const columns = [category, ...metrics];
  if (!metrics.length || new Set(columns).size !== columns.length)
    throw Error('制图字段不能重复，分类列和指标列必须不同。');
  const rows: T[][] = [];
  for (let row = headerRow; row <= last; row++) {
    rows.push(
      columns.map((col) => {
        const cell = grid.get(row)?.get(col);
        if (cell === undefined) throw Error('制图范围缺少单元格 ' + columnName(col) + row + '，请核对原表。');
        return cell;
      })
    );
  }
  return { rows, location: { headerRow, columns } };
}
