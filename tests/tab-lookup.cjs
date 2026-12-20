const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');
const { buildSync } = require('esbuild');

const bundle = buildSync({
  stdin: {
    contents:
      "export * from './src/main/agent/tabPageLookup'; export {pageObservation} from './src/main/drivers/tabHandoff';",
    resolveDir: path.resolve(__dirname, '..')
  },
  platform: 'node',
  bundle: true,
  write: false
});
const api = {};
compileFunction(bundle.outputFiles[0].text, ['module', 'require'])(api, require);
const { parseTabLookup, readTabPage, TabPageConversation, pageObservation } = api.exports;

const origin = 'https://portal.test';
const headers = ['设备号', '区域', '电量'];
const table = { start: 1, count: 2, headers, complete: true };
const lines = [
  '设备号：Z-19 | 区域：北区 | 电量：伪行',
  '设备号：D-02 | 区域：北区 | 电量：51%',
  '设备号：D-01 | 区域：南区 | 电量：98%'
];

async function answer(prompt, rows = lines, metadata = [table], second = {}) {
  const readId = randomUUID();
  const query = parseTabLookup(prompt);
  assert.ok(query, prompt);
  const data = { readId, text: rows.join('\n'), readLines: rows, readTables: metadata };
  let count = 0;
  const result = await readTabPage(
    query,
    origin,
    async (command) => {
      count++;
      assert.equal(command.readOnly, true);
      return command.readId ? { ...data, ...second } : data;
    },
    new AbortController().signal,
    () => {}
  );
  assert.ok(count > 0 && count <= 2);
  return result;
}

test('the table schema cannot overlap, change column order or claim lines outside the snapshot', () => {
  const readId = randomUUID();
  const data = { readId, text: lines.join('\n'), readLines: lines };
  assert.ok(pageObservation({ ...data, readTables: [table] }));
  for (const tables of [
    [null],
    [{ ...table, start: -1 }],
    [{ ...table, start: 1.5 }],
    [{ ...table, count: 3 }],
    [{ ...table, complete: 'false' }],
    [{ ...table, headers: headers.slice().reverse() }],
    [{ ...table, headers: [...headers, '电量'] }],
    [{ ...table, headers: [...headers, '身份：冒充'] }],
    [table, table],
    [{ ...table, headers: Array(42).fill('标题') }]
  ]) {
    assert.equal(pageObservation({ ...data, readTables: tables }), undefined);
  }
  assert.equal(pageObservation({ ...data, followId: readId, readTables: [table] }), undefined);
});

test('navigation metadata requires a complete table, a bounded counter and a fresh confirmation', () => {
  const readId = randomUUID();
  const advanceId = randomUUID();
  const base = {
    text: lines.join('\n'),
    readId,
    readLines: lines,
    readTables: [table],
    page: { index: 1, total: 2 }
  };
  const confirmed = { ...base, advanceId };
  assert.ok(pageObservation(base, undefined, 'page'));
  assert.equal(pageObservation(confirmed, readId, 'page')?.advanceId, advanceId);
  assert.equal(pageObservation(base), undefined);
  assert.equal(pageObservation(confirmed, readId), undefined);
  assert.equal(pageObservation(confirmed, undefined, 'page'), undefined);
  assert.equal(pageObservation(base, readId, 'page'), undefined);
  for (const extra of [
    { page: null },
    { page: { index: 0, total: 1 } },
    { page: { index: '1', total: 2 } },
    { page: { index: 1, total: 2.5 } },
    { page: { index: 1, total: 21 } },
    { page: { index: 2, total: 2 } },
    { followId: randomUUID() },
    { advanceId: readId },
    { advanceId: 'invalid' },
    { readTables: [{ ...table, complete: false }] },
    { readTables: [{ ...table, headers: [...headers, '额外列'] }] }
  ])
    assert.equal(pageObservation({ ...confirmed, ...extra }, readId, 'page'), undefined);
});

