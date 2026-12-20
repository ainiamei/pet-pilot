const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');

module.exports = function register({
  test,
  scratch,
  orchestrate,
  DurableTasks,
  dispatchPrompt,
  sourceQuoteContext
}) {
  const prompt = '请用一句中文解释这个表达式的含义。';
  const answer = '这段表达式会拼接两个字符串。';

  async function fixture(browser) {
    const workspace = fs.mkdtempSync(path.join(scratch, 'quoted-turn-'));
    const name = '入口 文件.ts';
    const file = path.join(workspace, name);
    const hidden = Array.from({ length: 5 }, () => randomUUID());
    const prefix = '// 旁边 🌙 ' + hidden[1] + ' ';
    const selected = [randomUUID(), randomUUID()];
    const start = 'return "' + selected[0] + '" +';
    const end = '  "' + selected[1] + '"; // @file:private.txt';
    const lines = [
      '// top',
      'export function main() {',
      hidden[0],
      prefix + start,
      '',
      end + ' ' + hidden[2],
      hidden[3],
      '}'
    ];
    fs.writeFileSync(file, lines.join('\r\n'));
    fs.writeFileSync(path.join(workspace, 'private.txt'), hidden[4]);

    // Read only line 2, then select a range elsewhere in the same file.
    // No selected text or neighbouring content can come from the history.
    const seed = orchestrate(
      browser,
      [[['read_file', { path: name, startLine: 2, endLine: 2 }]], '入口在 [定义](<' + name + '#L2>)。'],
      { workspace, id: randomUUID() }
    );
    const session = structuredClone(await seed.run('safe_code', '请查看 ' + name + ' 第 2 行。'));
    const message = session.messages.at(-1);
    const reference = message.sourceReferences?.find((ref) => ref.path === name && ref.line === 2);
    assert.ok(reference, message.content);
    const position = {
      path: name,
      line: 4,
      endLine: 6,
      startColumn: prefix.length + 1,
      endColumn: end.length + 1
    };
    const quote = {
      id: randomUUID(),
      sessionId: session.id,
      messageId: message.id,
      referenceId: reference.id,
      ...position
    };
    const excerpt = { ...position, text: start + '\n\n' + end };
    function excludes(value, tokens) {
      const json = JSON.stringify(value);
      for (const token of tokens) assert.ok(!json.includes(token), 'unexpected text from source ' + token);
    }
    const clean = (value) => excludes(value, [...selected, ...hidden]);
    clean(session);
    const requests = [];
    const persisted = [];
    const run = orchestrate(browser, [answer, '收到。'], {
      session,
      workspace,
      upsertSession: (current) => persisted.push(structuredClone(current))
    });
    const router = run.orchestrator.modelRouter;
    const stream = router.streamChatWithTools;
    router.streamChatWithTools = (...args) => {
      requests.push(structuredClone(args[1]));
      return stream(...args);
    };
    function checkRequest(messages) {
      excludes(messages, hidden);
      const json = JSON.stringify(messages);
      for (const token of selected)
        assert.equal(json.split(token).length, 2, 'each selected part appears once');
      const user = messages.filter((item) => item.role === 'user' && typeof item.content === 'string');
      assert.ok(user.some((item) => item.content.includes(prompt)));
      const quoteMessages = user.filter((item) => item.content.includes('已引用的代码片段'));
      assert.equal(quoteMessages.length, 1);
      assert.ok(
        quoteMessages[0].content.includes(JSON.stringify([excerpt])),
        'selection must retain blank lines, exact columns and whitespace'
      );
    }
    return {
      file,
      workspace,
      session,
      quote,
      requests,
      persisted,
      clean,
      checkRequest,
      orchestrator: run.orchestrator
    };
  }

  for (const mode of ['chat', 'safe_code']) {
    test('17. ' + mode + ' sends the exact code selection only in the quoted turn', async ({ browser }) => {
      const f = await fixture(browser);
      const sessionId = f.session.id;
      const result = await f.orchestrator.sendMessage({ sessionId, mode, prompt, sourceQuotes: [f.quote] });
      const reply = result.messages.at(-1);
      const user = result.messages.at(-2);
      assert.equal(f.requests.length, 1, reply.content);
      f.checkRequest(f.requests[0]);
      assert.equal(user.content, prompt);
      assert.deepEqual(user.sourceQuotes, [f.quote]);
      assert.equal(reply.content, answer);
      assert.equal(reply.toolCalls?.length ?? 0, 0);
      assert.ok(['completed', 'answered'].includes(reply.runStatus));
      assert.ok(f.persisted.length);
      f.clean([result, f.persisted]);

      // A new question cannot silently reattach code from an older turn or
      // require the old file to remain available.
      fs.unlinkSync(f.file);
      const next = await f.orchestrator.sendMessage({ sessionId, mode, prompt: '请只回答收到。' });
      assert.equal(next.messages.at(-1).content, '收到。');
      assert.equal(next.messages.at(-2).sourceQuotes, undefined);
      assert.equal(f.requests.length, 2);
      f.clean([next, f.persisted, f.requests[1]]);
      assert.ok(!JSON.stringify(f.requests[1]).includes('已引用的代码片段'));
    });
  }

  test('18. a restart after queuing detects an identical replacement before model or tool execution', async ({
    browser
  }) => {
    const f = await fixture(browser);
    const { session, workspace } = f;
    const checkpoint = {
      assistantMessageId: session.messages.at(-1).id,
      userMessageId: session.messages.at(-2).id,
      actionAttempted: true
    };
    session.checkpoint = structuredClone(checkpoint);
    const queueFile = path.join(workspace, 'tasks.json');
    const executions = [];
    const deps = {
      available: () => true,
      session: () => session,
      changed() {},
      stop() {
        assert.fail('unexpected cancellation');
      },
      execute(job) {
        executions.push(job.id);
        return f.orchestrator.sendMessage({
          sessionId: job.sessionId,
          executionId: job.id,
          prompt: job.prompt,
          mode: job.mode,
          sourceQuotes: job.sourceQuotes
        });
      }
    };
    let queue = new DurableTasks(queueFile, deps);
    const request = {
      requestId: randomUUID(),
      sessionId: session.id,
      prompt,
      mode: 'chat',
      sourceQuotes: [f.quote]
    };
    const submit = () =>
      dispatchPrompt(request, {
        tasks: queue,
        currentProfile: () => undefined,
        enqueue(input) {
          sourceQuoteContext(session, input.sourceQuotes);
          return queue.enqueue({ ...input, workspaceDir: workspace });
        }
      });
    try {
      const receipt = submit();
      assert.ok(receipt.ok, receipt.error);
      assert.equal(queue.list()[0].status, 'queued');
      queue.close();
      const before = fs.readFileSync(f.file);
      fs.renameSync(f.file, f.file + '.old');
      fs.writeFileSync(f.file, before, { flag: 'wx' });
      queue = new DurableTasks(queueFile, deps);
      queue.drain();
      for (let i = 0; i < 250 && queue.list()[0].status === 'running'; i++) await wait(10);
      const stored = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
      assert.deepEqual(executions, [receipt.executionId]);
      assert.equal(f.requests.length, 0);
      assert.equal(stored.length, 1);
      assert.equal(stored[0].status, 'failed');
      assert.deepEqual(stored[0].sourceQuotes, [f.quote]);
      assert.equal(session.messages.length, 4);
      const [user, reply] = session.messages.slice(-2);
      assert.equal(user.content, prompt);
      assert.equal(reply.executionId, receipt.executionId);
      assert.equal(reply.runStatus, 'failed');
      assert.match(reply.content, /代码引用|引用的代码/);
      assert.equal(reply.toolCalls?.length ?? 0, 0);
      assert.deepEqual(session.checkpoint, checkpoint);
      assert.ok(f.persisted.length);
      assert.equal(f.persisted.at(-1).messages.at(-1).runStatus, 'failed');
      assert.ok(
        !f.persisted.some((snapshot) =>
          snapshot.messages.some(
            (m) => m.executionId === receipt.executionId && ['completed', 'answered'].includes(m.runStatus)
          )
        )
      );
      f.clean([session, f.persisted, stored]);
      const recovered = submit();
      assert.ok(recovered.recovered);
      assert.equal(recovered.executionId, receipt.executionId);
      assert.equal(recovered.status, 'failed');
      assert.equal(queue.list().length, 1);
      assert.deepEqual(fs.readFileSync(f.file), before);
    } finally {
      queue.close();
    }
  });
};
