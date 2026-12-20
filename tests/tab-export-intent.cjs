const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');
const { buildSync } = require('esbuild');

const bundle = buildSync({
  entryPoints: [path.resolve(__dirname, '../src/main/agent/tabExportIntent.ts')],
  platform: 'node',
  bundle: true,
  write: false
});
const api = {};
compileFunction(bundle.outputFiles[0].text, ['module', 'require'])(api, require);
const { parseTabExport } = api.exports;

test('page exports keep the requested columns, exact filter and single workbook name', () => {
  for (const prompt of [
    '把当前表格中状态为待发货的订单号和金额导出为待发货.xlsx',
    '请导出当前表格中状态为待发货的订单号和金额为待发货.xlsx'
  ]) {
    assert.deepEqual(
      parseTabExport(prompt),
      {
        lookup: {
          scope: { kind: 'list', filter: { label: '状态', value: '待发货' } },
          labels: ['订单号', '金额']
        },
        filename: '待发货.xlsx'
      },
      prompt
    );
  }
  assert.deepEqual(parseTabExport('请把当前网页的订单号和状态导出成 Excel'), {
    lookup: { scope: { kind: 'list' }, labels: ['订单号', '状态'] }
  });
  for (const prompt of [
    '请列出当前表格的设备号和区域，并保存为 Excel',
    '把已授权的标签页中的设备号、区域另存为 Excel 工作簿。',
    '请从当前页面的表格中提取设备号和区域并导出为 Excel'
  ]) {
    assert.deepEqual(
      parseTabExport(prompt),
      { lookup: { scope: { kind: 'list' }, labels: ['设备号', '区域'] } },
      prompt
    );
  }
  assert.deepEqual(parseTabExport('请把当前表格中库存为零的商品名称导出为“库存 2.xlsx”'), {
    lookup: { scope: { kind: 'list', filter: { label: '库存', value: '零' } }, labels: ['商品名称'] },
    filename: '库存 2.xlsx'
  });
  assert.deepEqual(parseTabExport('把当前表格中是否发货为是的订单号导出为订单导出.xlsx'), {
    lookup: { scope: { kind: 'list', filter: { label: '是否发货', value: '是' } }, labels: ['订单号'] },
    filename: '订单导出.xlsx'
  });
  assert.deepEqual(
    parseTabExport('Export ID and Total from the current table where Status is Paid to sales.xlsx'),
    {
      lookup: {
        scope: { kind: 'list', filter: { label: 'Status', value: 'Paid' } },
        labels: ['ID', 'Total']
      },
      filename: 'sales.xlsx'
    }
  );
});

test('explicit record keys preserve order without broadening into a list', () => {
  assert.deepEqual(parseTabExport('请查一下订单 A-17 和 A-18 的状态并保存为订单.xlsx'), {
    lookup: { scope: { kind: 'records', entity: '订单', keys: ['A-17', 'A-18'] }, labels: ['状态'] },
    filename: '订单.xlsx'
  });
  assert.deepEqual(parseTabExport('把当前网页上订单 A-18 的状态和金额导出成 Excel'), {
    lookup: { scope: { kind: 'records', entity: '订单', keys: ['A-18'] }, labels: ['状态', '金额'] }
  });
});

