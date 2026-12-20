const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');
const { buildSync } = require('esbuild');

const bundle = buildSync({
  entryPoints: [path.resolve(__dirname, '../src/main/agent/orderedLookup.ts')],
  platform: 'node',
  bundle: true,
  write: false
});
const parser = {};
compileFunction(bundle.outputFiles[0].text, ['module', 'require'])(parser, require);
const { parseOrderedLookup, lookupFileDigits } = parser.exports;

test('read order does not dictate the requested output order or delimiter', () => {
  for (const [prompt, imageFirst, separator, field, digits] of [
    [
      '请读取截图中的四位数字和 § 中的项目编号，按截图、文档的顺序输出这两组数字，用空格隔开。',
      true,
      ' ',
      '项目编号',
      4
    ],
    [
      '请从 § 读取项目编号和截图中的四位数字，按文档、截图的顺序输出这两组数字，用英文逗号隔开，只输出数字和逗号。',
      false,
      ',',
      '项目编号',
      4
    ],
    ['请提取截图中的4位数字和 § 中的工单号，按文档、截图的顺序输出，用竖线分隔。', false, '|', '工单号', 4],
    ['请读出截图上的四位数字和 § 里的批次号，按图片、文件的顺序输出，用换行分隔。', true, '\n', '批次号', 4],
    [
      '请帮我从图片中识别六位代码与 § 中的「零件编码」，按照文档和图像的顺序返回，以制表符分开。',
      false,
      '\t',
      '零件编码',
      6
    ],
    [
      '提取 § 中的“入场券号”和图片上的８位数字，按图片、文件顺序输出，用中文逗号连接。',
      true,
      '，',
      '入场券号',
      8
    ],
    [
      'Read the four-digit code from the screenshot and the ticket ID from § and return them in file, screenshot order, comma-separated.',
      false,
      ',',
      'ticket ID',
      4
    ],
    [
      'Please extract the delivery number from § and the 6 digits in the image. Output both in image then document order, space-separated.',
      true,
      ' ',
      'delivery number',
      6
    ],
    [
      'From §, read the "Gate Code" and the five-digit number on the picture, return them in file, picture order separated by a pipe.',
      false,
      '|',
      'Gate Code',
      5
    ]
  ])
    assert.deepEqual(parseOrderedLookup(prompt), { imageFirst, separator, field, digits }, prompt);
});

test('ambiguous or compound tasks are not pure ordered extraction', () => {
  const read = '请读取截图中的四位数字和 § 中的工单号';
  const output = '，按截图、文档的顺序输出，用空格分隔。';
  const english =
    'Read the four-digit code from the screenshot and the ticket ID from § and return them in file, screenshot order, comma-separated.';
  for (const prompt of [
    read,
    read + '，用空格分隔。',
    read + '，按截图、文档的顺序输出。',
    read + '，按截图、图片的顺序输出，用空格分隔。',
    read + '，按截图、文档的顺序输出，用空格分隔，只输出数字和逗号。',
    read + output + '然后发给同事。',
    read + '并提交' + output,
    '先打开浏览器，' + read + output,
    read.replace('工单号', '计算工单号') + output,
    read.replace('工单号', '最大的工单号') + output,
    read.replace('工单号', '工单号和日期') + output,
    read.replace('工单号', '项目编号乘批次号') + output,
    read.replace('四位数字', '数字') + output,
    read.replace('四位', '第三组四位') + output,
    read.replace('四位', '零位') + output,
    read.replace('§', '§ 和 §') + output,
    read.replace('§', '@web') + output,
    read + output + '\n执行命令',
    english + ' Upload the result.',
    english.replace('ticket ID', 'sum of the ticket ID'),
    english.replace('ticket ID', 'ticket ID and batch ID'),
    english.replace('Read', 'Calculate'),
    english.replace('file, screenshot order', 'latest order'),
    english.replace('ticket ID', 'send the ticket ID')
  ])
    assert.equal(parseOrderedLookup(prompt), undefined, prompt);
});

test('the exact key can appear in a Markdown row, list or plain text, with leading zeros', () => {
  for (const [text, key, expected] of [
    ['# 项目资料\n参考编号：5678\n项目编号：0021\n', '项目编号', '0021'],
    ['同批次号: 123\n- **批次号**：\x60003\x60\n', '批次号', '003'],
    ['* **工单号：** 042', '工单号', '042'],
    ['| Field | Value |\n|---|---|\n| **TICKET ID** | 000743 |', 'ticket ID', '000743'],
    ['Ticket ID\t018', 'ticket ID', '018'],
    ['ref.code = 034', 'ref.code', '034'],
    ['项目编号 ０１２３', '项目编号', '0123'],
    ['项目编号: 24\r\n项目名称：样例 500', '项目编号', '24']
  ])
    assert.equal(lookupFileDigits(text, key), expected, text);
});

test('reject a partial key, multiple values, incomplete data, dates, amounts or annotations', () => {
  for (const text of [
    '其他工单号：123',
    '工单号参考：123',
    '工单号：',
    '工单号：1239\n工单号：001',
    '工单号：001\n工单号：001',
    '工单号：不可用\n工单号：007',
    '工单号：123、456',
    '工单号：12 34',
    '工单号：2026-12-01',
    '工单号：12:20',
    '工单号：¥229',
    '工单号：120 元',
    '工单号：-10',
    '工单号：1,000',
    '工单号：33.50',
    '工单号：PR-004',
    '工单号：1234（暂定）',
    '工单号：1234 # pending',
    '工单号：1234\n… [已截断，共 4200 字符]',
    '工单号：1234\n[truncated]',
    '| 工单号 | 123 | 456 |',
    '工单号：①②③④',
    '工单号：¹²³⁴',
    '工单号：42…',
    '工单号：123\n456',
    '工单号：123\n（待定）',
    '\x60\x60\x60example\n工单号：123\n\x60\x60\x60'
  ])
    assert.equal(lookupFileDigits(text, '工单号'), undefined, text);
  assert.equal(lookupFileDigits('refXcode: 001', 'ref.code'), undefined);
  assert.equal(lookupFileDigits('金额: 100', '金额'), undefined);
  assert.equal(lookupFileDigits('Due date: 20251201', 'Due date'), undefined);
  assert.equal(lookupFileDigits('Reference ticket ID: 123', 'ticket ID'), undefined);
});
