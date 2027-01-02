import path from 'node:path';
import type {
  ChartEvidence,
  SlideContent,
  SlideDeck,
  SlideTable,
  SlideTableMatch
} from '../../shared/presentation';
import type { ChatMessage } from '../../shared/types';
import {
  compactSlideRanges,
  slideCellAddress,
  slideCellOwner,
  slideCellRange,
  slideCellText
} from '../../shared/slideTables';
import { chartField, chartHint } from './chartCorrections';
import { parseCount } from './presentationBrief';
import { CalculationIssue } from './inlineFigures';

import {
  analyzeTable,
  parseAnalysis,
  clean,
  columnKey,
  rowKey,
  safe,
  type Analysis
} from './slideTableAnalysis';

interface Label {
  text: string;
  keys: string[];
}
function label(text: string, row: boolean): Label {
  const { full, base } = chartField(text);
  return { text, keys: row ? [rowKey(text)] : [...new Set([columnKey(full), columnKey(base)])] };
}

/** Only routing hints go into history. An answer must come from a fresh, version-checked read. */
export function tableFieldHints(tables: string[][][]) {
  const keys = new Set<string>();
  for (const [header, ...rows] of tables) {
    for (const name of header) for (const key of label(name, false).keys) keys.add(key);
    for (const row of rows) if (row[0]) keys.add(rowKey(row[0]));
  }
  if (keys.size) return [...keys];
}

// A label can descend through a spanning parent, never through an ordinary data cell.
function labels(slide: SlideContent, table: SlideTable, byRow: boolean, index: number) {
  const items: Label[] = [];
  let text = '';
  for (let depth = 0; ; ) {
    const member = byRow ? table.rows[index][depth] : table.rows[depth]?.[index];
    if (!member) break;
    const cell = slideCellOwner(table, member);
    if (!cell.editable) break;
    const value = slideCellText(cell, slide.paragraphs).trim();
    if (!value || text.length + value.length > 180) break;
    text += value;
    items.push(label(text, byRow));
    if (!cell.merge || (byRow ? cell.merge.rows : cell.merge.columns) === 1) break;
    depth += byRow ? cell.merge.columns : cell.merge.rows;
  }
  return items;
}

function indexTables(deck: SlideDeck) {
  return deck.slides.flatMap((slide, p) =>
    (slide.editing?.tables ?? []).flatMap((table, t) => {
      if (!table.available) return [];
      const columns = table.rows[0].map((_, i) => labels(slide, table, false, i));
      const rows = table.rows.map((_, i) => (i ? labels(slide, table, true, i) : []));
      return [{ slide, table, columns, rows, page: p + 1, number: t + 1 }];
    })
  );
}

export type Grid = ReturnType<typeof indexTables>[number];

function indexHints(grids: Grid[]) {
  return [...new Set(grids.flatMap((g) => [...g.columns, ...g.rows].flat(1).flatMap((l) => l.keys)))];
}

export function deckTableHints(deck: SlideDeck) {
  const hints = indexHints(indexTables(deck));
  return hints.length ? hints : undefined;
}

interface Lookup {
  analysis?: Analysis;
  page?: number;
  number?: number;
  body: string;
  address?: string;
}

function scope(text: string) {
  const match =
    /^(?:第(\d{1,2}|[一二三四五六七八九两十]{1,3})页(?:里|中|上)?的?,?)?(?:(?:第(\d{1,2}|[一二三四五六七八九两十]{1,3})张)?表格?(?:里|中|上)?的?,?)?/u.exec(
      text
    );
  return {
    page: match?.[1] ? parseCount(match[1]) : undefined,
    number: match?.[2] ? parseCount(match[2]) : undefined,
    body: text.slice(match?.[0].length),
    explicit: !!match?.[0].includes('表')
  };
}

interface Intersection {
  row: string;
  column: string;
}

// Keep all exact interpretations. A repeated label or a header with two
// different units needs an explicit page, full label or coordinate.
function intersections(body: string, keys: Set<string>, focus?: ChartEvidence) {
  const choices: Intersection[] = [];
  const responsible = /^(?:谁负责(.+)|(.+?)(?:由|是)?谁负责)$/u.exec(body);
  const due = /^(.+?)(?:什么时候|几号|哪天)截止$/u.exec(body);
  const subject = responsible?.[1] ?? responsible?.[2] ?? due?.[1];
  if (subject && keys.has(rowKey(subject))) {
    const fields = responsible ? ['负责人', '责任人', '牵头人'] : ['截止日期', '截止时间', '最后期限'];
    for (const field of fields)
      if (keys.has(columnKey(field))) choices.push({ row: rowKey(subject), column: columnKey(field) });
  }
  if (focus?.table?.matches.length) {
    if (focus.metric && keys.has(rowKey(body))) choices.push({ row: rowKey(body), column: focus.metric });
    if (focus.category && keys.has(columnKey(body)))
      choices.push({ row: focus.category, column: columnKey(body) });
  }
  for (let i = 1; i < body.length; i++) {
    const column = columnKey(body.slice(i));
    if (!keys.has(column)) continue;
    const raw = body.slice(0, i);
    for (const name of new Set([raw, raw.replace(/的$/u, '')])) {
      const row = rowKey(name);
      if (keys.has(row)) choices.push({ row, column });
    }
  }
  return choices;
}

