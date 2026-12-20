const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const JSZip = require('jszip');

module.exports = function register({
  test,
  orchestrate,
  scratch,
  chatTableRequest,
  chatMode,
  exportMarkdownDocument,
  inspectOfficeFile,
  getSharedUndoLedger,
  patchOfficeFile,
  verifyTableWorkbook
}) {
  const markdown = [
    '## 收款',
    '| 编号 | 金额 | 返还比例 | 备注 |',
    '| --- | ---: | ---: | --- |',
    '| 0012 | ¥1,230.00 | 12.5% | =2+3 |',
    '| 123456789012345678 | -50 | 0.8% | 甲\\|乙 |',
    '',
    '## 地区',
    '| 地区 | 数量 |',
    '| --- | ---: |',
    '| 华南 | 3 |',
    '| 华北 | 1 |'
  ].join('\n');
  const workspaceFor = () => fs.mkdtempSync(path.join(scratch, 'tables-'));
  const values = async (file, sheet) => {
    const { cells } = await inspectOfficeFile(file, { sheet });
    assert.ok(cells.every((cell) => cell.formula === undefined));
    return cells.map((cell) => cell.value);
  };
  function withTable(browser, options = {}, overrides = {}) {
    const job = orchestrate(browser, [], { id: randomUUID(), workspace: workspaceFor(), ...options });
    job.session.messages.push({
      role: 'assistant',
      id: randomUUID(),
      runStatus: 'answered',
      content: markdown,
      ...overrides
    });
    return job;
  }

  test('11. Excel follow-up saves only the visible verified browser answer without rereading a changed page or calling any model', async ({
    browser,
    origin
  }) => {
    const workspace = workspaceFor();
    const headers = ['订单号', '状态', '金额', '联系人'];
    const readLines = [
      '订单号：R-87 | 状态：已发货 | 金额：¥29 | 联系人：陈叔',
      '订单号：R-44 | 状态：待发货 | 金额：¥49 | 联系人：张姐'
    ];
    const snapshot = {
      readId: randomUUID(),
      readLines,
      readTables: [{ start: 0, count: 2, headers, complete: true }],
      text: readLines.join('\n')
    };
    let reads = 0;
    const job = orchestrate(browser, [], {
      id: randomUUID(),
      workspace,
      ai: { provider: 'openai', apiKey: '' },
      dependencies: {
        tabHandoff: {
          origin: () => origin,
          run: async () => {
            reads++;
            assert.ok(reads <= 2);
            return reads === 1 ? snapshot : { ...snapshot, followId: randomUUID() };
          }
        }
      }
    });
    job.session.tabHandoffOrigin = origin;
    const first = (await job.run('computer_use', '请列出当前表格的订单号和金额')).messages.at(-1);
    assert.equal(first.runStatus, 'completed', first.content);
    snapshot.readLines.length = 0;
    const prompt = '把刚才的结果存成 Excel';
    const answer = (
      await job.run(chatMode({ prompt, mode: 'auto', source: 'chat' }, job.session), prompt)
    ).messages.at(-1);
    assert.equal(answer.runStatus, 'completed', answer.content);
    assert.equal(reads, 2);
    assert.equal(answer.latency.firstModelMs, undefined);
    assert.equal(answer.toolCalls[0].verification, 'artifact');
    assert.equal(answer.requirements[0].passed, true);
    assert.doesNotMatch(JSON.stringify(answer), /陈叔|张姐|readId|followId|R-44/);
    const file = path.join(workspace, '表格.xlsx');
    assert.deepEqual(answer.artifacts, [file]);
    const { sheets } = await inspectOfficeFile(file);
    assert.equal(sheets.length, 1);
    assert.deepEqual(await values(file, sheets[0]), ['订单号', '金额', 'R-87', 29, 'R-44', 49]);
    const undo = answer.quickActions.find((action) => action.kind === 'undo_transaction');
    assert.equal(getSharedUndoLedger(scratch).rollback(undo.undoTxId).ok, true);
    assert.deepEqual(fs.readdirSync(workspace), []);
  });

  test('11. Excel exports retain sheet order, exact identifiers and currency, percentages, escaped pipes and inert formulas', async ({
    browser
  }) => {
    const job = withTable(browser);
    const file = path.join(job.session.workspaceDir, '收款明细.xlsx');
    const prompt = '请把上面的表格导出为收款明细.xlsx';
    const answer = (
      await job.run(chatMode({ source: 'chat', mode: 'auto', prompt }, job.session), prompt)
    ).messages.at(-1);
    assert.equal(answer.runStatus, 'completed', answer.content);
    assert.deepEqual(answer.artifacts, [file]);
    assert.deepEqual((await inspectOfficeFile(file)).sheets, ['收款', '地区']);
    assert.deepEqual(await values(file, '收款'), [
      '编号',
      '金额',
      '返还比例',
      '备注',
      '0012',
      1230,
      0.125,
      '=2+3',
      '123456789012345678',
      -50,
      0.008,
      '甲|乙'
    ]);
    assert.deepEqual(await values(file, '地区'), ['地区', '数量', '华南', 3, '华北', 1]);
    const zip = await JSZip.loadAsync(fs.readFileSync(file), { checkCRC32: true });
    const xml = await zip.file('xl/worksheets/sheet1.xml').async('string');
    assert.match(xml, /autoFilter/);
    assert.match(xml, /state="frozen"/);
    assert.doesNotMatch(xml, /<f[ >]/);
    assert.match(await zip.file('xl/styles.xml').async('string'), /0\.0%/);
    const edited = path.join(job.session.workspaceDir, 'edited.xlsx');
    await patchOfficeFile(file, edited, [{ sheet: '地区', cell: 'B3', value: 7, expected: 1 }]);
    assert.equal((await values(edited, '地区')).at(-1), 7);
    assert.equal((await values(file, '地区')).at(-1), 1);
  });

  test('11. Excel selection via chat and reply export refers to the same visible table and rejects missing indexes', async ({
    browser
  }) => {
    const job = withTable(browser);
    const workspace = job.session.workspaceDir;
    fs.writeFileSync(path.join(workspace, '表格.xlsx'), 'old');
    const reply = (await job.run('auto', '把上面第二张表保存为 Excel')).messages.at(-1);
    assert.equal(reply.runStatus, 'completed', reply.content);
    const file = path.join(workspace, '表格 (2).xlsx');
    assert.deepEqual(reply.artifacts, [file]);
    assert.deepEqual((await inspectOfficeFile(file)).sheets, ['地区']);
    assert.equal(fs.readFileSync(path.join(workspace, '表格.xlsx'), 'utf8'), 'old');
    const save = (index, name, extra = {}) =>
      exportMarkdownDocument({
        title: 'test',
        markdown,
        format: 'xlsx',
        tableIndex: index,
        outputPath: path.join(workspace, name),
        ...extra
      });
    const selected = await save(1, 'second');
    assert.equal(selected.ok, true, selected.error);
    assert.equal(selected.filePath, path.join(workspace, 'second.xlsx'));
    assert.deepEqual((await inspectOfficeFile(selected.filePath)).sheets, ['地区']);
    assert.deepEqual(await values(file, '地区'), await values(selected.filePath, '地区'));
    await assert.rejects(
      verifyTableWorkbook(file, [
        {
          name: '地区',
          rows: [
            ['地区', '数量'],
            ['华南', 1],
            ['华北', 3]
          ]
        }
      ]),
      /B2/
    );
    for (const index of [-1, 0.5, 2]) assert.equal((await save(index, 'missing')).ok, false);
    assert.equal((await save(0, 'second.xlsx')).ok, false);
    assert.equal((await save(undefined, 'missing', { markdown: '没有表格' })).ok, false);
    assert.equal((await save(undefined, 'missing', { signal: AbortSignal.abort() })).ok, false);
    assert.equal((await save(undefined, 'missing.xlsx', { format: 'csv' })).ok, false);
    assert.deepEqual(fs.readdirSync(workspace).sort(), ['second.xlsx', '表格 (2).xlsx', '表格.xlsx'].sort());
  });

  test('11. Excel follow-ups refuse ambiguous commands, partial or stale evidence, unsafe paths, blocked writes and late collisions', async ({
    browser
  }) => {
    for (const prompt of [
      '把表格导出为 Excel 再发给同事',
      '请解释如何将表格保存成 Excel',
      '别把数据转成 Excel',
      '导出当前页面到 Excel',
      '重新查一遍数据并保存成表格.xlsx',
      '把表格按金额排序保存到订单.xlsx',
      '把第一个表复制给我',
      '修改报价.xlsx'
    ]) {
      assert.equal(chatTableRequest(prompt), undefined, prompt);
    }
    assert.ok(chatTableRequest('请直接导出为 Excel'));
    assert.equal(chatTableRequest('刚才导出为 Excel'), undefined);
    assert.equal(chatTableRequest('Save the previous table as report.xlsx').filename, 'report.xlsx');
    for (const [prompt, source, ai] of [
      ['将表格导出为 ../outside.xlsx'],
      ['把上面的表格保存成 CON.xlsx'],
      ['把上一条结果保存为 Excel', { runStatus: 'partially_completed' }],
      ['把上一条结果保存为 Excel', { requirements: [{ label: '漏项', passed: false }] }],
      ['将数据保存为 Excel', { inherited: true }],
      ['将数据保存为 Excel', { lookupCheck: 'ambiguous' }],
      ['将数据保存为 Excel', { content: '最新回复没有表格' }],
      ['把表格存到 Excel', {}, { sandboxMode: 'read-only', approvalPolicy: 'never' }]
    ]) {
      const job = withTable(browser, { ai }, source);
      const result = (await job.run('auto', prompt)).messages.at(-1);
      assert.equal(result.runStatus, 'needs_verification', result.content);
      assert.equal(result.undoTransactionIds, undefined);
      assert.equal(result.artifacts, undefined);
      assert.deepEqual(fs.readdirSync(job.session.workspaceDir), []);
    }
    let approvals = 0;
    const job = withTable(browser, {
      ai: { sandboxMode: 'read-only', approvalPolicy: 'on-request', requireApprovalForSensitive: true },
      onPresenceChange: ({ pendingApproval }) => {
        if (!pendingApproval) return;
        approvals++;
        fs.writeFileSync(path.join(job.session.workspaceDir, 'late.xlsx'), 'created during review');
        job.orchestrator.resolveApproval(pendingApproval.id, true);
      }
    });
    const result = (await job.run('auto', '将表格另存为 late.xlsx')).messages.at(-1);
    assert.equal(approvals, 1, result.content);
    assert.equal(result.runStatus, 'needs_verification', result.content);
    assert.equal(result.undoTransactionIds, undefined);
    assert.equal(
      fs.readFileSync(path.join(job.session.workspaceDir, 'late.xlsx'), 'utf8'),
      'created during review'
    );
  });

  test('11. the standard model tool delivers an editable Excel workbook and proves the requested file', async ({
    browser
  }) => {
    const workspace = workspaceFor();
    const job = orchestrate(
      browser,
      [
        (_messages, tools) => {
          assert.ok(
            tools
              .find((tool) => tool.function.name === 'export_office_document')
              .function.parameters.properties.format.enum.includes('xlsx')
          );
          return [
            ['export_office_document', { title: '区域', format: 'xlsx', outputPath: 'ledger', markdown }]
          ];
        },
        '已保存工作簿。'
      ],
      { workspace }
    );
    const answer = (await job.run('auto', '请根据收款和地区数据创建 ledger.xlsx')).messages.at(-1);
    assert.equal(answer.runStatus, 'completed', answer.content);
    assert.deepEqual((await inspectOfficeFile(path.join(workspace, 'ledger.xlsx'))).sheets, ['收款', '地区']);
  });
};
