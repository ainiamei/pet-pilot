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

test('source labels cannot be reused for a second table, another record type or a read capability', () => {
  const readId = randomUUID();
  const first = randomUUID();
  const second = randomUUID();
  const base = { readId, readLines: lines, text: lines.join('\n'), readTables: [table] };
  assert.deepEqual(pageObservation({ ...base, readSources: [first, second, second] })?.readSources, [
    first,
    second,
    second
  ]);
  for (const readSources of [
    null,
    [first],
    [first, second, first],
    [first, second, 0],
    ['new', second, second],
    [first, first, first],
    [readId, second, second]
  ]) {
    assert.equal(pageObservation({ ...base, readSources }), undefined);
  }
  const split = [
    { ...table, count: 1 },
    { ...table, count: 1, start: 2 }
  ];
  assert.equal(
    pageObservation({ ...base, readTables: split, readSources: [first, second, second] }),
    undefined
  );
  assert.equal(
    pageObservation({ ...base, readSources: [first, second, second], followId: first }),
    undefined
  );
});

test('an identical readback from a different source cannot mint a continuation', async () => {
  const readId = randomUUID();
  const query = parseTabLookup('请读取当前标签页的单号和状态');
  const readLines = ['单号：B-17', '状态：其它值'];
  const shared = randomUUID(),
    swapped = randomUUID();
  const snapshot = { readId, readLines, readTables: [], text: readLines.join('\n') };
  for (const [first, second] of [
    [
      [shared, shared],
      [swapped, swapped]
    ],
    [[shared, shared], undefined],
    [
      [shared, swapped],
      [shared, swapped]
    ],
    [undefined, undefined]
  ]) {
    const answer = await readTabPage(
      query,
      origin,
      async (command) =>
        command.readId
          ? { ...snapshot, readSources: second, followId: randomUUID() }
          : { ...snapshot, readSources: first },
      AbortSignal.timeout(5000),
      () => {},
      () => assert.fail('unverified sources must not be remembered')
    );
    assert.ok(answer.reason);
    assert.doesNotMatch(JSON.stringify(answer), /B-17|其它值/);
  }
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

function fieldConversation() {
  const context = new TabPageConversation();
  const session = { id: randomUUID(), messages: [] };
  let previous;
  const detail = randomUUID();
  const table = randomUUID();
  return async function ask(prompt, readLines, readTables = [], source = table) {
    const query = context.resolve(session, origin, prompt, false);
    assert.ok(query, prompt);
    assert.doesNotMatch(JSON.stringify(query), /secret-42|note-51/);
    const id = randomUUID();
    const readId = randomUUID();
    const followId = randomUUID();
    const readSources = readLines.map(() => detail);
    for (const [i, { start, count }] of readTables.entries())
      readSources.fill(i ? randomUUID() : source, start, start + count);
    const snapshot = { readId, readLines, readTables, readSources, text: readLines.join('\n') };
    let reads = 0;
    const answer = await readTabPage(
      query,
      origin,
      async (command) => {
        assert.equal(command.action, 'snapshot');
        assert.equal(command.readOnly, true);
        if (++reads === 1) {
          assert.equal(command.followId, previous);
          return { ...snapshot, followId: previous };
        }
        assert.equal(command.readId, readId);
        return { ...snapshot, followId };
      },
      new AbortController().signal,
      () => {},
      (lookup, next) => context.remember(session.id, id, origin, lookup, next)
    );
    assert.equal(reads, 'clarification' in query ? 0 : 2);
    for (const id of readSources) assert.ok(!JSON.stringify(answer).includes(id));
    previous = followId;
    session.messages.push({ id, role: 'assistant', requirements: answer.checks });
    return answer;
  };
}

test('a detail view keeps the original identifier across live updates and several field questions', async () => {
  for (const name of [
    '包裹编号',
    '追蹤號',
    '设备编码',
    '注文番号',
    'Order ID',
    'Ticket No',
    'SKU',
    'itemId',
    'Serial Number'
  ]) {
    const ask = fieldConversation();
    const first = await ask('Read the current tab and tell me the ' + name + ' and Price.', [
      name + ': A-017',
      'Price: 100'
    ]);
    assert.equal(first.reason, '', name);
    const fresh = await ask('What about its status?', ['Status: ready', name + ': A-017']);
    assert.equal(fresh.content, 'status：ready', name);
    const other = await ask('And its price?', [name + ': A-17', 'Price: 900']);
    assert.ok(other.reason, name);
    assert.doesNotMatch(JSON.stringify(other), /900|A-17/);
  }
});

test('an old extension can answer an independent query but cannot authorize a source-free follow-up', async () => {
  const context = new TabPageConversation();
  const session = { id: randomUUID(), messages: [] };
  const msg = randomUUID();
  const query = context.resolve(session, origin, '请查一下设备 D-01 的电量', false);
  const snapshot = { readId: randomUUID(), readLines: lines, text: lines.join('\n'), readTables: [table] };
  const answer = await readTabPage(
    query,
    origin,
    async (command) => (command.readId ? { ...snapshot, followId: randomUUID() } : snapshot),
    AbortSignal.timeout(5000),
    () => {},
    (lookup, next) => context.remember(session.id, msg, origin, lookup, next)
  );
  assert.equal(answer.reason, '');
  session.messages.push({ role: 'assistant', id: msg, requirements: answer.checks });
  assert.match(context.resolve(session, origin, '那它的区域呢？', false).clarification, /重新指定/);
});

test('a source change cannot silently redirect a field or an explicit record after a sort', async () => {
  const source = { start: 0, count: 1, headers, complete: true };
  for (const prompt of [
    '请读取当前标签页的设备号',
    '请查一下设备 D-02 的区域',
    '列出当前表格的设备号和区域'
  ]) {
    const ask = fieldConversation();
    assert.equal((await ask(prompt, [lines[1]], [source])).reason, '');
    const reordered = { ...source, count: 2, headers: [...headers].reverse() };
    const changed = [lines[2], lines[1]].map((line) => line.split(' | ').reverse().join(' | '));
    const latest = await ask('那它的电量呢？', changed, [reordered]);
    assert.equal(latest.reason, '', prompt);
    assert.match(latest.content, /51%/);
    const replaced = await ask('那它的电量呢？', changed, [reordered], randomUUID());
    assert.match(replaced.reason, /来源/);
    assert.doesNotMatch(JSON.stringify(replaced), /51%|98%/);
  }
});

test('a missing, duplicate or relocated key cannot authorize other detail values', async () => {
  for (const fields of [
    ['金额：1299'],
    ['单号：B-08', '金额：1299'],
    ['单号：B-07', '单号：B-07', '金额：1299'],
    ['单号：B-07', '单号：B-08', '金额：1299'],
    ['单号：B-07 | 金额：1299'],
    ['单号：B-07', '单号：B-09 | 金额：1299']
  ]) {
    const ask = fieldConversation();
    const first = await ask('请读取当前页面的单号和状态', ['单号：B-07', '状态：已付款']);
    assert.equal(first.reason, '');
    const readTables = fields.at(-1).includes('|')
      ? [{ start: fields.length - 1, count: 1, headers: ['单号', '金额'], complete: true }]
      : [];
    const next = await ask('那它的金额呢？', fields, readTables);
    assert.ok(next.reason);
    assert.doesNotMatch(JSON.stringify(next), /1299|B-08|B-09/);
  }
});

test('implicit detail identifiers are private, and pages without identifiers retain ordinary follow-ups', async () => {
  const ask = fieldConversation();
  const first = await ask('请核对当前页面的状态', ['工单号：secret-42', '状态：已接单']);
  assert.equal(first.content, '状态：已接单');
  const next = await ask('那它的进度呢？', ['工单号：secret-42', '进度：80%']);
  assert.equal(next.content, '进度：80%');
  const changed = await ask('那它的状态呢？', ['工单号：note-51', '状态：已完成']);
  assert.ok(changed.reason);
  assert.doesNotMatch(JSON.stringify([first, next, changed]), /secret-42|note-51|已完成/);
  const plain = fieldConversation();
  assert.equal((await plain('请核对当前页面的区域', ['区域：东区'])).content, '区域：东区');
  assert.equal((await plain('那温度呢？', ['温度：23°C'])).content, '温度：23°C');
});

test('the first field answer must not join separate rows, tables or detail sources', async () => {
  const order = '订单号：C-81';
  const status = '状态：目标取值';
  const headers = ['订单号', '状态'];
  const root = { start: 0, count: 1, headers, complete: true };
  for (const tables of [
    [{ ...root, count: 2 }],
    [root, { ...root, start: 1 }],
    [root],
    [{ ...root, start: 1 }]
  ]) {
    const result = await fieldConversation()('请告诉我当前页面的订单号和状态', [order, status], tables);
    assert.ok(result.reason);
    assert.doesNotMatch(JSON.stringify(result), /C-81|目标取值/);
    assert.ok(!result.checks.some((check) => check.passed));
  }
});

test('table field identity tolerates column reordering but rejects a replacement schema with the same key', async () => {
  const ask = fieldConversation();
  const root = { start: 0, count: 1, headers: ['订单号', '金额', '状态'], complete: true };
  const first = await ask(
    '请读取当前标签页的订单号和状态',
    ['订单号：C-81 | 金额：120 | 状态：待发货'],
    [root]
  );
  assert.equal(first.reason, '');
  const current = await ask(
    '那它的金额呢？',
    ['金额：210 | 状态：发货中 | 订单号：C-81'],
    [{ ...root, headers: ['金额', '状态', '订单号'] }]
  );
  assert.equal(current.content, 'C-81 的金额：210');
  assert.equal(current.checks[0].pageSource.text, '金额：210 | 订单号：C-81');
  const replaced = await ask(
    '那它的状态呢？',
    ['订单号：C-81 | 部门：新部门 | 状态：其他值'],
    [{ ...root, headers: ['订单号', '部门', '状态'] }]
  );
  assert.ok(replaced.reason);
  assert.doesNotMatch(JSON.stringify(replaced), /其他值|新部门/);
});

test('detail names must be unique even when duplicate fields have the same value', async () => {
  const ask = fieldConversation();
  const fields = ['设备号：D-08', '电量：79%', '电量：79%'];
  const first = await ask('请读取当前页面的设备号', fields);
  assert.equal(first.reason, '');
  for (const answer of [
    await ask('那它的电量呢？', fields),
    await fieldConversation()('请读取当前页面的电量', fields)
  ]) {
    assert.ok(answer.reason);
    assert.doesNotMatch(JSON.stringify(answer), /79%/);
  }
});
