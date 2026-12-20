const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

module.exports = function register({ test, scratch, orchestrate }) {
  const prompt = '请从 @file:"清单 B.md" 读取物料编号，只输出数字。';

  function fixture(browser, text = '物料编号：81702') {
    const workspace = fs.mkdtempSync(path.join(scratch, 'literal-turn-'));
    const file = path.join(workspace, '清单 B.md');
    fs.writeFileSync(file, text);
    return { workspace, file };
  }

  function capture(run) {
    const calls = [];
    const router = run.orchestrator.modelRouter;
    const stream = router.streamChatWithTools;
    router.streamChatWithTools = (...args) => {
      const [config, messages, tools, , , , options] = args;
      calls.push({
        effort: config.reasoningEffort,
        message: messages.at(-1).content,
        tools: tools.length,
        fast: options?.fastReply,
        required: options?.requiredQuote
      });
      return stream(...args);
    };
    return calls;
  }

  test('18. a single pinned file uses chat without overriding explicit reasoning effort', async ({
    browser
  }) => {
    const { workspace } = fixture(browser);
    let mentionPin;
    for (const reasoningEffort of [undefined, 'low', 'medium', 'high']) {
      const run = orchestrate(browser, ['81702'], {
        workspace,
        ai: { modelMode: 'bundled', reasoningEffort }
      });
      const calls = capture(run);
      const result = await run.orchestrator.sendMessage({
        sessionId: run.session.id,
        mode: 'auto',
        prompt,
        ...(mentionPin && { mentionPin, queuedAt: Date.now() })
      });
      const [user, reply] = result.messages.slice(-2);
      assert.equal(reply.runStatus, 'answered', reply.content);
      assert.equal(user.executionMode, 'chat');
      assert.equal(reply.content, '81702');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].tools, 0);
      assert.equal(calls[0].effort, reasoningEffort);
      assert.equal(calls[0].fast, !reasoningEffort || reasoningEffort === 'low');
      assert.match(calls[0].required, /物料编号：81702/);
      assert.ok(calls[0].message.endsWith(calls[0].required));
      mentionPin = user.mentionPin;
      assert.ok(mentionPin);
    }
  });

  test('18. an auto lookup uses only the verified source range and rejects stale code', async ({
    browser
  }) => {
    const { workspace } = fixture(browser);
    const name = 'defaults.ts';
    const line = 'export const PORT = 8181;';
    const file = path.join(workspace, name);
    fs.writeFileSync(file, '// app defaults\n' + line + '\n// not selected');
    const seed = orchestrate(
      browser,
      [[['read_file', { path: name, startLine: 1, endLine: 1 }]], '入口在 [定义](defaults.ts#L1)。'],
      { workspace, id: randomUUID() }
    );
    const session = structuredClone(await seed.run('safe_code', '请查看 defaults.ts 第一行。'));
    const message = session.messages.at(-1);
    const ref = message.sourceReferences?.find((item) => item.path === name && item.line === 1);
    assert.ok(ref, message.content);
    const quote = {
      id: randomUUID(),
      sessionId: session.id,
      messageId: message.id,
      referenceId: ref.id,
      path: name,
      line: 2,
      endLine: 2,
      startColumn: 1,
      endColumn: line.length + 1
    };
    const run = orchestrate(browser, ['8181'], { workspace, session });
    const calls = capture(run);
    const request = {
      sessionId: session.id,
      mode: 'auto',
      prompt: 'Read PORT from the selected code. Answer only.',
      sourceQuotes: [quote]
    };
    const result = await run.orchestrator.sendMessage(request);
    assert.equal(result.messages.at(-1).content, '8181');
    assert.equal(result.messages.at(-2).executionMode, 'chat');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].tools, 0);
    assert.equal(calls[0].fast, true);
    assert.ok(calls[0].required.includes(line));
    assert.ok(calls[0].message.endsWith(calls[0].required));
    assert.doesNotMatch(calls[0].message, /not selected/);
    fs.writeFileSync(file, '// app defaults\nexport const PORT = 9191;');
    const stale = await run.orchestrator.sendMessage(request);
    assert.equal(stale.messages.at(-1).runStatus, 'failed');
    assert.equal(calls.length, 1);
  });

  test('18. incomplete evidence, attachments and further instructions never trigger a fast lookup', async ({
    browser
  }) => {
    for (const text of ['  \n ', 'x'.repeat(8300) + '物料编号：81702']) {
      const { workspace } = fixture(browser, text);
      const run = orchestrate(browser, ['未找到。'], { workspace });
      const calls = capture(run);
      await run.run('auto', prompt);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].fast, false);
    }
    const { workspace, file } = fixture(browser);
    const run = orchestrate(browser, ['看不到资料。', '已核对附件。', '编号为 81702。'], {
      workspace,
      dependencies: { knowledgeBase: { extractDocumentText: async () => '另一份附件' } }
    });
    const calls = capture(run);
    await run.run('chat', '读取物料编号，只输出数字。');
    await run.orchestrator.sendMessage({
      sessionId: run.session.id,
      mode: 'chat',
      prompt,
      attachments: [file]
    });
    await run.run('chat', prompt + ' 解释一下。');
    assert.deepEqual(
      calls.map((call) => call.fast),
      [false, false, false]
    );
    assert.match(calls[1].message, /另一份附件/);
    fs.unlinkSync(file);
    const failed = await run.run('auto', prompt);
    assert.equal(failed.messages.at(-1).runStatus, 'failed');
    assert.equal(calls.length, 3);
  });

  test('18. a correction invalidates fast lookup even when the original file remains visible', async ({
    browser
  }) => {
    const { workspace } = fixture(browser);
    const run = orchestrate(
      browser,
      [
        () => {
          run.orchestrator.steerActiveRun(run.session.id, '解释编号的含义', run.session.messages.at(-1).id);
          return '81702';
        },
        '这是物料编号。'
      ],
      { workspace }
    );
    const calls = capture(run);
    const result = await run.run('auto', prompt);
    assert.equal(result.messages.at(-1).content, '这是物料编号。');
    assert.deepEqual(
      calls.map((call) => call.fast),
      [true, false]
    );
    assert.match(calls[1].message, /解释编号的含义/);
  });
};
