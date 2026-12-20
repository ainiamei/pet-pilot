const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createServer } = require('node:http');
const { once } = require('node:events');
const path = require('node:path');

module.exports = function registerSteering({ test, scratch, orchestrate, currentContents }) {
  const last = (session) => session.messages.at(-1);
  const write = (name, content = 'ok') => ['write_file', { path: name, content }];
  function fixture(browser, rounds, opts = {}) {
    const workspace = fs.mkdtempSync(path.join(scratch, 'steer-'));
    const stored = [];
    const run = orchestrate(browser, rounds, {
      workspace,
      ai: { harnessLearningEnabled: false, requireApprovalForSensitive: false, ...opts.ai },
      dependencies: { onSessionUpdate: (session) => opts.update?.(last(session)) },
      onPresenceChange: opts.phase,
      upsertSession: (session, durable) => {
        if (durable) stored.push(structuredClone(session));
      }
    });
    return {
      ...run,
      stored,
      file: (name) => path.join(workspace, name),
      steer: (text, id = last(run.session).id) => run.orchestrator.steerActiveRun(run.session.id, text, id)
    };
  }
  for (const mode of ['chat', 'safe_code']) {
    test(
      '18. ' + mode + ' a literal stop halts inference without generating a fresh answer',
      async ({ browser }) => {
        let calls = 0;
        let accepted;
        let aborted;
        const run = fixture(browser, [
          (_messages, _tools, stream, signal) => {
            calls++;
            stream('已经生成的部分');
            accepted = run.steer('停止');
            aborted = signal.aborted;
            stream('不应出现');
            signal.throwIfAborted();
            return '过时的结果';
          },
          () => {
            calls++;
            return '不应重新回答';
          }
        ]);
        const result = await run.run(mode, '请给出一个检查方案');
        assert.ok(accepted.ok);
        assert.ok(aborted);
        assert.equal(calls, 1);
        const reply = last(result);
        assert.equal(reply.runStatus, 'stopped', reply.content);
        assert.doesNotMatch(reply.content, /不应|过时/);
        assert.equal(reply.steeringNotes.at(-1).control, 'stop');
      }
    );
  }

  test('18. a real streaming connection closes on a mid-reply correction before the new answer', async ({
    browser
  }) => {
    const prompts = [];
    let interrupted = false;
    const server = createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk) => {
        body += chunk;
      });
      request.on('end', () => {
        prompts.push(JSON.parse(body).messages);
        const first = prompts.length === 1;
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        const content = first ? '旧回复开头' : '调整后的答案';
        response.write('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n');
        if (first) {
          // A watchdog bounds the failure path. The old connection must be cancelled by the client.
          const timer = setTimeout(() => response.end('data: [DONE]\n\n'), 4000);
          response.once('close', () => {
            clearTimeout(timer);
            interrupted = !response.writableEnded;
          });
        } else {
          response.end('data: [DONE]\n\n');
        }
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      let sent = false;
      const run = fixture(browser, null, {
        ai: {
          provider: 'openai',
          apiKey: 'local-fixture',
          baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1'
        },
        update(message) {
          if (!sent && message?.content === '旧回复开头') {
            sent = true;
            run.steer('补充一句关键限制');
          }
        }
      });
      const result = await run.run('chat', '简要回答。');
      assert.equal(last(result).content, '调整后的答案');
      assert.equal(prompts.length, 2);
      assert.doesNotMatch(JSON.stringify(prompts[1]), /旧回复开头/);
      assert.equal(JSON.stringify(prompts[1]).split('补充一句关键限制').length, 2);
      for (let i = 0; i < 50 && !interrupted; i++) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(interrupted, 'old SSE stream was not cancelled');
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
  for (const mode of ['chat', 'safe_code', 'background']) {
    test(
      '18. ' + mode + ' keeps the live correction, stops obsolete output and rejects stale turns',
      async ({ browser }) => {
        let stale, accepted, during, duplicate, seen;
        const run = fixture(browser, [
          (_messages, _tools, stream) => {
            stream('旧计划');
            stale = run.steer('不要串会话', 'old-message');
            accepted = run.steer('只说重点，按优先级列出');
            duplicate = run.steer('只说重点，按优先级列出');
            during = structuredClone(last(run.session));
            stream('旧草稿');
            return '旧结论';
          },
          (messages) => {
            seen = structuredClone(messages);
            return '已重新整理。';
          }
        ]);
        const result = await run.run(mode, '请给出一个检查方案');
        assert.equal(stale.ok, false);
        assert.ok(accepted.ok && duplicate.ok && duplicate.queued === 1);
        assert.equal(during.acceptsSteering, true);
        assert.equal(during.steeringNotes.length, 1);
        assert.equal(during.steeringNotes[0].appliedAt, undefined);
        assert.ok(run.stored.some((session) => last(session).steeringNotes?.length === 1));
        assert.match(seen.at(-1).content, /按优先级/);
        assert.equal(JSON.stringify(seen).split('按优先级').length, 2);
        assert.doesNotMatch(JSON.stringify(seen), /旧结论|旧草稿|不要串会话/);
        const reply = last(result);
        assert.equal(reply.content, '已重新整理。');
        assert.equal(reply.runStatus, 'answered');
        assert.ok(reply.steeringNotes[0].appliedAt);
        assert.ok(!reply.acceptsSteering);
        assert.equal(run.steer('已结束').ok, false);
      }
    );
  }
  for (const mode of ['chat', 'safe_code']) {
    test(
      '18. ' + mode + ' interrupts a blocked model request as soon as the correction is persisted',
      async ({ browser }) => {
        let wasAborted = false;
        const run = fixture(browser, [
          async (_messages, _tools, _onDelta, signal) => {
            run.steer('只回答一个词');
            wasAborted = signal.aborted;
            signal.throwIfAborted();
            return '过期回答';
          },
          '明白'
        ]);
        const result = await run.run(mode, '说一下你的看法');
        assert.equal(wasAborted, true);
        assert.equal(last(result).content, '明白');
      }
    );
  }
  test('18. an obsolete output remains blocked if the model tries the old path again', async ({
    browser
  }) => {
    const run = fixture(browser, [
      () => {
        run.steer('不要写入 old.txt，改为创建 new.txt');
        return '旧步骤';
      },
      [write('old.txt')],
      [write('new.txt')],
      '已创建。'
    ]);
    const result = await run.run('safe_code', '创建 old.txt');
    assert.equal(fs.existsSync(run.file('old.txt')), false);
    assert.equal(fs.readFileSync(run.file('new.txt'), 'utf8'), 'ok');
    assert.equal(last(result).runStatus, 'completed', last(result).content);
  });
  test('18. a live switch to draft mode blocks stale and fresh attempts to submit', async ({
    browser,
    origin
  }) => {
    const url = origin + '/durable-submit?case=late-draft-veto';
    const submit = ['browser_control', { action: 'click_ref', label: '提交测试单' }];
    const field = (text, pressEnter = false) => [
      'browser_control',
      { action: 'fill_ref', label: '单据备注', text, pressEnter }
    ];
    const run = fixture(browser, [
      [['browser_control', { action: 'navigate', url }]],
      () => {
        run.steer('改成只填草稿，不要提交。单据备注填为新内容。');
        return [field('旧内容'), submit];
      },
      [field('旧内容')],
      [field('新内容', true)],
      [submit],
      [['set_task_checks', { checks: [{ type: 'input_value', label: '单据备注', expected: '新内容' }] }]],
      '已保留草稿。'
    ]);
    const result = await run.run('computer_use', '单据备注填为旧内容，然后提交表单。');
    const reply = last(result);
    assert.deepEqual(
      await currentContents(url).executeJavaScript('[document.querySelector("input").value,window.submits]'),
      ['新内容', 0]
    );
    assert.ok(reply.toolCalls.some((call) => call.result?.includes('按用户原文填写为')));
    assert.ok(reply.toolCalls.some((call) => call.result?.includes('已拦截提交操作')));
    assert.equal(reply.runStatus, 'completed', reply.content);
  });
  test('18. a later read-only restriction applies to newly requested writes too', async ({ browser }) => {
    const run = fixture(browser, [
      () => {
        run.steer('不要执行，只说明原因。');
        return [write('old.txt')];
      },
      [write('new.txt')],
      '已停止修改。'
    ]);
    const result = await run.run('safe_code', '请按原计划做');
    assert.equal(fs.existsSync(run.file('old.txt')), false);
    assert.equal(fs.existsSync(run.file('new.txt')), false);
    assert.match(last(result).toolCalls[0].result, /只读/);
  });
  test('18. approving a long plan keeps its live constraints in the execution prompt', async ({
    browser
  }) => {
    const run = fixture(browser, [
      () => {
        run.steer('不可更改原件，请使用单独工作目录。');
        return '旧内容';
      },
      '计划已修改。'
    ]);
    const result = await run.run('plan', '请制定计划。' + '保留以下原始内容。'.repeat(45));
    const action = last(result).quickActions?.find((item) => item.kind === 'approve_plan');
    assert.match(action?.prompt || '', /不可更改原件/);
  });
  test('18. a stale plan returning new tool calls does not mutate a file', async ({ browser }) => {
    const run = fixture(browser, [
      () => {
        run.steer('改为创建 new.txt');
        return [write('old.txt')];
      },
      [write('new.txt')],
      '已完成'
    ]);
    const result = await run.run('safe_code', '创建 old.txt');
    assert.equal(fs.existsSync(run.file('old.txt')), false);
    assert.equal(fs.readFileSync(run.file('new.txt'), 'utf8'), 'ok');
    assert.equal(last(result).runStatus, 'completed', last(result).content);
  });
  test('18. a correction between tools cuts the old batch with matched tool replies', async ({ browser }) => {
    let called = false,
      seen;
    const run = fixture(
      browser,
      [
        [write('first.txt'), write('obsolete.txt')],
        (messages) => {
          seen = structuredClone(messages);
          return [write('added.txt')];
        },
        '交付完毕。'
      ],
      {
        update: (msg) => {
          if (!called && msg.toolCalls?.[0]?.status === 'done') {
            called = true;
            run.steer('另外创建 added.txt，后面的旧动作取消。');
          }
        }
      }
    );
    const result = await run.run('safe_code', '创建 first.txt');
    assert.equal(fs.existsSync(run.file('obsolete.txt')), false);
    assert.equal(fs.readFileSync(run.file('first.txt'), 'utf8'), 'ok');
    assert.equal(fs.readFileSync(run.file('added.txt'), 'utf8'), 'ok');
    assert.equal(last(result).runStatus, 'completed');
    assert.match(seen.at(-1).content, /added.txt/);
    const batch = seen.find((m) => m.tool_calls?.length);
    assert.deepEqual(
      seen.filter((m) => m.role === 'tool').map((m) => m.tool_call_id),
      batch.tool_calls.map((call) => call.id)
    );
    assert.equal(last(result).toolCalls.filter((c) => c.status === 'done').length, 2);
  });
  test('18. steering while awaiting approval retires the old decision and blocks all old writes', async ({
    browser
  }) => {
    let accepted, approval;
    const run = fixture(
      browser,
      [[['run_shell', { command: 'node record.cjs' }], write('more.txt')], '待原任务调整。'],
      {
        ai: { approvalPolicy: 'untrusted', requireApprovalForSensitive: true },
        phase(state) {
          if (!state.pendingApproval) return;
          approval = state.pendingApproval;
          accepted = run.steer('不要执行原命令和写入操作，说明原因就好');
          run.orchestrator.resolveApproval(approval.id, true, { rememberPrefix: true });
        }
      }
    );
    fs.writeFileSync(run.file('record.cjs'), "require('node:fs').appendFileSync('count.txt','1');");
    const result = await run.run('safe_code', '运行工作区脚本并汇报结果');
    assert.ok(approval && accepted.ok);
    assert.equal(fs.existsSync(run.file('count.txt')), false);
    assert.equal(fs.existsSync(run.file('more.txt')), false);
    assert.equal(fs.existsSync(run.file('.petpilot/execpolicy.json')), false);
    assert.ok(last(result).steeringNotes[0].appliedAt);
  });
  test('18. supplemental deliverables must pass independent verification', async ({ browser }) => {
    const run = fixture(browser, [
      () => {
        run.steer('同时创建 extra.md');
        return '已经交付';
      },
      [write('first.md')],
      '两份已完成。'
    ]);
    const result = await run.run('safe_code', '创建 first.md');
    assert.equal(last(result).runStatus, 'partially_completed');
    assert.ok(last(result).requirements.some((row) => !row.passed && row.label.includes('extra.md')));
    assert.ok(result.checkpoint);
  });
  test('18. a late testing requirement blocks an untested edit', async ({ browser }) => {
    const run = fixture(browser, [
      () => {
        run.steer('还需要运行 npm test');
        return [write('old.js')];
      },
      [write('added.js')],
      '完成',
      '完成',
      '完成'
    ]);
    const result = await run.run('safe_code', '创建 added.js');
    assert.equal(last(result).runStatus, 'partially_completed');
    assert.ok(last(result).projectChecks.some((check) => check.status === 'missing'));
  });
  test('18. a stop preserves unprocessed input on a checkpoint, resume applies it once and skips prior work', async ({
    browser
  }) => {
    let sent = false,
      seen;
    const run = fixture(
      browser,
      [
        [write('existing.md')],
        (messages) => {
          seen = structuredClone(messages);
          return [['read_file', { path: 'next.md' }]];
        },
        [write('next.md')],
        '已完成'
      ],
      {
        update: (msg) => {
          if (sent || msg.toolCalls?.[0]?.status !== 'done') return;
          sent = true;
          run.steer('追加创建 next.md');
          run.orchestrator.stopActiveRun();
        }
      }
    );
    const initial = await run.run('safe_code', '创建 existing.md');
    assert.equal(last(initial).runStatus, 'stopped');
    assert.equal(last(initial).steeringNotes[0].appliedAt, undefined);
    const before = fs.statSync(run.file('existing.md'), { bigint: true }).mtimeNs;
    const result = await run.orchestrator.resumeTask(initial.id, initial.checkpoint.assistantMessageId);
    assert.equal(last(result).runStatus, 'completed', last(result).content);
    assert.equal(JSON.stringify(seen).split('追加创建 next.md').length, 2);
    assert.equal(fs.statSync(run.file('existing.md'), { bigint: true }).mtimeNs, before);
    assert.equal(fs.readFileSync(run.file('next.md'), 'utf8'), 'ok');
  });
  test('18. subsequent chat turns retain applied corrections as user context, without requeueing them', async ({
    browser
  }) => {
    let later;
    const run = fixture(browser, [
      () => {
        run.steer('后面提到的代号是云杉');
        return '忽略';
      },
      '明白了',
      (messages) => {
        later = structuredClone(messages);
        return '云杉';
      }
    ]);
    await run.run('chat', '记住项目代号');
    await run.run('chat', '代号是什么');
    assert.ok(later.some((m) => m.role === 'user' && m.content.includes('代号是云杉')));
    assert.equal(last(run.session).steeringNotes, undefined);
  });
};