test('only explicit all-page table requests opt in and preserve the exact query', () => {
  for (const prompt of [
    '把当前表格所有页面中状态为待发货的订单号和金额导出为待发货.xlsx',
    '请导出当前表格所有页面中状态为待发货的订单号和金额为待发货.xlsx',
    '把已授权网页上的表格的全部分页中状态为待发货的订单号和金额导出为待发货.xlsx'
  ]) {
    assert.deepEqual(
      parseTabExport(prompt),
      {
        lookup: {
          scope: { kind: 'list', filter: { label: '状态', value: '待发货' } },
          labels: ['订单号', '金额']
        },
        filename: '待发货.xlsx',
        pagination: true
      },
      prompt
    );
  }
  assert.deepEqual(parseTabExport('请把当前表格的全部分页导出为Excel'), {
    lookup: { scope: { kind: 'list' }, labels: [] },
    pagination: true
  });
  assert.deepEqual(parseTabExport('把当前表格中所有页面的订单号导出为 Excel'), {
    lookup: { scope: { kind: 'list' }, labels: ['订单号'] },
    pagination: true
  });
  assert.deepEqual(parseTabExport('把当前表格所有页面中状态为不合格的类别导出为 Excel'), {
    lookup: { scope: { kind: 'list', filter: { label: '状态', value: '不合格' } }, labels: ['类别'] },
    pagination: true
  });
  assert.deepEqual(parseTabExport('把当前表格的订单号和金额跨页导出为订单.xlsx'), {
    lookup: { scope: { kind: 'list' }, labels: ['订单号', '金额'] },
    filename: '订单.xlsx',
    pagination: true
  });
  assert.deepEqual(parseTabExport('Export ID and Total from all pages of the current table to orders.xlsx'), {
    lookup: { scope: { kind: 'list' }, labels: ['ID', 'Total'] },
    filename: 'orders.xlsx',
    pagination: true
  });
  assert.deepEqual(parseTabExport('Export all pages from the current table to sales.xlsx'), {
    lookup: { scope: { kind: 'list' }, labels: [] },
    filename: 'sales.xlsx',
    pagination: true
  });
  assert.deepEqual(
    parseTabExport('Export ID from all pages of the current table where Status is Paid to Excel'),
    {
      lookup: { scope: { kind: 'list', filter: { label: 'Status', value: 'Paid' } }, labels: ['ID'] },
      pagination: true
    }
  );
});

test('explicit scrolling exports preserve projection, exact filter and destination without pagination', () => {
  for (const prompt of [
    '请把当前表格的订单号和金额滚动导出为订单.xlsx',
    '滚动导出当前表格的订单号和金额为订单.xlsx',
    '把当前虚拟化表格的所有行中的订单号和金额导出为订单.xlsx'
  ]) {
    assert.deepEqual(
      parseTabExport(prompt),
      {
        lookup: { scope: { kind: 'list' }, labels: ['订单号', '金额'] },
        filename: '订单.xlsx',
        scrollRows: true
      },
      prompt
    );
  }
  for (const prompt of [
    '把当前滚动表格中状态为待发货的订单号和金额导出为发货.xlsx',
    '请滚动导出当前表格中状态为待发货的订单号和金额为发货.xlsx'
  ]) {
    assert.deepEqual(
      parseTabExport(prompt),
      {
        lookup: {
          scope: { kind: 'list', filter: { label: '状态', value: '待发货' } },
          labels: ['订单号', '金额']
        },
        filename: '发货.xlsx',
        scrollRows: true
      },
      prompt
    );
  }
  assert.deepEqual(parseTabExport('Export ID and Total from the entire scrolling table to orders.xlsx'), {
    lookup: { scope: { kind: 'list' }, labels: ['ID', 'Total'] },
    filename: 'orders.xlsx',
    scrollRows: true
  });
  assert.deepEqual(
    parseTabExport('Export ID from all rows of the current virtualized table where State is Paid to Excel'),
    {
      lookup: { scope: { kind: 'list', filter: { label: 'State', value: 'Paid' } }, labels: ['ID'] },
      scrollRows: true
    }
  );
});

test('explicit scrolling and virtualized tables can request every row and column', () => {
  for (const prompt of [
    '把当前滚动表格的全部记录导出为 Excel',
    '请将已授权网页上的虚拟滚动表格的所有行导出为 Excel',
    '请把当前表格滚动导出为 Excel',
    'Export all rows from the current scrolling table to Excel',
    'Please export the entire virtualized table as Excel',
    'Export all records of the virtualized table to Excel'
  ]) {
    assert.deepEqual(
      parseTabExport(prompt),
      { lookup: { scope: { kind: 'list' }, labels: [] }, scrollRows: true },
      prompt
    );
  }
});