/** Prefer a literal intersection (a label can contain 和). A shared row or
 * column can be inferred only when every fragment maps to a known label. */
function targets(body: string, keys: Set<string>, focus?: ChartEvidence): Intersection[][] {
  const exact = intersections(body, keys, focus);
  if (exact.length) return [exact];
  const parts = body.split(/[、和与及]/u);
  if (parts.length < 2 || parts.length > 8 || parts.some((p) => !p)) return [];
  const matches = parts.map((part) => intersections(part, keys));
  const complete = matches.flat();
  if (!complete.length) return [];
  const first = complete[0];
  const sameRow = complete.every((c) => c.row === first.row);
  const sameColumn = complete.every((c) => c.column === first.column);
  for (const [i, part] of parts.entries()) {
    if (matches[i].length) continue;
    const row = rowKey(part);
    const column = columnKey(part);
    if (sameRow && keys.has(column)) matches[i].push({ row: first.row, column });
    if (sameColumn && keys.has(row)) matches[i].push({ row, column: first.column });
    if (!matches[i].length) return [];
  }
  return matches;
}

export function tableLookup(
  prompt: string,
  hints?: string[],
  focus?: ChartEvidence,
  previous?: ChatMessage
): Lookup | undefined {
  if (
    !prompt ||
    prompt.length > 180 ||
    /[\r\n/\\]|修改|改为|改成|填入|发送|发给|提交|上传(?!的)|删除|导出|另存|创建|帮我写|请写|假如|如果|预测/u.test(
      prompt
    )
  )
    return;
  const text = clean(prompt).replace(/^(?:请问|请告诉我|告诉我|帮我看看|帮我查一下),?/u, '');
  const from = text
    .replace(
      /^(?:这份|这个|刚才的|刚生成的|上传的)?(?:附件)?(?:PPTX?|幻灯片|演示文稿)(?:里|中|上)?的?,?/iu,
      ''
    )
    .replace(/^(?:这个|这份|上传的)?附件(?:里|中)?的?,?/u, '');
  const where = scope(from.replace(/[?。!]+$/u, ''));
  const pending = focus?.table?.pending;
  if (
    !where.body &&
    (where.page !== undefined || where.number !== undefined) &&
    pending &&
    previous?.role === 'user' &&
    previous.id === pending.requestId &&
    pending.binding === chartHint(previous.content)
  ) {
    const prior = tableLookup(previous.content, hints);
    if (prior) {
      return {
        ...prior,
        page: where.page ?? prior.page,
        number: where.number ?? prior.number
      };
    }
  }
  const question = where.body.replace(/^那(?:么)?/u, '');
  const analysis = parseAnalysis(question, hints, focus);
  if (analysis) {
    const inherited =
      analysis.metric && where.page === undefined && where.number === undefined
        ? focus?.table?.scope
        : undefined;
    return {
      page: where.page ?? inherited?.page,
      number: where.number ?? inherited?.number,
      body: question,
      analysis: { ...analysis, rows: inherited?.rows }
    };
  }
  const body = question.replace(
    /(?:分别)?(?:是|为|有)?(?:多少|谁|什么(?:时候)?|哪天|几号|哪位|哪一天|哪几项|哪些|呢)$/u,
    ''
  );
  if (!body || /[,;。?!:]/u.test(body) || (body === question && !text.endsWith('?'))) return;
  const address = /^(?:单元格)?([a-z]{1,2}[1-9]\d{0,2})$/iu.exec(body)?.[1].toUpperCase();
  if (!address && !where.explicit) {
    const direct = /谁负责|(?:什么时候|几号|哪天)截止/u.test(body);
    if (hints) {
      const keys = new Set(hints);
      if (
        !targets(body, keys, focus).length &&
        !body.split('的').some((s) => keys.has(rowKey(s)) || keys.has(columnKey(s)))
      )
        return;
    } else if (!direct && !body.includes('的') && !/多少|谁|什么时候|几号|哪天|哪位/u.test(question)) return;
  }
  return { page: where.page, number: where.number, body, address };
}

interface Hit {
  at: SlideTableMatch;
  text: string;
  row?: Label;
  column?: Label;
}

