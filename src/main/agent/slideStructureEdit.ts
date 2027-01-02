import type { SlideCell, SlideContent, SlideTable } from '../../shared/presentation';
import { slideCellOwner, slideCellRange, slideCellText } from '../../shared/slideTables';
import type { SlideChoices } from './slideChoices';
import { pageCount } from './presentationTurn';

type CellTarget = { row: number; column: number; range?: string } | { label: string; header: string };
export type StructureEdit =
  | { kind: 'table'; table?: number; target: CellTarget; expected?: string; to: string }
  | { kind: 'group'; name?: string; from: string; to: string };

function ordinal(text: string) {
  if (!/^(?:\d{1,3}|[一二三四五六七八九两]|[一二三四五六七八九两]?十[一二三四五六七八九]?)$/u.test(text))
    return 0;
  const value = pageCount(text + '页');
  return value && value > 0 ? value : 0;
}

function cellTarget(text: string, inherited?: string): CellTarget | undefined {
  const address = /^([a-zA-Z]{1,2})([1-9]\d{0,2})(?:\s*[:：]\s*([a-zA-Z]{1,2}[1-9]\d{0,2}))?$/u.exec(text);
  if (address) {
    const column = Array.from(address[1].toUpperCase()).reduce((n, c) => 26 * n + c.charCodeAt(0) - 64, 0);
    return {
      row: Number(address[2]),
      column,
      range: address[3] ? (address[1] + address[2] + ':' + address[3]).toUpperCase() : undefined
    };
  }
  const position =
    /^第?\s*(\d{1,3}|[一二三四五六七八九十两]{1,3})\s*行\s*第?\s*(\d{1,3}|[一二三四五六七八九十两]{1,3})\s*列$/u.exec(
      text
    );
  if (position) return { row: ordinal(position[1]), column: ordinal(position[2]) };
  const labels =
    /^[「“"]([^「」“”"]{1,80})[」”"]\s*(?:这?一?行)?[，,的\s]*[「“"]([^「」“”"]{1,80})[」”"](?:这?一?列)?$/u.exec(
      text
    ) ?? /^([\p{L}\d_-]{1,30}?)的([\p{L}\d_%()-]{1,30})$/u.exec(text);
  if (labels && labels[1].trim() && labels[2].trim()) return { label: labels[1], header: labels[2] };
  if (inherited) {
    const header =
      /^[「“"]([^「」“”"]{1,80})[」”"]$/u.exec(text)?.[1] ??
      (/^[\p{L}\d_%()-]{1,30}$/u.test(text) ? text : undefined);
    if (header && !/第.+(?:页|张表)|^(?:再|并|表格|标题|组合)/u.test(header))
      return { label: inherited, header };
  }
  return;
}

function valueOf(text: string) {
  const quoted = /^[「“"]([^「」“”"]{1,140})[」”"]$/u.exec(text);
  if (quoted) return quoted[1].trim() || undefined;
  // Preserve the visible spacing when a date or amount is pasted back into a table.
  if (
    text.length <= 32 &&
    /^(?:(?:\d{4}\s*年\s*)?\d{1,2}\s*月\s*\d{1,2}\s*[日号]|[+-]?\d+(?:\.\d+)?\s*(?:[万亿千]?元|[%％]))$/u.test(
      text
    )
  )
    return text;
  if (
    /^[\p{L}\d_.%％¥￥$+-]{1,32}$/u.test(text) &&
    !/然后|同时|并|以及|改成|改为|再把|再将|发给|提交|另存|保留|其余|其他|通知|分享|转发|不变|撤销/u.test(
      text
    )
  )
    return text;
  return;
}

