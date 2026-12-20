const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');
const { buildSync } = require('esbuild');

const bundle = buildSync({
  stdin: {
    contents:
      "export { markdownTables } from './src/main/export/markdownTables'; export { reviewPage } from './src/main/agent/tabLookupEvidence';",
    resolveDir: path.resolve(__dirname, '..')
  },
  platform: 'node',
  bundle: true,
  write: false
});
const api = {};
compileFunction(bundle.outputFiles[0].text, ['module', 'require'])(api, require);
const { markdownTables, reviewPage } = api.exports;

const table = '| 编号 | 库存 |\n| --- | ---: |\n| 0001 | 20 |';
const empty = '| 名称 | 数量 |\n| --- | --- |';

test('exports exactly the fields and original strings in a verified tab lookup', () => {
  const headers = ['设备号', '备注', '电量'];
  const labels = ['设备号', '备注'];
  const answer = reviewPage(
    { scope: { kind: 'list' }, labels },
    ['设备号：D-02 | 备注：A_B & C\\D | 电量：51%', '设备号：D-01 | 备注：**甲** ~乙~ | 电量：98%'],
    [{ start: 0, count: 2, headers, complete: true }],
    'https://portal.test'
  );
  assert.equal(answer.reason, '');
  assert.deepEqual(markdownTables(answer.content), [
    { name: '表格 1', rows: [labels, ['D-02', 'A_B & C\\D'], ['D-01', '**甲** ~乙~']] }
  ]);
});

test('reads inline labels, escaped pipes, entities and whitespace without rendering HTML', () => {
  const markdown = [
    '## [**订单**](https://example.test) &amp; 库存',
    '',
    '**名称** | 值 | 备注',
    ':--- | :---: | ---:',
    '[*文字*](https://example.test) | 甲\\|乙 | `  a  b  `',
    '~~旧~~ | `&amp;` | \\&copy; &amp; &lt; &quot; &#x1f436; &copy;',
    '"引号" | a  b | &nbsp;空格&#32;',
    '![图示](https://example.test/a.png) | <b>正文</b> | <img src="a" onerror="bad()">',
    '| | | |',
    '| 尾行 | | 末尾 |',
    '这句话不是表格数据。',
    '',
    '后续段落。'
  ].join('\r\n');
  assert.deepEqual(markdownTables(markdown), [
    {
      name: '订单 & 库存',
      rows: [
        ['名称', '值', '备注'],
        ['文字', '甲|乙', ' a  b '],
        ['旧', '&amp;', '&copy; & < " 🐶 ©'],
        ['"引号"', 'a  b', '\u00a0空格 '],
        ['图示', '<b>正文</b>', '<img src="a" onerror="bad()">'],
        ['', '', ''],
        ['尾行', '', '末尾']
      ]
    }
  ]);
});

test('keeps formula-like strings literal and respects escaped separators and GFM padding', () => {
  const [sheet] = markdownTables(
    ['甲\\|乙 | 丙 | 丁', '---|---|---', '=SUM(A1:A2) | +2 | @user', '-1 | -2', 'C:\\\\|`a\\|b`|x\\|'].join(
      '\n'
    )
  );
  assert.deepEqual(sheet.rows, [
    ['甲|乙', '丙', '丁'],
    ['=SUM(A1:A2)', '+2', '@user'],
    ['-1', '-2', ''],
    ['C:\\', 'a|b', 'x|']
  ]);
  assert.deepEqual(markdownTables('甲\\|乙\n:---\n正文')[0].rows, [['甲|乙'], ['正文']]);
});

test('skips code and hidden reasoning, keeping quoted and listed tables in display order', () => {
  const quoted = table.replace('0001', '引用').replaceAll(/^/gm, '> ');
  const listed = '- ' + table.replace('0001', '列表').replaceAll('\n', '\n  ');
  const markdown = [
    '<think><think>内部</think>\n\n' + table + '\n\n</think>',
    '```markdown\n' + table + '\n```',
    table.replaceAll(/^/gm, '    '),
    '## 结果',
    quoted,
    listed,
    '### 清单',
    table,
    '<think>\n\n' + table
  ].join('\n\n');
  const sheets = markdownTables(markdown);
  assert.deepEqual(
    sheets.map((sheet) => [sheet.name, sheet.rows[1][0]]),
    [
      ['结果', '引用'],
      ['结果 (2)', '列表'],
      ['清单', '0001']
    ]
  );
  for (const [index, sheet] of sheets.entries()) {
    assert.deepEqual(markdownTables(markdown, index), [sheet]);
  }
});

