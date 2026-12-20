const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = ({ test, scratch, orchestrate }) => {
  const createWorkspace = () => fs.mkdtempSync(path.join(scratch, 'body-'));
  const write = (name, content) => [['write_file', { path: name, content }]];
  const prompt = '创建 one.txt，内容为“ONE”；创建 two.txt，内容必须是“TWO”。';
  const premature = '已经全部完成。';
  const corrected = '已核对实际文件。';

  // First round delivers one file. The model then claims success without
  // ever trying the others. Keep assertions outside model callbacks so the
  // orchestrator cannot turn a failed assertion into a model transport error.
  async function simulate(
    browser,
    instruction,
    { first = write('one.txt', 'ONE'), correction, pause = false, removed = false }
  ) {
    const workspace = createWorkspace();
    const second = path.join(workspace, 'two.txt');
    if (removed) fs.writeFileSync(second, '用户原有内容');
    const writes = [];
    const requests = [];
    const published = [];
    const pending = new Set();
    let paused;
    const writeFile = fs.writeFileSync;
    fs.writeFileSync = (file, ...args) => {
      const result = writeFile(file, ...args);
      if (typeof file === 'string' && path.dirname(file) === workspace) {
        writes.push([path.basename(file), fs.readFileSync(file, 'utf8')]);
      }
      return result;
    };
    const observe = (answer) => (messages, tools) => {
      requests.push({
        message: structuredClone(messages.at(-1)),
        tools: tools.map((tool) => tool.function.name),
        writes: writes.slice()
      });
      return answer;
    };
    try {
      const report = () => {
        if (removed) fs.unlinkSync(second);
        return premature;
      };
      const turn = orchestrate(
        browser,
        [...(first ? [first] : []), report, observe(correction), observe(corrected)],
        {
          workspace,
          dependencies: {
            onSessionUpdate(session) {
              const reply = session.messages.at(-1);
              if (reply?.role !== 'assistant') return;
              // Pending rows can appear before the first visible sentence.
              // Snapshot their values before later checks replace the rows.
              for (const row of reply.requirements ?? []) {
                if (row.repair === 'pending') pending.add(path.basename(row.contentPath ?? ''));
              }
              if (reply.content)
                published.push({
                  content: reply.content,
                  status: reply.runStatus,
                  verified: reply.requirements?.length > 0 && reply.requirements.every((row) => row.passed)
                });
              if (pause && !paused && reply.toolCalls?.[0]?.status === 'done') {
                paused = { ok: false };
                paused = turn.orchestrator.steerActiveRun(session.id, '先暂停，等我确认再继续。', reply.id);
              }
            }
          }
        }
      );
      const session = await turn.run('safe_code', instruction);
      const reply = session.messages.at(-1);
      if (pause) assert.equal(paused?.ok, true);
      assert.ok(!reply.content.includes(premature), reply.content);
      assert.equal(session.fileDiffs.length, writes.length);
      for (const [name, text] of writes)
        assert.equal(fs.readFileSync(path.join(workspace, name), 'utf8'), text);
      return { workspace, session, reply, writes, requests, published, pending };
    } finally {
      fs.writeFileSync = writeFile;
    }
  }

  function assertVerifiedPublication(published) {
    assert.ok(published.length, 'missing workbench reply updates');
    for (const frame of published) {
      assert.ok(!frame.content.includes(premature), 'a premature claim flashed in the workbench');
      if (frame.content.includes(corrected) || /已(?:经)?(?:全部)?完成/u.test(frame.content)) {
        assert.equal(frame.status, 'completed');
        assert.equal(frame.verified, true);
      }
    }
  }

  async function omit(browser, instruction, correction, missing = ['two.txt']) {
    const result = await simulate(browser, instruction, { correction });
    const { requests, published, pending, reply } = result;
    assert.ok(requests.length, 'missing delivery did not trigger verification feedback');
    const first = requests[0];
    assert.deepEqual(first.writes, [['one.txt', 'ONE']]);
    assert.equal(first.message.role, 'user');
    assert.match(first.message.content, /^\[执行器验收反馈\]/u);
    assert.match(first.message.content, /two\.txt.*TWO/);
    assert.doesNotMatch(first.message.content, /one\.txt|已经全部完成/);
    for (const request of requests) assert.deepEqual(request.tools, ['write_file']);
    assertVerifiedPublication(published);
    assert.deepEqual([...pending].sort(), [...missing].sort());
    const repaired = reply.requirements.filter((row) => row.repair);
    assert.deepEqual(repaired.map((row) => path.basename(row.contentPath)).sort(), [...missing].sort());
    const refused = typeof correction === 'string';
    for (const row of repaired) {
      assert.equal(row.repair, refused ? 'incomplete' : 'verified');
      assert.equal(row.passed, !refused);
    }
    if (!refused) assert.ok(published.some((frame) => frame.content.includes(corrected)));
    return result;
  }

  test('18. a missed text delivery is repaired after a premature completion claim', async ({ browser }) => {
    const { session, reply, writes, requests } = await omit(browser, prompt, write('two.txt', 'TWO'));
    assert.equal(requests.length, 2);
    assert.deepEqual(writes, [
      ['one.txt', 'ONE'],
      ['two.txt', 'TWO']
    ]);
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.equal(reply.requirements.length, 4);
    assert.ok(reply.requirements.every((row) => row.passed));
    assert.equal(session.checkpoint, undefined);
  });

  test('18. a missed text delivery batch repairs distinct exact and inclusion constraints', async ({
    browser
  }) => {
    const instruction =
      '创建 one.txt，内容为“ONE”；创建 two.txt，必须包含“TWO”；创建 three.md，内容为“THREE”。';
    const { session, reply, writes, requests } = await omit(
      browser,
      instruction,
      [...write('two.txt', 'prefix TWO suffix'), ...write('three.md', 'THREE')],
      ['two.txt', 'three.md']
    );
    assert.match(requests[0].message.content, /three\.md.*THREE/);
    assert.equal(requests.length, 2);
    assert.deepEqual(writes, [
      ['one.txt', 'ONE'],
      ['two.txt', 'prefix TWO suffix'],
      ['three.md', 'THREE']
    ]);
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.equal(reply.requirements.length, 6);
    assert.ok(reply.requirements.every((row) => row.passed));
    assert.equal(session.checkpoint, undefined);
  });

  test('18. a missed text delivery cannot authorize sibling overwrites or unrelated writes', async ({
    browser
  }) => {
    const { workspace, reply, writes } = await omit(browser, prompt, [
      ...write('one.txt', 'ONE'),
      ...write('unrelated.txt', 'unrequested'),
      ...write('two.txt', 'TWO')
    ]);
    assert.deepEqual(writes, [
      ['one.txt', 'ONE'],
      ['two.txt', 'TWO']
    ]);
    assert.equal(fs.existsSync(path.join(workspace, 'unrelated.txt')), false);
    assert.deepEqual(
      reply.toolCalls.map((call) => call.status),
      ['done', 'error', 'error', 'done']
    );
    assert.equal(reply.runStatus, 'completed', reply.content);
  });

  for (const [reason, instruction, options, expected] of [
    ['no actual write', prompt, { first: null }, []],
    ['only an unrelated write', prompt, { first: write('other.txt', 'OTHER') }, [['other.txt', 'OTHER']]],
    ['no body instruction', '创建 one.txt 和 two.txt。'],
    ['only an exclusion', '创建 one.txt，内容为“ONE”；创建 two.txt，不得包含“草稿”。'],
    ['pending approval', prompt + '写第二份前先等我确认。'],
    ['an unresolved condition', '创建 one.txt，内容为“ONE”；如果客户已同意，再创建 two.txt，内容为“TWO”。'],
    ['a trailing condition', prompt + '只有客户同意后才能创建第二份。'],
    ['a preexisting file since removed by the user', prompt, { removed: true }],
    ['a live pause', prompt, { pause: true }]
  ]) {
    test('18. a missed text delivery stays pending with ' + reason, async ({ browser }) => {
      const { workspace, session, reply, requests, writes, published, pending } = await simulate(
        browser,
        instruction,
        {
          correction: write('two.txt', 'TWO'),
          ...options
        }
      );
      assert.equal(requests.length, 0, 'Unexpected automatic correction for ' + reason);
      assert.equal(pending.size, 0);
      assert.ok(!reply.requirements?.some((row) => row.repair));
      assert.deepEqual(writes, expected ?? [['one.txt', 'ONE']]);
      assert.equal(fs.existsSync(path.join(workspace, 'two.txt')), false);
      assert.ok(
        ['partially_completed', 'needs_verification', 'stopped'].includes(reply.runStatus),
        reply.content
      );
      assert.ok(session.checkpoint);
      assertVerifiedPublication(published);
    });
  }

  test('18. the original prompt outranks a model-authored check, with no wrong write', async ({
    browser
  }) => {
    for (const instruction of [
      '请生成 receipt.txt，内容必须是“PAY-314”、不要添加其它字符。',
      '在 receipt.txt 中写入“PAY-314”。',
      '创建 receipt.txt，必须包含“PAY-314”，不得包含“DRAFT”。',
      'Create receipt.txt containing exactly "PAY-314".'
    ]) {
      const workspace = createWorkspace();
      const target = path.join(workspace, 'receipt.txt');
      const turn = orchestrate(
        browser,
        [
          [
            ['set_task_checks', { checks: [{ type: 'file_output', path: 'receipt.txt', expected: 'DRAFT' }] }]
          ],
          write('receipt.txt', 'DRAFT'),
          premature,
          (messages, tools) => {
            assert.equal(fs.existsSync(target), false);
            assert.deepEqual(
              tools.map((item) => item.function.name),
              ['write_file']
            );
            assert.match(messages.at(-1).content, /正文 .*receipt\.txt.*PAY-314/);
            return write('receipt.txt', 'PAY-314');
          },
          '已按原文核对。'
        ],
        { workspace }
      );
      const session = await turn.run('safe_code', instruction);
      const reply = session.messages.at(-1);
      assert.equal(reply.runStatus, 'completed', reply.content);
      assert.ok(!reply.content.includes(premature));
      assert.ok(reply.requirements.length >= 2 && reply.requirements.every((row) => row.passed));
      assert.ok(reply.requirements.some((row) => row.contentPath === target && row.repair === 'verified'));
      assert.deepEqual(
        reply.toolCalls.map((call) => call.status),
        ['error', 'error', 'done']
      );
      assert.equal(session.fileDiffs.length, 1);
      assert.equal(fs.readFileSync(target, 'utf8'), 'PAY-314');
      assert.equal(session.checkpoint, undefined);
    }
  });

  test('18. failed content repair cannot overwrite its sibling or launch unrelated tools', async ({
    browser
  }) => {
    const workspace = createWorkspace();
    const first = path.join(workspace, 'one.txt');
    const second = path.join(workspace, 'two.txt');
    const turn = orchestrate(
      browser,
      [
        write('one.txt', 'ONE'),
        write('two.txt', 'mistake'),
        premature,
        (messages) => {
          const feedback = messages.at(-1).content;
          assert.match(feedback, /^\[执行器验收反馈\].*[\s\S]+two\.txt/u);
          assert.doesNotMatch(feedback, /one\.txt/);
          return [
            ...write('one.txt', 'ONE'),
            ...write('other.txt', 'unexpected'),
            ['run_shell', { command: 'echo unexpected' }],
            ...write('two.txt', 'again')
          ];
        },
        premature
      ],
      { workspace }
    );
    const initial = await turn.run('safe_code', prompt);
    const reply = initial.messages.at(-1);
    assert.equal(reply.runStatus, 'partially_completed', reply.content);
    assert.ok(!reply.content.includes(premature));
    assert.ok(reply.requirements.some((row) => row.contentPath === second && row.repair === 'incomplete'));
    assert.equal(initial.fileDiffs.length, 1);
    assert.ok(reply.toolCalls.slice(1).every((call) => call.status === 'error'));
    assert.equal(fs.readFileSync(first, 'utf8'), 'ONE');
    assert.equal(fs.existsSync(second), false);
    assert.equal(fs.existsSync(path.join(workspace, 'other.txt')), false);
    assert.ok(!initial.terminalLogs?.length);
    assert.equal(initial.checkpoint.requirements.outputContent.length, 2);
  });

  test('18. repeated model writes stop at the correction limit', async ({ browser }) => {
    const workspace = createWorkspace();
    const turn = orchestrate(
      browser,
      [
        write('one.txt', 'ONE'),
        write('two.txt', 'mistake'),
        premature,
        write('two.txt', 'again'),
        write('two.txt', 'TWO')
      ],
      { workspace }
    );
    const session = await turn.run('safe_code', prompt);
    assert.equal(session.messages.at(-1).runStatus, 'partially_completed');
    assert.equal(session.fileDiffs.length, 1);
    assert.equal(fs.existsSync(path.join(workspace, 'two.txt')), false);
    assert.ok(session.checkpoint);
  });

  test('18. after restart a different file at the missing path is checked independently', async ({
    browser
  }) => {
    const { workspace, session: initial, writes, requests } = await omit(browser, prompt, '无法继续补写。');
    assert.equal(requests.length, 1, 'a refusal must not prompt another repair');
    assert.deepEqual(writes, [['one.txt', 'ONE']]);
    assert.equal(fs.existsSync(path.join(workspace, 'two.txt')), false);
    assert.equal(initial.messages.at(-1).runStatus, 'partially_completed');
    fs.writeFileSync(path.join(workspace, 'two.txt'), 'STALE');
    const restored = JSON.parse(JSON.stringify(initial));
    const next = orchestrate(browser, [premature], { session: restored });
    const resumed = await next.orchestrator.resumeTask(restored.id, restored.checkpoint.assistantMessageId);
    const reply = resumed.messages.at(-1);
    assert.equal(reply.runStatus, 'partially_completed', reply.content);
    assert.ok(!reply.content.includes(premature));
    const failed = reply.requirements.filter((row) => !row.passed);
    assert.equal(failed.length, 1);
    assert.match(failed[0].label, /正文 two\.txt/);
    assert.match(failed[0].detail, /不一致/);
    assert.equal(resumed.fileDiffs.length, 1);
    assert.ok(resumed.checkpoint);
  });

  test('18. the repair attempt cannot replace a file created while feedback is in flight', async ({
    browser
  }) => {
    const workspace = createWorkspace();
    const target = path.join(workspace, 'two.txt');
    const turn = orchestrate(
      browser,
      [
        write('one.txt', 'ONE'),
        write('two.txt', 'wrong'),
        premature,
        () => {
          fs.writeFileSync(target, 'personal edit', { flag: 'wx' });
          return write('two.txt', 'TWO');
        },
        premature
      ],
      { workspace }
    );
    const session = await turn.run('safe_code', prompt);
    assert.equal(session.messages.at(-1).runStatus, 'partially_completed');
    assert.equal(session.fileDiffs.length, 1);
    assert.equal(fs.readFileSync(target, 'utf8'), 'personal edit');
  });
};
