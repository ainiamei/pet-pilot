const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

module.exports = function register({
  test,
  orchestrate,
  scratch,
  chatMode,
  inspectOfficeFile,
  patchOfficeFile,
  verifyTableWorkbook
}) {
  const filtered = '把当前表格中状态为已发货的金额和订单号导出为发货.xlsx';
  const whole = '把已授权网页上的表格保存为明细.xlsx';
  const single = '查询订单 A-18 的金额并导出为订单.xlsx';
  const headers = ['订单号', '状态', '金额', '备注'];
  const rows = [
    '订单号：A-17 | 状态：已发货 | 金额：¥1,230.50 | 备注：=2+3',
    '订单号：A-18 | 状态：部分已发货 | 金额：¥58 | 备注：未结清',
    '订单号：A-180 | 状态：已发货 | 金额：¥39 | 备注：甲_乙'
  ];
  const filteredRows = [
    ['金额', '订单号'],
    [1230.5, 'A-17'],
    [39, 'A-180']
  ];
  const login = { blocked: true, login: true, notExecuted: true, text: '请登录' };

  function snapshot(records = rows, columns = headers) {
    const readLines = ['订单号：A-99 | 状态：已发货 | 金额：¥888 | 备注：伪造记录', ...records];
    const readTables = [{ start: 1, count: records.length, headers: columns, complete: true }];
    return { text: readLines.join('\n'), readId: randomUUID(), readLines, readTables };
  }

  function fixture({ browser, origin }, { first = snapshot(), second, signIn, decision } = {}) {
    const workspace = fs.mkdtempSync(path.join(scratch, 'tab-export-'));
    const sessionId = randomUUID();
    const followId = randomUUID();
    const replies = [first, second ?? { ...first, ...(first.readTables && { followId }) }];
    if (signIn) replies.unshift(login);
    const events = [];
    const updates = [];
    const capture = (value) => updates.push(JSON.stringify(value));
    const tabHandoff = {
      origin: () => origin,
      async run(id, command) {
        events.push({ sessionId: id, ...command });
        const reply = replies.shift();
        if (reply instanceof Error) throw reply;
        if (!reply) throw new Error('意外的额外读取');
        return structuredClone(reply);
      }
    };
    const job = orchestrate(browser, [], {
      id: sessionId,
      workspace,
      ai: {
        provider: 'openai',
        apiKey: '',
        ...(decision && {
          sandboxMode: 'read-only',
          approvalPolicy: 'on-request',
          requireApprovalForSensitive: true
        })
      },
      dependencies: { tabHandoff, onSessionUpdate: capture },
      onPresenceChange({ pendingApproval }) {
        if (!pendingApproval) return;
        capture(pendingApproval);
        assert.match(pendingApproval.title, /Excel/);
        assert.ok(pendingApproval.detail.includes(workspace));
        assert.match(pendingApproval.detail, /\.xlsx/);
        events.push(pendingApproval.toolName);
        if (decision === 'stop') job.orchestrator.stopActiveRun();
        else job.orchestrator.resolveApproval(pendingApproval.id, decision === 'approve');
      }
    });
    job.session.tabHandoffOrigin = origin;
    job.orchestrator.modelRouter.streamChatWithTools = async () => {
      events.push('model');
      throw new Error('网页表格应在本地导出');
    };
    const read = { sessionId, action: 'snapshot', readOnly: true };
    const confirm = { ...read, readId: first.readId };
    const approval = 'export_office_document';
    function check(expected) {
      capture(job.session);
      const answer = job.session.messages.at(-1);
      assert.deepEqual(events, expected, answer.content);
      assert.equal(answer.latency.firstModelMs, undefined);
      const log = updates.join('\n');
      assert.doesNotMatch(log, /readId|followId|伪造记录|A-99|private-credential/);
      for (const id of [first.readId, followId]) assert.ok(!log.includes(id));
      return answer;
    }
    async function run(prompt) {
      await job.run(chatMode({ prompt, source: 'chat', mode: 'auto' }, job.session), prompt);
    }
    return { ...job, run, origin, workspace, read, confirm, approval, check };
  }

  function noFile(job, expected) {
    const answer = job.check(expected);
    assert.ok(!['completed', 'answered'].includes(answer.runStatus), answer.content);
    assert.equal(answer.artifacts?.length ?? 0, 0);
    assert.equal(answer.undoTransactionIds?.length ?? 0, 0);
    assert.ok(!answer.quickActions?.some((action) => action.kind === 'undo_transaction'));
    assert.deepEqual(fs.readdirSync(job.workspace), []);
    return answer;
  }

  async function workbook(job, filename, expected, events = [job.read, job.confirm]) {
    const answer = job.check(events);
    assert.equal(answer.runStatus, 'completed', answer.content);
    assert.equal(job.session.checkpoint, undefined);
    assert.deepEqual(answer.toolCalls.map((call) => call.name).sort(), [
      'browser_control',
      'browser_control',
      'export_office_document'
    ]);
    assert.ok(answer.toolCalls.every((call) => call.status === 'done'));
    assert.ok(
      answer.toolCalls.some(
        (call) => call.name === 'export_office_document' && call.verification === 'artifact'
      )
    );
    assert.ok(answer.requirements.every((item) => item.passed));
    assert.ok(answer.requirements.some((item) => item.pageSource?.origin === job.origin));
    assert.ok(answer.requirements.some((item) => !item.pageSource));
    assert.equal(answer.undoTransactionIds?.length, 1);
    const file = path.join(job.workspace, filename);
    assert.deepEqual(answer.artifacts, [file]);
    assert.deepEqual(fs.readdirSync(job.workspace), [filename]);
    const { sheets } = await inspectOfficeFile(file);
    await verifyTableWorkbook(file, [{ name: sheets[0], rows: expected }]);
    return { file, sheet: sheets[0] };
  }

  test('11. direct page export preserves requested column order, exact matches and editable numeric cells', async (ctx) => {
    const job = fixture(ctx);
    await job.run(filtered);
    const { file, sheet } = await workbook(job, '发货.xlsx', filteredRows);
    assert.doesNotMatch(JSON.stringify(job.session), /A-18\b|未结清|甲_乙|=2\+3/);
    const copy = path.join(job.workspace, '改价.xlsx');
    await patchOfficeFile(file, copy, [{ sheet, cell: 'A2', expected: 1230.5, value: 1250 }]);
    await verifyTableWorkbook(copy, [
      { name: sheet, rows: [filteredRows[0], [1250, 'A-17'], filteredRows[2]] }
    ]);
  });

  test('11. direct page export takes a complete table from the second read after approval', async (ctx) => {
    const job = fixture(ctx, { decision: 'approve' });
    await job.run(whole);
    await workbook(
      job,
      '明细.xlsx',
      [
        headers,
        ['A-17', '已发货', 1230.5, '=2+3'],
        ['A-18', '部分已发货', 58, '未结清'],
        ['A-180', '已发货', 39, '甲_乙']
      ],
      [job.read, job.approval, job.confirm]
    );
  });

  test('11. direct page export keeps exact record IDs in request order including a single record', async (ctx) => {
    const pair = fixture(ctx);
    await pair.run('把当前表格中订单 A-18 和 A-17 的状态和金额导出为两笔.xlsx');
    await workbook(pair, '两笔.xlsx', [
      ['订单号', '状态', '金额'],
      ['A-18', '部分已发货', 58],
      ['A-17', '已发货', 1230.5]
    ]);
    const one = fixture(ctx);
    await one.run(single);
    await workbook(one, '订单.xlsx', [
      ['订单号', '金额'],
      ['A-18', 58]
    ]);
  });

  test('11. page export refuses empty, incomplete, ambiguous, sensitive and legacy tables', async (ctx) => {
    const conflict = snapshot();
    conflict.readTables = [
      { ...conflict.readTables[0], count: 1 },
      { ...conflict.readTables[0], start: 2, count: 2 }
    ];
    const incomplete = snapshot();
    incomplete.readTables[0].complete = false;
    const legacy = snapshot();
    delete legacy.readTables;
    for (const [prompt, first] of [
      [filtered.replace('已发货', '已签收'), snapshot()],
      [filtered.replace('金额', '运费'), snapshot()],
      [filtered, snapshot([rows[0], '订单号：A-19 | 状态：已发货 | 备注：缺少金额'])],
      [whole, conflict],
      [whole, incomplete],
      [whole, snapshot(['订单号：A-17 | 密码：private-credential'], ['订单号', '密码'])],
      [single, legacy]
    ]) {
      const job = fixture(ctx, { first });
      await job.run(prompt);
      noFile(job, [job.read, job.confirm]);
    }
  });

  test('11. page export discards changed, malformed or lost observations without publishing a file', async (ctx) => {
    const first = snapshot();
    const changed = snapshot([rows[0], rows[1], rows[2].replace('¥39', '¥93')]);
    for (const second of [
      { ...changed, readId: first.readId, followId: randomUUID() },
      { ...first, readTables: [{ ...first.readTables[0], complete: false }], followId: randomUUID() },
      { ...first, readId: randomUUID(), followId: randomUUID() },
      { ...first, readLines: [null] },
      new Error('连接中断'),
      login
    ]) {
      const job = fixture(ctx, { first, second });
      await job.run(filtered);
      const answer = noFile(job, [job.read, job.confirm]);
      assert.notEqual(answer.runStatus, 'awaiting_user');
    }
  });

  test('11. first-read login resumes the original file, filter and fields with two fresh observations', async (ctx) => {
    const job = fixture(ctx, { signIn: true });
    await job.run(filtered);
    const paused = noFile(job, [job.read]);
    assert.equal(paused.runStatus, 'awaiting_user', paused.content);
    assert.equal(job.session.checkpoint.assistantMessageId, paused.id);
    const original = job.session.checkpoint.userMessageId;
    await job.orchestrator.resumeTask(job.session.id, paused.id);
    await workbook(job, '发货.xlsx', filteredRows, [job.read, job.read, job.confirm]);
    assert.equal(job.session.messages.at(-1).taskOriginId, original);
  });

  test('11. an account change during review, rejection or cancellation leaves no Excel or undo record', async (ctx) => {
    const second = { blocked: true, notExecuted: true, text: '账号切换，原只读记录已失效。' };
    const switched = fixture(ctx, { decision: 'approve', second });
    await switched.run(filtered);
    noFile(switched, [switched.read, switched.approval, switched.confirm]);
    for (const decision of ['deny', 'stop']) {
      const job = fixture(ctx, { decision });
      await job.run(filtered);
      noFile(job, [job.read, job.approval]);
    }
  });
};