/** Only route complete, unambiguous substitutions. Never discard a trailing request. */
export function structureEdit(tail: string, inherited?: string): StructureEdit | undefined {
  const input = tail.replace(/^(?:把|将)\s*/u, '');
  const group =
    /^(?:组合(?:图形|形状|对象)?|组)\s*(?:[「“"]([^「」“”"]{1,80})[」”"]\s*)?(?:内|里|中)?的?\s*(?:把|将)?\s*[「“"]([^「」“”"]{1,140})[」”"]\s*(?:改成|改为|换成|替换为|替换成)\s*(.+)$/u.exec(
      input
    );
  if (group) {
    const to = valueOf(group[3]);
    if (to && group[2].trim()) return { kind: 'group', name: group[1], from: group[2], to };
    return;
  }
  const table =
    /^(?:第\s*(\d{1,3}|[一二三四五六七八九十两]{1,3})\s*(?:张|个|份)?\s*)?表(?:格)?(?:中|里|内)?的?\s*[，,]?\s*(?:把|将)?\s*/u.exec(
      input
    );
  const request = input.slice(table?.[0].length ?? 0);
  // Skip quoted labels and values, which may themselves contain words like “由” or “改为”.
  const tokens = Array.from(
    request.matchAll(/「[^「」]*」|“[^“”]*”|"[^"]*"|改成|改为|设为|换成|替换为|替换成|填入|填写|从|由/gu)
  ).filter((token) => !/^[「“"]/u.test(token[0]));
  const action = tokens.pop();
  if (!action || /^(从|由)$/u.test(action[0])) return;
  const to = valueOf(request.slice(action.index + action[0].length).trim());
  const left = request.slice(0, action.index).trim();
  let target = cellTarget(left, inherited);
  let expected = action[0].startsWith('填') ? '' : undefined;
  for (const split of tokens) {
    if (!/^(从|由)$/u.test(split[0])) return;
    const candidate = cellTarget(left.slice(0, split.index).trim(), inherited);
    if (!candidate) continue;
    if (expected !== undefined) return;
    target = candidate;
    expected = valueOf(left.slice(split.index + 1).trim());
    if (!expected) return;
  }
  if (!target || !to) return;
  // With no table keyword, require a named intersection and an assertion about its old value.
  if (!table && (!('label' in target) || expected === undefined)) return;
  return { kind: 'table', table: table?.[1] ? ordinal(table[1]) : undefined, target, expected, to };
}

function corroboratesMeasure(context: string[], leaf: string, suffix: string) {
  if (!context.length || !/^[\p{L}]{1,12}$/u.test(suffix)) return false;
  const measures = new Set<string>();
  for (const line of context) {
    for (const part of line.split(/[，。、,;；：:！!?？\s]/u)) {
      for (const tail of part.split(leaf).slice(1)) {
        if (tail) measures.add(tail);
      }
    }
  }
  return measures.size === 1 && measures.has(suffix);
}

/** Match successive row/column labels through their merged parents.
 * For example a two-column quarter header can be followed by "实际".
 * A plain cell ends the label path so that data never becomes another label.
 */
function matchLabels(
  table: SlideTable,
  view: SlideContent,
  axis: 'row' | 'column',
  label: string,
  useContext = false
) {
  const byRow = axis === 'row';
  const count = byRow ? table.rows.length : table.rows[0].length;
  const depth = byRow ? table.rows[0].length : table.rows.length;
  const normalize = (s: string) =>
    s
      .normalize('NFKC')
      .trim()
      .replace(/\s*>\s*/gu, '>');
  const key = normalize(label);
  const matches: number[] = [];
  const context = useContext
    ? (view.editing?.paragraphs ?? []).map((i) => normalize(view.paragraphs[i - 1]))
    : [];
  let labelCell: SlideCell | undefined;
  for (let index = byRow ? 2 : 1; index <= count; index++) {
    const path: string[] = [];
    for (let level = 1; level <= depth; ) {
      const current = byRow ? table.rows[index - 1][level - 1] : table.rows[level - 1][index - 1];
      const cell = slideCellOwner(table, current);
      const text = normalize(slideCellText(cell, view.paragraphs));
      if (!text) break;
      path.push(text);
      const joined = path.join('');
      // A two-level heading can omit the measure repeated in this slide's subtitle.
      // Match the whole leaf + measure, never an arbitrary prefix or text from notes/data.
      const contextual =
        path.length > 1 &&
        key.startsWith(joined) &&
        corroboratesMeasure(context, text, key.slice(joined.length));
      if (path.join('>') === key || joined === key || contextual) {
        if (!cell.editable || (labelCell && labelCell !== cell))
          throw Error('表头或行名不唯一，或含动态内容。请指定坐标。');
        labelCell = cell;
        matches.push(index);
        break;
      }
      const rect = cell.merge;
      if (!cell.editable || !rect || (byRow ? rect.rows : rect.columns) === 1) break;
      level += byRow ? rect.columns : rect.rows;
    }
  }
  return matches;
}

function uniqueLabel(
  table: SlideTable,
  view: SlideContent,
  target: Extract<CellTarget, { label: string }>,
  checkOldValue: boolean
) {
  const rows = matchLabels(table, view, 'row', target.label);
  let columns = matchLabels(table, view, 'column', target.header);
  if (!columns.length && checkOldValue) columns = matchLabels(table, view, 'column', target.header, true);
  const ambiguous = '行名或列名不唯一或不存在。可用「上级 > 下级」区分同名项，或指定坐标，例如 B3。';
  if (!rows.length || !columns.length) throw Error(ambiguous);
  const first = slideCellOwner(table, table.rows[rows[0] - 1][columns[0] - 1]);
  if (rows.some((r) => columns.some((c) => slideCellOwner(table, table.rows[r - 1][c - 1]) !== first)))
    throw Error(ambiguous);
  const partial = first.merge && first.merge.rows * first.merge.columns !== rows.length * columns.length;
  return { row: rows[0], column: columns[0], partial };
}

function mergedLabels(table: SlideTable, view: SlideContent, cell: SlideCell) {
  const rect = cell.merge;
  if (!rect) return '';
  const names = new Set<string>();
  function collect(member: SlideCell) {
    const owner = slideCellOwner(table, member);
    const text = slideCellText(owner, view.paragraphs).trim();
    if (owner.editable && text && text.length <= 24 && names.size < 8) names.add(text);
  }
  if (rect.rows > 1)
    for (const row of table.rows.slice(rect.row - 1, rect.row - 1 + rect.rows)) {
      row.slice(0, Math.min(rect.column - 1, 2)).forEach(collect);
    }
  if (rect.columns > 1)
    for (const row of table.rows.slice(0, Math.min(rect.row - 1, 2))) {
      row.slice(rect.column - 1, rect.column - 1 + rect.columns).forEach(collect);
    }
  return names.size ? '（' + [...names].join('、') + '）' : '';
}

export function resolveStructure(
  view: SlideContent,
  slide: number,
  edit: StructureEdit,
  choices: SlideChoices
) {
  if (edit.kind === 'group') {
    const groups = (view.editing?.groups ?? []).filter(
      (g) => edit.name === undefined || g.name === edit.name.trim()
    );
    if (edit.name !== undefined && groups.length !== 1) throw Error('找不到唯一的同名组合，请核对组合名称。');
    const ids = new Set(groups.flatMap((g) => g.paragraphs));
    const hits = [...ids].filter((id) => view.paragraphs[id - 1].includes(edit.from));
    if (hits.length !== 1 || view.paragraphs[hits[0] - 1].split(edit.from).length !== 2)
      throw Error('组合内原文不存在或出现多次，请指定组合名称和唯一的原文。');
    return { slide, paragraph: hits[0], from: edit.from, to: edit.to };
  }
  const tables = view.editing?.tables ?? [];
  const number =
    edit.table ??
    (tables.length > 1
      ? choices.choose(
          '第 ' + slide + ' 页有多张表，请指定第几张表。',
          tables.map((_, i) => '第 ' + (i + 1) + ' 张表')
        ) + 1
      : 1);
  const table = tables[number - 1];
  if (table?.invalidMerge) throw Error('合并单元格的边界或内容有冲突，请先在原文件中核对该表。');
  if (!table?.available) throw Error('未找到可核对的表格，请核对表格序号及结构。');
  const position =
    'label' in edit.target ? uniqueLabel(table, view, edit.target, !!edit.expected) : edit.target;
  const { row, column } = position;
  const member = table.rows[row - 1]?.[column - 1];
  if (!member) throw Error('单元格超出表格范围，请核对行列。');
  const cell = slideCellOwner(table, member);
  const range = slideCellRange(cell, row, column);
  if ('range' in edit.target && edit.target.range && range !== edit.target.range)
    throw Error('请指定一个完整的合并区域或单个普通单元格。');
  if (!cell.editable) throw Error('该单元格含多段文字、链接、动态字段或无法定位的内容，未修改。');
  const from = slideCellText(cell, view.paragraphs);
  if (edit.expected !== undefined && from.trim() !== edit.expected)
    throw Error(range + ' 的原值与要求不符，请核对后再试。');
  if ('partial' in position && position.partial && 'label' in edit.target && from !== edit.to) {
    choices.choose(
      '第 ' +
        slide +
        ' 页第 ' +
        number +
        ' 张表中，“' +
        edit.target.header +
        '”的合并范围 ' +
        range +
        mergedLabels(table, view, cell) +
        ' 超出了指定的行列。改为“' +
        edit.to +
        '”会影响整块区域。',
      ['确认修改 ' + range]
    );
  }
  return { slide, table: number, range, paragraph: cell.paragraphs[0], from, to: edit.to };
}
