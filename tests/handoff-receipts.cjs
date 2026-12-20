const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

module.exports = function registerHandoffReceipts({ test, orchestrate }) {
  const prompt = '请在已授权的标签页提交表单，并核对提交结果。';
  const receipt = '表单已提交';
  const snapshot = [['browser_control', { action: 'snapshot' }]];
  const click = (ref, receiptText) => [['browser_control', { action: 'click_ref', ref, receiptText }]];
  const submit = click('@t1', receipt);
  const claimed = '我已成功提交表单。';
  const page = '@t1 button 提交表单\n@t2 a 查看申请';
  const reload = (saved) => JSON.parse(JSON.stringify(saved));

  // Keep assertions outside all mocked callbacks. Tool and model exceptions
  // become conversation messages, so a thrown assertion could mask a failure.
  function fixture({ browser, origin }, options = {}) {
    const receiptId = randomUUID();
    const proof = randomUUID();
    const controls = options.effect === 'navigate' ? page.replace('button', 'a') : page;
    const approvals = [];
    const commands = [];
    const writes = [];
    const fills = [];
    let inspections = 0;
    let durable;
    let atDispatch;
    let afterReceipt;
    const bridge = {
      origin: () => origin,
      async run(sessionId, command) {
        commands.push({ sessionId, ...command });
        switch (command.action) {
          case 'inspect': {
            inspections++;
            const inspectionId = inspections === 1 ? receiptId : randomUUID();
            const navigation = command.ref === 't2';
            const label = navigation ? '查看申请' : options.fill ? '项目名称' : '提交表单';
            return {
              text: origin + '\n北区\n' + label,
              effect: navigation ? 'navigate' : (options.effect ?? (options.fill ? undefined : 'submit')),
              proof: inspections === 1 ? proof : randomUUID(),
              receiptId: options.legacy || options.fill ? undefined : inspectionId
            };
          }
          case 'fill_ref':
            fills.push(command);
            return { text: '已核实输入值。' };
          case 'click_ref':
            atDispatch = durable;
            writes.push(command);
            if (options.disconnect) throw new Error('标签页未返回结果。');
            return { text: '已发出点击。' };
          case 'snapshot': {
            if (options.fill) return { text: '@t1 input 项目名称' };
            const last = writes.at(-1);
            if (!last) return { text: controls };
            return (
              options.review?.(last.receiptId) ?? {
                text: controls + '\n' + last.receipt,
                receiptId: last.receiptId
              }
            );
          }
          default:
            return { text: '意外操作', blocked: true };
        }
      }
    };
    function make(rounds, session) {
      const job = orchestrate(browser, rounds, {
        id: 'tab-test',
        session,
        dependencies: { tabHandoff: bridge },
        upsertSession(value, persist) {
          if (!persist) return;
          durable = reload(value);
          if (durable.checkpoint?.handedOffReceipts?.length) afterReceipt ??= durable;
        },
        onPresenceChange({ pendingApproval }) {
          if (!pendingApproval) return;
          approvals.push(pendingApproval);
          job.orchestrator.resolveApproval(pendingApproval.id, true);
        }
      });
      job.session.tabHandoffOrigin = origin;
      return job;
    }
    return {
      run(rounds = [snapshot, submit, snapshot, claimed], input = prompt, session, mode = 'computer_use') {
        return make(rounds, session).run(mode, input);
      },
      resume(rounds, saved = atDispatch) {
        const session = reload(saved);
        return make(rounds, session).orchestrator.resumeTask(
          session.id,
          session.checkpoint.assistantMessageId
        );
      },
      commands,
      writes,
      fills,
      approvals,
      receiptId,
      proof,
      atDispatch: () => atDispatch,
      afterReceipt: () => afterReceipt
    };
  }

  function verifyDispatch(f) {
    assert.equal(f.approvals.length, 1);
    assert.ok(f.approvals[0].detail.includes(receipt));
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].receipt, receipt);
    assert.equal(f.writes[0].receiptId, f.receiptId);
    assert.equal(f.writes[0].proof, f.proof);
    assert.equal(f.commands.find((command) => command.action === 'inspect')?.receipt, receipt);
    assert.equal(f.atDispatch().checkpoint.handedOffAction.receiptId, f.receiptId);
    assert.equal(f.atDispatch().checkpoint.handedOffAction.receipt, receipt);
    assert.ok(f.commands.every((command) => command.sessionId === 'tab-test'));
  }

  function verifyRead(f) {
    const review = f.commands.find((command) => command.action === 'snapshot' && command.receiptId);
    assert.equal(review?.receiptId, f.receiptId);
    assert.equal(review.receipt, receipt);
  }

  function verifyComplete(session) {
    const answer = session.messages.at(-1);
    assert.equal(answer.runStatus, 'completed', answer.content);
    assert.equal(answer.requirements?.find((item) => item.label === '核对提交或发送结果')?.passed, true);
    assert.equal(answer.requirements.find((item) => item.pageReceipt)?.pageReceipt.text, receipt);
    assert.equal(session.checkpoint, undefined);
  }

  test('11. authorized tab binds a fresh receipt across inspection, checkpoint, click and readback', async (ctx) => {
    const f = fixture(ctx);
    const session = await f.run();
    verifyComplete(session);
    verifyDispatch(f);
    verifyRead(f);
    assert.doesNotMatch(JSON.stringify(session.messages), new RegExp(f.proof + '|' + f.receiptId));
  });

  for (const effect of ['navigate', 'click']) {
    test('11. a verified ' + effect + ' cannot prove form submission despite identical text', async (ctx) => {
      const f = fixture(ctx, { effect });
      const session = await f.run();
      verifyDispatch(f);
      verifyRead(f);
      const answer = session.messages.at(-1);
      assert.equal(answer.runStatus, 'partially_completed', answer.content);
      assert.equal(answer.requirements?.find((item) => item.label === '核对提交或发送结果')?.passed, false);
      assert.ok(!answer.content.includes(claimed), answer.content);
    });
  }

  test('11. navigation and a later form submission are verified independently', async (ctx) => {
    const f = fixture(ctx);
    const session = await f.run([snapshot, click('@t2', '申请详情'), snapshot, submit, snapshot, claimed]);
    verifyComplete(session);
    assert.equal(f.approvals.length, 2);
    assert.deepEqual(
      f.writes.map(({ ref }) => ref),
      ['t2', 't1']
    );
    assert.notEqual(f.writes[0].receiptId, f.writes[1].receiptId);
    const reads = f.commands.filter((command) => command.action === 'snapshot' && command.receiptId);
    assert.deepEqual(
      reads.map(({ receipt }) => receipt),
      ['申请详情', receipt]
    );
    assert.deepEqual(
      reads.map(({ receiptId }) => receiptId),
      f.writes.map(({ receiptId }) => receiptId)
    );
  });

  test('11. the executor verifies the click even if the model stops before reading the page', async (ctx) => {
    const f = fixture(ctx);
    const session = await f.run([snapshot, submit, claimed]);
    verifyComplete(session);
    verifyDispatch(f);
    verifyRead(f);
    assert.deepEqual(
      f.commands.map((command) => command.action),
      ['snapshot', 'inspect', 'click_ref', 'snapshot']
    );
  });

  for (const confirmed of [false, true]) {
    test(
      '11. a model disconnect after dispatch preserves ' +
        (confirmed ? 'verified' : 'outstanding') +
        ' tab evidence',
      async (ctx) => {
        const f = fixture(ctx, confirmed ? {} : { review: () => ({ text: receipt }) });
        const fail = () => {
          throw Object.assign(new Error('connection closed'), { transportFailure: true });
        };
        const session = await f.run([snapshot, submit, fail, fail]);
        verifyDispatch(f);
        verifyRead(f);
        const answer = session.messages.at(-1);
        assert.match(answer.content, /模型连接中断/);
        if (confirmed) verifyComplete(session);
        else {
          assert.equal(answer.runStatus, 'needs_verification');
          assert.ok(session.checkpoint?.handedOffAction);
        }
      }
    );
  }

  test('11. a verified receipt survives truncation of a long page excerpt', async (ctx) => {
    const f = fixture(ctx, {
      review: (receiptId) => ({ text: page + '\n' + '详情'.repeat(2100), receiptId })
    });
    const session = await f.run();
    verifyComplete(session);
    verifyDispatch(f);
    verifyRead(f);
  });

  for (const [name, review] of [
    ['missing receipt ID', () => ({ text: receipt })],
    ['another operation', () => ({ text: receipt, receiptId: randomUUID() })],
    ['blocked response', (receiptId) => ({ text: receipt, receiptId, blocked: true })]
  ]) {
    test('11. authorized tab rejects matching success text with ' + name, async (ctx) => {
      const f = fixture(ctx, { review });
      const session = await f.run();
      const answer = session.messages.at(-1);
      assert.equal(answer.runStatus, 'needs_verification', answer.content);
      assert.ok(!answer.content.includes(claimed), answer.content);
      assert.equal(session.checkpoint?.handedOffAction?.receiptId, f.receiptId);
      verifyDispatch(f);
      verifyRead(f);
    });
  }

  test('11. an extension without receipt support cannot start a click', async (ctx) => {
    const f = fixture(ctx, { legacy: true });
    const session = await f.run();
    assert.equal(f.writes.length, 0);
    assert.equal(f.approvals.length, 0);
    assert.equal(f.commands.filter((command) => command.action === 'inspect').length, 1);
    assert.equal(session.messages.at(-1).runStatus, 'needs_verification');
    assert.match(session.messages.at(-1).content, /重新加载 PetPilot/);
  });

  test('11. authorized tab filling still succeeds without a click receipt', async (ctx) => {
    const f = fixture(ctx, { fill: true });
    const fill = [['browser_control', { action: 'fill_ref', ref: '@t1', text: '北区' }]];
    const session = await f.run([snapshot, fill, '已填写。'], '请将原网页的项目名称填为北区。');
    const answer = session.messages.at(-1);
    assert.equal(answer.runStatus, 'completed', answer.content);
    assert.equal(f.approvals.length, 1);
    assert.equal(f.writes.length, 0);
    assert.equal(f.fills.length, 1);
    assert.equal(f.fills[0].text, '北区');
    assert.equal(f.fills[0].proof, f.proof);
    assert.equal(f.fills[0].receiptId, undefined);
  });

  test('11. authorized tab resumes after a lost click response by checking the original receipt once', async (ctx) => {
    const f = fixture(ctx, { disconnect: true });
    const first = await f.run([snapshot, submit, claimed]);
    assert.notEqual(first.messages.at(-1).runStatus, 'completed');
    assert.ok(first.checkpoint?.handedOffAction);
    const count = f.commands.length;
    const session = await f.resume([snapshot, claimed]);
    verifyComplete(session);
    verifyDispatch(f);
    verifyRead(f);
    assert.deepEqual(
      f.commands.slice(count).map((command) => command.action),
      ['snapshot']
    );
  });

  test('11. legacy checkpoints cannot verify an earlier click by unbound words alone', async (ctx) => {
    const f = fixture(ctx, { disconnect: true, review: () => ({ text: receipt }) });
    await f.run([snapshot, submit, claimed]);
    const previous = reload(f.atDispatch());
    previous.checkpoint.handedOffAction = { receipt };
    const session = await f.resume([snapshot, claimed], previous);
    assert.equal(session.messages.at(-1).runStatus, 'needs_verification');
    assert.ok(session.checkpoint?.handedOffAction);
    assert.equal(f.approvals.length, 1);
    assert.equal(f.writes.length, 1);
  });

  test('11. a new request cannot replace an unresolved tab submission after a restart', async (ctx) => {
    const f = fixture(ctx, { disconnect: true, review: () => ({ text: page }) });
    const first = await f.run([snapshot, submit, claimed]);
    assert.ok(first.checkpoint?.handedOffAction);
    const restored = reload(first);
    const session = await f.run([snapshot, submit, claimed], '请在原标签页重新提交表单。', restored);
    assert.equal(f.approvals.length, 1);
    assert.equal(f.writes.length, 1);
    assert.equal(session.checkpoint?.handedOffAction?.receiptId, f.receiptId);
    assert.notEqual(session.messages.at(-1).runStatus, 'completed');
  });

  test('11. chat can answer while retaining a pending tab receipt for review', async (ctx) => {
    const f = fixture(ctx, { disconnect: true });
    const first = await f.run([snapshot, submit, claimed]);
    assert.equal(first.checkpoint?.handedOffAction?.receiptId, f.receiptId);
    const before = f.commands.length;
    const response = '回执是处理结果的证明。';
    const result = await f.run([response], '什么是回执？', reload(first), 'chat');
    const answer = result.messages.at(-1);
    assert.equal(answer.runStatus, 'answered', answer.content);
    assert.equal(answer.content, response);
    assert.deepEqual(result.checkpoint, reload(first.checkpoint));
    assert.equal(f.commands.length, before);
  });

  function transientReceipt(ctx, matched) {
    let reviewed = false;
    return fixture(ctx, {
      review(receiptId) {
        if (reviewed) return { text: page };
        reviewed = true;
        return { text: page + '\n' + receipt, receiptId: matched ? receiptId : randomUUID() };
      }
    });
  }

  test('11. a mismatched receipt cannot clear the hold for a second click', async (ctx) => {
    const f = transientReceipt(ctx, false);
    const session = await f.run([snapshot, submit, snapshot, snapshot, submit, claimed]);
    assert.equal(f.approvals.length, 1);
    assert.equal(f.writes.length, 1);
    assert.equal(session.checkpoint?.handedOffAction?.receiptId, f.receiptId);
  });

  test('11. a dismissed receipt does not authorize a second submission in the same turn', async (ctx) => {
    const f = transientReceipt(ctx, true);
    const session = await f.run([snapshot, submit, snapshot, snapshot, submit, claimed]);
    verifyComplete(session);
    verifyDispatch(f);
    verifyRead(f);
  });

  test('11. changing the expected wording cannot resubmit a verified form', async (ctx) => {
    const f = fixture(ctx);
    const session = await f.run([snapshot, submit, snapshot, click('@t1', '申请成功'), claimed]);
    verifyComplete(session);
    verifyDispatch(f);
    verifyRead(f);
  });

  test('11. a crash after receipt verification keeps the original submission completed', async (ctx) => {
    const f = transientReceipt(ctx, true);
    await f.run();
    // Restore the snapshot saved after verification but before the final answer.
    assert.ok(f.afterReceipt());
    const session = await f.resume([snapshot, submit, claimed], f.afterReceipt());
    verifyDispatch(f);
    verifyComplete(session);
  });
};
