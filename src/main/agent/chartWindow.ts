import type { ChartWindow } from '../../shared/presentation';

const windowPattern =
  /^(最前|前|最后|后|最近|近)\s*(\d{1,3}|[一二两三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九])\s*(个月|月|行|项|条)(?:的?数据)?$/u;

function numberOf(text: string) {
  if (/^\d+$/u.test(text)) return Number(text);
  const digit = (s: string) => '零一二三四五六七八九'.indexOf(s.replace('两', '二'));
  const [tens, ones] = text.split('十');
  return ones === undefined ? digit(tens) : 10 * (tens ? digit(tens) : 1) + (ones ? digit(ones) : 0);
}

export function chartWindow(text: string): ChartWindow | undefined {
  const match = windowPattern.exec(text);
  if (!match) return;
  return {
    direction: match[1].endsWith('前') ? 'first' : 'last',
    count: numberOf(match[2]),
    unit: match[3].endsWith('月') ? 'months' : 'rows'
  };
}

export function extractChartWindow(input: string) {
  let window: ChartWindow | undefined;
  const command = input.replace(
    /(?:只|仅)(?:看|展示|显示|保留|用|取|选取)\s*([^,;。！!，；\n]{1,24})(?=[,;。！!，；\n]|$)/gu,
    (full, term: string) => {
      const parsed = chartWindow(term.trim());
      if (!parsed || window) return full;
      window = parsed;
      return ' ';
    }
  );
  return { command, window };
}

function month(label: string) {
  const match = /^(?:(\d{4})(?:年|[-/]))?(0?[1-9]|1[012]|十[一二]?|[一二三四五六七八九])月?$/u.exec(
    label.trim()
  );
  if (!match || (!match[1] && !label.endsWith('月'))) return;
  return Number(match[1] ?? 0) * 12 + numberOf(match[2]);
}

/** Months must be unique, consecutive and ordered. Do not silently treat row order as calendar order. */
export function rowBounds(rows: readonly string[][], window?: ChartWindow) {
  if (!window) return { start: 0, end: rows.length };
  const { count, direction, unit } = window;
  if (!Number.isInteger(count) || count < 2 || count > rows.length)
    throw Error('所选区间需至少有两条数据，且不能超出原表的制图范围。');
  if (unit === 'months') {
    const months = rows.map((row) => month(row[0]));
    const first = months[0];
    if (first === undefined || months.some((value, index) => value !== first + index))
      throw Error('原表的月份须按时间连续升序排列。若只按位置取数，请指定前几行或最后几行。');
  }
  const start = direction === 'first' ? 0 : rows.length - count;
  return { start, end: start + count };
}
