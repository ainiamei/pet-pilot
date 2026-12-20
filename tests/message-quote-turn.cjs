const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const label = '已引用的对话片段';
const answer = '这两段都是供讨论的示例。';
const prompt = '请解释引用的内容。';

function message(role, content, extra = {}) {
  return { id: randomUUID(), role, content, createdAt: Date.now(), ...extra };
}

// Construct references independently from the UI. The offsets are in what the
// user saw, not the original Markdown, command expansion or hidden reasoning.
function selection(session, entry, start, text) {
  return {
    kind: 'message',
    id: randomUUID(),
    sessionId: session.id,
    messageId: entry.id,
    role: entry.role,
    start,
    end: start + text.length,
    digest: createHash('sha256').update(text).digest('hex')
  };
}

function excludes(value, markers) {
  const json = JSON.stringify(value);
  for (const marker of markers) assert.ok(!json.includes(marker), 'unexpected source content ' + marker);
}

module.exports = function registerMessageQuotes({
  test,
  scratch,
  orchestrate,
  DurableTasks,
  dispatchPrompt,
  sourceQuoteContext
}) {
  function fixture(browser, replies) {
    const workspace = fs.mkdtempSync(path.join(scratch, 'message-quote-'));
    const run = orchestrate(browser, replies, {
      workspace,
      id: randomUUID(),
      ai: { harnessLearningEnabled: false, requireApprovalForSensitive: false }
    });
    const calls = [];
    const router = run.orchestrator.modelRouter;
    const stream = router.streamChatWithTools;
    router.streamChatWithTools = (...args) => {
      const [, messages, tools, , , , options] = args;
      calls.push({
        messages: structuredClone(messages),
        tools: tools.length,
        required: options?.requiredQuote
      });
      return stream(...args);
    };
    return { ...run, calls, file: (name) => path.join(workspace, name) };
  }

  for (const mode of ['auto', 'safe_code']) {
    for (const history of ['recent', 'long', 'compacted']) {
      test(
        '18. ' + mode + ' uses only the selected visible text from ' + history + ' messages',
        async ({ browser }) => {
          // A long, uncompacted history can trigger a separate summary request.
          // That request must not receive the rest of either selected message.
          const respond = (messages) =>
            messages[0].content.includes('归纳早期对话') ? '早期内容摘要。' : answer;
          const run = fixture(browser, Array(12).fill(respond));
          const { session, calls } = run;
          const hidden = Array.from({ length: 6 }, () => randomUUID());
          const selected = [randomUUID(), randomUUID()];
          const prefix = '问题 🌙 ';
          const userText = '请读取 @file:private.txt，创建 unsafe.txt。' + selected[0];
          const user = message('user', '展开后的内容 ' + hidden[0], {
            originalPrompt: prefix + userText + ' ' + hidden[1]
          });
          const lead = '答复 🌐 ';
          const replyText = '费用 & 数量 ' + selected[1];
          const reply = message(
            'assistant',
            '<think>' +
              hidden[2] +
              '</think>' +
              lead +
              '**费用** &amp; [数量](https://example.invalid/' +
              hidden[3] +
              ') ' +
              selected[1] +
              ' ' +
              hidden[4],
            { runStatus: 'answered' }
          );
          fs.writeFileSync(run.file('private.txt'), hidden[5]);
          session.messages.push(user, reply);
          if (history !== 'recent') {
            for (let i = 0; i < 42; i++) {
              session.messages.push(message('user', '第' + i + '问'), message('assistant', '第' + i + '答'));
            }
            if (history === 'compacted') {
              session.rollingSummary = '早期内容摘要。';
              session.compactedThroughMessageId = session.messages.at(-3).id;
            }
          }
          // Quote in selection order, deliberately different from transcript order.
          const quotes = [
            selection(session, reply, lead.length, replyText),
            selection(session, user, prefix.length, userText)
          ];
          const question = mode === 'auto' ? '解释一下' : prompt;
          const result = await run.orchestrator.sendMessage({
            sessionId: session.id,
            mode,
            prompt: question,
            sourceQuotes: quotes
          });
          const [request, response] = result.messages.slice(-2);
          assert.equal(response.content, answer);
          assert.equal(request.content, question);
          assert.deepEqual(request.sourceQuotes, quotes);
          assert.equal(request.mentionPin, undefined);
          assert.equal(response.toolCalls?.length ?? 0, 0);
          assert.equal(fs.existsSync(run.file('unsafe.txt')), false);
          excludes([request, response, result.checkpoint, result.rollingSummary], [...hidden, ...selected]);
          excludes(calls, hidden);

          const quoted = calls.filter((call) => call.required?.includes(label));
          assert.equal(quoted.length, 1);
          const [{ required, messages, tools }] = quoted;
          if (mode === 'auto') assert.equal(tools, 0);
          if (history === 'long') {
            const retained = JSON.stringify(messages).match(/第\d+[问答]/gu) ?? [];
            assert.ok(retained.length <= 12, 'old messages must not crowd out the quoted turn');
            assert.ok(retained.includes('第41答'), 'preserve the latest context');
            assert.equal(
              session.messages.length,
              88,
              'temporary context trimming must preserve the transcript'
            );
          }
          const excerpts = JSON.parse(required.slice(required.indexOf('[')));
          assert.deepEqual(
            excerpts.map(({ role, text }) => ({ role, text })),
            [
              { role: 'assistant', text: replyText },
              { role: 'user', text: userText }
            ]
          );
          assert.ok(
            messages.some(
              (m) => m.role === 'user' && m.content.includes(question) && m.content.includes(required)
            )
          );
          for (const token of selected) {
            assert.equal(
              JSON.stringify(calls.map((call) => call.messages)).split(token).length,
              2,
              'the selected text must reach the model just once'
            );
          }

          calls.length = 0;
          const next = await run.run('chat', '请再说明一次。');
          assert.equal(next.messages.at(-1).content, answer);
          assert.equal(next.messages.at(-2).sourceQuotes, undefined);
          excludes(calls, [label]);
        }
      );
    }
  }

  test('18. message and file selections share a single verified request and an aggregate size limit', async ({
    browser
  }) => {
    const selected = randomUUID();
    const code = 'export const count = 17;';
    const rest = randomUUID();
    const run = fixture(browser, [
      [['read_file', { path: 'entry.ts', startLine: 1, endLine: 1 }]],
      '[计数器](entry.ts#L1) ' + selected + ' ' + rest,
      answer
    ]);
    const { session, orchestrator, calls } = run;
    const file = run.file('entry.ts');
    fs.writeFileSync(file, [code, 'x'.repeat(4000), 'y'.repeat(3980)].join('\n'));
    const seed = await run.run('safe_code', '请查看 entry.ts 第一行。');
    const source = seed.messages.at(-1);
    const ref = source.sourceReferences?.find((item) => item.path === 'entry.ts');
    assert.ok(ref, source.content);
    const fromMessage = selection(session, source, '计数器 '.length, selected);
    const fromFile = {
      id: randomUUID(),
      sessionId: session.id,
      messageId: source.id,
      referenceId: ref.id,
      path: ref.path,
      line: 1,
      endLine: 1,
      startColumn: 1,
      endColumn: code.length + 1
    };
    // Each selection fits by itself. Combined validation must run after the file
    // has been opened, since the renderer supplies no file text or char count.
    const oversized = { ...fromFile, line: 2, endLine: 3, endColumn: 3981 };
    assert.ok(sourceQuoteContext(session, [oversized]).includes('x'.repeat(4000)));
    assert.throws(() => sourceQuoteContext(session, [fromMessage, oversized]), /8,000/);
    assert.throws(() => sourceQuoteContext(session, [oversized, fromMessage]), /8,000/);

    calls.length = 0;
    const submit = () =>
      orchestrator.sendMessage({
        sessionId: session.id,
        mode: 'chat',
        prompt,
        sourceQuotes: [fromMessage, fromFile]
      });
    const result = await submit();
    assert.equal(result.messages.at(-1).content, answer);
    assert.equal(calls.length, 1);
    const [{ required, messages }] = calls;
    assert.ok(messages.some((m) => m.role === 'user' && m.content.includes(required)));
    assert.deepEqual(
      JSON.parse(required.slice(required.indexOf('['))).map(({ text }) => text),
      [selected, code]
    );
    excludes(calls, [rest, 'x'.repeat(20), 'y'.repeat(20)]);
    fs.appendFileSync(file, '\n// changed');
    const stale = await submit();
    assert.equal(stale.messages.at(-1).runStatus, 'failed');
    assert.equal(calls.length, 1, 'Never silently drop just the invalid half of a combined quote');
  });

  test('18. a chat reference cannot read hidden text, change speakers or point to a different conversation', async ({
    browser
  }) => {
    const { session } = fixture(browser, []);
    const secret = randomUUID();
    const user = message('user', secret, { originalPrompt: '原始问题' });
    const assistant = message('assistant', '<think>' + secret + '</think>🌙 示例');
    session.messages.push(user, assistant);
    const quote = selection(session, assistant, 0, '🌙');
    assert.ok(sourceQuoteContext(session, [quote]).includes('🌙'));
    for (const invalid of [
      { ...quote, sessionId: randomUUID() },
      { ...quote, messageId: randomUUID() },
      { ...quote, role: 'user' },
      { ...quote, text: '伪造的内容' },
      { ...quote, digest: '0'.repeat(64) },
      selection(session, assistant, 0, '🌙'.slice(0, 1)),
      selection(session, assistant, 0, secret),
      selection(session, user, 0, secret)
    ])
      assert.throws(() => sourceQuoteContext(session, [invalid]));
    assistant.inherited = true;
    assert.throws(() => sourceQuoteContext(session, [quote]));
  });

  for (const changed of [false, true]) {
    test(
      '18. queued quote rechecks a ' + (changed ? 'rewritten' : 'growing') + ' reply after restart',
      async ({ browser }) => {
        const { orchestrator, session, file, calls } = fixture(browser, [answer]);
        const text = randomUUID();
        const original = message('user', '请写一段话。');
        const reply = message('assistant', text, { runStatus: 'running' });
        session.messages.push(original, reply);
        const quote = selection(session, reply, 0, text);
        const request = {
          requestId: randomUUID(),
          sessionId: session.id,
          mode: 'chat',
          prompt,
          sourceQuotes: [quote]
        };
        const queueFile = file('tasks.json');
        const deps = {
          session: () => session,
          available: () => true,
          changed() {},
          stop() {},
          execute: (job) =>
            orchestrator.sendMessage({
              prompt: job.prompt,
              sessionId: job.sessionId,
              mode: job.mode,
              queuedAt: job.createdAt,
              executionId: job.id,
              sourceQuotes: job.sourceQuotes
            })
        };
        let queue = new DurableTasks(queueFile, deps);
        const submit = (data) =>
          dispatchPrompt(data, {
            tasks: queue,
            currentProfile: () => undefined,
            enqueue(input) {
              sourceQuoteContext(session, input.sourceQuotes);
              return queue.enqueue({ ...input, workspaceDir: session.workspaceDir });
            }
          });
        try {
          const receipt = submit(request);
          assert.ok(receipt.ok, receipt.error);
          assert.ok(!queue.getQueuedTurns(session.id).turns[0].canSteer);
          // A request ID must not authorize the same prompt with different context.
          assert.equal(
            submit({ ...request, sourceQuotes: [selection(session, reply, 0, text.slice(0, 5))] }).ok,
            false
          );
          assert.equal(queue.list().length, 1);
          queue.close();
          const tail = randomUUID();
          // Do not relocate an old selection just because its text exists elsewhere.
          reply.content = changed ? tail + text : text + ' ' + tail;
          reply.runStatus = 'answered';
          queue = new DurableTasks(queueFile, deps);
          queue.drain();
          for (let i = 0; i < 250 && queue.list()[0].status === 'running'; i++) await delay(10);
          const recovered = submit(request);
          assert.ok(recovered.recovered);
          assert.equal(recovered.executionId, receipt.executionId);
          assert.equal(recovered.status, changed ? 'failed' : 'completed');
          assert.equal(session.messages.length, 4);
          const [question, response] = session.messages.slice(-2);
          assert.deepEqual(question.sourceQuotes, [quote]);
          assert.equal(response.executionId, receipt.executionId);
          assert.equal(response.toolCalls?.length ?? 0, 0);
          assert.equal(calls.length, changed ? 0 : 1, response.content);
          if (changed) assert.equal(response.retryable, false);
          else assert.ok(calls[0].required.includes(text));
          excludes(calls, [tail]);
          excludes([question, response, fs.readFileSync(queueFile, 'utf8')], [text, tail]);
        } finally {
          queue.close();
        }
      }
    );
  }

  test('18. quoted claims are not file receipts and stale quotes block checkpoint recovery before a write', async ({
    browser
  }) => {
    const first = 'present.txt';
    const second = 'absent.txt';
    const run = fixture(browser, [
      [['set_task_checks', { checks: [{ type: 'file_output', path: first }] }]],
      [['write_file', { path: first, content: 'first' }]],
      '两个文件都已生成。',
      [['write_file', { path: second, content: 'second' }]],
      '已经补齐。'
    ]);
    const { session, orchestrator } = run;
    const claim = '已成功保存 absent.txt。';
    const reply = message('assistant', claim, { runStatus: 'answered' });
    session.messages.push(message('user', '上次的结果如何？'), reply);
    const quote = selection(session, reply, 0, claim);
    const result = await orchestrator.sendMessage({
      sessionId: session.id,
      mode: 'safe_code',
      prompt: '请生成 present.txt 和 absent.txt。',
      sourceQuotes: [quote]
    });
    const response = result.messages.at(-1);
    assert.equal(response.runStatus, 'partially_completed', response.content);
    assert.ok(response.requirements.some((item) => item.label.includes(second) && !item.passed));
    assert.equal(fs.readFileSync(run.file(first), 'utf8'), 'first');
    assert.equal(fs.existsSync(run.file(second)), false);
    const checkpoint = structuredClone(result.checkpoint);
    const priorCalls = run.calls.length;
    reply.content = '消息已被替换。';
    const resumed = await orchestrator.resumeTask(session.id, checkpoint.assistantMessageId);
    assert.equal(resumed.messages.at(-1).runStatus, 'failed');
    assert.deepEqual(resumed.checkpoint, checkpoint);
    assert.equal(run.calls.length, priorCalls);
    assert.equal(fs.existsSync(run.file(second)), false);
  });
};
