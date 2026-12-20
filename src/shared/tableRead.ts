export const MAX_TABLE_ROWS = 2400;
export const MAX_TABLE_PAGES = 20;

function inRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/** Keep the pet and the chat in sync, even before the first total is known. */
export function tableReadProgress(args: Record<string, unknown>): string | undefined {
  const { action, pageNumber, pageCount, lastRow, rowCount, checking } = args;
  const verb = checking === true ? '复核' : '读取';
  if ((action === 'snapshot' || action === 'scroll_rows') && inRange(lastRow, 0, MAX_TABLE_ROWS - 1)) {
    const step = verb + '滚动表格';
    return inRange(rowCount, lastRow + 1, MAX_TABLE_ROWS)
      ? step + '，已核对 ' + lastRow + '/' + rowCount + ' 行'
      : step;
  }
  if ((action === 'snapshot' || action === 'next_page') && inRange(pageNumber, 1, MAX_TABLE_PAGES)) {
    const total = inRange(pageCount, pageNumber, MAX_TABLE_PAGES) ? '/' + pageCount : '';
    return (action === 'next_page' ? '翻到' : verb) + '第 ' + pageNumber + total + ' 页';
  }
}