test('scrolling exports reject partial ranges, negations, compounds and mixed navigation', () => {
  for (const prompt of [
    '把当前表格的滚动导出为 Excel',
    '把当前表格的订单号和滚动导出为 Excel',
    '把当前表格的自动滚动导出为 Excel',
    '把当前表格的虚拟滚动导出为 Excel',
    '把当前表格的订单号别滚动导出为 Excel',
    '把当前表格的订单号不允许滚动导出为 Excel',
    '不要把当前滚动表格的全部记录导出为 Excel',
    '把当前网页的订单号滚动导出为 Excel',
    '把当前滚动表格中订单 A-17 的状态导出为 Excel',
    '把当前滚动表格的前3行导出为 Excel',
    '把当前虚拟化表格的2到4行导出为 Excel',
    '把当前表格的可见记录滚动导出为 Excel',
    '把当前滚动表格中显示的记录导出为 Excel',
    '把当前滚动表格的首屏记录导出为 Excel',
    '把当前滚动表格中状态为待发货且金额为零的订单号导出为 Excel',
    '把当前表格的订单号和所有列滚动导出为 Excel',
    '把当前表格的订单号滚动导出为 Excel 再点击下一页',
    '把当前滚动表格的订单号排序并导出为 Excel',
    '把当前滚动表格的订单号跨页导出为 Excel',
    '把当前表格所有页面的订单号滚动导出为 Excel',
    '把当前表格的订单号滚动跨页导出为 Excel',
    '把当前滚动表格的所有页面导出为 Excel',
    'Export all pages of the current scrolling table to Excel',
    'Export ID from all pages of the current virtualized table to Excel',
    'Export rows 2-5 from the entire scrolling table to Excel',
    'Export the first 3 rows from the virtualized table to Excel',
    'Export all visible rows from the current scrolling table to Excel',
    'Export no rows from the virtualized table to Excel',
    'Export one row from the current scrolling table to Excel',
    'Export ID and click Next from the scrolling table to Excel',
    'Export ID from the entire scrolling table to Excel and email it',
    'Do not export the entire scrolling table to Excel'
  ]) {
    const result = parseTabExport(prompt);
    assert.ok(
      !result || (result.clarification && !result.lookup && !result.pagination && !result.scrollRows),
      prompt
    );
  }
});

test('scrolling words in ordinary columns, filters and filenames do not expand the read', () => {
  assert.deepEqual(parseTabExport('把当前表格的全部记录导出为滚动导出.xlsx'), {
    lookup: { scope: { kind: 'list' }, labels: [] },
    filename: '滚动导出.xlsx'
  });
  assert.deepEqual(parseTabExport('把当前表格中状态为滚动的编号和滚动次数导出为 Excel'), {
    lookup: {
      scope: { kind: 'list', filter: { label: '状态', value: '滚动' } },
      labels: ['编号', '滚动次数']
    }
  });
  assert.deepEqual(
    parseTabExport('Export Scrolling from the current table to "entire scrolling table.xlsx"'),
    {
      lookup: { scope: { kind: 'list' }, labels: ['Scrolling'] },
      filename: 'entire scrolling table.xlsx'
    }
  );
});

test('all visible rows and page words in filenames keep the single-page default', () => {
  assert.deepEqual(parseTabExport('把当前表格的所有行导出为全部分页.xlsx'), {
    lookup: { scope: { kind: 'list' }, labels: [] },
    filename: '全部分页.xlsx'
  });
  assert.deepEqual(parseTabExport('Export all rows from the current table to "all pages.xlsx"'), {
    lookup: { scope: { kind: 'list' }, labels: [] },
    filename: 'all pages.xlsx'
  });
});

test('only explicit tables or records request all visible columns', () => {
  for (const prompt of [
    '把当前表格导出为 Excel',
    '将当前网页上的表格存成 Excel',
    'Please export the current table as Excel'
  ]) {
    assert.deepEqual(parseTabExport(prompt), { lookup: { scope: { kind: 'list' }, labels: [] } }, prompt);
  }
  assert.deepEqual(parseTabExport('把当前网页中状态为待发货的记录导出为 Excel'), {
    lookup: { scope: { kind: 'list', filter: { label: '状态', value: '待发货' } }, labels: [] }
  });
});

