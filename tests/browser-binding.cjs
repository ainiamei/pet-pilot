const assert = require('node:assert/strict');

module.exports = function registerBindingTests({ test, currentContents, orchestrate, findRef, status }) {
  // Count real DOM events, including those delivered to a replacement node.
  async function fixture({ browser, origin }, init = '') {
    const url = origin + '/approval';
    await browser.navigate(url);
    const page = currentContents(url);
    const evaluate = (js) => page.executeJavaScript(js);
    await evaluate(`
      document.body.innerHTML = '<select id="acct" aria-label="Account"><option value="north">Same name</option><option value="south">Same name</option></select>' +
        '<form action="/test"><input aria-label="付款备注" id="memo"><input aria-label="普通备注" id="other">' +
        '<select id="choice" aria-label="频率"><option value="d">每日</option><option value="w">每周</option></select>' +
        '<button type="submit" id="send">Send draft</button></form>';
      window.writes = [];
      window.keys = [];
      window.switched = () => { document.getElementById("acct").value = "south"; };
      document.addEventListener('input', e => writes.push(e.target.id + ':' + e.target.value));
      document.addEventListener('keydown', e => keys.push(e.target.id));
      document.addEventListener('submit', e => { e.preventDefault(); window.sends++; });
      document.getElementById("memo").focus();
      ${init}
      void 0;
    `);
    const snap = await browser.snapshot();
    const ref = (name) => findRef(snap, name);
    const run = async (args, duringApproval, approvalEnabled = Boolean(duringApproval)) => {
      const approvals = [];
      let pending;
      const job = orchestrate(browser, [[['browser_control', args]], '已核对。'], {
        ai: { requireApprovalForSensitive: approvalEnabled, harnessLearningEnabled: false },
        onPresenceChange: ({ pendingApproval }) => {
          if (!pendingApproval) return;
          approvals.push(pendingApproval.detail);
          pending = evaluate(duringApproval || 'true').finally(() =>
            job.orchestrator.resolveApproval(pendingApproval.id, true)
          );
        }
      });
      let dispatches = 0;
      const send = page.sendInputEvent;
      page.sendInputEvent = function (event) {
        dispatches++;
        return send.call(this, event);
      };
      try {
        const result = await job.run('computer_use', '请核对测试表单');
        await pending;
        return {
          status: status(result),
          approvals,
          dispatches,
          ...(await evaluate('({writes, keys, sends})'))
        };
      } finally {
        page.sendInputEvent = send;
      }
    };
    const batch = {
      action: 'fill_fields',
      url,
      accountRef: snap.elementsText.includes('Account') ? ref('Account') : undefined,
      fields: [
        { label: '付款备注', value: 'draft' },
        { label: '普通备注', value: 'another' }
      ]
    };
    return { ref, run, batch, evaluate };
  }

  test('11. a cloned submit control with identical markup cannot inherit approval', async (ctx) => {
    const { ref, run } = await fixture(ctx);
    const result = await run(
      { action: 'click_ref', ref: ref('Send draft') },
      'send.replaceWith(send.cloneNode(true))'
    );
    assert.equal(result.approvals.length, 1);
    assert.equal(result.sends, 0);
    assert.notEqual(result.status, 'completed');
  });

  test('11. first sensitive fill binds the real control without exposing its payload', async (ctx) => {
    const { ref, run } = await fixture(ctx);
    const result = await run(
      { action: 'fill_ref', ref: ref('付款备注'), text: 'private draft' },
      'memo.replaceWith(memo.cloneNode(true))'
    );
    assert.deepEqual(result.writes, []);
    assert.match(result.approvals[0], /付款备注/);
    assert.doesNotMatch(result.approvals[0], /private draft/);
    assert.notEqual(result.status, 'completed');
  });

  for (const action of ['fill_ref', 'select_ref', 'click_ref']) {
    test(
      '11. ' + action + ' rejects a same-label account changed since observation even with prompts off',
      async (ctx) => {
        const { ref, run, evaluate } = await fixture(ctx);
        const target = { fill_ref: '普通备注', select_ref: '频率', click_ref: 'Send draft' }[action];
        await evaluate('switched()');
        const result = await run({ action, ref: ref(target), accountRef: ref('Account'), text: '每周' });
        assert.deepEqual(result.writes, []);
        assert.equal(result.sends, 0);
        assert.notEqual(result.status, 'completed');
      }
    );
  }

  test('11. Enter is never redirected to a different focused control during approval', async (ctx) => {
    const { ref, run } = await fixture(ctx);
    const result = await run({ action: 'press_key', key: 'Enter', ref: ref('付款备注') }, 'other.focus()');
    assert.equal(result.approvals.length, 1);
    assert.equal(result.dispatches, 0);
    assert.deepEqual(result.keys, []);
    assert.equal(result.sends, 0);
    assert.notEqual(result.status, 'completed');
  });

  test('11. an account-bound batch survives unchanged approval and writes each field once', async (ctx) => {
    const { batch, run } = await fixture(ctx);
    const result = await run(batch, 'true');
    assert.match(result.approvals[0], /Same name/);
    assert.deepEqual(result.writes, ['memo:draft', 'other:another']);
    assert.equal(result.status, 'completed');
  });

  test('11. a replaced option with the same label cannot inherit a selection', async (ctx) => {
    const { ref, run } = await fixture(ctx);
    const result = await run(
      { action: 'select_ref', ref: ref('频率'), accountRef: ref('Account'), option: '每周' },
      'choice.options[1].value="wrong"'
    );
    assert.equal(result.approvals.length, 1);
    assert.deepEqual(result.writes, []);
    assert.notEqual(result.status, 'completed');
  });

  test('11. resolving a label cannot silently replace the original user account', async (ctx) => {
    const { ref, run, evaluate } = await fixture(ctx);
    await evaluate('switched()');
    const result = await run({
      action: 'fill_ref',
      label: '普通备注',
      accountRef: ref('Account'),
      text: 'draft'
    });
    assert.deepEqual(result.writes, []);
    assert.notEqual(result.status, 'completed');
  });

  test('11. a malformed recipient reference cannot be ignored on the first edit', async (ctx) => {
    const { ref, run } = await fixture(ctx);
    const result = await run({ action: 'fill_ref', ref: ref('普通备注'), text: 'draft', recipientRef: 7 });
    assert.deepEqual(result.writes, []);
    assert.notEqual(result.status, 'completed');
  });

  for (const resolveByLabel of [true, false]) {
    test(
      '11. a visible account switch blocks an unqualified edit by ' + (resolveByLabel ? 'label' : 'ref'),
      async (ctx) => {
        const { ref, run, evaluate } = await fixture(ctx);
        await evaluate('switched()');
        const target = resolveByLabel ? { label: '普通备注' } : { ref: ref('普通备注') };
        const result = await run({ action: 'fill_ref', ...target, text: 'notes' });
        assert.deepEqual(result.writes, []);
        assert.notEqual(result.status, 'completed');
      }
    );
  }

  test('11. contradictory field name and control number never write to the wrong field', async (ctx) => {
    const { ref, run } = await fixture(ctx);
    const result = await run({
      action: 'fill_ref',
      ref: ref('普通备注'),
      label: '付款备注',
      text: 'private'
    });
    assert.deepEqual(result.writes, []);
    assert.notEqual(result.status, 'completed');
  });

  test('11. a same-markup replacement on an ordinary batch blocks every field', async (ctx) => {
    const { run, batch, evaluate } = await fixture(ctx, 'acct.setAttribute("aria-label", "Scope");');
    await evaluate('other.replaceWith(other.cloneNode(true))');
    const result = await run({
      action: 'fill_fields',
      url: batch.url,
      fields: [
        { label: '普通备注', value: 'notes' },
        { label: '频率', value: '每周' }
      ]
    });
    assert.deepEqual(result.writes, []);
    assert.notEqual(result.status, 'completed');
  });

  test('11. a mid-batch account switch prevents the second write without retrying the first', async (ctx) => {
    const { batch, run } = await fixture(ctx, 'memo.oninput = switched;');
    const result = await run(batch);
    assert.deepEqual(result.writes, ['memo:draft']);
    assert.notEqual(result.status, 'completed');
  });

  test('11. focus and input handlers cannot redirect a write or its submission', async (ctx) => {
    for (const phase of ['focus', 'input']) {
      // Electron background pages can update activeElement without firing a focus event.
      // Hook the actual focus call so both platforms exercise the synchronous switch.
      const hook =
        phase === 'focus'
          ? 'other.focus = function () { HTMLInputElement.prototype.focus.call(this); switched(); };'
          : 'other.oninput = switched;';
      const { ref, run, evaluate } = await fixture(ctx, hook);
      const result = await run({
        action: 'fill_ref',
        ref: ref('普通备注'),
        text: 'draft',
        accountRef: ref('Account'),
        pressEnter: true
      });
      assert.equal(await evaluate('acct.value'), 'south');
      assert.deepEqual(result.writes, phase === 'focus' ? [] : ['other:draft']);
      assert.equal(result.sends, 0);
      assert.notEqual(result.status, 'completed');
    }
  });

  test('11. label resolution preserves the bound account without prompting for ordinary unbound edits', async (ctx) => {
    const { ref, run } = await fixture(ctx);
    const result = await run(
      { action: 'fill_ref', label: '普通备注', accountRef: ref('Account'), text: 'notes' },
      'true'
    );
    assert.match(result.approvals[0], /Same name/);
    assert.deepEqual(result.writes, ['other:notes']);
    assert.equal(result.status, 'completed');
    const ordinary = await fixture(ctx);
    const plain = await ordinary.run(
      { action: 'fill_ref', ref: ordinary.ref('普通备注'), text: 'ok' },
      undefined,
      true
    );
    assert.deepEqual(plain.approvals, []);
    assert.deepEqual(plain.writes, ['other:ok']);
  });
};
