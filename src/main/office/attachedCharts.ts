import type { Document, Element } from '@xmldom/xmldom';
import type { SlideSeries } from '../../shared/presentation';

type Cell = { value: string | number; format: string };
type Workbook = (sheet: string, address: string) => Cell;

function all(parent: Document | Element, name: string) {
  return Array.from(parent.getElementsByTagNameNS('*', name));
}

function one(parent: Document | Element, name: string) {
  const items = all(parent, name);
  if (items.length !== 1) throw Error('图表数据引用不唯一。');
  return items[0];
}

function column(letters: string) {
  return [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
}

function address(x: number, y: number) {
  let name = '';
  for (let i = x; i > 0; i = Math.floor((i - 1) / 26)) name = String.fromCharCode(65 + ((i - 1) % 26)) + name;
  return name + y;
}

// Resolve one contiguous row or column in the embedded workbook only.
// Reject external book names, unions, formulas and indirect references.
function range(formula: string) {
  const match =
    /^(?:'((?:[^'\[\]!\r\n]|'')+)'|([^'!\[\]\s]+))!\$?([A-Z]{1,3})\$?([1-9]\d{0,6})(?::\$?([A-Z]{1,3})\$?([1-9]\d{0,6}))?$/u.exec(
      formula
    );
  if (!match) throw Error('图表需要直接引用内嵌工作表。');
  const sheet = match[1]?.replaceAll("''", "'") ?? match[2];
  const x = column(match[3]),
    y = Number(match[4]);
  const dx = column(match[5] ?? match[3]) - x,
    dy = Number(match[6] ?? match[4]) - y;
  if (dx < 0 || dy < 0 || dx * dy !== 0 || dx + dy >= 500) throw Error('请使用单行或单列的连续数据。');
  return {
    sheet,
    keys: Array.from({ length: dx + dy + 1 }, (_, i) => address(x + (dx ? i : 0), y + (dy ? i : 0)))
  };
}

/** Pair indexed cache entries with workbook addresses. XML order is not point order. */
function verifiedPoints(part: Element, read: Workbook) {
  const { sheet, keys } = range(one(part, 'f').textContent ?? '');
  const points = all(part, 'pt');
  if (Number(one(part, 'ptCount').getAttribute('val')) !== keys.length || points.length !== keys.length)
    throw Error('图表数据点缺失。');
  const entries = new Map(points.map((p) => [p.getAttribute('idx'), one(p, 'v').textContent ?? '']));
  return keys.map((key, i) => {
    const cell = read(sheet, key);
    const cached = entries.get(String(i));
    if (
      !cached ||
      (typeof cell.value === 'number'
        ? !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu.test(cached) || Number(cached) !== cell.value
        : cached !== cell.value)
    )
      throw Error('图表缓存与内嵌表格不一致。');
    return cell;
  });
}

function seriesFormat(series: Element, doc: Document, cells: Cell[], values: number[]) {
  const axis = all(doc, 'valAx');
  const codes = [
    ...cells.map((cell) => cell.format),
    ...all(one(series, 'val'), 'formatCode').map((node) => node.textContent ?? ''),
    ...[...all(series, 'dLbls'), ...(axis.length === 1 ? axis : [])].flatMap((parent) =>
      all(parent, 'numFmt')
        .filter((n) => n.getAttribute('sourceLinked') !== '1')
        .map((n) => n.getAttribute('formatCode') ?? '')
    )
  ];
  let percent = false;
  let currency = '';
  let places = 0;
  for (const raw of new Set(codes)) {
    if (!raw || /^general$/iu.test(raw)) continue;
    const code = raw.replace(/^"([¥￥$])"/u, '$1');
    if (!/^[¥￥$]?(?:#,##)?0(?:\.[0#]{1,6})?%?$/u.test(code)) throw Error('图表数值格式无法核对。');
    if (code.endsWith('%')) percent = true;
    const marker = /^[¥￥$]/u.exec(code)?.[0];
    if (marker && currency && marker !== currency) throw Error('图表中的币种不一致。');
    if (marker) currency = marker;
    places = Math.max(places, /\.(0+)/u.exec(code)?.[1].length ?? 0);
  }
  if (percent && currency) throw Error('图表单位冲突。');
  // A general axis may display fewer digits than the underlying numbers.
  for (const value of values) {
    const displayed = percent ? value * 100 : value;
    while (
      places < 6 &&
      Math.abs(Number(displayed.toFixed(places)) - displayed) >
        Number.EPSILON * Math.max(1, Math.abs(displayed)) * 4
    )
      places++;
    if (displayed !== 0 && Number(displayed.toFixed(places)) === 0) throw Error('数值过小，无法可靠显示。');
  }
  return (
    (currency ? '"' + currency + '"' : '') +
    '0' +
    (places ? '.' + '0'.repeat(places) : '') +
    (percent ? '%' : '')
  );
}

export function verifiedChart(doc: Document, read: Workbook): SlideSeries[] {
  const plot = one(doc, 'plotArea');
  const series = all(plot, 'ser');
  if (!series.length || series.length > 16) throw Error('图表系列数量超限。');
  return series.map((entry) => {
    const shape = (entry.parentNode as Element).localName;
    const kind =
      shape === 'barChart'
        ? 'column'
        : shape === 'lineChart'
          ? 'line'
          : shape === 'pieChart'
            ? 'pie'
            : undefined;
    if (!kind) throw Error('仅支持柱形、条形、折线或饼图。');
    const title = verifiedPoints(one(entry, 'tx'), read);
    if (title.length !== 1) throw Error('无法确认系列名。');
    const name = String(title[0].value).trim();
    const labels = verifiedPoints(one(entry, 'cat'), read).map((cell) => String(cell.value).trim());
    if (
      !name ||
      name.length > 80 ||
      labels.some((text) => !text || text.length > 80) ||
      [name, ...labels].some((s) => /[\p{Cc}\p{Cs}]/u.test(s)) ||
      new Set(labels).size !== labels.length
    )
      throw Error('请使用明确的系列名和唯一的分类名。');
    const cells = verifiedPoints(one(entry, 'val'), read);
    if (cells.length !== labels.length) throw Error('图表分类与数值未对齐。');
    const values = cells.map(({ value }) => {
      if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1e12)
        throw Error('图表存在不受支持的数值。');
      return value;
    });
    return { kind, name, labels, values, format: seriesFormat(entry, doc, cells, values) };
  });
}