test('cleans and deduplicates Excel names after truncation, without breaking surrogate pairs', () => {
  const long = '测'.repeat(30) + '🐶';
  const titles = ["'A:/B?*[]'", 'a b', 'HISTORY', '[]', long, long + 'X'];
  const markdown = titles.map((title) => '## `' + title + '`\n\n' + table).join('\n\n');
  const names = markdownTables(markdown).map((sheet) => sheet.name);
  assert.deepEqual(names, [
    'A B',
    'a b (2)',
    'HISTORY (2)',
    '表格 4',
    '测'.repeat(30),
    '测'.repeat(27) + ' (2)'
  ]);
});

test('rejects missing data and invalid indices while allowing selection past an empty table', () => {
  for (const markdown of ['', '普通文字', '```\n' + table + '\n```', '<think>\n\n' + table]) {
    assert.throws(() => markdownTables(markdown), /未找到/);
  }
  assert.throws(() => markdownTables(empty + '\n没有记录。'), /数据行/);
  assert.throws(() => markdownTables(empty + '\n|  |  |'), /数据行/);
  assert.throws(() => markdownTables('|  |  |\n|---|---|\n|值|值|'), /表头/);
  const markdown = empty + '\n\n' + table;
  assert.throws(() => markdownTables(markdown), /数据行/);
  assert.throws(() => markdownTables(markdown, 0), /数据行/);
  assert.deepEqual(markdownTables(markdown, 1), [
    {
      name: '表格 2',
      rows: [
        ['编号', '库存'],
        ['0001', '20']
      ]
    }
  ]);
  for (const index of [-1, 0.1, 2, NaN, Infinity, '1', null]) {
    assert.throws(() => markdownTables(markdown, index), /序号/);
  }
});

test('never silently discards overflow cells, malformed headers or ambiguous interleaved prose', () => {
  for (const row of ['| 甲 | 乙 | 丙 |', '甲 | 乙 | 丙', '| 甲 | 乙 | |', '甲\\\\|乙|丙']) {
    assert.throws(() => markdownTables(empty + '\n' + row), /列数/);
  }
  assert.throws(() => markdownTables('| A | B |\n| --- |\n| 1 |'), /列数/);
  assert.throws(() => markdownTables(table + '\n说明文字\n| 02 | 10 |'), /分隔符/);
});

function grid(columns, dataRows) {
  const row = 'x|'.repeat(columns);
  return row + '\n' + '---|'.repeat(columns) + '\n' + (row + '\n').repeat(dataRows);
}

test('checks document, sheet, column and aggregate cell limits including padded cells', () => {
  const limit = 2 * 1024 * 1024;
  const input = '<think>'.padEnd(limit - table.length - '</think>'.length, 'x') + '</think>' + table;
  assert.equal(markdownTables(input).length, 1);
  assert.throws(() => markdownTables(input + '\n'), /字符/);
  assert.equal(markdownTables(Array(20).fill(table).join('\n\n')).length, 20);
  assert.throws(() => markdownTables(Array(21).fill(table).join('\n\n')), /20/);
  assert.equal(markdownTables(grid(128, 1))[0].rows[0].length, 128);
  assert.throws(() => markdownTables(grid(129, 1)), /128/);
  const full = grid(100, 499);
  assert.equal(markdownTables(full)[0].rows.length, 500);
  assert.throws(() => markdownTables(full + '\n' + table), /50000/);
  assert.throws(() => markdownTables(grid(128, 1) + '|x|\n'.repeat(400)), /50000/);
  assert.throws(() => markdownTables(grid(128, 1) + '\u00a0\n'.repeat(400)), /50000/);
});
