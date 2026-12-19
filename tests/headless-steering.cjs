const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-headless-steering-'));
// Keep MCP servers, lifecycle hooks, and user rules outside the test environment.
const home = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = scratch;
process.env.USERPROFILE = scratch;
after(() => {
  for (const [name, value] of Object.entries(home)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
});
const file = path.join(scratch, 'bundle.cjs');
buildSync({
  stdin: {
    contents: ['headlessAgentEngine', 'planAndSteering', 'backgroundSubagentManager', 'codexAppServer']
      .map((name) => "export * from './src/main/agent/" + name + "';")
      .join('\n'),
    resolveDir: path.resolve(__dirname, '..'),
    loader: 'ts'
  },
  platform: 'node',
  bundle: true,
  external: ['electron'],
  outfile: file
});
const { runHeadlessCodexAgent, TurnSteeringQueue, BackgroundSubagentManager, CodexAppServer } = require(file);

function fixture() {
  return {
    cwd: fs.mkdtempSync(path.join(scratch, 'task-')),
    prompt: '检查文件',
    baseUrl: 'https://local.invalid/v1',
    apiKey: 'fixture',
    model: 'fixture',
    threadId: 'local',
    steeringQueue: new TurnSteeringQueue(),
    maxRounds: 3,
    enableMcp: false
  };
}

function patchCall(id) {
  const patch = ['*** Begin Patch', '*** Add File: ' + id + '.txt', '+applied', '*** End Patch'].join('\n');
  return { type: 'function', id, function: { name: 'apply_patch', arguments: JSON.stringify({ patch }) } };
}

function reply(content, calls) {
  return Response.json({
    choices: [{ message: { role: 'assistant', content, tool_calls: calls } }],
    usage: { prompt_tokens: 4, completion_tokens: 2 }
  });
}

test('subscriptions fire only for newly accepted notes in their own thread', () => {
  const queue = new TurnSteeringQueue();
  let events = 0;
  const unsubscribe = queue.onEnqueue('a', () => events++);
  queue.enqueue('b', '另一个会话');
  queue.enqueue('a', '   ');
  queue.enqueue('a', 'x'.repeat(4001));
  queue.enqueue('a', '第一条');
  queue.enqueue('a', ' 第一条 ');
  queue.enqueue('a', '第二条');
  assert.equal(events, 2);
  unsubscribe();
  queue.enqueue('a', '第三条');
  assert.equal(events, 2);
});

for (const provider of ['openai', 'openai_responses', 'gemini', 'anthropic', 'ollama']) {
  test(provider + ' immediately cancels only the obsolete model request', async () => {
    const opts = fixture();
    const controller = new AbortController();
    const ready = Promise.withResolvers();
    const blocked = Promise.withResolvers();
    const signals = [];
    const task = runHeadlessCodexAgent({
      ...opts,
      provider,
      signal: controller.signal,
      fetchImpl: async (_, init) => {
        signals.push(init.signal);
        if (signals.length === 1) {
          init.signal.addEventListener('abort', () => blocked.reject(init.signal.reason), { once: true });
          const wait = () => {
            ready.resolve();
            return blocked.promise;
          };
          // Also exercise an interruption after headers arrive, while decoding the response.
          return provider === 'gemini' ? { ok: true, json: wait } : wait();
        }
        assert.match(init.body, /仅返回标题/);
        if (provider === 'gemini')
          return Response.json({ candidates: [{ content: { parts: [{ text: '标题' }] } }] });
        if (provider === 'anthropic') return Response.json({ content: [{ type: 'text', text: '标题' }] });
        if (provider === 'openai_responses') return Response.json({ output_text: '标题' });
        return reply('标题');
      }
    });
    await ready.promise;
    try {
      opts.steeringQueue.enqueue('other', '无关任务');
      assert.equal(signals[0].aborted, false);
      opts.steeringQueue.enqueue(opts.threadId, '仅返回标题');
      assert.equal(signals[0].aborted, true);
      assert.equal(controller.signal.aborted, false);
    } finally {
      blocked.resolve(reply('旧回复'));
    }
    const result = await task;
    assert.equal(result.ok, true, result.error);
    assert.equal(result.finalOutput, '标题');
    assert.equal(signals.length, 2);
    assert.equal(
      result.events.some((ev) => ev.type === 'turn.error'),
      false
    );
    opts.steeringQueue.enqueue(opts.threadId, '已结束');
    assert.equal(signals[1].aborted, false);
  });
}

test('steering during an active tool preserves its result and never starts the old follow-up write', async () => {
  const opts = fixture();
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  const controller = new AbortController();
  let requestSignal;
  const task = runHeadlessCodexAgent({
    ...opts,
    signal: controller.signal,
    webSearchImpl: async () => {
      ready.resolve();
      return release.promise;
    },
    fetchImpl: async (_, init) => {
      if (requestSignal) return reply('只读检查完成');
      requestSignal = init.signal;
      return reply(null, [
        {
          id: 'lookup',
          type: 'function',
          function: { name: 'web_search', arguments: '{"query":"fixture"}' }
        },
        patchCall('obsolete')
      ]);
    }
  });
  await ready.promise;
  opts.steeringQueue.enqueue(opts.threadId, '只读检查');
  release.resolve('检索回执');
  const result = await task;
  assert.equal(requestSignal.aborted, false);
  assert.equal(controller.signal.aborted, false);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.toolCallsCount, 1);
  assert.equal(result.updatedMessages.find((m) => m.tool_call_id === 'lookup').content, '检索回执');
  assert.equal(fs.existsSync(path.join(opts.cwd, 'obsolete.txt')), false);
});

