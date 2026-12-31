import type { SlideContent, SlideTable } from '../../shared/presentation';
import { slideCellAddress, slideCellText } from '../../shared/slideTables';
import { pageCount } from './presentationTurn';

type CellTarget = { row: number; column: number } | { label: string; header: string };
export type StructureEdit =
  | { kind: 'table'; table?: number; target: CellTarget; expected?: string; to: string }
  | { kind: 'group'; name?: string; from: string; to: string };

function ordinal(text: string) {
  if (!/^(?:\d{1,3}|[一二三四五六七八九两]|[一二三四五六七八九两]?十[一二三四五六七八九]?)$/u.test(text))
    return 0;
  const value = pageCount(text + '页');
  return value && value > 0 ? value : 0;
}

function cellTarget(text: string): CellTarget | undefined {
  const address = /^([a-zA-Z]{1,2})([1-9]\d{0,2})$/u.exec(text);
  if (address) {
    const column = Array.from(address[1].toUpperCase()).reduce((n, c) => 26 * n + c.charCodeAt(0) - 64, 0);
    return { row: Number(address[2]), column };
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
  return;
}

function valueOf(text: string) {
  const quoted = /^[「“"]([^「」“”"]{1,140})[」”"]$/u.exec(text);
  if (quoted) return quoted[1].trim() || undefined;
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
export function structureEdit(tail: string): StructureEdit | undefined {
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
  if (!table) return;
  const request = input.slice(table[0].length);
  // Skip quoted labels and values, which may themselves contain words like “由” or “改为”.
  const tokens = Array.from(
    request.matchAll(/「[^「」]*」|“[^“”]*”|"[^"]*"|改成|改为|设为|换成|替换为|替换成|填入|填写|从|由/gu)
  ).filter((token) => !/^[「“"]/u.test(token[0]));
  const action = tokens.pop();
  if (!action || /^(从|由)$/u.test(action[0])) return;
  const to = valueOf(request.slice(action.index + action[0].length).trim());
  const left = request.slice(0, action.index).trim();
  let target = cellTarget(left);
  let expected = action[0].startsWith('填') ? '' : undefined;
  for (const split of tokens) {
    if (!/^(从|由)$/u.test(split[0])) return;
    const candidate = cellTarget(left.slice(0, split.index).trim());
    if (!candidate) continue;
    if (expected !== undefined) return;
    target = candidate;
    expected = valueOf(left.slice(split.index + 1).trim());
    if (!expected) return;
  }
  if (!target || !to) return;
  return { kind: 'table', table: table[1] ? ordinal(table[1]) : undefined, target, expected, to };
}

function uniqueLabel(table: SlideTable, view: SlideContent, target: Extract<CellTarget, { label: string }>) {
  const normalize = (value: string) => value.normalize('NFKC').trim();
  const find = (cells: SlideTable['rows'][number], label: string) => {
    const hits = cells.flatMap((cell, i) =>
      normalize(slideCellText(cell, view.paragraphs)) === normalize(label) ? [i] : []
    );
    if (hits.length !== 1 || !cells[hits[0]].editable)
      throw Error('首行列名或首列行名不唯一、缺失或含合并单元格。请指定坐标，例如 B3。');
    return hits[0] + 1;
  };
  const row =
    find(
      table.rows.slice(1).map((cells) => cells[0]),
      target.label
    ) + 1;
  const column = find(table.rows[0], target.header);
  return { row, column };
}

export function resolveStructure(view: SlideContent, slide: number, edit: StructureEdit) {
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
  if (edit.table === undefined && tables.length > 1) throw Error('本页有多张表，请指定第几张表。');
  const table = tables[(edit.table ?? 1) - 1];
  if (!table?.available) throw Error('未找到可核对的表格，请核对表格序号及结构。');
  const { row, column } = 'label' in edit.target ? uniqueLabel(table, view, edit.target) : edit.target;
  const cell = table.rows[row - 1]?.[column - 1];
  if (!cell) throw Error('单元格超出表格范围，请核对行列。');
  if (!cell.editable) throw Error('合并单元格、多段文字或动态字段无法安全修改，请选用普通单元格。');
  const from = slideCellText(cell, view.paragraphs);
  if (edit.expected !== undefined && from.trim() !== edit.expected)
    throw Error(slideCellAddress(row, column) + ' 的原值与要求不符，请核对后再试。');
  return { slide, paragraph: cell.paragraphs[0], from, to: edit.to };
}
