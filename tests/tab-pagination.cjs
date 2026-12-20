const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

module.exports = function register({
  test,
  scratch,
  orchestrate,
  chatMode,
  inspectOfficeFile,
  verifyTableWorkbook
}) {
  const prompt = '把当前表格所有页面中状态为待发货的金额导出为待发货.xlsx';
  const first = { action: 'snapshot', readOnly: true, pagination: true };
  const login = { blocked: true, login: true, text: '请登录' };

  function pair(index, rows, total = 3) {
    const readLines = rows.map(
      ([id, status, amount]) =>
        '订单号：' + id + ' | 状态：' + status + ' | 金额：¥' + amount + ' | 备注：内部数据'
    );
    const observation = {
      readId: randomUUID(),
      text: readLines.join('\n'),
      readLines,
      readTables: [
        { start: 0, count: readLines.length, headers: ['订单号', '状态', '金额', '备注'], complete: true }
      ],
      page: { index, total }
    };
    return [observation, { ...observation, ...(index < total && { advanceId: randomUUID() }) }];
  }

  function replies() {
    return [
      ...pair(1, [['A-31', '已发货', 110]]),
      ...pair(2, [
        ['A-14', '待发货', 13],
        ['A-17', '待发货', 28]
      ]),
      ...pair(3, [
        ['A-18', '待发货', 13],
        ['A-19', '部分待发货', 51]
      ])
    ];
  }

  function fixture({ browser, origin }, data, { approval, during, session, scroll = false } = {}) {
    const workspace = session?.workspaceDir ?? fs.mkdtempSync(path.join(scratch, 'paged-export-'));
    const output = path.join(workspace, '待发货.xlsx');
    const events = [];
    const saved = [];
    const updates = [];
    let count = 0;
    const tabHandoff = {
      origin: () => origin,
      async run(id, command) {
        assert.equal(id, job.session.id);
        events.push(command);
        const next = data[count++];
        during?.(count, output);
        if (next instanceof Error) throw next;
        if (!next) throw new Error('不应再次读取或翻页。');
        return structuredClone(next);
      }
    };
    const job = orchestrate(browser, [], {
      workspace,
      id: randomUUID(),
      session,
      ai: {
        provider: 'openai',
        apiKey: '',
        ...(approval && {
          sandboxMode: 'read-only',
          approvalPolicy: 'on-request',
          requireApprovalForSensitive: true
        })
      },
      dependencies: { tabHandoff, onSessionUpdate: (event) => updates.push(JSON.stringify(event)) },
      upsertSession(current, durable) {
        if (durable && current.checkpoint?.pageExport) saved.push(structuredClone(current));
      },
      onPresenceChange({ pendingApproval }) {
        if (!pendingApproval) return;
        events.push('approve');
        assert.match(pendingApproval.detail, scroll ? /滚动.*5 行/ : /下一页.*3 页/);
        assert.ok(pendingApproval.detail.includes(output));
        if (approval === 'stop') job.orchestrator.stopActiveRun();
        else job.orchestrator.resolveApproval(pendingApproval.id, approval === 'yes');
      }
    });
    job.session.tabHandoffOrigin = origin;
    job.orchestrator.modelRouter.streamChatWithTools = async () => {
      events.push('model');
      throw new Error('跨页导出不应调用模型');
    };
    const request = scroll ? '把当前滚动表格中状态为待发货的金额导出为待发货.xlsx' : prompt;
    const run = () =>
      job.run(chatMode({ prompt: request, source: 'chat', mode: 'auto' }, job.session), request);
    const check = () => {
      const answer = job.session.messages.at(-1);
      const traces = JSON.stringify([saved, updates, job.session, job.phases]);
      assert.doesNotMatch(traces, /内部数据|A-31|A-14|A-17|A-18|A-19|readId|advanceId|followId/);
      for (const { readId, advanceId } of data) {
        if (readId) assert.ok(!traces.includes(readId));
        if (advanceId) assert.ok(!traces.includes(advanceId));
      }
      assert.ok(!events.includes('model'));
      return answer;
    };
    return { ...job, events, run, check, workspace, output, saved };
  }

  function blocked(job, expectedCount) {
    const result = job.check();
    assert.equal(job.events.length, expectedCount, result.content);
    assert.notEqual(result.runStatus, 'completed');
    assert.equal(result.artifacts?.length ?? 0, 0);
    assert.equal(result.undoTransactionIds?.length ?? 0, 0);
    assert.deepEqual(fs.readdirSync(job.workspace), []);
    return result;
  }

  function windows() {
    const rows = [
      ['A-31', '已发货', 8],
      ['A-14', '待发货', 39],
      ['A-17', '待发货', 42],
      ['A-18', '部分待发货', 78],
      ['A-19', '待发货', 39]
    ];
    return [1, 2, 3].flatMap((start) =>
      pair(start, rows.slice(start - 1, start + 2)).map(({ page, ...reply }) => ({
        ...reply,
        range: { start, end: start + 2, total: 5 }
      }))
    );
  }

  test('11. scrolling Excel reconciles overlapping raw rows before filtering and writes each match once', async (ctx) => {
    const data = windows();
    const job = fixture(ctx, data, { scroll: true, approval: 'yes' });
    await job.run();
    const result = job.check();
    assert.equal(result.runStatus, 'completed', result.content);
    const snapshot = { action: 'snapshot', readOnly: true, scrollRows: true };
    assert.deepEqual(job.events, [
      snapshot,
      'approve',
      { ...snapshot, readId: data[0].readId },
      { action: 'scroll_rows', advanceId: data[1].advanceId },
      { ...snapshot, readId: data[2].readId },
      { action: 'scroll_rows', advanceId: data[3].advanceId },
      { ...snapshot, readId: data[4].readId }
    ]);
    assert.deepEqual(result.artifacts, [job.output]);
    assert.equal(result.undoTransactionIds.length, 1);
    assert.match(result.content, /已核对 5 行.*3 条/);
    assert.ok(job.phases.some((event) => event.statusText?.includes('已核对 4/5 行')));
    const checks = result.requirements.filter((item) => item.pageSource);
    assert.deepEqual(
      checks.map((item) => item.label),
      [2, 3, 5].map((n) => '核对表格第 ' + n + ' 行')
    );
    const { sheets } = await inspectOfficeFile(job.output);
    await verifyTableWorkbook(job.output, [{ name: sheets[0], rows: [['金额'], [39], [42], [39]] }]);
  });

  test('11. scrolling Excel refuses gaps, edited overlaps, cross-mode replies and interrupted reads', async (ctx) => {
    for (const [count, edit] of [
      [1, (data) => (data[0].range = { start: 2, end: 4, total: 5 })],
      [1, (data) => (data[0].page = { index: 1, total: 3 })],
      [1, (data) => (data[0].range.total = 2401)],
      [2, (data) => (data[1].range.end = 2)],
      [3, (data) => (data[2].range.total = 9)],
      [3, (data) => (data[2] = login)],
      [
        4,
        (data) =>
          data.splice(
            2,
            2,
            ...data.slice(2, 4).map((item) => {
              const readLines = item.readLines.map((line) => line.replace('内部数据', '内部数据已更新'));
              return { ...item, readLines, text: readLines.join('\n') };
            })
          )
      ],
      [
        4,
        (data) =>
          data.splice(
            2,
            2,
            ...pair(3, [['A-19', '待发货', 39]]).map(({ page, ...reply }) => ({
              ...reply,
              range: { start: 5, end: 5, total: 5 }
            }))
          )
      ],
      [5, (data) => (data[4] = new Error('滚动中断'))],
      [6, (data) => (data[5].range = { start: 2, end: 4, total: 5 })]
    ]) {
      const data = windows();
      edit(data);
      const job = fixture(ctx, data, { scroll: true });
      await job.run();
      const answer = blocked(job, count);
      if (count > 2) assert.equal(answer.runStatus, 'partially_completed');
      assert.ok(!job.events.some((event) => event.action === 'next_page'));
    }
    const denied = fixture(ctx, windows(), { scroll: true, approval: 'no' });
    await denied.run();
    blocked(denied, 2);
    assert.equal(denied.events.at(-1), 'approve');
  });

  test('11. paginated Excel confirms before advancing, scans empty matches and retains equal amounts for distinct orders', async (ctx) => {
    const data = replies();
    const job = fixture(ctx, data, { approval: 'yes' });
    await job.run();
    const result = job.check();
    assert.equal(result.runStatus, 'completed', result.content);
    assert.match(result.content, /3 页、5 行.*3 条/);
    assert.deepEqual(job.events, [
      first,
      'approve',
      { ...first, readId: data[0].readId },
      { action: 'next_page', advanceId: data[1].advanceId },
      { ...first, readId: data[2].readId },
      { action: 'next_page', advanceId: data[3].advanceId },
      { ...first, readId: data[4].readId }
    ]);
    assert.ok(job.phases.some((event) => event.statusText?.includes('第 2/3 页')));
    assert.deepEqual(result.artifacts, [job.output]);
    assert.equal(result.undoTransactionIds.length, 1);
    const sources = result.requirements.filter((item) => item.pageSource);
    assert.equal(sources.length, 3);
    assert.match(sources[0].label, /第 2 页/);
    assert.match(sources[2].label, /第 3 页/);
    const { sheets } = await inspectOfficeFile(job.output);
    await verifyTableWorkbook(job.output, [{ name: sheets[0], rows: [['金额'], [13], [28], [13]] }]);
    const beforeClick = job.saved.find(
      (state) => state.checkpoint.actionAttempted && !state.checkpoint.pageExport.publication
    );
    assert.ok(beforeClick);
    const restored = fixture(ctx, [], { session: beforeClick });
    await restored.orchestrator.resumeTask(beforeClick.id, beforeClick.checkpoint.assistantMessageId);
    assert.deepEqual(restored.events, []);
    assert.notEqual(restored.check().runStatus, 'completed');
  });

  test('11. paginated Excel resumes only the initial login and never continues a changed identity mid-export', async (ctx) => {
    const job = fixture(ctx, [login, ...replies()]);
    await job.run();
    const paused = blocked(job, 1);
    assert.equal(paused.runStatus, 'awaiting_user');
    await job.orchestrator.resumeTask(job.session.id, paused.id);
    const answer = job.check();
    assert.equal(answer.runStatus, 'completed', answer.content);
    assert.deepEqual(answer.artifacts, [job.output]);
    assert.equal(job.events.length, 7);
    for (const index of [1, 2, 4, 5]) {
      const data = replies();
      data[index] = login;
      const switched = fixture(ctx, data);
      await switched.run();
      assert.notEqual(blocked(switched, index + 1).runStatus, 'awaiting_user');
      assert.equal(switched.session.checkpoint, undefined);
    }
  });

  test('11. paginated Excel declines incomplete evidence, skipped or repeated pages, duplicate IDs and schema drift', async (ctx) => {
    for (const [count, alter] of [
      [1, (data) => delete data[0].page],
      [1, (data) => (data[0].page.index = 2)],
      [1, (data) => (data[0].page.total = 21)],
      [1, (data) => (data[0].advanceId = randomUUID())],
      [2, (data) => delete data[1].advanceId],
      [2, (data) => (data[1].advanceId = data[0].readId)],
      [2, (data) => (data[1].page = { index: 1, total: 2 })],
      [3, (data) => (data[2] = new Error('断线'))],
      [3, (data) => (data[2].page.index = 3)],
      [3, (data) => (data[2].page.total = 4)],
      [3, (data) => (data[2].readId = data[1].advanceId)],
      [4, (data) => (data[3].advanceId = data[1].advanceId)],
      [4, (data) => data.splice(2, 2, ...pair(2, [['A-31', '待发货', 94]]))],
      [3, (data) => data[2].readTables[0].headers.push('隐藏列')],
      [
        4,
        (data) => {
          for (const reply of data.slice(2, 4)) {
            reply.readTables[0].headers[3] = '说明';
            reply.readLines = reply.readLines.map((line) => line.replace('备注', '说明'));
            reply.text = reply.readLines.join('\n');
          }
        }
      ],
      [5, (data) => (data[4].readTables[0].complete = false)],
      [6, (data) => (data[5].advanceId = randomUUID())],
      [6, (data) => (data[5] = { ...pair(3, [['A-18', '待发货', 42]])[1], readId: data[4].readId })]
    ]) {
      const data = replies();
      alter(data);
      const job = fixture(ctx, data);
      await job.run();
      const result = blocked(job, count);
      if (count >= 5) assert.equal(result.runStatus, 'partially_completed');
    }
  });

  test('11. paginated Excel stops before the first click on denial, cancellation or a late file collision', async (ctx) => {
    for (const approval of ['no', 'stop']) {
      const job = fixture(ctx, replies(), { approval });
      await job.run();
      blocked(job, 2);
      assert.deepEqual(job.events, [first, 'approve']);
    }
    const conflict = fixture(ctx, replies(), {
      during(count, file) {
        if (count === 2) fs.writeFileSync(file, 'late writer', { flag: 'wx' });
      }
    });
    await conflict.run();
    assert.equal(conflict.events.length, 2);
    assert.notEqual(conflict.check().runStatus, 'completed');
    assert.equal(fs.readFileSync(conflict.output, 'utf8'), 'late writer');
  });

  test('11. paginated Excel checks through the final page without publishing an empty result', async (ctx) => {
    const job = fixture(
      ctx,
      [1, 2, 3].flatMap((index) => pair(index, [['N-' + index, '已发货', 21]]))
    );
    await job.run();
    assert.match(blocked(job, 6).content, /3 页、3 行.*没有精确匹配/);
  });
};
