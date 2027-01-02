import { createHash } from 'node:crypto';
import path from 'node:path';
import type { ChartSource, SlideSeries } from '../../shared/presentation';
import { tableSource as answerTable } from './chatTableExport';
import { figureReport, figureSheet } from './inlineFigures';
import { calculatedMetrics, formulaText, multiReport, type ChartMetric } from './metricReview';
import { chartValue } from '../../shared/slideSeries';
import { markdownTables } from '../export/markdownTables';
import { classifyWorkbookCell, type WorkbookSheet } from '../export/spreadsheetWorkbook';
import { readChartSheets } from '../office/officeFile';
import {
  columnName,
  selectChartCells,
  type ChartLocation,
  type ChartSelection
} from '../office/chartSelection';
import type { CalculatedCell } from '../office/numericFormula';
import { correctChart, ChartCorrectionIssue } from './chartCorrections';
import { rowBounds } from './chartWindow';
import type { SourceRequest } from './presentationSources';

export interface ChartSheet extends WorkbookSheet {
  recalculate?: (values: ReadonlyMap<string, number>) => Map<string, CalculatedCell>;
  corrected?: Set<string>;
  location?: ChartLocation;
  calculated?: Map<string, CalculatedCell>;
}

export interface TableSource {
  name: string;
  tables: ChartSheet[];
}

export type ChartKind = SlideSeries['kind'] | 'auto';

function delimited(body: string, separator: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let value = '';
  let quoted = false;
  let closed = false;
  const invalid = () => Error('第 ' + (rows.length + 1) + ' 行的引号不完整或列数过多，请检查分隔符。');
  for (let i = 0; i <= body.length; i++) {
    const c = body[i] ?? '\n';
    if (quoted) {
      if (c !== '"') value += c;
      else if (body[i + 1] === '"') {
        value += '"';
        i++;
      } else {
        closed = true;
        quoted = false;
      }
    } else if (c === separator || c === '\n' || c === '\r') {
      if (row.length >= 26 || rows.length > 501) throw invalid();
      row.push(value.trim());
      value = '';
      closed = false;
      if (c !== separator) {
        if (row.length > 1 || row[0] || i < body.length) rows.push(row);
        row = [];
        if (c === '\r' && body[i + 1] === '\n') i++;
      }
    } else if (closed) throw invalid();
    else if (c === '"') {
      if (value) throw invalid();
      quoted = true;
    } else value += c;
  }
  if (quoted) throw invalid();
  return rows;
}

/** Use the same checked importer for Excel clipboard rows and local TSV files. */
export function chartInputs(request: SourceRequest, files: TableSource[]): TableSource[] {
  const { figures, chat, revision } = request;
  if (figures) return [{ name: '用户提供的数据', tables: [figureSheet(figures)] }];
  if (!chat) return files;
  const name = revision ? '原始对话表格' : typeof chat === 'string' ? '本条消息' : '上一条回复';
  const tables =
    typeof chat === 'string' && !chat.startsWith('|') && chat.includes('\t')
      ? [{ name: '', rows: delimited(chat, '\t') }]
      : markdownTables(typeof chat === 'string' ? chat : answerTable(chat));
  return [{ name, tables }];
}

export async function tableSource(
  name: string,
  bytes: Buffer,
  sheet?: string,
  selection?: ChartSelection
): Promise<TableSource> {
  if (/\.xlsx$/i.test(name)) return { name, tables: await readChartSheets(bytes, sheet, selection) };
  const body = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (body.length > 120000) throw Error('表格过大，请缩小制图范围。');
  const tables = /\.(?:md|markdown)$/i.test(name)
    ? markdownTables(body)
    : [{ name: '', rows: delimited(body, /\.tsv$/i.test(name) ? '\t' : ',') }];
  if (!tables.length) throw Error('附件中没有可用于制图的表格。');
  return { name, tables };
}

function selectedTable(table: ChartSheet, selection?: ChartSelection): ChartSheet {
  if (!selection || table.location) return table;
  const cells = table.rows.flatMap((values, index) =>
    values.map((text, col) => ({ text, row: index + 1, col: col + 1 }))
  );
  const { location, rows } = selectChartCells(
    selection,
    cells,
    (entry) => entry,
    (entry) => entry.text
  );
  return { name: table.name, rows: rows.map((row) => row.map((cell) => cell.text)), location };
}