function collect(grid: Grid, q: Lookup, choices: Intersection[]) {
  const found = new Map<string, Hit>();
  const { table, slide, rows, columns, page, number } = grid;
  for (const [r, cells] of table.rows.entries()) {
    for (const [c, member] of cells.entries()) {
      const cell = slideCellOwner(table, member);
      const range = slideCellRange(cell, r + 1, c + 1);
      let row: Label | undefined;
      let column: Label | undefined;
      if (q.address) {
        if (slideCellAddress(r + 1, c + 1) !== q.address) continue;
        row = rows[r].at(-1);
        column = columns[c].at(-1);
      } else {
        const matched = choices.find((choice) => {
          const rowLabel = rows[r].find((l) => l.keys.includes(choice.row));
          const columnLabel = columns[c].find((l) => l.keys.includes(choice.column));
          if (!rowLabel || !columnLabel) return false;
          row = rowLabel;
          column = columnLabel;
          return true;
        });
        if (!matched) continue;
      }
      if (!cell.editable) throw Error('该单元格包含多段文字、动态内容或链接，请查看原表。');
      const value = slideCellText(cell, slide.paragraphs);
      if (value.length > 1000) throw Error('单元格文字过长，请查看原表。');
      const heading = row && column ? row.text + '的' + column.text : range;
      const text = safe(heading) + (value.trim() ? '是 **' + safe(value) + '**。' : '为空白。');
      found.set(range, { at: { page, table: number, range }, text, row, column });
    }
  }
  return [...found.values()];
}

export function tableAnswer(
  file: string,
  deck: SlideDeck,
  q: Lookup,
  evidence: ChartEvidence,
  user: ChatMessage,
  focus?: ChartEvidence
) {
  const tables = indexTables(deck);
  const fields = indexHints(tables);
  const active = tables.filter(
    (g) => (q.page === undefined || g.page === q.page) && (q.number === undefined || g.number === q.number)
  );
  if (!active.length) throw Error('当前范围没有可核对的原生表格，请核对页码、表格序号或合并区域。');
  evidence.table = { matches: [], scope: { page: q.page, number: q.number } };
  if (evidence.attachment) evidence.attachment.fields = fields;
  const clarify = (items: Pick<SlideTableMatch, 'page' | 'table'>[]) => {
    const pages = [...new Set(items.map((h) => h.page))];
    const numbers = [...new Set(items.map((h) => h.table))];
    if (pages.length > 1 || numbers.length > 1) {
      evidence.table = { matches: [], pending: { requestId: user.id, binding: chartHint(user.content) } };
      const hint = pages.length > 1 ? '第 ' + pages.join('、') + ' 页' : '第 ' + numbers.join('、') + ' 张表';
      return {
        content: hint + '都有匹配项，请回复' + (pages.length > 1 ? '页码' : '表格序号') + '。',
        evidence
      };
    }
    return { content: '同一张表中有多个匹配项，请提供完整行列名称或单元格地址。', evidence };
  };
  if (q.analysis) {
    let answer;
    try {
      answer = analyzeTable(active, q.analysis, q.page !== undefined);
    } catch (error) {
      if (!(error instanceof CalculationIssue)) throw error;
      evidence.table.blocked = true;
      return { content: error.message, evidence };
    }
    if (answer?.candidates) return clarify(answer.candidates);
    if (!answer?.result) return { content: '未找到对应的数值列，请核对表头或指定页码。', evidence };
    const { body, matches, metric, category } = answer.result;
    evidence.table.scope = { page: q.page, number: q.number, rows: answer.result.rows };
    evidence.metric = metric;
    evidence.category = category;
    return cite(file, evidence, matches, body);
  }
  const requests = q.address ? [[]] : targets(q.body, new Set(fields), focus);
  const groups = requests.map((choices) => active.flatMap((g) => collect(g, q, choices)));
  if (!groups.length || groups.some((g) => !g.length))
    return { content: '在当前表格中未找到对应的行和列。请核对表头、行名或指定单元格地址。', evidence };
  const results = groups.find((g) => g.length > 1);
  if (results) return clarify(results.map((h) => h.at));
  const hits = groups.map((g) => g[0]);
  const shared = (keys: (string | undefined)[]) => (new Set(keys).size === 1 ? keys[0] : undefined);
  evidence.metric = shared(hits.map((h) => h.column?.keys[0]));
  evidence.category = shared(hits.map((h) => h.row?.keys[0]));
  return cite(
    file,
    evidence,
    hits.map((h) => h.at),
    hits.map((h) => h.text).join('\n\n')
  );
}

function cite(file: string, evidence: ChartEvidence, matches: SlideTableMatch[], body: string) {
  evidence.pages = [...new Set(matches.map((m) => m.page))];
  evidence.table = { ...evidence.table, matches };
  const places = new Map<string, string[]>();
  for (const at of matches) {
    const origin = '第 ' + at.page + ' 页第 ' + at.table + ' 张表 ';
    const ranges = places.get(origin) ?? [];
    ranges.push(at.range);
    places.set(origin, ranges);
  }
  const refs = [...places].map(([name, ranges]) => name + compactSlideRanges(ranges).join('、'));
  return {
    content: body + '\n\n依据《' + safe(path.basename(file)) + '》' + refs.join('，') + '。',
    evidence
  };
}
