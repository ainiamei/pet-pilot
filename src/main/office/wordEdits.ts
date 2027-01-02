import type { Document, Element, Node as XmlNode } from '@xmldom/xmldom';
import { diffArrays } from 'diff';
import type { WordChange } from '../../shared/wordRevision';

interface WordEdit {
  paragraph: number;
  from: string;
  to: string;
  offset?: number;
}
interface Match extends WordEdit {
  offset: number;
  location: string;
  changeIndex?: number;
}
type Item = { node: Element; text: string; paragraph: number; location: string; bodyIndex?: number };
const space = 'http://www.w3.org/XML/1998/namespace';
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
function graphemes(value: string) {
  return Array.from(segmenter.segment(value), (entry) => entry.segment);
}
function ancestor(node: XmlNode, local: string): Element | undefined {
  for (let parent = node.parentNode; parent; parent = parent.parentNode) {
    if (parent.nodeType === 1 && parent.localName === local && parent.namespaceURI === node.namespaceURI)
      return parent as Element;
  }
}
function elements(parent: Element, local: string) {
  return Array.from(parent.getElementsByTagNameNS(parent.namespaceURI, local));
}
function bodyItems(doc: Document) {
  const root = doc.documentElement;
  if (!root || !root.namespaceURI?.includes('wordprocessingml')) throw Error('未找到 Word 文档正文。');
  const paragraphs = elements(root, 'p');
  if (paragraphs.length > 30000) throw Error('文档段落过多，请分拆后再进行局部修订。');
  const tables = elements(root, 'tbl');
  const tableIndex = new Map(tables.map((table, i) => [table, i + 1]));
  const rows = new Map<Element, number>();
  const cells = new Map<Element, number>();
  for (const table of tables)
    elements(table, 'tr').forEach((row, i) => {
      rows.set(row, i + 1);
      elements(row, 'tc').forEach((cell, j) => cells.set(cell, j + 1));
    });
  let count = 0;
  return paragraphs.map((node, i): Item => {
    const text = elements(node, 't')
      .map((t) => t.textContent ?? '')
      .join('');
    const table = ancestor(node, 'tbl'),
      row = ancestor(node, 'tr'),
      cell = ancestor(node, 'tc');
    const bodyIndex = !table && text.trim() ? ++count : undefined;
    const location =
      table && row && cell
        ? '表 ' + tableIndex.get(table) + ' 第 ' + rows.get(row) + ' 行第 ' + cells.get(cell) + ' 列'
        : '正文第 ' + bodyIndex + ' 段';
    return { node, paragraph: i + 1, text, bodyIndex, location };
  });
}

function scopeItems(items: Item[], change: WordChange) {
  const { scope } = change;
  if (!scope) return items;
  if (scope.kind === 'paragraph') return items.filter((p) => p.bodyIndex === scope.number);
  if (scope.kind === 'label') return items.filter((item) => item.text.includes(scope.label));
  const row = scope.row;
  const cellText = (cell: Element) =>
    elements(cell, 't')
      .map((t) => t.textContent ?? '')
      .join('')
      .trim();
  const tables = new Set(items.map((p) => ancestor(p.node, 'tbl')).filter((t) => t !== undefined));
  const found: Item[] = [];
  let matched = 0;
  for (const table of tables) {
    if (
      ancestor(table, 'tbl') ||
      ['tbl', 'vMerge', 'hMerge', 'gridBefore', 'gridAfter'].some((tag) => elements(table, tag).length) ||
      elements(table, 'gridSpan').some((span) => span.getAttributeNS(table.namespaceURI, 'val') !== '1')
    )
      throw Error('文档含合并、错位或嵌套表格，无法可靠确定列。');
    const [head, ...data] = elements(table, 'tr');
    if (!head) continue;
    const headers = elements(head, 'tc').map(cellText);
    const col = headers.indexOf(scope.column);
    if (col < 0) continue;
    if (headers.lastIndexOf(scope.column) !== col) throw Error('表头重名，请核对目标列。');
    for (const record of data) {
      const cells = elements(record, 'tc');
      if (cells.length !== headers.length) throw Error('表格列数不一致，请先核对原表。');
      if (!cells.some((cell, i) => i !== col && cellText(cell) === row)) continue;
      matched++;
      if (matched > 1) throw Error('有多行符合该行名与列名，请使用唯一的行标识。');
      found.push(...items.filter((item) => ancestor(item.node, 'tc') === cells[col]));
    }
  }
  return found;
}