test('chat follow-ups, unrelated work, negations and questions do not request a fresh export', () => {
  for (const prompt of [
    '把上面的表格保存成订单.xlsx',
    '把刚才查询订单 A-17 的状态保存成订单.xlsx',
    '把刚才的结果存成 Excel',
    '把这个表格导出为 Excel',
    '导出为 Excel',
    '请列出当前表格的订单号和金额',
    '把当前网页保存为 PDF',
    '请告诉我如何把当前表格导出为 Excel',
    '不要把当前表格导出为 Excel',
    '不要把当前表格所有页面的记录导出为 Excel',
    '把当前表格的订单号不要跨页导出为订单.xlsx',
    '把当前表格的全部分页导出为 Excel 吗？',
    'Never export ID from all pages of the current table to Excel',
    '把当前表格导出为 Excel 吗？',
    'Export this table to sales.xlsx',
    'Save the previous table as report.xlsx',
    'How can I save the current table as Excel?',
    'Do not export the current table as Excel'
  ]) {
    assert.equal(parseTabExport(prompt), undefined, prompt);
  }
});

test('partial, conflicting or compound pagination never produces a fresh lookup', () => {
  for (const prompt of [
    '把当前表格前3页导出为 Excel',
    '把当前表格前 N 页跨页导出为 Excel',
    '把当前表格所有页面的前2行导出为 Excel',
    '把当前表格的前两页跨页导出为 Excel',
    '把当前表格第 2 页的订单号导出为 Excel',
    '把当前表格的部分分页导出为 Excel',
    '把当前表格的订单号不跨页导出为 Excel',
    '把当前表格的订单号不允许跨页导出为 Excel',
    '把当前表格的订单号别跨页导出为 Excel',
    '把当前表格所有页面的订单号别导出为 Excel',
    '把当前网页的所有页面导出为 Excel',
    '把当前表格中状态为所有页面的订单号导出为 Excel',
    '把当前表格的全部分页的部分行导出为 Excel',
    '把当前表格所有页面的金额是多少导出为 Excel',
    '把当前表格所有页面的订单号和所有列导出为 Excel',
    '把当前表格所有页面中订单 A-17 的状态导出为 Excel',
    '把当前表格所有页面中状态为已发货且金额为零的订单号导出为 Excel',
    '把当前表格所有页面的订单号跨页导出为 Excel',
    '把当前表格所有页面的金额排序并导出为 Excel',
    '把当前表格的全部分页导出为 Excel 后发送给同事',
    'Export ID from the first 3 pages of the current table to Excel',
    'Export ID from all pages of the current tab to Excel',
    'Export data from all pages of the current table to Excel',
    'Export ID and print from all pages of the current table to Excel',
    'Export ID from all pages of the current table to sales.xlsx and email it'
  ]) {
    const result = parseTabExport(prompt);
    assert.ok(result?.clarification && !result.lookup && !result.pagination, prompt);
  }
});

test('ambiguous page scope, compound commands and invalid destinations require clarification', () => {
  for (const prompt of [
    '把当前网页导出为 Excel',
    '把当前表格的部分列导出为 Excel',
    '把当前表格的导出为 Excel',
    '把当前网页中的数据导出为 Excel',
    '把当前表格中的待发货的记录导出为 Excel',
    '把当前表格中状态为待发货的导出为 Excel',
    '把当前表格中状态为待发货且区域为北区的记录导出为 Excel',
    '把当前表格中状态不为已发货的记录导出为 Excel',
    '把当前表格中状态为待发货的订单号和所有列导出为 Excel',
    '把当前网页中的全站记录导出为 Excel',
    '把当前表格的金额按降序排序并导出为 Excel',
    '把当前表格的订单号和订单号导出为 Excel',
    '把当前表格的密码和令牌导出为 Excel',
    '把当前表格的订单号导出为 Excel 后发送给同事',
    '把当前表格的订单号导出为 a.xlsx和b.xlsx',
    '把当前表格导出为 ../outside.xlsx',
    '把当前表格导出为“未配对.xlsx',
    'Export data from the current page as Excel',
    'Save all data from the current table as Excel',
    'Export ID from the current table where State is Paid and City is Rome to sales.xlsx',
    'Export ID from the current table to sales.xlsx and email it'
  ]) {
    const result = parseTabExport(prompt);
    assert.ok(result?.clarification && !result.lookup, prompt);
  }
});