function seriesFor(
  source: string,
  table: ChartSheet,
  requested: ChartKind,
  window?: SourceRequest['window']
) {
  const [header, ...rows] = table.rows;
  if (
    !header ||
    header.length < 2 ||
    header.length > 26 ||
    rows.length < 2 ||
    rows.length > 500 ||
    new Set(header).size !== header.length ||
    table.rows.some(
      (row) =>
        row.length !== header.length || row.some((text) => !text.trim() || /[\p{Cc}\p{Cs}]/u.test(text))
    )
  )
    throw Error('请提供完整表头、首列分类和至少两行数据，不得有缺项或重复列名。');
  const { start, end } = rowBounds(rows, window);
  const data = rows.slice(start, end);
  const labels = data.map((row) => row[0]);
  if (
    new Set(labels).size !== data.length ||
    labels.some(
      (label) => label.length > 20 || /^(?:合计|总计|小计|total|subtotal|grand total)$/i.test(label)
    )
  )
    throw Error('首列需要唯一的短标签，请先分组并移除汇总行，避免重复计算。');
  const time = /年|月|日|时间|周|季度|日期|date|time|year|month|week|quarter/iu.test(header[0]);
  const kind = requested === 'auto' ? (time ? 'line' : 'column') : requested;
  const firstRow = (table.location?.headerRow ?? 1) + 1 + start;
  const category = columnName(table.location?.columns[0] ?? 1);
  return header.slice(1).map((name, index) => {
    const column = columnName(table.location?.columns[index + 1] ?? index + 2);
    if (name.length > 40) throw Error('请缩短「' + column + '」列标题。');
    const cells = data.map((row, i) => {
      const computed = table.calculated?.get(column + (i + firstRow));
      const cell = computed
        ? { type: 'number' as const, ...computed }
        : classifyWorkbookCell(row[index + 1], name);
      if (cell.type !== 'number' || !Number.isFinite(cell.value) || Math.abs(cell.value) > 1e12)
        throw Error(
          '「' + source + '」' + column + (i + firstRow) + ' 不是可核对的数值，请将单位移到表头并检查原表。'
        );
      return cell;
    });
    const units = new Set(cells.map((cell) => cell.format.match(/[¥￥$%]/)?.[0] ?? ''));
    if (units.size !== 1) throw Error('「' + name + '」混用了百分比、货币或普通数字，无法确认单位。');
    const places = Math.max(...cells.map((cell) => cell.format.split('.')[1]?.match(/0+/)?.[0].length ?? 0));
    const unit = [...units][0];
    const format =
      (unit && unit !== '%' ? '"' + unit + '"' : '') +
      '0' +
      (places ? '.' + '0'.repeat(places) : '') +
      (unit === '%' ? '%' : '');
    const values = cells.map((cell) => cell.value);
    if (places > 6 || values.some((v) => chartValue(v, format).length > 15))
      throw Error('「' + name + '」数值过长，请调整计量单位或小数位。');
    if (kind === 'pie' && (values.some((v) => v < 0) || !values.some((v) => v > 0) || values.length > 8))
      throw Error('饼图需要最多 8 个非负数，且总和大于零。可改用柱状图。');
    const series: SlideSeries = { kind, name, format, labels, values };
    const recalculated = data.map((_, i) => table.calculated?.has(column + (i + firstRow)) ?? false);
    return { source, column, category, firstRow, series, time, recalculated };
  });
}

function extremes(chart: SlideSeries) {
  const { values, labels, format } = chart;
  const high = Math.max(...values);
  const low = Math.min(...values);
  const key = (n: number) =>
    labels[values.indexOf(n)] + (values.filter((v) => v === n).length > 1 ? ' 等' : '');
  return ['最高 · ' + key(high), chartValue(high, format), '最低 · ' + key(low), chartValue(low, format)];
}

/** Bind the entire projection, even when the visible window only shows the last few months. */
function bindTable(
  table: ChartSheet,
  units: string[],
  refresh?: NonNullable<SourceRequest['revision']>['refresh']
) {
  const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const [header, ...data] = table.rows;
  const keys = data.map((row) => row[0]);
  const schema = hash([table.name, table.location?.headerRow, table.location?.columns, header, units]);
  if (refresh) {
    const saved = refresh.binding;
    if (
      saved.schema !== schema ||
      saved.rows > keys.length ||
      saved.keys !== hash(keys.slice(0, saved.rows)) ||
      new Set(keys).size !== keys.length
    ) {
      throw new ChartCorrectionIssue(
        refresh.sourceId,
        '原表的工作表、字段、单位或原有分类顺序发生变化。',
        '请重新添加表格并确认制图范围。'
      );
    }
  }
  return { schema, keys: hash(keys), rows: keys.length } satisfies ChartSource['tableBinding'];
}

