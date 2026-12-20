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
  const single = '把当前表格中状态为待发货的金额导出为订单.xlsx';
  const paged = '把当前表格所有页面中状态为待发货的订单号和金额导出为订单.xlsx';
  const chat = '请把上面的表格导出为订单.xlsx';
  const rename = '文件名改成精简.xlsx';
  const snapshot = { action: 'snapshot', readOnly: true };
  const pagedSnapshot = { ...snapshot, pagination: true };

  function pair(index, amount, pagination) {
    const readLines = [
      '订单号：ORDER-' + index + '1 | 状态：待发货 | 金额：¥' + amount + ' | 备注：内部数据',
      '订单号：ORDER-' + index + '2 | 状态：部分待发货 | 金额：¥997 | 备注：内部数据'
    ];
    const first = {
      readId: randomUUID(),
      readLines,
      text: readLines.join('\n'),
      readTables: [{ start: 0, count: 2, headers: ['订单号', '状态', '金额', '备注'], complete: true }],
      ...(pagination && { page: { index, total: 3 } })
    };
    return [first, { ...first, ...(pagination && index < 3 && { advanceId: randomUUID() }) }];
  }

  async function exercise(
    { browser, origin },
    {
      prompt,
      note,
      duringRead,
      resume,
      applied = true,
      emptyFirst = false,
      duringSave = false,
      secondNote,
      deny = false
    }
  ) {
    const duringApproval = !duringRead && !duringSave;
    const workspace = resume?.workspaceDir ?? fs.mkdtempSync(path.join(scratch, 'export-steering-'));
    const data =
      prompt === paged ? [39, 52, 39].flatMap((amount, i) => pair(i + 1, amount, true)) : pair(1, 39, false);
    if (emptyFirst) {
      for (const reply of data.slice(0, 2)) {
        reply.readLines = reply.readLines.map((line) => line.replace('待发货', '已取消'));
        reply.text = reply.readLines.join('\n');
      }
    }
    const events = [];
    const approvals = [];
    const traces = [];
    const capture = (session) => traces.push(JSON.stringify(session));
    let publication;
    let reads = 0;
    let receipt;
    let staleApproval;
    let withdrawn;
    let readCancelled = false;
    function steer(text = note) {
      const { session, orchestrator } = job;
      receipt = orchestrator.steerActiveRun(session.id, text, session.messages.at(-1).id);
    }
    const job = orchestrate(browser, [], {
      id: randomUUID(),
      workspace,
      session: resume,
      ai: {
        provider: 'openai',
        apiKey: '',
        ...(duringApproval && {
          sandboxMode: 'read-only',
          approvalPolicy: 'on-request',
          requireApprovalForSensitive: true
        })
      },
      dependencies: {
        onSessionUpdate: capture,
        tabHandoff: {
          origin: () => origin,
          async run(id, command, signal) {
            events.push(command);
            assert.equal(id, job.session.id);
            const reply = data[reads++];
            if (reads === duringRead) {
              steer();
              if (signal.aborted) {
                readCancelled = true;
                signal.throwIfAborted();
              }
            }
            if (!reply) throw new Error('意外的额外读取');
            return structuredClone(reply);
          }
        }
      },
      upsertSession(current, durable) {
        capture(current);
        if (durable && current.checkpoint?.pageExport?.publication) publication ??= structuredClone(current);
      },
      onPresenceChange({ pendingApproval }) {
        if (!pendingApproval) return;
        events.push('approval');
        approvals.push(pendingApproval);
        if (approvals.length === 1 && duringApproval && !resume) {
          steer();
          withdrawn = !job.orchestrator.isApprovalPending(pendingApproval.id);
          staleApproval = job.orchestrator.resolveApproval(pendingApproval.id, true);
        } else if (approvals.length === 2 && secondNote) {
          steer(secondNote);
        } else {
          job.orchestrator.resolveApproval(pendingApproval.id, !deny);
        }
      }
    });
    job.orchestrator.modelRouter.streamChatWithTools = async () => {
      events.push('model');
      throw new Error('表格导出不应请求模型');
    };
    if (prompt === chat) {
      job.session.messages.push({
        id: randomUUID(),
        role: 'assistant',
        runStatus: 'answered',
        content: '| 地区 | 数量 |\n| --- | --- |\n| 华南 | 7 |'
      });
    } else if (!resume) {
      job.session.tabHandoffOrigin = origin;
    }
    if (resume) {
      await job.orchestrator.resumeTask(resume.id, resume.checkpoint.assistantMessageId);
    } else {
      const open = fs.promises.open;
      if (duringSave) {
        // Inject the correction while the real workbook is already staged.
        fs.promises.open = async (...args) => {
          const handle = await open(...args);
          if (!receipt && path.basename(String(args[0])).startsWith('.petpilot-')) steer();
          return handle;
        };
      }
      try {
        await job.run(chatMode({ prompt, source: 'chat', mode: 'auto' }, job.session), prompt);
      } finally {
        if (duringSave) fs.promises.open = open;
      }
    }
    const answer = job.session.messages.at(-1);
    assert.equal(answer.latency.firstModelMs, undefined);
    assert.ok(!events.includes('model'));
    assert.ok(!answer.acceptsSteering);
    const log = [...traces, JSON.stringify([job.phases, job.session])].join('\n');
    assert.doesNotMatch(log, /readId|advanceId|followId|内部数据|ORDER-[123][12]|¥997/);
    for (const { readId, advanceId } of data) {
      assert.ok(!log.includes(readId));
      if (advanceId) assert.ok(!log.includes(advanceId));
    }
    if (!resume) {
      assert.equal(receipt?.ok, true, receipt?.error ?? answer.content);
      assert.deepEqual(
        answer.steeringNotes.map((entry) => entry.text),
        secondNote ? [note, secondNote] : [note]
      );
      if (applied) assert.ok(answer.steeringNotes[0].appliedAt);
      else assert.equal(answer.steeringNotes[0].appliedAt, undefined);
      if (duringApproval) {
        assert.equal(withdrawn, true);
        assert.equal(staleApproval, false);
        assert.ok(approvals[0].detail.includes(path.join(workspace, '订单.xlsx')));
      }
    }
    return { answer, workspace, data, events, approvals, publication, readCancelled };
  }

  async function workbook({ answer, workspace, approvals }, filename, rows) {
    const file = path.join(workspace, filename);
    assert.equal(answer.runStatus, 'completed', answer.content);
    if (approvals.length) {
      assert.equal(approvals.length, 2);
      assert.notEqual(approvals[1].id, approvals[0].id);
      assert.ok(approvals[1].detail.includes(file));
      assert.doesNotMatch(approvals[1].detail, /订单\.xlsx/);
    }
    assert.ok(answer.requirements.every((check) => check.passed));
    assert.deepEqual(answer.artifacts, [file]);
    assert.equal(answer.undoTransactionIds.length, 1);
    assert.deepEqual(fs.readdirSync(workspace), [filename]);
    const { sheets } = await inspectOfficeFile(file);
    await verifyTableWorkbook(file, [{ name: sheets[0], rows }]);
    return file;
  }

  function noFile({ answer, workspace }) {
    assert.deepEqual(fs.readdirSync(workspace), []);
    assert.equal(answer.artifacts?.length ?? 0, 0);
    assert.equal(answer.undoTransactionIds?.length ?? 0, 0);
    assert.ok(!answer.toolCalls?.some((call) => call.verification === 'artifact'));
  }

  test('11. renaming a page export withdraws approval and recovery only verifies the renamed file', async (ctx) => {
    const job = await exercise(ctx, { prompt: single, note: rename });
    assert.deepEqual(job.events, [
      snapshot,
      'approval',
      'approval',
      { ...snapshot, readId: job.data[0].readId }
    ]);
    const file = await workbook(job, '精简.xlsx', [['金额'], [39]]);
    const before = fs.statSync(file, { bigint: true });
    const [saved] = job.publication.checkpoint.steeringNotes;
    assert.equal(saved.text, rename);
    assert.ok(saved.appliedAt);
    const changed = structuredClone(job.publication);
    changed.checkpoint.steeringNotes[0].text = '文件名改成别的.xlsx';
    const blocked = await exercise(ctx, { resume: changed });
    assert.deepEqual(blocked.events, []);
    assert.equal(blocked.answer.runStatus, 'needs_verification');
    assert.equal(blocked.answer.artifacts, undefined);
    const restored = await exercise(ctx, { resume: job.publication });
    assert.deepEqual(restored.events, []);
    assert.equal(restored.answer.runStatus, 'completed', restored.answer.content);
    assert.deepEqual(restored.answer.artifacts, [file]);
    assert.deepEqual(restored.answer.undoTransactionIds, job.answer.undoTransactionIds);
    assert.deepEqual(
      restored.answer.toolCalls.map((call) => call.name),
      ['office_file']
    );
    assert.deepEqual(fs.readdirSync(job.workspace), ['精简.xlsx']);
    const after = fs.statSync(file, { bigint: true });
    assert.equal(after.ino, before.ino);
    assert.equal(after.mtimeNs, before.mtimeNs);
  });

  test('11. narrowing columns on page two retains all filtered rows and revises evidence without replay', async (ctx) => {
    const job = await exercise(ctx, { prompt: paged, note: '只保留金额', duringRead: 3 });
    const { data, answer } = job;
    assert.deepEqual(job.events, [
      pagedSnapshot,
      { ...pagedSnapshot, readId: data[0].readId },
      { action: 'next_page', advanceId: data[1].advanceId },
      { ...pagedSnapshot, readId: data[2].readId },
      { action: 'next_page', advanceId: data[3].advanceId },
      { ...pagedSnapshot, readId: data[4].readId }
    ]);
    await workbook(job, '订单.xlsx', [['金额'], [39], [52], [39]]);
    assert.doesNotMatch(answer.content, /订单号/);
    const checks = answer.requirements.filter((item) => item.pageSource);
    assert.deepEqual(
      checks.map(({ pageSource }) => pageSource.text),
      [39, 52, 39].map((amount) => '状态：待发货 | 金额：¥' + amount)
    );
    checks.forEach((check, i) => assert.ok(check.label.includes('第 ' + (i + 1) + ' 页')));
  });

  for (const [note, applied] of [
    ['停止', true],
    ['按金额从高到低排序', false]
  ]) {
    test('11. page confirmation halts before the next click on ' + note, async (ctx) => {
      const job = await exercise(ctx, { prompt: paged, note, duringRead: 2, applied });
      assert.deepEqual(job.events, [pagedSnapshot, { ...pagedSnapshot, readId: job.data[0].readId }]);
      assert.notEqual(job.answer.runStatus, 'completed');
      assert.equal(job.readCancelled, true);
      noFile(job);
    });
  }

  test('11. a preview request during approval verifies and shows the page without writing', async (ctx) => {
    const job = await exercise(ctx, { prompt: single, note: '只预览，不保存文件' });
    assert.deepEqual(job.events, [snapshot, 'approval', { ...snapshot, readId: job.data[0].readId }]);
    noFile(job);
    assert.equal(job.answer.runStatus, 'completed', job.answer.content);
    assert.match(job.answer.content, /\| 金额 \|\n\| --- \|\n\| ¥39 \|/);
    assert.ok(
      job.answer.requirements.some((check) => check.passed && check.pageSource?.origin === ctx.origin)
    );
  });

  test('11. revising a staged Excel file discards old bytes without re-reading or publishing twice', async (ctx) => {
    for (const note of ['停止', rename]) {
      const job = await exercise(ctx, { prompt: single, note, duringSave: true });
      assert.deepEqual(job.events, [snapshot, { ...snapshot, readId: job.data[0].readId }]);
      if (note === rename) await workbook(job, '精简.xlsx', [['金额'], [39]]);
      else {
        noFile(job);
        assert.equal(job.answer.runStatus, 'stopped');
      }
    }
  });

  test('11. an empty first page never grants permission to add an unrequested column', async (ctx) => {
    const job = await exercise(ctx, {
      prompt: paged,
      note: '只保留备注',
      applied: false,
      duringRead: 1,
      emptyFirst: true
    });
    assert.deepEqual(job.events, [pagedSnapshot]);
    assert.equal(job.answer.runStatus, 'needs_verification');
    noFile(job);
  });

  test('11. switching to preview cannot reuse a withdrawn approval to click the pager', async (ctx) => {
    const job = await exercise(ctx, { prompt: paged, note: '只预览', deny: true });
    assert.deepEqual(job.events, [pagedSnapshot, 'approval', 'approval']);
    assert.match(job.approvals[1].detail, /下一页.*3 页.*预览/);
    assert.doesNotMatch(job.approvals[1].detail, /xlsx/);
    noFile(job);
  });

  test('11. a second correction previews only the previously selected chat columns', async (ctx) => {
    const job = await exercise(ctx, { prompt: chat, note: '只保留数量', secondNote: '只预览' });
    assert.deepEqual(job.events, ['approval', 'approval']);
    assert.match(job.approvals[1].detail, /保留列.*数量/);
    assert.equal(job.answer.runStatus, 'completed', job.answer.content);
    assert.ok(job.answer.steeringNotes.every((item) => item.appliedAt));
    assert.match(job.answer.content, /\| 数量 \|[\s\S]*\| 7 \|/);
    assert.doesNotMatch(job.answer.content, /地区|华南/);
    noFile(job);
  });

  test('11. chat projection retains escaped cells as visible text and does not restore removed columns', async ({
    browser
  }) => {
    for (const widen of [false, true]) {
      const workspace = fs.mkdtempSync(path.join(scratch, 'projection-'));
      const file = path.join(workspace, '订单.xlsx');
      let approvals = 0;
      const job = orchestrate(browser, [], {
        id: randomUUID(),
        workspace,
        ai: { sandboxMode: 'read-only', approvalPolicy: 'on-request', requireApprovalForSensitive: true },
        onPresenceChange({ pendingApproval }) {
          if (!pendingApproval) return;
          const { orchestrator, session } = job;
          const note = ++approvals === 1 ? '只保留备注' : widen && approvals === 2 ? '只保留地区' : undefined;
          if (note) orchestrator.steerActiveRun(session.id, note, session.messages.at(-1).id);
          else orchestrator.resolveApproval(pendingApproval.id, true);
        }
      });
      job.session.messages.push({
        id: randomUUID(),
        role: 'assistant',
        runStatus: 'answered',
        content: '| 地区 | 备注 |\n| --- | --- |\n| 华南 | 甲\\|乙 |\n| 华北 | **示例** |'
      });
      await job.run('auto', chat);
      const answer = job.session.messages.at(-1);
      assert.equal(approvals, 2);
      if (widen) {
        noFile({ workspace, answer });
        assert.equal(answer.runStatus, 'needs_verification');
        assert.equal(answer.steeringNotes[1].appliedAt, undefined);
      } else {
        assert.equal(answer.runStatus, 'completed', answer.content);
        const { sheets } = await inspectOfficeFile(file);
        await verifyTableWorkbook(file, [{ name: sheets[0], rows: [['备注'], ['甲|乙'], ['示例']] }]);
      }
    }
  });

  test('11. a chat table rename requires fresh approval and only saves the new destination', async (ctx) => {
    const job = await exercise(ctx, { prompt: chat, note: rename });
    assert.deepEqual(job.events, ['approval', 'approval']);
    await workbook(job, '精简.xlsx', [
      ['地区', '数量'],
      ['华南', 7]
    ]);
  });
};