function plain(node: Element) {
  // Text split across ordinary runs is fine. Text on opposite sides of a field,
  // tab, hyperlink, drawing or tracked change is not a contiguous plain string.
  if (
    !['body', 'tc'].includes(node.parentNode?.localName ?? '') ||
    ['sdt', 'ins', 'del', 'moveFrom', 'moveTo', 'txbxContent'].some((name) => ancestor(node, name)) ||
    [
      'fldChar',
      'instrText',
      'fldSimple',
      'hyperlink',
      'br',
      'cr',
      'tab',
      'drawing',
      'pict',
      'sdt',
      'del',
      'ins',
      'moveFrom',
      'moveTo',
      'sym',
      'noBreakHyphen',
      'softHyphen',
      'vanish',
      'footnoteReference',
      'endnoteReference'
    ].some((tag) => elements(node, tag).length)
  )
    throw Error('目标段落含域、链接、修订或非连续文字，无法安全保留版式。');
  const runs = elements(node, 't');
  if (runs.some((text) => text.parentNode?.localName !== 'r' || text.parentNode.parentNode !== node))
    throw Error('目标文字包含复杂的内嵌结构。');
  return runs;
}

function validateChange(from: unknown, to: unknown) {
  if (
    typeof from !== 'string' ||
    typeof to !== 'string' ||
    !from.trim() ||
    from === to ||
    from.length > 8000 ||
    to.length > 8000 ||
    /[\x00-\x1f\ud800-\udfff\ufffe\uffff]/u.test(from + to)
  )
    throw Error('请提供不同的单行原文和替换文字。');
}

export function locateWordEdits(doc: Document, changes: WordChange[]) {
  const items = bodyItems(doc);
  const edits: Match[] = [];
  for (const [index, change] of changes.entries()) {
    const { to, scope } = change;
    const candidates = scopeItems(items, change);
    const from =
      change.from ??
      (scope?.kind === 'cell' && candidates.length === 1 ? candidates[0].text.trim() : undefined);
    if (from === undefined) throw Error('没有定位到唯一的单段单元格，请核对行名、列名或指定原文。');
    validateChange(from, to);
    if (scope?.kind === 'cell' && (candidates.length !== 1 || candidates[0].text.trim() !== from))
      throw Error('表格单元格的完整原文与指定内容不符，请重新核对。');
    const matches: Match[] = [];
    for (const item of candidates) {
      let offset = item.text.indexOf(from);
      while (offset !== -1) {
        if (
          scope?.kind === 'label' &&
          !item.text
            .slice(0, offset)
            .replace(/[\s:：为是]+$/u, '')
            .endsWith(scope.label)
        ) {
          offset = item.text.indexOf(from, offset + 1);
          continue;
        }
        matches.push({
          paragraph: item.paragraph,
          location: item.location,
          from,
          to,
          offset,
          changeIndex: index
        });
        if (matches.length > 100) throw Error('匹配位置超过 100 处，请缩小范围。');
        offset = item.text.indexOf(from, offset + 1);
      }
    }
    if (!matches.length)
      throw Error('第 ' + (index + 1) + ' 处要求在指定范围内没有匹配原文，请核对行名、列名和原文字。');
    if (matches.length > 1 && !change.all && change.occurrence === undefined) {
      return {
        question: {
          index,
          choices: matches.map((match, i) => {
            const { node, text } = items[match.paragraph - 1];
            const row = ancestor(node, 'tr');
            const label = row ? elements(row, 'tc')[0]?.textContent?.trim().slice(0, 32) : undefined;
            const left = Math.max(0, match.offset - 12);
            return (
              '第 ' +
              (i + 1) +
              ' 处，' +
              match.location +
              (label && label !== text.trim() ? '（' + label + '）' : '') +
              '「' +
              text.slice(left, match.offset + Math.min(from.length, 32) + 12) +
              '」'
            );
          })
        }
      };
    }
    if (change.all) edits.push(...matches);
    else {
      const match = matches[(change.occurrence ?? 1) - 1];
      if (!match) throw Error('找不到指定的匹配位置。');
      edits.push(match);
    }
    if (edits.length > 100 || edits.reduce((n, e) => n + e.from.length + e.to.length, 0) > 100000)
      throw Error('批量替换超过处理范围，请将修改拆成几次。');
  }
  return { edits };
}