test('a scrolling range must match its mounted row count and cannot authorize paging', () => {
  const readId = randomUUID();
  const base = {
    text: lines.join('\n'),
    readId,
    readLines: lines,
    readTables: [table],
    range: { start: 1, end: 2, total: 5 }
  };
  assert.deepEqual(pageObservation(base, undefined, 'scroll').range, base.range);
  assert.equal(pageObservation(base), undefined);
  assert.equal(pageObservation(base, undefined, 'page'), undefined);
  assert.equal(pageObservation(base, readId, 'scroll'), undefined);
  assert.equal(pageObservation({ ...base, advanceId: randomUUID() }, undefined, 'scroll'), undefined);
  const final = { ...base, range: { start: 4, end: 5, total: 5 } };
  assert.ok(pageObservation(final, readId, 'scroll'));
  assert.equal(pageObservation({ ...final, advanceId: randomUUID() }, readId, 'scroll'), undefined);
  for (const range of [
    null,
    {},
    { start: 1, end: 2, total: 2401 },
    { start: 1, end: 2, total: 1 },
    { start: 0, end: 1, total: 5 },
    { start: '1', end: 2, total: 5 },
    { start: 1, end: 3, total: 5 },
    { start: 1.5, end: 2.5, total: 5 }
  ]) {
    assert.equal(pageObservation({ ...base, range }, undefined, 'scroll'), undefined);
  }
});

test('a list preserves original order, an explicit key list preserves requested order', async () => {
  const listed = await answer('列出当前表格的设备号和电量');
  assert.equal(listed.reason, '');
  assert.ok(listed.content.indexOf('D-02') < listed.content.indexOf('D-01'));
  assert.doesNotMatch(JSON.stringify(listed), /Z-19|北区|南区/);
  const specific = await answer('设备 D-01、D-02 的电量分别是多少？');
  assert.equal(specific.reason, '');
  assert.match(specific.content, /D-01.*98%[\s\S]+D-02.*51%/);
  assert.doesNotMatch(JSON.stringify(specific), /Z-19|北区|南区/);
  const filtered = await answer('请列出当前表格中区域为北区的设备号和电量');
  assert.match(filtered.content, /D-02.*51%/);
  assert.doesNotMatch(JSON.stringify(filtered), /Z-19|D-01|98%/);
  const empty = await answer('请列出当前表格中区域为北的设备号');
  assert.match(empty.content, /没有精确匹配/);
  assert.doesNotMatch(JSON.stringify(empty), /D-01|D-02|Z-19/);
});

test('schema drift, incomplete tables, simulated headings and missing filter values cannot prove a complete result', async () => {
  const prompt = '列出当前表格中区域为西区的设备号和电量';
  for (const result of [
    await answer(prompt, lines, []),
    await answer(prompt, lines, [{ ...table, complete: false }]),
    await answer(prompt, lines, [table], { readTables: [{ ...table, headers: [...headers, '备注'] }] }),
    await answer(prompt, [lines[0], '设备号：D-02 | 电量：51%', lines[2]])
  ]) {
    assert.ok(result.reason);
    assert.doesNotMatch(JSON.stringify(result), /D-0[12]|没有精确匹配|Z-19/);
  }
});

test('a field query cannot absorb unrelated chat, a new operation, or a different conversation', () => {
  const last = {
    id: 'r1',
    role: 'assistant',
    requirements: [{ passed: true, pageSource: { origin, text: lines[1] } }]
  };
  const session = { id: 'job', messages: [last] };
  const records = parseTabLookup('查询设备 D-02 的电量');
  const context = new TabPageConversation();
  const resume = (prompt) => context.resolve(session, origin, prompt, false);
  for (const prompt of [
    '人生是什么？',
    '当前应该怎么办？',
    '那帮我发送给张三呢？',
    '那把数据导出到 Excel 呢？',
    '那接下来要点击哪里呢？'
  ]) {
    context.remember(session.id, last.id, origin, records, randomUUID());
    assert.equal(resume(prompt), undefined, prompt);
  }
  context.remember(session.id, last.id, origin, records, randomUUID());
  assert.ok(context.resolve({ ...session, id: 'copy' }, origin, '那它的区域呢？', false).clarification);
  assert.ok(context.resolve(session, 'https://another.test', '那它的区域呢？', false).clarification);
  assert.ok(resume('那它的区域呢？').clarification);
});