test('a correction during a final answer supersedes the stale draft and is delivered once', async () => {
  const opts = fixture();
  const requests = [];
  const res = await runHeadlessCodexAgent({
    ...opts,
    fetchImpl: async (_, init) => {
      requests.push(JSON.parse(init.body).messages);
      if (requests.length === 1) {
        opts.steeringQueue.enqueue(opts.threadId, '按文件名排序');
        opts.steeringQueue.enqueue(opts.threadId, '按文件名排序');
        opts.steeringQueue.enqueue(opts.threadId, '仅展示前三条');
        return reply('废弃草稿');
      }
      return reply('最新结果');
    }
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.finalOutput, '最新结果');
  assert.equal(requests.length, 2);
  assert.equal(res.usage.totalTokens, 12);
  assert.match(requests[1].at(-1).content, /按文件名排序[\s\S]*仅展示前三条/);
  const history = JSON.stringify(res.updatedMessages);
  assert.equal(history.split('按文件名排序').length, 2);
  assert.doesNotMatch(history, /废弃草稿/);
  assert.equal(res.events.filter((ev) => ev.type === 'turn.completed').length, 1);
});

test('Responses API discards stale tool calls and never chains the unhandled response', async () => {
  const opts = fixture();
  const requests = [];
  const res = await runHeadlessCodexAgent({
    ...opts,
    provider: 'openai_responses',
    fetchImpl: async (_, init) => {
      requests.push(JSON.parse(init.body));
      if (requests.length === 1) {
        opts.steeringQueue.enqueue(opts.threadId, '不要新建文件');
        return Response.json({
          id: 'stale-response',
          output: [{ type: 'function_call', call_id: 'a', ...patchCall('stale').function }]
        });
      }
      return Response.json({ id: 'fresh-response', output_text: '仅检查' });
    }
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(fs.existsSync(path.join(opts.cwd, 'stale.txt')), false);
  assert.equal(res.toolCallsCount, 0);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].previous_response_id, undefined);
  assert.match(JSON.stringify(requests[1].input), /不要新建文件/);
});

test('the first write stays committed but steering on its receipt skips the next operation', async () => {
  const opts = fixture();
  let round = 0;
  const res = await runHeadlessCodexAgent({
    ...opts,
    onEvent: (ev) => {
      if (ev.type === 'tool.result' && ev.payload.id === 'first') {
        opts.steeringQueue.enqueue(opts.threadId, '只需要第一份');
      }
    },
    fetchImpl: async () =>
      ++round === 1 ? reply(null, [patchCall('first'), patchCall('second')]) : reply('完成第一份')
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(fs.readFileSync(path.join(opts.cwd, 'first.txt'), 'utf8').trim(), 'applied');
  assert.equal(fs.existsSync(path.join(opts.cwd, 'second.txt')), false);
  assert.equal(res.toolCallsCount, 1);
  const receipts = res.updatedMessages.filter((m) => m.role === 'tool');
  assert.deepEqual(
    receipts.map((m) => m.tool_call_id),
    ['first', 'second']
  );
  assert.match(receipts[1].content, /未执行|跳过/);
  assert.match(res.updatedMessages.at(-2).content, /只需要第一份/);
});

test('an old approval cannot authorize a patch after a correction', async () => {
  const opts = fixture();
  let round = 0;
  const res = await runHeadlessCodexAgent({
    ...opts,
    onApprovePatch: async () => {
      opts.steeringQueue.enqueue(opts.threadId, '暂停写入');
      return { approved: true, autoApproveSession: true };
    },
    fetchImpl: async () => (++round === 1 ? reply(null, [patchCall('late')]) : reply('不写入'))
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(fs.existsSync(path.join(opts.cwd, 'late.txt')), false);
  assert.match(res.updatedMessages.at(-2).content, /暂停写入/);
});

function rpcFixture(fetchImpl) {
  const opts = fixture();
  const server = new CodexAppServer({ ...opts, sessionsDir: path.join(opts.cwd, 'sessions'), fetchImpl });
  const thread = server.store.create({ cwd: opts.cwd });
  let id = 0;
  const rpc = (method, params = {}) =>
    server.handleRpc({ jsonrpc: '2.0', id: ++id, method, params: { threadId: thread.id, ...params } });
  return { server, rpc, thread };
}

test('RPC prevents a second writer and rejects invalid, over-capacity, or late input', async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let count = 0;
  const { server, rpc, thread } = rpcFixture(async () => {
    if (++count > 1) return reply('最新结果');
    started.resolve();
    await release.promise;
    return reply('旧结果');
  });
  const steer = (instruction) => rpc('turn/steer', { instruction });
  let late;
  server.onNotification(({ params }) => {
    if (params.event.type === 'turn.completed') late = steer('过迟');
  });
  const task = rpc('turn/start', { prompt: '第一条' });
  await started.promise;
  try {
    const duplicate = await rpc('turn/start', { prompt: '冲突', threadId: 'last' });
    assert.ok(duplicate.error);
    assert.ok((await rpc('thread/delete')).error);
    for (const invalid of ['  ', { value: '无效' }, 'x'.repeat(4001)]) {
      assert.equal((await steer(invalid)).result.ok, false);
    }
    assert.equal((await steer('补充0')).result.queued, 1);
    assert.equal((await steer('补充0')).result.queued, 1);
    for (let n = 1; n < 8; n++) assert.equal((await steer('补充' + n)).result.ok, true);
    assert.equal((await steer('超量')).result.ok, false);
  } finally {
    release.resolve();
  }
  const { result } = await task;
  assert.equal(result.finalOutput, '最新结果');
  assert.equal((await late).result.ok, false);
  const saved = server.store.get(thread.id);
  assert.equal(saved.turnCount, 1);
  assert.match(saved.messages.at(-2).content, /补充7/);
  assert.doesNotMatch(JSON.stringify(saved.messages), /过迟|超量|冲突|旧结果/);
});

test('parallel RPC turns isolate corrections and interrupts', async () => {
  const bothStarted = Promise.withResolvers();
  const release = Promise.withResolvers();
  let count = 0;
  const { server, rpc, thread } = rpcFixture(async (_, init) => {
    if (++count === 2) bothStarted.resolve();
    await release.promise;
    const latest = JSON.parse(init.body).messages.at(-1).content;
    return reply(latest.includes('更新乙') ? '乙已更新' : '旧结果');
  });
  const second = server.store.create({ cwd: thread.cwd });
  const a = rpc('turn/start', { prompt: '甲' });
  const b = rpc('turn/start', { prompt: '乙', threadId: second.id });
  await bothStarted.promise;
  try {
    assert.equal((await rpc('turn/steer', { threadId: second.id, instruction: '更新乙' })).result.ok, true);
    assert.equal((await rpc('turn/interrupt')).result.ok, true);
  } finally {
    release.resolve();
  }
  const [stopped, completed] = await Promise.all([a, b]);
  assert.equal(stopped.result.ok, false);
  assert.doesNotMatch(JSON.stringify(server.store.get(thread.id).messages), /更新乙|旧结果/);
  assert.equal(completed.result.finalOutput, '乙已更新');
  assert.equal(count, 3);
});

for (const reason of ['limit', 'error', 'interrupt', 'http']) {
  test('RPC retains unprocessed input after ' + reason + ' and never reports stale success', async () => {
    const { server, rpc, thread } = rpcFixture(async (_, init) => {
      const messages = JSON.parse(init.body).messages;
      if (messages.at(-1).content === '续跑') {
        assert.equal(JSON.stringify(messages).split('保留原件').length, 2);
        return reply('已恢复');
      }
      await rpc('turn/steer', { instruction: '保留原件' });
      if (reason === 'error') throw new Error('mock failure');
      if (reason === 'http') return new Response('接口异常', { status: 503 });
      if (reason === 'interrupt') {
        await rpc('turn/interrupt');
        await rpc('turn/steer', { instruction: '已取消后追加' });
      }
      return reply('旧结果');
    });
    const { result } = await rpc('turn/start', { prompt: '开始', maxRounds: 1 });
    assert.equal(result.ok, false);
    assert.match(result.error, /补充/);
    const history = JSON.stringify(server.store.get(thread.id).messages);
    assert.match(history, /保留原件/);
    assert.doesNotMatch(history, /已取消后追加|旧结果/);
    assert.equal((await rpc('turn/steer', { instruction: '已完成后追加' })).result.ok, false);
    const resumed = await rpc('turn/start', { prompt: '续跑' });
    assert.equal(resumed.result.finalOutput, '已恢复');
  });
}

test('an empty model payload cannot acknowledge a queued instruction', async () => {
  const opts = fixture();
  opts.steeringQueue.enqueue(opts.threadId, '只读检查');
  const result = await runHeadlessCodexAgent({ ...opts, fetchImpl: async () => Response.json({}) });
  assert.equal(result.ok, false);
  assert.match(result.updatedMessages.at(-1).content, /只读检查/);
});

test('a worker is registered at first progress and observes an immediate stop', async () => {
  const manager = new BackgroundSubagentManager();
  const opts = fixture();
  let progress;
  let stopped = false;
  const { taskId } = manager.spawn(
    { title: '检查', role: 'explorer', prompt: opts.prompt, workspaceDir: opts.cwd },
    async ({ signal, appendLog }) => {
      signal.addEventListener(
        'abort',
        () => {
          stopped = true;
        },
        { once: true }
      );
      appendLog('就绪');
      return { result: '不应完成' };
    },
    {
      skipHooks: true,
      onUpdate(record) {
        if (record.status === 'running') progress = manager.getStatus(record.taskId)?.status;
      }
    }
  );
  assert.equal(manager.stop(taskId), true);
  const result = await manager.awaitTask(taskId);
  assert.equal(stopped, true);
  assert.equal(progress, 'running');
  assert.equal(result.status, 'stopped');
  assert.equal(manager.sendInput(taskId, '继续').ok, false);
});

test('a custom runner cannot discard unread input and report success', async () => {
  const manager = new BackgroundSubagentManager();
  const opts = fixture();
  const { taskId } = manager.spawn(
    { title: '检查', role: 'explorer', prompt: opts.prompt, workspaceDir: opts.cwd },
    async () => ({ result: '旧结果' }),
    { skipHooks: true }
  );
  const note = '留待继续'.repeat(100);
  assert.equal(manager.sendInput(taskId, note).ok, true);
  const result = await manager.awaitTask(taskId);
  assert.equal(result.status, 'failed');
  assert.equal(result.finalResult, undefined);
  assert.deepEqual(result.pendingInput, [note]);
  result.pendingInput.length = 0;
  assert.deepEqual((await manager.getOutput(taskId)).pendingInput, [note]);
});

test('an autonomous subagent consumes follow-ups before it can report completion', async () => {
  const manager = new BackgroundSubagentManager();
  const opts = fixture();
  let late;
  let count = 0;
  const { taskId } = manager.spawnAutonomousAgent(
    { title: '检查', role: 'explorer', prompt: opts.prompt, workspaceDir: opts.cwd },
    {
      ...opts,
      defaultModel: opts.model,
      skipHooks: true,
      onUpdate: (record) => {
        if (late === undefined && record.outputLog.at(-1)?.includes('子代理完成')) {
          late = manager.sendInput(record.taskId, '太迟');
        }
      },
      fetchImpl: async (_, init) => {
        if (++count === 1) {
          assert.equal(manager.sendInput(taskId, 'x'.repeat(4001)).ok, false);
          assert.equal(manager.sendInput(taskId, '只列目录').ok, true);
          assert.equal(manager.sendInput(taskId, '只列目录').queued, 1);
          return reply('旧结果');
        }
        return reply(
          JSON.parse(init.body).messages.at(-1).content.includes('只列目录') ? '已更新' : '未更新'
        );
      }
    }
  );
  const result = await manager.awaitTask(taskId);
  assert.equal(result.status, 'completed', result.error);
  assert.equal(result.finalResult, '已更新');
  assert.equal(result.outputLog.filter((line) => line.includes('只列目录')).length, 1);
  assert.equal(late.ok, false);
});