export function chartOutline(inputs: TableSource[], request: SourceRequest, count?: number) {
  try {
    return buildChartOutline(inputs, request, count);
  } catch (error) {
    if (error instanceof ChartCorrectionIssue) throw error;
    if (request.revision?.refresh && error instanceof Error)
      throw new ChartCorrectionIssue(
        request.revision.refresh.sourceId,
        error.message,
        '请核对原表后重新刷新。'
      );
    // A valid replacement can still invalidate a dependent formula or chart (e.g. division by zero).
    if (request.revision?.resizeFrom && error instanceof Error)
      throw new ChartCorrectionIssue(
        request.revision.resizeFrom,
        error.message,
        '请调整页数或图表范围后重试。'
      );
    if (!request.corrections?.current || !(error instanceof Error)) throw error;
    throw new ChartCorrectionIssue(request.corrections.sourceId, error.message);
  }
}

function buildChartOutline(inputs: TableSource[], request: SourceRequest, count?: number) {
  const refresh = request.revision?.refresh;
  const single = inputs.length === 1 && inputs[0].tables.length === 1;
  if ((refresh || request.selection || request.window || request.corrections) && !single)
    throw Error('选择制图范围或字段时，请明确使用一张表格。');
  const patch = request.corrections
    ? correctChart(
        selectedTable(inputs[0].tables[0], request.selection),
        request.corrections,
        request.review,
        request.window
      )
    : undefined;
  const original = inputs.flatMap((input) =>
    input.tables.flatMap((table) =>
      seriesFor(
        input.name + (table.name ? ' · ' + table.name : ''),
        patch?.table ?? selectedTable(table, request.selection),
        request.chart ?? 'auto',
        request.window
      )
    )
  );
  if (!original.length) throw Error('未找到完整的图表数据，请核对表头和数值。');
  const tableBinding =
    single && request.files.length === 1 && /\.(?:xlsx|csv|tsv)$/iu.test(inputs[0].name)
      ? bindTable(
          selectedTable(inputs[0].tables[0], request.selection),
          original.map(({ series }) => series.format.match(/[¥￥$%]/u)?.[0] ?? ''),
          refresh
        )
      : undefined;
  if (refresh && !tableBinding) throw Error('未能核对原表的制图范围。');
  if (request.review && (inputs.length !== 1 || inputs[0].tables.length !== 1))
    throw Error('请先指定一张表进行汇总，避免把不同来源的行错误对齐。');
  const metrics: ChartMetric[] = request.review ? calculatedMetrics(original, request.review) : original;
  const title =
    request.title ||
    (request.chat &&
      metrics
        .map((m) => m.series.name)
        .join(' · ')
        .slice(0, 46)) ||
    inputs
      .map((s) => path.parse(s.name).name)
      .join(' · ')
      .slice(0, 46);
  const slides: Array<{
    title: string;
    bullets: string[];
    notes: string;
    source: string;
    chart?: SlideSeries;
  }> = [];
  const allocations = metrics.map(({ series }) => {
    const longest = Math.max(...series.values.map((v) => chartValue(v, series.format).length));
    const capacity = series.kind === 'pie' ? 8 : Math.min(12, Math.floor(66 / (longest + 1)));
    return Math.ceil(series.labels.length / capacity);
  });
  let chartPages = allocations.reduce((n, parts) => n + parts, 0);
  if (chartPages > 31) throw Error('表格超过 31 页图表容量，请缩小制图范围。');
  const report = request.review
    ? metrics.length > 1
      ? multiReport(metrics, request.review, chartPages, count)
      : figureReport(request.review, metrics[0].series, chartPages, metrics[0].source, count)
    : undefined;
  if (report) slides.push(...report.before);
  else if (metrics.length <= 5 && (count === undefined ? metrics.length > 1 : count > chartPages + 1)) {
    const bullets = metrics.flatMap(({ series, time }) => {
      const header = series.name + ' · ' + series.values.length + ' 个数据点';
      if (time) {
        const { labels, values, format } = series;
        const last = values.length - 1;
        if (metrics.length === 1)
          return [
            header,
            '期初 · ' + labels[0] + ' 为 ' + chartValue(values[0], format),
            '期末 · ' + labels[last] + ' 为 ' + chartValue(values[last], format)
          ];
        const trend = values[0] === values[last] ? '同为' : values[0] < values[last] ? '增至' : '降至';
        return (
          series.name +
          '　' +
          labels[0] +
          '为 ' +
          chartValue(values[0], format) +
          '，' +
          labels[last] +
          trend +
          ' ' +
          chartValue(values[last], format)
        );
      }
      const [a, b, c, d] = extremes(series);
      if (metrics.length === 1) return [header, a + ' 为 ' + b, c + ' 为 ' + d];
      return series.name + '　' + a + ' ' + b + '　' + c + ' ' + d;
    });
    if (bullets.every((line) => Array.from(line).length <= 37))
      slides.push({
        title: metrics.every((m) => m.time) ? '期初与期末对比' : '指标概览',
        bullets,
        source: '来源：指标明细和单元格位置见图表页备注',
        notes: metrics.map((m) => m.series.name + ' · ' + m.source).join('\n')
      });
  }
  // Split the densest series first, retaining at least two comparable categories on every page.
  while (count !== undefined && chartPages + slides.length + (report?.after.length ?? 0) + 1 < count) {
    const weights = metrics.map(({ series }, i) =>
      series.kind === 'pie' || series.values.length < 2 * (allocations[i] + 1)
        ? 0
        : series.values.length / allocations[i]
    );
    const max = Math.max(...weights);
    if (!max) break;
    allocations[weights.indexOf(max)]++;
    chartPages++;
  }
  for (const [
    index,
    { source, column, category, firstRow, series, recalculated, derived }
  ] of metrics.entries()) {
    const n = series.labels.length;
    const parts = allocations[index];
    for (let p = 0; p < parts; p++) {
      const start = Math.floor((n * p) / parts);
      const end = Math.floor((n * (p + 1)) / parts);
      const chart = {
        ...series,
        labels: series.labels.slice(start, end),
        values: series.values.slice(start, end)
      };
      const cells = (col: string) => col + (start + firstRow) + ':' + col + (end + firstRow - 1);
      const columns = derived?.columns ?? [column];
      const ref = source + ' · ' + [category, ...columns].map(cells).join(' / ');
      const notes = chart.labels.map(
        (label, i) =>
          category +
          (i + start + firstRow) +
          ' ' +
          label +
          ' · ' +
          columns.map((col) => col + (i + start + firstRow)).join('、') +
          ' ' +
          chartValue(chart.values[i], chart.format) +
          (recalculated[start + i] ? '（本机重算）' : '') +
          (columns.some((col) => patch?.table.corrected.has(col + (i + start + firstRow)))
            ? '（按对话更正）'
            : '')
      );
      slides.push({
        title: chart.name + (parts > 1 ? '（' + (p + 1) + '/' + parts + '）' : ''),
        bullets: extremes(chart),
        chart,
        source: '来源：' + (ref.length <= 56 ? ref : '详见备注'),
        notes: [
          ...(request.figures
            ? ['请对照图中的' + chart.name + '，确认各项数据的统计期间和范围是否一致。']
            : []),
          ref,
          derived ? formulaText(derived.formula) : chart.name,
          ...notes
        ].join('\n')
      });
    }
  }
  if (report) slides.push(...report.after);
  const points = metrics.reduce((total, m) => total + m.series.values.length, 0);
  if (!slides.length || slides.length > 31 || (count !== undefined && count !== slides.length + 1))
    throw Error('完整呈现原表需要 ' + (slides.length + 1) + ' 页（含封面），请调整页数或数据范围。');
  verifyChartLocks({ title, slides }, request.locks);
  const recalculated = metrics.reduce((n, m) => n + m.recalculated.filter(Boolean).length, 0);
  let selectionSummary = (patch?.summary ?? '') + (report?.total ? report.total + '。' : '');
  if (request.selection || request.window) {
    const { category, firstRow, series } = metrics[0];
    const span = (column: string) => column + firstRow + ':' + column + (firstRow + series.labels.length - 1);
    selectionSummary +=
      '已选 ' +
      span(category) +
      ' 作为分类，指标取自 ' +
      original.map((m) => span(m.column)).join('、') +
      '。';
  }
  return {
    title,
    slides,
    points,
    recalculated,
    selectionSummary,
    subtitle: report?.subtitle,
    tableBinding,
    correctedCells: patch?.addresses
  };
}

export function verifyChartLocks(
  { title, slides }: Pick<ReturnType<typeof chartOutline>, 'title' | 'slides'>,
  locks: readonly string[]
) {
  const visible = [
    title,
    ...slides.flatMap((s) => [
      s.title,
      ...s.bullets,
      ...(s.chart?.labels ?? []),
      ...(s.chart?.values.map((v) => chartValue(v, s.chart!.format)) ?? [])
    ])
  ];
  if (locks.some((lock) => !visible.some((line) => line.includes(lock))))
    throw Error('原表中未找到指定保留的内容，请核对附件。');
}
