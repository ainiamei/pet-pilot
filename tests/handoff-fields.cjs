const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

module.exports = function registerHandoffFields({ test, orchestrate }) {
  const prompt = '请填写原网页，项目名称填为「新项目」，内部备注填为「先核对」。';
  const fields = [
    { ref: '@t1', text: '新项目' },
    { ref: '@t2', text: '先核对' }
  ];
  const labels = ['项目名称', '内部备注'];
  const fieldTargets = fields.map(({ ref }, index) => ({ ref: ref.slice(1), label: labels[index] }));
  const page = '@t1 input 项目名称\n@t2 textarea 内部备注\n@t3 button 提交表单';
  const snapshot = [['browser_control', { action: 'snapshot' }]];
  const fill = (items) => [['browser_control', { action: 'fill_fields', fields: items }]];
  const submit = [['browser_control', { action: 'click_ref', ref: '@t3', receiptText: '提交成功' }]];
  const claimed = '所有字段均已填写成功。';
  const reload = (data) => JSON.parse(JSON.stringify(data));

  // Keep the approved values in the mock extension. A dispatch or a model
  // claim, on its own, never proves what remained in the form.
  function fixture({ browser, origin }, options = {}) {
    const proof = randomUUID();
    const fillId = randomUUID();
    const receiptId = randomUUID();
    const approvals = [];
    const commands = [];
    const requests = [];
    let durable;
    let atDispatch;
    let plan;
    let batch;
    let submitted = false;
    let offline = false;
    let revise;
    const bridge = {
      origin: () => origin,
      async run(sessionId, command) {
        commands.push({ sessionId, ...command });
        switch (command.action) {
          case 'inspect_fields': {
            if (options.legacy) return { text: '扩展不支持该操作。', blocked: true, notExecuted: true };
            const names = command.fields.map(({ ref }) => labels[Number(ref.slice(1)) - 1]);
            const previous = batch && command.fillId === batch.fillId ? batch.labels : [];
            plan = {
              labels: [...new Set([...previous, ...names])],
              proof: batch ? randomUUID() : proof,
              fillId: batch ? randomUUID() : fillId
            };
            return { text: origin + '\n北区账号', labels: names, proof: plan.proof, fillId: plan.fillId };
          }
          case 'fill_fields':
            if (!plan || plan.proof !== command.proof || plan.fillId !== command.fillId) {
              return { text: '审批失效。', blocked: true, notExecuted: true };
            }
            atDispatch = durable;
            batch = plan;
            plan = undefined;
            if (batch.fillId === fillId && options.correction) revise(options.correction);
            if (options.disconnect) {
              offline = true;
              throw new Error('写入后断开连接。');
            }
            return { text: claimed };
          case 'snapshot': {
            if (offline) throw new Error('扩展暂时离线。');
            if (submitted) return { text: '提交成功', receiptId };
            if (options.legacy) return { text: page };
            if (!batch || command.fillId !== batch.fillId) return { text: page, fieldTargets };
            return {
              text: page,
              fieldTargets,
              fillId: batch.fillId,
              fieldChecks: batch.labels.map(() => true),
              ...(batch.fillId === fillId ? options.readback : undefined)
            };
          }
          case 'inspect':
            return {
              text: origin + '\n北区账号\n提交表单',
              proof: randomUUID(),
              fillId: options.mismatchedClick ? randomUUID() : command.fillId,
              receiptId,
              effect: 'submit'
            };
          case 'click_ref':
            submitted = true;
            return { text: '已发出点击。' };
          default:
            return { text: '不支持此操作。', blocked: true };
        }
      }
    };
    function make(rounds, session) {
      const job = orchestrate(
        browser,
        rounds.map((reply) => (messages, tools) => {
          requests.push(reload({ messages, tools }));
          return reply;
        }),
        {
          session,
          id: 'tab-fields',
          dependencies: { tabHandoff: bridge },
          upsertSession(value, persist) {
            if (persist) durable = reload(value);
          },
          onPresenceChange({ pendingApproval }) {
            if (!pendingApproval) return;
            approvals.push(pendingApproval);
            job.orchestrator.resolveApproval(pendingApproval.id, !options.deny);
          }
        }
      );
      job.session.tabHandoffOrigin = origin;
      revise = (text) =>
        job.orchestrator.steerActiveRun(job.session.id, text, job.session.messages.at(-1).id);
      return job;
    }
    return {
      run(rounds = [snapshot, fill(fields), claimed], request = prompt) {
        return make(rounds).run('computer_use', request);
      },
      resume(saved) {
        offline = false;
        const session = reload(saved);
        return make([snapshot, claimed], session).orchestrator.resumeTask(
          session.id,
          session.checkpoint.assistantMessageId
        );
      },
      calls: (name) => commands.filter(({ action }) => action === name),
      atDispatch: () => atDispatch,
      approvals,
      commands,
      requests,
      fillId,
      proof
    };
  }

  function verifyDispatch(f, count = fields.length) {
    assert.equal(f.calls('inspect_fields').length, 1);
    assert.deepEqual(
      f.calls('inspect_fields')[0].fields,
      fields.slice(0, count).map(({ ref, text }) => ({ ref: ref.slice(1), text }))
    );
    assert.equal(f.calls('fill_fields').length, 1);
    const [write] = f.calls('fill_fields');
    assert.equal(write.fillId, f.fillId);
    assert.equal(write.proof, f.proof);
    assert.equal(write.fields, undefined);
    assert.equal(write.receiptId, undefined);
    const saved = f.atDispatch()?.checkpoint?.handedOffFields;
    assert.equal(saved?.fillId, f.fillId);
    assert.deepEqual(saved.labels, labels.slice(0, count));
    assert.ok(f.commands.every(({ sessionId }) => sessionId === 'tab-fields'));
    assert.ok(
      f.commands
        .slice(f.commands.indexOf(write) + 1)
        .some((command) => command.action === 'snapshot' && command.fillId === f.fillId)
    );
  }

  function verifyRows(answer, checks) {
    for (const [index, passed] of checks.entries()) {
      const row = answer.requirements?.find((item) => item.label.includes(labels[index]));
      assert.equal(row?.passed, passed, JSON.stringify(answer.requirements));
    }
  }

  test('11. authorized tab filling still succeeds without a click receipt', async (ctx) => {
    const f = fixture(ctx);
    const single = [['browser_control', { action: 'fill_ref', ...fields[0] }]];
    const session = await f.run([snapshot, single, '已填写。'], '请将原网页的项目名称填为新项目。');
    const answer = session.messages.at(-1);
    assert.equal(answer.runStatus, 'completed', answer.content);
    assert.equal(f.approvals.length, 1);
    assert.equal(f.calls('click_ref').length, 0);
    verifyDispatch(f, 1);
    verifyRows(answer, [true]);
  });

  test('11. one approval covers every field, then the executor checks the full form independently', async (ctx) => {
    const f = fixture(ctx);
    const session = await f.run();
    const answer = session.messages.at(-1);
    assert.equal(answer.runStatus, 'completed', answer.content);
    assert.equal(session.checkpoint, undefined);
    const schema = f.requests
      .flatMap(({ tools }) => tools)
      .find((tool) => tool.function.name === 'browser_control')?.function.parameters;
    assert.ok(schema?.properties.action.enum.includes('fill_fields'));
    assert.equal(schema.properties.fields.type, 'array');
    assert.equal(f.approvals.length, 1);
    for (const item of [ctx.origin, '北区账号', ...labels, ...fields.map((field) => field.text)]) {
      assert.ok(f.approvals[0].detail.includes(item), f.approvals[0].detail);
    }
    assert.equal(f.calls('click_ref').length, 0);
    verifyDispatch(f);
    verifyRows(answer, [true, true]);
    assert.doesNotMatch(
      JSON.stringify([session.messages, f.approvals, f.requests]),
      new RegExp(f.proof + '|' + f.fillId)
    );
  });

  test('11. a lost fill response resumes with a read of the same batch and no repeat approval or write', async (ctx) => {
    const f = fixture(ctx, { disconnect: true });
    const first = await f.run();
    assert.notEqual(first.messages.at(-1).runStatus, 'completed');
    assert.equal(first.checkpoint?.handedOffFields?.fillId, f.fillId);
    const before = f.commands.length;
    const session = await f.resume(first);
    const answer = session.messages.at(-1);
    assert.equal(answer.runStatus, 'completed', answer.content);
    assert.equal(session.checkpoint, undefined);
    assert.equal(f.approvals.length, 1);
    const resumed = f.commands.slice(before);
    assert.ok(resumed.length > 0);
    assert.ok(resumed.every((command) => command.action === 'snapshot' && command.fillId === f.fillId));
    verifyDispatch(f);
    verifyRows(answer, [true, true]);
  });

  test('11. a field reset by a later edit keeps a partial result and blocks submission', async (ctx) => {
    const f = fixture(ctx, { readback: { fieldChecks: [false, true] } });
    const session = await f.run(
      [snapshot, fill(fields), snapshot, submit, claimed],
      prompt + '核对后提交表单。'
    );
    const answer = session.messages.at(-1);
    verifyDispatch(f);
    assert.equal(f.calls('click_ref').length, 0);
    assert.equal(f.approvals.length, 1);
    assert.equal(answer.runStatus, 'partially_completed', answer.content);
    verifyRows(answer, [false, true]);
    assert.ok(!answer.content.includes(claimed));
    assert.equal(session.checkpoint?.handedOffFields?.fillId, f.fillId);
  });

  test('11. a requested field omitted by the model is not a completed form', async (ctx) => {
    const f = fixture(ctx);
    const session = await f.run([snapshot, fill([fields[0]]), claimed]);
    const answer = session.messages.at(-1);
    verifyDispatch(f, 1);
    verifyRows(answer, [true, false]);
    assert.equal(answer.runStatus, 'partially_completed', answer.content);
    assert.ok(!answer.content.includes(claimed));
    assert.ok(session.checkpoint);
  });

  test('11. repairing a reset field uses a fresh approval and still checks all prior fields', async (ctx) => {
    const f = fixture(ctx, { readback: { fieldChecks: [false, true] } });
    const session = await f.run([snapshot, fill(fields), snapshot, fill([fields[0]]), claimed]);
    const answer = session.messages.at(-1);
    assert.equal(f.approvals.length, 2);
    assert.equal(f.calls('inspect_fields').length, 2);
    const repair = f.calls('inspect_fields')[1];
    assert.equal(repair.fillId, f.fillId);
    assert.deepEqual(repair.fields, [{ ref: 't1', text: fields[0].text }]);
    assert.equal(f.calls('fill_fields').length, 2);
    const [, second] = f.calls('fill_fields');
    assert.notEqual(second.fillId, f.fillId);
    assert.notEqual(second.proof, f.proof);
    assert.equal(f.calls('snapshot').at(-1).fillId, second.fillId);
    verifyRows(answer, [true, true]);
    assert.equal(answer.runStatus, 'completed', answer.content);
  });

  test('11. a verified fill cannot authorize a click on a draft-only task', async (ctx) => {
    const f = fixture(ctx);
    await f.run([snapshot, fill(fields), snapshot, submit, claimed], prompt + '只填写草稿，不要提交。');
    verifyDispatch(f);
    assert.equal(f.approvals.length, 1);
    assert.equal(f.calls('inspect').length, 0);
    assert.equal(f.calls('click_ref').length, 0);
  });

  test('11. a trailing submission step cannot be satisfied by field readback alone', async (ctx) => {
    const f = fixture(ctx);
    const request = '请把项目名称填新项目，内部备注填先核对并提交。';
    const session = await f.run([snapshot, fill(fields), '表单已提交。'], request);
    const answer = session.messages.at(-1);
    verifyRows(answer, [true, true]);
    assert.equal(answer.requirements.find((row) => row.label.includes('提交'))?.passed, false);
    assert.equal(answer.runStatus, 'partially_completed', answer.content);
    assert.doesNotMatch(answer.content, /表单已提交/);
  });

  test('11. a corrected value invalidates a successful readback before click approval', async (ctx) => {
    const f = fixture(ctx, { correction: '项目名称改为南区。' });
    const session = await f.run([snapshot, fill(fields), snapshot, submit, claimed], prompt + '请提交表单。');
    const answer = session.messages.at(-1);
    assert.equal(f.calls('inspect').length, 0);
    assert.equal(f.calls('click_ref').length, 0);
    assert.equal(f.approvals.length, 1);
    verifyRows(answer, [false, true]);
    assert.equal(answer.runStatus, 'partially_completed', answer.content);
  });

  test('11. a new approval may update only the corrected field while retaining other evidence', async (ctx) => {
    const f = fixture(ctx, { correction: '项目名称改为南区。' });
    const corrected = [{ ref: '@t1', text: '南区' }];
    const session = await f.run([snapshot, fill(fields), snapshot, fill(corrected), claimed]);
    const answer = session.messages.at(-1);
    assert.equal(f.approvals.length, 2);
    assert.match(f.approvals[1].detail, /南区/);
    assert.doesNotMatch(f.approvals[1].detail, /先核对/);
    assert.equal(f.calls('fill_fields').length, 2);
    verifyRows(answer, [true, true]);
    assert.equal(answer.runStatus, 'completed', answer.content);
  });

  for (const [reason, request] of [
    ['preserve the other field', '请填写原网页，项目名称填为「新项目」，保持内部备注不变。'],
    ['use a different value', '请填写原网页，项目名称填为「新项目」，内部备注填为「等待确认」。']
  ]) {
    test('11. the requested batch conflicts with explicit instructions to ' + reason, async (ctx) => {
      const f = fixture(ctx);
      const session = await f.run([snapshot, fill(fields), claimed], request);
      assert.equal(f.approvals.length, 0);
      assert.equal(f.calls('fill_fields').length, 0);
      assert.equal(f.calls('fill_ref').length, 0);
      assert.notEqual(session.messages.at(-1).runStatus, 'completed');
    });
  }

  for (const mismatchedClick of [false, true]) {
    test(
      '11. submitting a filled form requires a separate approval bound to ' +
        (mismatchedClick ? 'the original batch, blocking a mismatch' : 'the verified batch'),
      async (ctx) => {
        const f = fixture(ctx, { mismatchedClick });
        const session = await f.run(
          [snapshot, fill(fields), snapshot, submit, snapshot, '表单已提交。'],
          prompt + '核对后提交表单。'
        );
        const answer = session.messages.at(-1);
        verifyDispatch(f);
        assert.equal(f.calls('inspect')[0]?.fillId, f.fillId);
        if (mismatchedClick) {
          assert.equal(f.approvals.length, 1);
          assert.equal(f.calls('click_ref').length, 0);
          assert.notEqual(answer.runStatus, 'completed');
          return;
        }
        assert.equal(f.approvals.length, 2);
        assert.equal(f.calls('click_ref').length, 1);
        assert.equal(f.calls('click_ref')[0].fillId, f.fillId);
        verifyRows(answer, [true, true]);
        assert.equal(answer.requirements.find((item) => item.pageReceipt)?.pageReceipt.text, '提交成功');
        assert.equal(answer.runStatus, 'completed', answer.content);
      }
    );
  }

  for (const [reason, readback] of [
    ['missing batch ID', { fillId: undefined }],
    ['unrelated batch ID', { fillId: randomUUID() }],
    ['truncated field list', { fieldChecks: [true] }],
    ['blocked observation', { blocked: true }],
    ['non-boolean field result', { fieldChecks: [true, 'true'] }]
  ]) {
    test('11. handoff cannot finish from an invalid field readback with ' + reason, async (ctx) => {
      const f = fixture(ctx, { readback });
      const session = await f.run();
      const answer = session.messages.at(-1);
      verifyDispatch(f);
      assert.equal(answer.runStatus, 'needs_verification', answer.content);
      assert.ok(!answer.content.includes(claimed));
      assert.equal(session.checkpoint?.handedOffFields?.fillId, f.fillId);
    });
  }

  for (const [reason, items] of [
    ['empty batch', []],
    ['duplicate control', [fields[0], { ref: 't1', text: '重复填写' }]],
    ['non-string value', [fields[0], { ref: '@t2', text: 42 }]],
    ['oversized text', [fields[0], { ref: '@t2', text: '甲'.repeat(20001) }]],
    ['unrelated browser reference', [fields[0], { ref: '@b2', text: '无效编号' }]]
  ]) {
    test('11. invalid handoff batch never reaches approval or dispatch for ' + reason, async (ctx) => {
      const f = fixture(ctx);
      const session = await f.run([snapshot, fill(items), claimed], '请填写原网页的表单。');
      assert.equal(f.approvals.length, 0);
      assert.equal(f.calls('fill_fields').length, 0);
      assert.equal(f.calls('fill_ref').length, 0);
      assert.notEqual(session.messages.at(-1).runStatus, 'completed');
    });
  }

  for (const [reason, options, count] of [
    ['an older extension', { legacy: true }, 0],
    ['a declined approval', { deny: true }, 1]
  ]) {
    test('11. no fallback to single writes after ' + reason, async (ctx) => {
      const f = fixture(ctx, options);
      const session = await f.run();
      if (!options.legacy) assert.equal(f.calls('inspect_fields').length, 1);
      assert.equal(f.approvals.length, count);
      assert.equal(f.calls('fill_fields').length, 0);
      assert.equal(f.calls('fill_ref').length, 0);
      assert.notEqual(session.messages.at(-1).runStatus, 'completed');
    });
  }
};
