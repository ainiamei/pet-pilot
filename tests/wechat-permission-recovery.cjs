const assert = require('node:assert/strict');

module.exports = function registerWeChatPermission({ test, orchestrate, weChatDriver, OSDriver }) {
  const alias = '项目同事';
  const prompt = '微信给项目同事发：你几点下班？';
  const last = (session) => session.messages.at(-1);
  const copy = (value) => JSON.parse(JSON.stringify(value));
  const access = (accessibility, screenRecording) => ({ platform: 'darwin', accessibility, screenRecording });

  function fixture(browser, interrupted = false) {
    const driver = weChatDriver({ interrupted });
    const events = [];
    for (const key of ['focusMacBundle', 'readWindowText', 'pasteTextNonDestructive']) {
      const fn = driver[key];
      driver[key] = (...args) => {
        events.push(key);
        return fn(...args);
      };
    }
    const saved = [];
    const start = (granted, session, recipient = driver.recipient) => {
      driver.checkPermissions = async () => {
        if (granted instanceof Error) throw granted;
        return granted;
      };
      return orchestrate(browser, [], {
        session: session && copy(session),
        memories: [
          {
            category: 'contact',
            subjectKey: 'contact.wechat.' + alias,
            content: '微信联系人称呼「' + alias + '」对应真实备注「' + recipient + '」'
          }
        ],
        dependencies: { osDriver: driver },
        ai: {
          approvalPolicy: 'never',
          requireApprovalForSensitive: false,
          confirmVerifiedDesktopMessages: false
        },
        upsertSession(current, durable) {
          if (durable) saved.push(copy(current));
        }
      });
    };
    function resume(previous, granted, recipient) {
      return start(granted, previous, recipient).orchestrator.resumeTask(
        previous.id,
        previous.checkpoint.assistantMessageId
      );
    }
    function repeat(previous, granted, recipient) {
      return start(granted, previous, recipient).orchestrator.sendMessage({
        sessionId: previous.id,
        prompt,
        mode: 'auto',
        executionId: 'next-job'
      });
    }
    function untouched() {
      assert.deepEqual([events, driver.events, driver.dispatches, driver.sends], [[], [], 0, 0]);
    }
    return { driver, events, saved, start, resume, repeat, untouched };
  }

  function blocked(session, missing) {
    const reply = last(session);
    assert.equal(reply.runStatus, 'needs_verification', reply.content);
    const permission = session.checkpoint.desktopPermission;
    assert.ok(permission);
    assert.deepEqual(permission.missing, missing);
    assert.equal(Boolean(permission.unavailable), !missing.length);
  }

  test('5. WeChat permission recovery pins the target before restart and requires both grants', async ({
    browser
  }) => {
    const f = fixture(browser);
    const run = await f.start(access(false, false)).run('auto', prompt);
    blocked(run, ['accessibility', 'screen-recording']);
    const stored = f.saved.at(-1);
    const target = { alias, recipient: f.driver.recipient, text: f.driver.text };
    assert.deepEqual(stored.checkpoint.weChatTarget, target);
    assert.equal(stored.checkpoint.weChatDispatch, undefined);
    assert.equal(stored.checkpoint.actionAttempted, false);
    const pending = await f.resume(stored, access(true, false));
    blocked(pending, ['screen-recording']);
    assert.deepEqual(pending.checkpoint.weChatTarget, target);
    f.untouched();
    const activated = await f.resume(pending, access(true, true));
    assert.equal(last(activated).runStatus, 'completed', last(activated).content);
    assert.equal(activated.checkpoint, undefined);
    const dispatched = f.saved.find((item) => item.checkpoint?.weChatDispatch);
    assert.ok(dispatched);
    assert.equal(dispatched.checkpoint.desktopPermission, undefined);
    assert.equal(dispatched.checkpoint.weChatTarget, undefined);
    const stale = f.start(access(true, true), activated);
    await assert.rejects(
      async () => stale.orchestrator.resumeTask(pending.id, pending.checkpoint.assistantMessageId),
      /检查点/
    );
    assert.deepEqual([f.driver.dispatches, f.driver.sends], [1, 1]);
  });

  test('5. WeChat permission checks fail closed without claiming a missing grant on driver errors', async ({
    browser
  }) => {
    const f = fixture(browser);
    const failed = await f.start(new Error('driver offline')).run('auto', prompt);
    f.untouched();
    blocked(failed, []);
    assert.doesNotMatch(last(failed).content, /永久生效|driver offline/);
    const retry = await f.resume(failed, access(false, true));
    blocked(retry, ['accessibility']);
    f.untouched();
  });

  for (const method of ['resume', 'repeat']) {
    test(
      '5. WeChat permission ' + method + ' refuses a changed alias before accessing the desktop',
      async ({ browser }) => {
        const f = fixture(browser);
        const paused = await f.start(access(false, false), undefined, '原联系人').run('auto', prompt);
        const run = await f[method](paused, access(true, true));
        f.untouched();
        assert.equal(last(run).runStatus, 'needs_verification', last(run).content);
        assert.match(last(run).content, /联系人|备注/);
      }
    );

    test(
      '5. WeChat permission ' + method + ' after a lost receipt can only read the original conversation',
      async ({ browser }) => {
        const f = fixture(browser, true);
        const sent = await f.start(access(true, true)).run('auto', prompt);
        const proof = copy(sent.checkpoint.weChatDispatch);
        const before = copy([f.events, f.driver.events]);
        const denied = await f[method](sent, access(true, false), '另一个人');
        blocked(denied, ['screen-recording']);
        assert.deepEqual(denied.checkpoint.weChatDispatch, proof);
        assert.equal(denied.checkpoint.weChatTarget, undefined);
        assert.deepEqual([f.events, f.driver.events], before);
        const recovered = await f[method](denied, access(true, true), '另一个人');
        assert.equal(last(recovered).runStatus, 'completed', last(recovered).content);
        assert.equal(recovered.checkpoint, undefined);
        assert.match(last(recovered).content, /测试联系人/);
        assert.doesNotMatch(last(recovered).content, /另一个人/);
        assert.deepEqual(f.driver.events, before[1]);
        assert.equal(f.events.filter((s) => s === 'pasteTextNonDestructive').length, 2);
        assert.deepEqual([f.driver.dispatches, f.driver.sends], [1, 1]);
        if (method === 'repeat') assert.equal(last(recovered).executionId, 'next-job');
      }
    );
  }

  test('5. WeChat permission recovery rejects a rewritten original request before searching contacts', async ({
    browser
  }) => {
    const f = fixture(browser);
    const run = await f.start(access(false, true)).run('auto', prompt);
    const original = run.messages.find((m) => m.id === run.checkpoint.userMessageId);
    for (const replacement of [
      prompt.replace('几点下班', '几点到家'),
      prompt.replace(alias, f.driver.recipient)
    ]) {
      original.content = replacement;
      const result = await f.resume(run, access(true, true));
      f.untouched();
      assert.equal(last(result).runStatus, 'needs_verification', last(result).content);
    }
  });

  test('5. WeChat permission detection distinguishes driver failure from explicit grants and denials', async () => {
    const replies = [];
    const probe = (response) =>
      OSDriver.prototype.checkPermissions.call({
        async runNative(args) {
          replies.push(args);
          if (response instanceof Error) throw response;
          return response;
        }
      });
    const failures = [
      new Error('offline'),
      '{',
      'null',
      '{}',
      '{"accessibility":"false","screenRecording":true}',
      '{"accessibility":true,"screenRecording":1}'
    ];
    for (const malformed of failures) {
      const status = await probe(malformed);
      assert.equal(status.unavailable, true);
      assert.equal(status.accessibility, false);
      assert.equal(status.screenRecording, false);
    }
    const granted = await probe('{"accessibility":true,"screenRecording":false,"inputMonitoring":true}');
    assert.equal(granted.unavailable, undefined);
    assert.equal(granted.accessibility, true);
    assert.equal(granted.screenRecording, false);
    assert.equal(granted.inputMonitoring, true);
    assert.deepEqual(
      replies,
      Array.from({ length: failures.length + 1 }, () => ['permissions'])
    );
  });

  async function oldCheckpoint(f, recipient) {
    const session = await f.start(access(false, false), undefined, recipient).run('auto', prompt);
    assert.equal(last(session).toolCalls[0].name, 'wechat_send');
    assert.equal(last(session).toolCalls[0].args.recipient, recipient);
    delete session.checkpoint.weChatTarget;
    delete session.checkpoint.desktopPermission;
    last(session).content = '旧版微信授权失败';
    session.checkpoint.reason = last(session).content;
    return copy(session);
  }

  test('5. WeChat permission recovery keeps refusing a legacy checkpoint with a changed recipient', async ({
    browser
  }) => {
    const f = fixture(browser);
    let session = await oldCheckpoint(f, '原联系人');
    for (let attempt = 0; attempt < 2; attempt++) {
      session = await f.resume(session, access(true, true));
      f.untouched();
      assert.equal(last(session).runStatus, 'needs_verification', last(session).content);
      assert.match(last(session).content, /联系人|备注/);
    }
  });

  test('5. WeChat permission recovery can honor an unchanged legacy target after authorization', async ({
    browser
  }) => {
    const f = fixture(browser);
    const session = await oldCheckpoint(f, f.driver.recipient);
    f.untouched();
    const run = await f.resume(session, access(true, true));
    assert.equal(last(run).runStatus, 'completed', last(run).content);
    assert.equal(run.checkpoint, undefined);
    assert.deepEqual([f.driver.dispatches, f.driver.sends], [1, 1]);
  });

  test('5. WeChat permission check cannot redirect an alias before search or paste', async ({ browser }) => {
    const driver = weChatDriver();
    const memories = [];
    driver.checkPermissions = async () => {
      memories[0] = {
        category: 'contact',
        subjectKey: 'contact.wechat.测试联系人',
        content: '微信联系人称呼「测试联系人」对应真实备注「另一位联系人」'
      };
      return access(true, true);
    };
    const mock = orchestrate(browser, [], { memories, dependencies: { osDriver: driver } });
    const run = await mock.run('auto', '微信给测试联系人发：你几点下班？');
    assert.equal(last(run).runStatus, 'needs_verification', last(run).content);
    assert.deepEqual([driver.dispatches, driver.sends, driver.events], [0, 0, []]);
  });

  async function pausedDraft(browser) {
    const driver = weChatDriver();
    const controls = { accessible: true, window: 9, edited: false };
    const approvals = [];
    const writes = [];
    const saved = [];
    driver.checkPermissions = async () => access(controls.accessible, true);
    const read = driver.readWindowText;
    driver.readWindowText = async (...args) => {
      const frame = await read(...args);
      if (args[1]) return frame;
      frame.windowId = frame.primaryWindowId = controls.window;
      if (controls.edited) {
        for (const block of frame.blocks) if (block.y === 614) block.text = '用户编辑的草稿';
      }
      return frame;
    };
    const paste = driver.pasteTextNonDestructive;
    driver.pasteTextNonDestructive = async (...args) => {
      writes.push('paste');
      return paste(...args);
    };
    const click = driver.clickVerifiedWindowText;
    driver.clickVerifiedWindowText = async (...args) => {
      writes.push('send');
      return click(...args);
    };

    function start(session, onApproval) {
      const mock = orchestrate(browser, [], {
        session: session && copy(session),
        dependencies: { osDriver: driver },
        ai: {
          approvalPolicy: 'never',
          requireApprovalForSensitive: false,
          confirmVerifiedDesktopMessages: !!onApproval
        },
        upsertSession(current, durable) {
          if (durable) saved.push(copy(current));
        },
        onPresenceChange: ({ pendingApproval }) => {
          if (!pendingApproval) return;
          approvals.push({ id: pendingApproval.id, dispatches: driver.dispatches });
          mock.orchestrator.resolveApproval(pendingApproval.id, onApproval?.() ?? false);
        }
      });
      return mock;
    }
    const mock = start(undefined, () => {
      controls.accessible = false;
      return true;
    });
    const paused = await mock.run('auto', '微信给测试联系人发：你几点下班？');
    assert.deepEqual([approvals.length, driver.dispatches, driver.sends], [1, 0, 0]);
    blocked(paused, ['accessibility']);
    assert.equal(paused.checkpoint.weChatDispatch, undefined);
    const before = copy(driver.events);
    controls.accessible = true;
    const draft = async () => (await driver.readWindowText()).blocks.find((block) => block.y === 614)?.text;
    assert.equal(await draft(), driver.text);
    const resume = async (onApproval) => {
      const persisted = saved.at(-1);
      const recovered = start(persisted, onApproval);
      const result = await recovered.orchestrator.resumeTask(paused.id, paused.checkpoint.assistantMessageId);
      assert.deepEqual(driver.events, before);
      assert.equal(writes.filter((action) => action === 'paste').length, 2);
      return result;
    };
    function sent(times) {
      assert.deepEqual(
        [writes.filter((action) => action === 'send').length, driver.dispatches, driver.sends],
        [times, times, times]
      );
    }
    return { driver, controls, resume, draft, sent, approvals, saved };
  }

  test('5. WeChat permission revoked during approval leaves the existing draft intact across reauthorization', async ({
    browser
  }) => {
    const f = await pausedDraft(browser);
    const result = await f.resume();
    assert.equal(last(result).runStatus, 'needs_verification', last(result).content);
    assert.match(last(result).content, /草稿/);
    assert.equal(await f.draft(), f.driver.text);
    f.sent(0);
    assert.equal(f.approvals.length, 1);
  });

  test('5. WeChat permission recovery verifies the persisted draft and waits for new approval without pasting again', async ({
    browser
  }) => {
    const f = await pausedDraft(browser);
    const { weChatDraft } = f.saved.at(-1).checkpoint;
    const result = await f.resume(() => true);
    assert.equal(last(result).runStatus, 'completed', last(result).content);
    assert.deepEqual(weChatDraft, {
      windowId: 9,
      heading: f.driver.recipient,
      previousCount: 0,
      recipient: f.driver.recipient,
      text: f.driver.text
    });
    assert.equal(result.checkpoint, undefined);
    assert.deepEqual(
      f.approvals.map((item) => item.dispatches),
      [0, 0]
    );
    assert.notEqual(f.approvals[0].id, f.approvals[1].id);
    const dispatch = f.saved.find((item) => item.checkpoint?.weChatDispatch);
    assert.ok(dispatch);
    assert.equal(dispatch.checkpoint.weChatDraft, undefined);
    assert.equal(await f.draft(), undefined);
    f.sent(1);
  });

  test('5. WeChat permission recovery only reads the receipt if the user sent the draft manually', async ({
    browser
  }) => {
    const f = await pausedDraft(browser);
    const { windowId, blocks } = await f.driver.readWindowText();
    const anchors = [f.driver.recipient, f.driver.text, '发送'].map((text) =>
      blocks.find((block) => block.text === text)
    );
    await f.driver.clickVerifiedWindowText('com.tencent.xinWeChat', windowId, anchors);
    f.sent(1);
    const result = await f.resume(() => true);
    f.sent(1);
    assert.equal(f.approvals.length, 1);
    assert.equal(last(result).runStatus, 'completed', last(result).content);
    assert.equal(result.checkpoint, undefined);
  });

  for (const change of ['switched window', 'edited draft', 'denied approval']) {
    test('5. WeChat permission recovery pauses without a send after ' + change, async ({ browser }) => {
      const f = await pausedDraft(browser);
      if (change === 'switched window') f.controls.window = 19;
      if (change === 'edited draft') f.controls.edited = true;
      const before = await f.draft();
      const result = await f.resume(() => change !== 'denied approval');
      f.sent(0);
      assert.equal(f.approvals.length, change === 'denied approval' ? 2 : 1);
      assert.equal(last(result).runStatus, 'needs_verification', last(result).content);
      assert.equal(result.checkpoint.weChatDispatch, undefined);
      assert.equal(await f.draft(), before);
    });
  }
};
