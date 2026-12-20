const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');
const { buildSync } = require('esbuild');

const bundle = buildSync({
  entryPoints: [path.resolve(__dirname, '../src/main/agent/tableRevision.ts')],
  platform: 'node',
  bundle: true,
  write: false
});
const api = {};
compileFunction(bundle.outputFiles[0].text, ['module', 'require'])(api, require);
const { isWorkbookFilename, parseTableRevision } = api.exports;

test('stopping a workbook export is distinct from asking for an on-screen preview', () => {
  for (const text of [
    '先别导出',
    '停止',
    '取消',
    '请不要保存。',
    '取消导出',
    'Cancel!',
    'stop exporting',
    "don't save"
  ]) {
    assert.deepEqual(parseTableRevision(text), { kind: 'stop' }, text);
  }
  for (const text of [
    '只看结果，不保存文件',
    '只预览，不保存文件',
    '请只预览',
    '只看结果，先别导出。',
    'Preview only',
    'Please preview only, do not save.'
  ]) {
    assert.deepEqual(parseTableRevision(text), { kind: 'preview' }, text);
  }
});

test('renaming requires an explicit single workbook filename', () => {
  for (const [text, filename] of [
    ['改名为精简.xlsx', '精简.xlsx'],
    ['文件名改成订单.xlsx', '订单.xlsx'],
    ['请把文件名改为“收款 2.xlsx”。', '收款 2.xlsx'],
    ['rename to x.xlsx', 'x.xlsx'],
    ['Please rename the file to "Sales Q4.XLSX"', 'Sales Q4.XLSX']
  ]) {
    assert.deepEqual(parseTableRevision(text), { kind: 'rename', filename }, text);
    assert.ok(isWorkbookFilename(filename));
  }
  for (const filename of [
    '订单',
    '报表.csv',
    '.xlsx',
    '../outside.xlsx',
    'C:\\outside.xlsx',
    'folder/file.xlsx',
    'a..b.xlsx',
    'AUX.xlsx',
    'Com1.test.xlsx',
    ' 订单.xlsx',
    'a'.repeat(101) + '.xlsx',
    '表'.repeat(80) + '.xlsx'
  ]) {
    assert.equal(isWorkbookFilename(filename), false, filename);
    assert.equal(parseTableRevision('改名为「' + filename + '」'), undefined, filename);
  }
});

test('explicit column lists preserve order and clean column suffixes', () => {
  for (const [text, labels] of [
    ['只保留订单号和金额', ['订单号', '金额']],
    ['请只导出金额、订单号。', ['金额', '订单号']],
    ['只保留金额列', ['金额']],
    ['只保留金额列和状态列', ['金额', '状态']],
    ['Keep only Amount and ID', ['Amount', 'ID']],
    ['Keep only First Name and Last Name', ['First Name', 'Last Name']],
    ['Please export only Order ID, Total', ['Order ID', 'Total']]
  ]) {
    assert.deepEqual(parseTableRevision(text), { kind: 'columns', labels }, text);
  }
});

test('questions, malformed input, scope changes and compound instructions are left unresolved', () => {
  for (const text of [
    null,
    '',
    '怎么取消导出',
    '先别导出？',
    '停止\n改名为精简.xlsx',
    '取消，然后继续',
    '只预览，保存表格',
    'preview only and email it',
    '改名为“精简.xlsx',
    '改名为a.xlsx和b.xlsx',
    '改名为表格并上传.xlsx',
    '改名为订单.xlsx，并发送',
    'rename to a.xlsx and b.xlsx',
    '只保留',
    '只保留金额、',
    '只保留、金额',
    '只保留“金额',
    '只保留金额和金额列',
    '只保留金额吗',
    '只保留金额是多少',
    '只保留金额，不要操作',
    '只导出金额或订单号',
    '只保留金额，同时改名为精简.xlsx',
    '只导出全部列',
    '只导出列',
    '只保留金额和其他列',
    '只导出前3行',
    '只导出状态为已发货的订单号',
    '只保留金额和密码',
    '只保留金额并发给同事',
    'keep only ID and id',
    'keep only ID and',
    'keep only ID and email it',
    'keep only ID and click Next',
    'keep only ID or Total',
    'keep only ID where Total is 1',
    'keep only all rows',
    'keep only A,B,C,D,E,F,G,H,I',
    ' '.repeat(301) + 'cancel'
  ]) {
    assert.equal(parseTableRevision(text), undefined, String(text));
  }
});