// Keep equal graphemes in their original runs. Distribute a changed span
// among its original runs without splitting an emoji or combining sequence.
function distribute(before: string, after: string, owners: number[], fallback: number) {
  const source = graphemes(before),
    target = graphemes(after);
  const slots: number[] = [];
  let offset = 0;
  for (const part of source) {
    const owner = owners[offset];
    if (owners[offset + part.length - 1] !== owner) throw Error('原文的组合字符跨越多个样式，无法安全替换。');
    slots.push(owner);
    offset += part.length;
  }
  const diff = diffArrays(source, target, { timeout: 100, maxEditLength: 4096 });
  if (!diff) throw Error('两段文字差异过大，请拆成较短的修改。');
  let at = 0;
  const result: { owner: number; text: string }[] = [];
  for (let i = 0; i < diff.length; ) {
    const block = diff[i];
    if (!block.added && !block.removed) {
      for (const text of block.value) result.push({ owner: slots[at++], text });
      i++;
      continue;
    }
    const start = at;
    const added: string[] = [];
    while (i < diff.length && (diff[i].added || diff[i].removed)) {
      if (diff[i].removed) at += diff[i].value.length;
      else added.push(...diff[i].value);
      i++;
    }
    for (const [j, text] of added.entries()) {
      const pos =
        start === at ? Math.max(0, start - 1) : start + Math.floor((j * (at - start)) / added.length);
      result.push({ owner: slots[pos] ?? fallback, text });
    }
  }
  return result;
}

/** All offsets refer to a single immutable original. Changes never cascade into another request. */
export function applyWordEdits(doc: Document, edits: unknown[], allowOffsets = false) {
  const items = bodyItems(doc);
  const planned = new Map<Item, Match[]>();
  for (const edit of edits) {
    if (
      !edit ||
      typeof edit !== 'object' ||
      !('paragraph' in edit) ||
      typeof edit.paragraph !== 'number' ||
      !('from' in edit) ||
      typeof edit.from !== 'string' ||
      !('to' in edit) ||
      typeof edit.to !== 'string' ||
      !Number.isInteger(edit.paragraph) ||
      ('offset' in edit && (!allowOffsets || typeof edit.offset !== 'number')) ||
      'table' in edit ||
      'range' in edit ||
      'slide' in edit
    )
      throw Error('Word 修改需要指定原段落、原文和替换文字。');
    validateChange(edit.from, edit.to);
    const item = items[edit.paragraph - 1];
    if (!item) throw Error('段落编号超出范围。');
    const offset = 'offset' in edit && typeof edit.offset === 'number' ? edit.offset : undefined;
    const start = offset ?? item.text.indexOf(edit.from);
    if (item.text.length > 120000) throw Error('目标段落过长，请拆分为较短段落。');
    const segments = segmenter.segment(item.text);
    const end = start + edit.from.length;
    if (
      !Number.isSafeInteger(start) ||
      start < 0 ||
      !item.text.startsWith(edit.from, start) ||
      segments.containing(start)?.index !== start ||
      (end < item.text.length && segments.containing(end)?.index !== end) ||
      (offset === undefined && item.text.indexOf(edit.from, start + 1) >= 0)
    )
      throw Error('指定段落没有唯一匹配文字。');
    const list = planned.get(item) ?? [];
    list.push({
      paragraph: edit.paragraph,
      from: edit.from,
      to: edit.to,
      offset: start,
      location: item.location
    });
    planned.set(item, list);
  }
  for (const [item, list] of planned) {
    const parts = plain(item.node);
    const owners = parts.flatMap((part, i) => Array<number>((part.textContent ?? '').length).fill(i));
    const output = parts.map(() => '');
    let cursor = 0;
    const original = (end: number) => {
      while (cursor < end) {
        const part = owners[cursor];
        const start = cursor++;
        while (cursor < end && owners[cursor] === part) cursor++;
        output[part] += item.text.slice(start, cursor);
      }
    };
    for (const { offset, from, to } of list.sort((a, b) => a.offset - b.offset)) {
      if (offset < cursor) throw Error('修改范围重叠，未写入副本。');
      const end = offset + from.length;
      original(offset);
      const mapped = distribute(from, to, owners.slice(offset, end), owners[offset]);
      for (const { owner, text } of mapped) output[owner] += text;
      cursor = end;
    }
    original(item.text.length);
    let expected = item.text;
    for (const e of list.reverse())
      expected = expected.slice(0, e.offset) + e.to + expected.slice(e.offset + e.from.length);
    if (expected === item.text || output.join('') !== expected) throw Error('替换结果与预期不一致。');
    parts.forEach((node, i) => {
      if (output[i] === node.textContent) return;
      node.textContent = output[i];
      if (/^\s|\s$/u.test(output[i])) node.setAttributeNS(space, 'xml:space', 'preserve');
    });
  }
}
