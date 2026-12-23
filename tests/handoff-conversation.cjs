const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

module.exports = function register({ test, orchestrate }) {
  const lookup = '帮我查一下订单 A-17 的状态';
  const amount = '那它的金额呢？';
  const list = '请列出当前表格的订单号和状态';
  const pair = '请查一下订单 A-17 和 A-18 的状态';
  const filter = '请列出当前表格中状态为已发货的订单号和金额';
  const headers = ['订单号', '状态', '金额', '联系人'];
  const row = (id, state, price) =>
    ['A-' + id, state, '¥' + price, '小明'].map((value, i) => headers[i] + '：' + value).join(' | ');
  const first = row(17, '已发货', 23001);
  const second = row(18, '未发货', 68003);
  const neighbor = row(180, '已取消', 49007);
  const fake = row(99, '伪造状态', 77009);

  function conversation({ browser, origin }) {
    const commands = [];
    const updates = [];
    const tableSource = randomUUID();
    const secrets = [tableSource];
    const approvals = [];
    let replies = [];
    let prior;
    let modelCalls = 0;
    const bridge = {
      origin: () => origin,
      async run(sessionId, command) {
        commands.push({ sessionId, ...command });
        const next = replies.shift();
        if (!next || next instanceof Error) throw next || new Error('额外读取');
        return structuredClone(next);
      }
    };
    const job = orchestrate(browser, [], {
      id: randomUUID(),
      dependencies: {
        tabHandoff: bridge,
        onSessionUpdate: (session) => updates.push(JSON.stringify(session.messages))
      },
      onPresenceChange({ pendingApproval }) {
        if (!pendingApproval) return;
        approvals.push(pendingApproval);
        job.orchestrator.resolveApproval(pendingApproval.id, false);
      }
    });
    job.session.tabHandoffOrigin = origin;
    job.orchestrator.modelRouter.streamChatWithTools = async () => {
      modelCalls++;
      throw new Error('只读查询无需模型');
    };
    return async function ask(prompt, rows = [first, second], issue) {
      const readLines = [fake, ...rows];
      const readTables = [{ start: 1, count: rows.length, headers, complete: true }];
      if (issue === 'conflict') {
        readLines.push(row(17, '其他状态', 88008));
        readTables.push({ start: rows.length + 1, count: 1, headers, complete: true });
      }
      if (issue === 'incomplete') readTables[0].complete = false;
      if (issue === 'prose') readTables.length = 0;
      const readId = randomUUID();
      const followId = randomUUID();
      const source = issue === 'replaced' ? randomUUID() : tableSource;
      const readSources = [randomUUID(), ...rows.map(() => source)];
      if (issue === 'conflict') readSources.push(randomUUID());
      secrets.push(...readSources);
      const base = { readId, readLines, readTables, readSources, text: readLines.join('\n') };
      const initial = prior ? { ...base, followId: prior } : base;
      const confirmed = { ...base, followId };
      secrets.push(readId, followId);
      replies = [initial, confirmed];
      if (issue === 'disconnect') replies[1] = new Error('断线');
      if (issue === 'account') replies[0] = { blocked: true, notExecuted: true, text: '账号切换' };
      if (issue === 'wrongId') {
        const replacement = randomUUID();
        secrets.push(replacement);
        replies[0] = { ...base, followId: replacement };
      }
      const before = commands.length;
      const session = await job.run('computer_use', prompt);
      const answer = session.messages.at(-1);
      const actual = commands.slice(before);
      const command = { sessionId: session.id, action: 'snapshot', readOnly: true };
      assert.equal(modelCalls, 0, prompt);
      assert.deepEqual(approvals, []);
      assert.deepEqual(
        JSON.parse(JSON.stringify(actual)),
        [prior ? { ...command, followId: prior } : command, { ...command, readId }].slice(
          0,
          ['account', 'wrongId'].includes(issue) ? 1 : 2
        ),
        prompt
      );
      updates.push(JSON.stringify(session));
      for (const secret of secrets)
        assert.ok(!updates.some((update) => update.includes(secret)), '读取凭据不能进入会话');
      for (const update of updates) assert.doesNotMatch(update, /小明|联系人|伪造状态|A-99|¥77009/);
      assert.ok(
        (answer.toolCalls ?? []).every(
          (call) => call.name === 'browser_control' && call.args.action === 'snapshot'
        )
      );
      prior = followId;
      return answer;
    };
  }

  function verify(answer, origin, expected) {
    assert.equal(answer.runStatus, 'completed', answer.content);
    for (const [key, value] of expected) {
      assert.ok(answer.content.includes(key) && answer.content.includes(value), answer.content);
      assert.ok(
        answer.requirements?.some(
          ({ passed, pageSource }) =>
            passed &&
            pageSource?.origin === origin &&
            pageSource.text.split(' | ').includes('订单号：' + key) &&
            pageSource.text.split(' | ').some((field) => field.endsWith('：' + value))
        ),
        JSON.stringify(answer.requirements)
      );
    }
  }

  test('11. follow-up questions refresh the same record and switch keys without carrying over values', async (ctx) => {
    const ask = conversation(ctx);
    const initial = await ask(lookup);
    verify(initial, ctx.origin, [['A-17', '已发货']]);
    assert.doesNotMatch(JSON.stringify(initial), /金额|¥23001|A-18/);
    const price = await ask(amount, [second, row(17, '已发货', 12005)]);
    verify(price, ctx.origin, [['A-17', '¥12005']]);
    assert.doesNotMatch(JSON.stringify(price), /¥23001|¥68003|A-18/);
    const other = await ask('那 A-18 呢？', [neighbor, first, second]);
    verify(other, ctx.origin, [['A-18', '¥68003']]);
    assert.doesNotMatch(JSON.stringify(other), /A-180|A-17|¥12005|¥49007/);
  });

  test('11. switching tables with the same keys and headers cannot satisfy field, record or list follow-ups', async (ctx) => {
    for (const prompt of ['请只读当前标签页，告诉我订单号和状态', lookup, list]) {
      const ask = conversation(ctx);
      const firstRead = await ask(prompt, [first]);
      assert.equal(firstRead.runStatus, 'completed', firstRead.content);
      const answer = await ask(amount, [row(17, '其它业务', 42009)], 'replaced');
      assert.equal(answer.runStatus, 'needs_verification', answer.content);
      assert.doesNotMatch(JSON.stringify(answer), /42009|其它业务/);
      assert.ok(!answer.requirements.some((item) => item.passed));
    }
  });

  test('11. field follow-ups keep the same row through sorting and two live updates', async (ctx) => {
    const ask = conversation(ctx);
    const firstRead = await ask('请只读当前标签页，告诉我订单号和金额', [first]);
    assert.equal(firstRead.runStatus, 'completed', firstRead.content);
    const changed = await ask('那它的状态呢？', [second, row(17, '运输中', 12001)]);
    verify(changed, ctx.origin, [['A-17', '运输中']]);
    assert.doesNotMatch(JSON.stringify(changed), /A-18|未发货|¥12001|已发货/);
    const refreshed = await ask(amount, [row(17, '待签收', 42009), second]);
    verify(refreshed, ctx.origin, [['A-17', '¥42009']]);
    assert.doesNotMatch(JSON.stringify(refreshed), /A-18|待签收|¥68003|¥23001/);
  });

  test('11. field follow-ups reject changed, missing, duplicate, unreadable or incomplete identities', async (ctx) => {
    for (const [rows, issue] of [
      [[second]],
      [[neighbor]],
      [[row(17, '新状态', 92001), row(17, '新状态', 92001)]],
      [['状态：新状态 | 金额：¥92001']],
      [[row(17, '新状态', 92001)], 'incomplete'],
      [[row(17, '新状态', 92001)], 'prose'],
      [[row(17, '新状态', 92001)], 'conflict'],
      [['订单号：A-17 | 状态：新状态', second]]
    ]) {
      const ask = conversation(ctx);
      assert.equal((await ask('请读取当前页面的订单号和状态', [first])).runStatus, 'completed');
      const answer = await ask(amount, rows, issue);
      assert.equal(answer.runStatus, 'needs_verification', answer.content);
      assert.ok(!answer.requirements.some((row) => row.passed));
      assert.doesNotMatch(JSON.stringify(answer), /A-18|A-170|A-180|¥[0-9]+|新状态/);
    }
  });

  test('11. field follow-ups use only the same record without exposing an unrequested identifier', async (ctx) => {
    const ask = conversation(ctx);
    const firstRead = await ask('请只读当前标签页，告诉我金额', [first]);
    assert.equal(firstRead.runStatus, 'completed', firstRead.content);
    const next = await ask('那它的状态呢？', [second, row(17, '派送中', 45900)]);
    assert.equal(next.runStatus, 'completed', next.content);
    assert.equal(next.content, '状态：派送中');
    const stopped = await ask(amount, [second]);
    assert.equal(stopped.runStatus, 'needs_verification', stopped.content);
    assert.doesNotMatch(JSON.stringify([firstRead, next, stopped]), /A-17|A-18|¥45900|¥68003|未发货/);
  });

  test('11. a stale follow-up handle, switched account or disconnect cannot expose either observation', async (ctx) => {
    for (const issue of ['wrongId', 'account', 'disconnect']) {
      const ask = conversation(ctx);
      verify(await ask(lookup), ctx.origin, [['A-17', '已发货']]);
      const answer = await ask(amount, [row(17, '已发货', 92000)], issue);
      assert.equal(answer.runStatus, 'needs_verification', issue);
      assert.doesNotMatch(JSON.stringify(answer), /¥23001|¥92000|已发货/);
      assert.ok(!answer.requirements?.some((item) => item.passed && item.pageSource));
    }
  });

  test('11. table listing and exact filters quote only real matching rows and required columns', async (ctx) => {
    const rows = [first, second, row(19, '已发货', 55005), row(20, '部分已发货', 62005)];
    const all = await conversation(ctx)(list, rows);
    verify(all, ctx.origin, [
      ['A-17', '已发货'],
      ['A-18', '未发货'],
      ['A-19', '已发货'],
      ['A-20', '部分已发货']
    ]);
    assert.doesNotMatch(JSON.stringify(all), /金额|¥23001|¥68003|¥55005|¥62005/);
    const selected = await conversation(ctx)(filter, rows);
    verify(selected, ctx.origin, [
      ['A-17', '¥23001'],
      ['A-19', '¥55005']
    ]);
    assert.doesNotMatch(JSON.stringify(selected), /A-18|¥68003|A-20|¥62005/);
  });

  test('11. exact multi-key lookups do not substitute adjacent records for absent keys', async (ctx) => {
    const both = await conversation(ctx)(pair, [neighbor, second, first]);
    verify(both, ctx.origin, [
      ['A-17', '已发货'],
      ['A-18', '未发货']
    ]);
    assert.doesNotMatch(JSON.stringify(both), /金额|A-180|已取消/);
    const partial = await conversation(ctx)(pair, [first, neighbor]);
    assert.equal(partial.runStatus, 'partially_completed', partial.content);
    assert.match(partial.content, /已发货/);
    assert.doesNotMatch(JSON.stringify(partial), /A-180|已取消/);
    assert.ok(partial.requirements?.some((item) => !item.passed && item.label.includes('A-18')));
  });

  test('11. follow-up refers to the previously listed keys, even when a filter has new matches', async (ctx) => {
    const ask = conversation(ctx);
    const list = await ask(filter, [first, second, row(19, '已发货', 30100)]);
    assert.equal(list.runStatus, 'completed', list.content);
    const next = await ask('那它们的状态呢？', [
      row(18, '已发货', 65000),
      row(19, '运输中', 30100),
      row(17, '已签收', 23001)
    ]);
    verify(next, ctx.origin, [
      ['A-17', '已签收'],
      ['A-19', '运输中']
    ]);
    assert.doesNotMatch(JSON.stringify(next), /A-18|已发货|¥/);
  });

  test('11. ambiguous or incomplete tables and prose imitating records cannot certify a list', async (ctx) => {
    for (const issue of ['conflict', 'incomplete', 'prose']) {
      const answer = await conversation(ctx)(list, [first, second], issue);
      assert.equal(answer.runStatus, 'needs_verification', issue);
      assert.doesNotMatch(answer.content, /A-17|A-18|已发货|其他状态/);
      assert.ok(!answer.requirements?.some((item) => item.passed && item.pageSource));
    }
  });
};
