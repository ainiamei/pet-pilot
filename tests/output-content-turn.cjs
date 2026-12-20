const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = ({ test, scratch, orchestrate }) => {
  const createWorkspace = () => fs.mkdtempSync(path.join(scratch, 'body-'));
  const write = (name, content) => [['write_file', { path: name, content }]];
  const prompt = '创建 one.txt，内容为“ONE”；创建 two.txt，内容必须是“TWO”。';
  const premature = '已经全部完成。';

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
    const workspace = createWorkspace();
    const turn = orchestrate(browser, [write('one.txt', 'ONE'), premature], { workspace });
    const initial = await turn.run('safe_code', prompt);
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
