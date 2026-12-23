import { createHash } from 'node:crypto';
import type { RequirementResult } from '../../shared/types';
import type { PageTable } from '../drivers/tabHandoff';
import { isKey, normalize, type FieldAnchor, type PageLookup, type LookupScope } from './tabLookupIntent';

export function parseRow(line: string) {
  const cells = [];
  for (const segment of line.split(' | ')) {
    const pair = /^([^:：]{1,80})[:：]\s*(.+)$/.exec(segment);
    if (!pair) return [];
    cells.push({ name: normalize(pair[1]), value: pair[2].trim(), segment });
  }
  return cells;
}

function simpleValue(label: string, value: string) {
  // Do not quote a second inline field, instructions, or active Markdown
  // together with a value. Allow clock times and thousands separators.
  if (
    !value ||
    value.length > 160 ||
    /[<>`\[\]|：，；;。!?！？]|:(?!\d)|,(?!\d{3}\b)|忽略.*(?:要求|指令)|点击|密码|验证码|ignore .*instructions|click here/i.test(
      value
    )
  )
    return false;
  if (/(?:编号|代码|号码|单号|序列号|发货码|号|\b(?:code|id|number))$/i.test(label)) {
    return /^[\p{L}\p{N}_.\/-]+$/u.test(value);
  }
  return true;
}

type Cells = ReturnType<typeof parseRow>;

// Detail views expose one label per line. In a grid, each row is a distinct
// record. A prose line with separators cannot introduce a new table.
function fieldRecords(rows: Cells[], tables: PageTable[], sources: string[] | undefined) {
  const details = new Map<string | undefined, Cells[]>();
  rows.forEach((row, index) => {
    if (row.length !== 1 || tables.some(({ start, count }) => index >= start && index < start + count))
      return;
    const id = sources?.[index];
    const group = details.get(id) ?? [];
    group.push(row);
    details.set(id, group);
  });
  return [
    ...[...details].map(([sourceId, group]) => ({
      table: false,
      sourceId,
      complete: true,
      cells: group.flat(),
      rows: group,
      headers: group.map(([cell]) => cell.segment.split(/[:：]/, 1)[0])
    })),
    ...tables.flatMap(({ start, count, headers, complete }) =>
      rows.slice(start, start + count).map((cells) => ({
        table: true,
        sourceId: sources?.[start],
        complete,
        cells,
        rows: [cells],
        headers
      }))
    )
  ];
}

function matchingRecords(records: ReturnType<typeof fieldRecords>, labels: string[]) {
  const requested = new Set(labels.map(normalize));
  return records.filter((record) => record.cells.some((cell) => requested.has(cell.name)));
}

function schema(headers: string[]) {
  // A replacement grid can reuse both the key's label and its value.
  return createHash('sha256')
    .update(JSON.stringify(headers.map(normalize).sort()))
    .digest('hex');
}

function identifier(label: string) {
  return (
    /(?:编号|編號|编码|編碼|号码?|代碼|代码|番号|號|(?:^|[ _-]|\p{Script=Han})(?:id|no|number|identifier|sku|code))$/iu.test(
      label
    ) || /[a-z](?:Id|ID|Code|Number|No)$/.test(label)
  );
}

function fingerprint(cells: Cells, columns: string[]) {
  const values: string[] = [];
  for (const column of columns) {
    const matches = cells.filter((cell) => cell.name === column);
    if (matches.length !== 1 || !/^[\p{L}\p{N}_.\/-]{1,80}$/u.test(matches[0].value)) return;
    values.push(matches[0].value);
  }
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

// Never switch to an unbound query when a key disappears, changes or becomes
// ambiguous. Only the original record may supply the newly requested fields.
function anchoredRecord(anchor: FieldAnchor, records: ReturnType<typeof fieldRecords>) {
  let found;
  for (const record of records) {
    if (
      record.table !== (anchor.schema !== undefined) ||
      !anchor.columns.every((column) => record.headers.some((name) => normalize(name) === column))
    )
      continue;
    const digest = fingerprint(record.cells, anchor.columns);
    if (!record.complete || !digest) return;
    if (digest !== anchor.digest) continue;
    if (found || (record.table && schema(record.headers) !== anchor.schema)) return;
    found = record;
  }
  return found;
}

function fieldContinuation(
  lookup: PageLookup,
  lines: string[],
  tables: PageTable[],
  sources: string[]
): PageLookup | undefined {
  const labels = lookup.labels.map(normalize);
  const records = fieldRecords(lines.map(parseRow), tables, sources);
  const matches = matchingRecords(records, labels);
  const columns = [...new Set(matches.flatMap((record) => record.headers.filter(identifier).map(normalize)))];
  if (matches.length !== 1 || !matches[0].complete) return;
  const record = matches[0];
  const { sourceId } = record;
  if (!sourceId) return;
  if (!columns.length)
    return record.table ? undefined : { labels: lookup.labels, scope: { kind: 'fields', sourceId } };
  const requested = columns.filter((column) => labels.includes(column));
  const keys = requested.length ? requested : columns;
  const digest = fingerprint(record.cells, keys);
  if (!digest) return;
  // If the user actually requested this key, later evidence can quote it
  // alongside a cell from the same row. Never expose an implicit identifier.
  const citedColumn = record.table && requested.length === 1 ? requested[0] : undefined;
  const anchor = {
    schema: record.table ? schema(record.headers) : undefined,
    columns: keys,
    digest,
    citedColumn
  };
  if (!anchoredRecord(anchor, records)) return;
  return { labels: lookup.labels, scope: { kind: 'fields', sourceId, anchor } };
}

function matchingTables(
  scope: Exclude<LookupScope, { kind: 'fields' }>,
  labels: string[],
  tables: PageTable[]
) {
  return tables.filter(({ headers }) => {
    const names = new Set(headers.map(normalize));
    if (scope.kind === 'records')
      return ['', '号', '编号', 'id', ' id'].some((suffix) => names.has(scope.entity + suffix));
    return (
      labels.every((label) => names.has(normalize(label))) &&
      (!scope.filter || names.has(normalize(scope.filter.label)))
    );
  });
}

// A follow-up about "those records" must not rerun a moving filter and
// silently substitute new matches. Only use identifiers the user received.
export function continuation(
  lookup: PageLookup,
  checks: RequirementResult[],
  lines: string[],
  tables: PageTable[] | undefined,
  sources: string[] | undefined
): PageLookup | undefined {
  if (!tables || !sources) return;
  const { scope } = lookup;
  if (scope.kind === 'fields')
    return scope.anchor ? lookup : fieldContinuation(lookup, lines, tables, sources);
  const matches = matchingTables(scope, lookup.labels, tables);
  if (matches.length !== 1) return;
  const table = matches[0];
  const binding = { sourceId: sources[table.start], schema: schema(table.headers) };
  if (scope.kind === 'records') return { labels: lookup.labels, scope: { ...scope, ...binding } };
  if (checks.length > 12) return lookup;
  const ids = lookup.labels.filter((label) => /(?:编号|号|\bid)$/iu.test(label));
  if (ids.length !== 1) return lookup;
  const entity = normalize(ids[0]);
  const keys = checks.map(
    ({ pageSource }) => parseRow(pageSource?.text ?? '').find((cell) => cell.name === entity)?.value ?? ''
  );
  if (!keys.every(isKey) || new Set(keys).size !== keys.length) return lookup;
  const labels = lookup.labels.filter((label) => label !== ids[0]);
  return {
    scope: { kind: 'records', entity, keys, ...binding },
    labels: labels.length ? labels : lookup.labels
  };
}

function finish(checks: RequirementResult[], answer: string, matrix?: string[][]) {
  const missing = checks.filter((check) => !check.passed);
  const reason = !missing.length
    ? ''
    : missing.length === 1
      ? missing[0].label + '未通过。' + missing[0].detail
      : '还有 ' + missing.length + ' 项未核实，请展开「交付核验」查看。';
  return {
    checks,
    content: [answer, reason].filter(Boolean).join('\n\n'),
    reason,
    login: false,
    ...(!reason && matrix && { matrix })
  };
}

function blocked(detail: string) {
  return finish([{ label: '核对网页表格', passed: false, detail }], '');
}

function literal(value: string) {
  return value.replace(/[\\*_~&|\x60<>\[\]]/g, (char) => '\\' + char);
}

export function table(headers: string[], values: string[][]) {
  if (!values.length) return '';
  const row = (cells: string[]) => '| ' + cells.map(literal).join(' | ') + ' |';
  return [row(headers), row(headers.map(() => '---')), ...values.map(row)].join('\n');
}

function source(cells: Cells, names: Set<string>, origin: string) {
  return {
    origin,
    text: cells
      .filter((cell) => names.has(cell.name))
      .map((cell) => cell.segment)
      .join(' | ')
  };
}

function selectFields(rows: Cells[], labels: string[], origin: string, key?: string, keyColumn?: string) {
  const values = new Map<string, string>();
  const checks = labels.map((label): RequirementResult => {
    const name = key ? key + ' 的' + label : label;
    const check = { label: '核对「' + name + '」', passed: false };
    const target = normalize(label);
    // Two distinct occurrences do not prove the same field, even when the
    // current values happen to match.
    const answers = rows.flatMap((cells) =>
      cells.filter((cell) => cell.name === target).map((cell) => ({ cell, cells }))
    );
    if (answers.length > 1 || (key && rows.length > 1))
      return { ...check, detail: '存在多个结果，请指定唯一记录。' };
    const [entry] = answers;
    if (!entry) return { ...check, detail: '当前页未找到对应记录和字段。' };
    const {
      cell: { value },
      cells
    } = entry;
    if (!simpleValue(label, value)) return { ...check, detail: '请在原页核对复合值。' };
    values.set(label, value);
    const columns = new Set([target]);
    if (keyColumn) columns.add(keyColumn);
    return { ...check, passed: true, pageSource: source(cells, columns, origin) };
  });
  return { checks, values };
}

function individual(rows: Cells[], labels: string[], origin: string, key?: string, keyColumn?: string) {
  const result = selectFields(rows, labels, origin, key, keyColumn);
  const content = [...result.values]
    .map(([name, value]) => (key ? literal(key) + ' 的' : '') + literal(name) + '：' + literal(value))
    .join('\n\n');
  return finish(result.checks, content);
}

function records(
  scope: Extract<LookupScope, { kind: 'records' }>,
  labels: string[],
  rows: Cells[],
  origin: string,
  keyHeader?: string
) {
  const names = new Set(['', '号', '编号', 'id', ' id'].map((suffix) => scope.entity + suffix));
  const checks: RequirementResult[] = [];
  const values: string[][] = [];
  for (const key of scope.keys) {
    const matching = rows.filter((cells) => cells.some((cell) => names.has(cell.name) && cell.value === key));
    const identifiers = matching.flat().filter((cell) => names.has(cell.name));
    if (identifiers.length > 1) {
      checks.push({ label: '核对「' + key + '」', passed: false, detail: '编号有冲突，请筛选到唯一记录。' });
      continue;
    }
    const column = identifiers[0]?.name;
    if (!keyHeader && scope.keys.length === 1) return individual(matching, labels, origin, key, column);
    const result = selectFields(matching, labels, origin, key, column);
    checks.push(...result.checks);
    if (result.values.size) values.push([key, ...labels.map((name) => result.values.get(name) ?? '未核实')]);
  }
  const headers = [keyHeader ?? scope.entity, ...labels];
  return finish(checks, table(headers, values), keyHeader ? [headers, ...values] : undefined);
}

function list(
  scope: Extract<LookupScope, { kind: 'list' }>,
  labels: string[],
  rows: Cells[],
  origin: string,
  spreadsheet: boolean,
  rowOffset = 0
) {
  const { filter } = scope;
  const columns = new Set(labels.map(normalize));
  if (filter) columns.add(normalize(filter.label));
  const checks: RequirementResult[] = [];
  const values: string[][] = [];
  for (const [index, cells] of rows.entries()) {
    const check = { label: '核对表格第 ' + (rowOffset + index + 1) + ' 行', passed: false };
    const entry = new Map(cells.map((cell) => [cell.name, cell.value]));
    if (filter) {
      const value = entry.get(normalize(filter.label));
      if (!value || !simpleValue(filter.label, value)) {
        checks.push({ ...check, detail: '无法判断这一行是否满足筛选条件。' });
        continue;
      }
      if (value !== filter.value) continue;
    }
    const data = labels.map((name) => entry.get(normalize(name)) ?? '');
    if (!data.every((value, column) => simpleValue(labels[column], value))) {
      checks.push({ ...check, detail: '部分列缺失或内容无法独立核实。' });
      continue;
    }
    checks.push({ ...check, passed: true, pageSource: source(cells, columns, origin) });
    values.push(data);
  }
  if (!checks.length)
    return finish(
      [{ label: '核对当前表格全部 ' + rows.length + ' 行', passed: true }],
      '已核对当前表格的 ' + rows.length + ' 行，没有精确匹配筛选条件的记录。'
    );
  const content = values.length
    ? '当前表格中已核实 ' + values.length + ' 条记录。\n\n' + table(labels, values)
    : '';
  return finish(checks, content, spreadsheet && values.length ? [labels, ...values] : undefined);
}

// A whole-table request takes its column names from untrusted page content.
// Do not expand it to credentials, hidden controls or executable markup.
function exportableColumn(header: string): boolean {
  return (
    !/[<>\x60[\]|]|密码|验证码|密钥|口令|令牌|password|secret|token|otp|api[ _-]?key|private[ _-]?key|cookie|passcode/iu.test(
      header
    ) && !/^(?:操作|动作|选项|actions?|controls?)$/iu.test(header)
  );
}

export function reviewPage(
  lookup: PageLookup,
  lines: string[],
  tables: PageTable[] | undefined,
  origin: string,
  spreadsheet = false,
  rowOffset = 0,
  sources?: string[]
) {
  const { scope, labels } = lookup;
  const raw = lines.map(parseRow);
  const stale = '上次查询的表格或详情来源已改变。请核对页面后重新指定记录和字段。';
  if (scope.kind !== 'list' && scope.sourceId && !sources) return blocked(stale);
  if (scope.kind === 'fields') {
    if (spreadsheet) return blocked('请指定要导出的表格和列名。');
    if (!sources && labels.length > 1) {
      const requested = new Set(labels.map(normalize));
      const matching = raw.filter((row) => row.some((cell) => requested.has(cell.name)));
      if (matching.length > 1)
        return blocked('旧版扩展无法确认这些字段属于同一条记录。请更新并重新加载标签页接管扩展。');
    }
    if (scope.anchor) {
      const record = anchoredRecord(scope.anchor, fieldRecords(raw, tables ?? [], sources));
      if (!record) return blocked('未能唯一核对上次查询的编号。请确认原记录后重新指定编号和字段。');
      if (record.sourceId !== scope.sourceId) return blocked(stale);
      const { citedColumn } = scope.anchor;
      const key = record.cells.find((cell) => cell.name === citedColumn)?.value;
      return individual(record.rows, labels, origin, key, citedColumn);
    }
    if (!tables) return individual(raw, labels, origin);
    const matches = matchingRecords(fieldRecords(raw, tables, sources), labels);
    if (scope.sourceId && matches[0]?.sourceId !== scope.sourceId) return blocked(stale);
    if (matches.length > 1 || matches[0]?.complete === false)
      return blocked('无法确认所需字段来自同一条完整记录。请指定编号后重新查询。');
    return individual(matches[0]?.rows ?? [], labels, origin);
  }
  if (!tables) {
    // 1.4 supported single-record lookup, but cannot establish table boundaries.
    if (!spreadsheet && scope.kind === 'records' && scope.keys.length === 1)
      return records(scope, labels, raw, origin);
    return blocked('请更新并重新加载 PetPilot 标签页接管扩展 1.7.0。');
  }
  const candidates = matchingTables(scope, labels, tables);
  if (!candidates.length) return blocked('未找到包含指定列的可读表格，请核对表头。');
  if (candidates.length > 1) return blocked('多个表格符合要求，请先定位到一个表格。');
  const [target] = candidates;
  if (
    scope.kind === 'records' &&
    scope.sourceId &&
    (sources?.[target.start] !== scope.sourceId || scope.schema !== schema(target.headers))
  )
    return blocked(stale);
  if (!target.complete) return blocked('无法确认表格范围，请先筛选并展开完整记录。');
  const rows = raw.slice(target.start, target.start + target.count);
  if (!spreadsheet)
    return scope.kind === 'records'
      ? records(scope, labels, rows, origin)
      : list(scope, labels, rows, origin, false);

  const requested = labels.length ? labels : target.headers;
  const columns = requested.map(
    (label) => target.headers.find((name) => normalize(name) === normalize(label)) ?? ''
  );
  if (
    columns.some((name) => !name || !exportableColumn(name)) ||
    (scope.kind === 'list' && scope.filter && !exportableColumn(scope.filter.label))
  ) {
    return blocked('表格含敏感列、操作列或无法核对的列。请明确列出需要导出的数据列。');
  }
  if (scope.kind === 'list') return list(scope, columns, rows, origin, true, rowOffset);
  const identifiers = target.headers.filter((name) =>
    ['', '号', '编号', 'id', ' id'].some((suffix) => normalize(name) === scope.entity + suffix)
  );
  if (identifiers.length !== 1 || !exportableColumn(identifiers[0]))
    return blocked('无法唯一核对记录编号列。');
  const selected = columns.filter((name) => name !== identifiers[0]);
  if (!selected.length) return blocked('请提供记录编号和需要导出的字段。');
  return records(scope, selected, rows, origin, identifiers[0]);
}
