const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { compileFunction } = require('node:vm');
const { buildSync } = require('esbuild');

const bundle = buildSync({
  stdin: {
    resolveDir: path.resolve(__dirname, '../src/main'),
    contents:
      "export * from './models/offlineModels';export {ModelRouter} from './agent/modelRouter';export {localDraftGrammar} from './agent/presentationDraft';",
    loader: 'ts'
  },
  bundle: true,
  platform: 'node',
  external: ['electron'],
  write: false
});
const load = compileFunction(bundle.outputFiles[0].text, ['module', 'require', 'process', 'fetch']);
const local = { provider: 'openai', modelMode: 'bundled' };
const endpoint = async (config) => config.baseUrl;

function fixture(t, { memoryGiB = 16, onChat = assert.fail } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-text-'));
  const assets = path.join(root, 'offline-assets', process.platform + '-' + process.arch);
  const weights = path.join(assets, 'models', 'text.gguf');
  const server = path.join(
    assets,
    'llama',
    process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const file of [weights, server]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'fixture');
  }
  const children = [];
  function spawn(file, args) {
    assert.equal(file, server);
    const child = new EventEmitter();
    child.model = args[args.indexOf('--alias') + 1];
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      child.emit('exit', null, 'SIGTERM');
    };
    children.push(child);
    return child;
  }
  function createServer() {
    return Object.assign(new EventEmitter(), {
      listen: (_port, _host, ready) => ready(),
      address: () => ({ port: 9000 + children.length }),
      close: (done) => done()
    });
  }
  const mocks = {
    electron: { app: { getAppPath: () => root, getPath: () => root }, net: { isOnline: () => true } },
    'node:os': { ...os, totalmem: () => memoryGiB * 2 ** 30 },
    'node:net': { createServer },
    'node:child_process': { spawn, execFile: assert.fail }
  };
  let gate;
  const pauseLoading = () => {
    gate = Promise.withResolvers();
    return gate.resolve;
  };
  const probe = async (url, options) => {
    if (new URL(url).pathname.endsWith('/chat/completions')) {
      return onChat(new URL(url), JSON.parse(options.body));
    }
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/v1\/models$/);
    const id = children.at(-1).model;
    await gate?.promise;
    return Response.json({ data: [{ id }] });
  };
  const mod = {};
  load(
    mod,
    (id) => mocks[id] ?? require(id),
    { platform: process.platform, arch: process.arch, env: {} },
    probe
  );
  const runtime = mod.exports;
  t.after(() => runtime.stopOfflineModels());
  function state(expected) {
    const { warm, warming } = runtime.getBundledTextRuntimeState();
    assert.deepEqual({ warm, warming }, { warm: expected === 'warm', warming: expected === 'loading' });
  }
  return { ...runtime, state, children, pauseLoading, weights };
}

test('cloud settings skip prewarming, local prewarm and first request share one server', async (t) => {
  const f = fixture(t);
  for (const modelMode of ['configured', 'auto']) {
    assert.equal(await f.prewarmBundledText({ provider: 'openai', modelMode, apiKey: 'fixture' }), false);
  }
  assert.equal(f.children.length, 0);
  f.state('cold');
  const ready = f.pauseLoading();
  const warmup = f.prewarmBundledText(local);
  const stages = [];
  const answer = f.withBundledText(local, undefined, endpoint, (stage) => stages.push(stage));
  await nextTurn();
  f.state('loading');
  assert.equal(f.children.length, 1);
  ready();
  assert.equal(await warmup, true);
  assert.equal(await answer, await f.withBundledText(local, undefined, endpoint));
  assert.deepEqual(stages, ['loading', 'inference', undefined]);
  assert.equal(f.children.length, 1);
  f.state('warm');
});

test('cancelling the first cold request leaves the shared startup available to the next caller', async (t) => {
  const f = fixture(t);
  const ready = f.pauseLoading();
  const controller = new AbortController();
  const cancelled = f.withBundledText(local, controller.signal, assert.fail);
  await nextTurn();
  f.state('loading');
  const other = f.withBundledText(local, undefined, endpoint);
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  f.state('loading');
  ready();
  assert.equal(await other, 'http://127.0.0.1:9000/v1');
  assert.equal(f.children.length, 1);
  f.state('warm');
});

test('one inference slot skips cancelled requests, survives inference errors and resists idle release while busy', async (t) => {
  const f = fixture(t);
  const busy = Promise.withResolvers();
  const first = f.withBundledText(local, undefined, () => busy.promise);
  await nextTurn();
  f.state('warm');
  const controller = new AbortController();
  const cancelled = f.withBundledText(local, controller.signal, assert.fail);
  const stages = [];
  const last = f.withBundledText(local, undefined, endpoint, (stage) => stages.push(stage));
  await nextTurn();
  assert.deepEqual(stages, ['queued']);
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  f.releaseIdleBundledText();
  assert.equal(f.children[0].killed, false);
  busy.reject(new Error('inference failed'));
  await assert.rejects(first, /inference failed/);
  assert.equal(await last, 'http://127.0.0.1:9000/v1');
  assert.deepEqual(stages, ['queued', 'inference', undefined]);
  assert.equal(f.children.length, 1);
  f.releaseIdleBundledText();
  assert.equal(f.children[0].killed, true);
  f.state('cold');
});

test('stopping an active model stream discards partial calls and releases the local slot before another byte', async (t) => {
  const first = Promise.withResolvers();
  const events = [];
  const f = fixture(t, {
    onChat: (_url, body) => {
      const question = body.messages.at(-1).content;
      events.push(question);
      if (question === '下一条')
        return new Response('data: {"choices":[{"delta":{"content":"收到"}}]}\n\ndata: [DONE]\n\n');
      // Simulate a transport that ignores abort after its response headers.
      return new Response(
        new ReadableStream({
          start(controller) {
            const delta = {
              content: '开始',
              tool_calls: [{ id: 'partial', function: { name: 'edit_file', arguments: '{"path":' } }]
            };
            controller.enqueue(
              new TextEncoder().encode('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n')
            );
          },
          cancel() {
            events.push('cancel');
            // A stalled provider may never acknowledge cancellation.
            return new Promise(() => {});
          }
        })
      );
    }
  });
  const router = new f.ModelRouter();
  const stop = new AbortController();
  const ask = (content, signal) =>
    router.streamChatWithTools(
      local,
      [{ role: 'user', content }],
      [],
      (delta) => {
        events.push(delta);
        if (delta === '开始') first.resolve();
      },
      signal
    );
  const active = ask('第一条', stop.signal);
  await first.promise;
  const next = ask('下一条');
  await nextTurn();
  assert.deepEqual(events, ['第一条', '开始']);
  stop.abort();
  const result = Promise.all([assert.rejects(active, { name: 'AbortError' }), next]);
  let timer;
  try {
    const [, reply] = await Promise.race([
      result,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('the cancelled stream retained the inference slot')), 1500);
      })
    ]);
    assert.equal(reply.content, '收到');
    assert.deepEqual(reply.toolCalls, []);
    assert.deepEqual(events, ['第一条', '开始', 'cancel', '下一条', '收到']);
    assert.equal(f.children.length, 1);
  } finally {
    clearTimeout(timer);
  }
});

const sseDelta = (delta) => 'data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n';
const hidden = (text) => sseDelta({ reasoning_content: text });
const encoded = (chunk) => new TextEncoder().encode(chunk);
const finished = 'data: [DONE]\n\n';
const shortAnswer = () =>
  new Response(
    sseDelta({ content: '收到' }) +
      'data: {"usage":{"prompt_tokens":11,"completion_tokens":2,"total_tokens":13}}\n\n' +
      finished
  );

for (const [label, beforeLimit, lastEvent] of [
  ['384 reasoning events', hidden('片').repeat(383), hidden('段')],
  ['4096 UTF-16 units', hidden('🌱'.repeat(2047)) + hidden('片'), hidden('段')]
]) {
  test(
    'automatic local chat bounds ' + label + ' and retries inside the same slot',
    { timeout: 4000 },
    async (t) => {
      const opened = Promise.withResolvers();
      const calls = [];
      const events = [];
      const f = fixture(t, {
        onChat(url, body) {
          calls.push({ endpoint: url.href, body });
          events.push(body.messages.at(-1).content);
          if (calls.length > 1) return shortAnswer();
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(encoded(beforeLimit));
                opened.resolve(controller);
              },
              cancel() {
                events.push('cancel');
                // A local server may take arbitrarily long to acknowledge cancellation.
                return new Promise(() => {});
              }
            })
          );
        }
      });
      const router = new f.ModelRouter();
      const ask = (content) =>
        router.streamChatWithTools(
          local,
          [{ role: 'user', content }],
          [],
          (delta) => events.push(delta),
          undefined,
          undefined,
          { onFirstResponse: () => events.push('start'), requiredQuote: content }
        );
      const first = ask('第一条');
      const source = await opened.promise;
      await nextTurn();
      const next = ask('下一条');
      await nextTurn();
      assert.deepEqual(events, ['第一条']);
      source.enqueue(encoded(lastEvent));
      const [reply, other] = await Promise.all([first, next]);
      assert.deepEqual(events, ['第一条', 'cancel', '第一条', 'start', '收到', '下一条', 'start', '收到']);
      assert.equal(f.children.length, 1);
      assert.equal(calls[1].endpoint, calls[0].endpoint);
      assert.deepEqual(calls[1].body.messages, calls[0].body.messages);
      assert.equal(calls[1].body.model, calls[0].body.model);
      assert.deepEqual(
        calls.map(({ body }) => body.chat_template_kwargs.enable_thinking),
        [true, false, true]
      );
      assert.equal(reply.content, '收到');
      assert.equal(reply.usage.estimated, true);
      assert.ok(reply.usage.promptTokens > 11);
      assert.ok(reply.usage.completionTokens > 2);
      assert.equal(reply.usage.totalTokens, reply.usage.promptTokens + reply.usage.completionTokens);
      assert.equal(other.usage.totalTokens, 13);
    }
  );
}

for (const abort of [false, true]) {
  test(
    'hidden reasoning deadline ' + (abort ? 'respects cancellation' : 'expires without another byte'),
    { timeout: 4000 },
    async (t) => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
      const opened = Promise.withResolvers();
      const stop = new AbortController();
      const calls = [];
      const events = [];
      const f = fixture(t, {
        onChat(_url, body) {
          calls.push(body.chat_template_kwargs.enable_thinking);
          if (calls.length > 1) return shortAnswer();
          return new Response(
            new ReadableStream({
              start(controller) {
                opened.resolve(controller);
              },
              cancel() {
                events.push('cancel');
              }
            })
          );
        }
      });
      const pending = new f.ModelRouter().streamChatWithTools(
        local,
        [{ role: 'user', content: '测试' }],
        [],
        (delta) => events.push(delta),
        stop.signal
      );
      const source = await opened.promise;
      await nextTurn();
      // Time spent loading, prefilling, or receiving role-only events does not count.
      source.enqueue(encoded(sseDelta({ role: 'assistant' })));
      await nextTurn();
      t.mock.timers.tick(18000);
      source.enqueue(encoded(hidden('片段')));
      await nextTurn();
      t.mock.timers.tick(10000);
      source.enqueue(encoded(hidden('新片段')));
      await nextTurn();
      t.mock.timers.tick(1999);
      await nextTurn();
      assert.deepEqual(calls, [true]);
      assert.deepEqual(events, []);
      if (abort) stop.abort();
      t.mock.timers.tick(1);
      if (abort) {
        await assert.rejects(pending, { name: 'AbortError' });
        assert.deepEqual(calls, [true]);
        assert.deepEqual(events, ['cancel']);
      } else {
        assert.equal((await pending).content, '收到');
        assert.deepEqual(calls, [true, false]);
        assert.deepEqual(events, ['cancel', '收到']);
      }
    }
  );
}

test('reasoning fallback never replays explicit effort, deliberate work, tools, cloud or accepted data', async (t) => {
  const tool = {
    type: 'function',
    function: { name: 'read_file', description: 'read', parameters: { type: 'object' } }
  };
  const invocation = {
    tool_calls: [{ id: 'a', index: 0, function: { name: 'read_file', arguments: '{}' } }]
  };
  const budget = hidden('字'.repeat(4096));
  const text = sseDelta({ content: '文本' });
  const cloud = {
    provider: 'openai',
    modelMode: 'configured',
    apiKey: 'fixture',
    mainModel: 'mock',
    baseUrl: 'https://cloud.invalid/v1'
  };
  for (const { name, config = local, tools = [], options, chunks, hasCall = false } of [
    { name: 'low', config: { ...local, reasoningEffort: 'low' } },
    { name: 'medium', config: { ...local, reasoningEffort: 'medium' } },
    { name: 'fast', options: { fastReply: true } },
    { name: 'automatic with tools', tools: [tool] },
    { name: 'high', config: { ...local, reasoningEffort: 'high' } },
    { name: 'deliberate', options: { deliberate: true } },
    { name: 'tools', tools: [tool], config: { ...local, reasoningEffort: 'high' } },
    { name: 'cloud', config: cloud },
    { name: 'seen content', chunks: [text, budget] },
    { name: 'same buffer content', chunks: [budget + text] },
    { name: 'seen tool', chunks: [sseDelta(invocation), budget], hasCall: true },
    { name: 'same buffer tool', chunks: [budget + sseDelta(invocation)], hasCall: true }
  ]) {
    let requests = 0;
    const f = fixture(t, {
      onChat() {
        requests++;
        return new Response(
          new ReadableStream({
            start(controller) {
              for (const chunk of chunks ?? [budget, text]) controller.enqueue(encoded(chunk));
              controller.enqueue(encoded(finished));
              controller.close();
            }
          })
        );
      }
    });
    const result = await new f.ModelRouter().streamChatWithTools(
      config,
      [{ role: 'user', content: name }],
      tools,
      () => {},
      undefined,
      undefined,
      options
    );
    assert.equal(requests, 1, name);
    assert.equal(result.content, hasCall ? '' : '文本', name);
    assert.equal(result.toolCalls.length, hasCall ? 1 : 0, name);
    assert.equal(result.bundled, config !== cloud, name);
  }
});

test('local slide grammar counts only body pages and never leaks into another request', async (t) => {
  const requests = [];
  const f = fixture(t, {
    onChat(_url, body) {
      requests.push(body);
      if (requests.length === 1)
        return Response.json({ error: { message: 'unsupported grammar' } }, { status: 400 });
      return shortAnswer();
    }
  });
  const router = new f.ModelRouter();
  const ask = (options) =>
    router.streamChatWithTools(
      local,
      [{ role: 'user', content: '写一份五页演示文稿' }],
      [],
      () => {},
      undefined,
      undefined,
      options
    );
  const grammar = f.localDraftGrammar(5);
  for (const count of [1, 3.5, 13, undefined, Infinity, '5'])
    assert.equal(f.localDraftGrammar(count), undefined);
  assert.equal(grammar.split('\n')[0].match(/nl page/gu).length, 4);
  assert.match(f.localDraftGrammar(1, true), /^root ::= page\s+"\\n"\?/u);
  assert.match(f.localDraftGrammar(2, true), /^root ::= page nl page /u);
  assert.equal(f.localDraftGrammar(0, true), undefined);
  const draft = { fastReply: true, documentDraft: true, localGrammar: grammar };
  await ask(draft);
  await ask({ fastReply: true });
  await ask(draft);
  assert.deepEqual(
    requests.map((r) => r.grammar),
    [grammar, undefined, undefined, grammar]
  );
  assert.deepEqual(requests[0].messages, requests[1].messages);
  assert.equal(requests[1].max_tokens, 4096);
});

test('HTTP negotiation does not consume the local retry or reset its options', async (t) => {
  const requests = [];
  const starts = [];
  const f = fixture(t, {
    onChat(_url, body) {
      requests.push(body);
      if (requests.length === 1)
        return Response.json({ error: { message: 'unsupported stream_options' } }, { status: 400 });
      if (requests.length <= 3)
        return Response.json({ error: { message: 'maximum context length is 3000' } }, { status: 400 });
      if (requests.length === 4)
        return new Response(
          sseDelta({ reasoning: 'x'.repeat(4096) }) +
            'data: {"usage":{"prompt_tokens":10,"completion_tokens":804}}\n\n' +
            finished
        );
      return shortAnswer();
    }
  });
  const router = new f.ModelRouter();
  const outputs = [];
  const result = await router.withUsageListener(
    (usage) => outputs.push(usage),
    () =>
      router.streamChatWithTools(
        local,
        [{ role: 'user', content: '测试' }],
        [],
        (text) => starts.push(text),
        undefined,
        undefined,
        { onFirstResponse: () => starts.push('start'), requiredQuote: '测试' }
      )
  );
  assert.deepEqual(
    requests.map((body) => !!body.stream_options),
    [true, false, false, false, false]
  );
  assert.deepEqual(
    requests.map((body) => body.chat_template_kwargs.enable_thinking),
    [true, true, true, true, false]
  );
  assert.deepEqual(requests[4].messages, requests[3].messages);
  assert.deepEqual(starts, ['start', '收到']);
  assert.equal(outputs.length, 1);
  assert.equal(outputs[0].totalTokens, 827);
  assert.equal(result.usage.promptTokens, 21);
  assert.equal(result.usage.completionTokens, 806);
  assert.equal(result.usage.totalTokens, 827);
});

for (const failure of ['interrupted stream', 'HTTP 503']) {
  test('local reconnect keeps direct reply mode and prior usage after ' + failure, async (t) => {
    const calls = [];
    const f = fixture(t, {
      onChat(_url, body) {
        calls.push(body.chat_template_kwargs.enable_thinking);
        if (calls.length === 1)
          return new Response(
            hidden('x'.repeat(4096)) + 'data: {"usage":{"prompt_tokens":10,"completion_tokens":804}}\n\n'
          );
        if (calls.length === 2)
          return failure === 'HTTP 503' ? new Response('busy', { status: 503 }) : new Response('');
        return shortAnswer();
      }
    });
    const router = new f.ModelRouter();
    const events = [];
    const localReply = {};
    const ask = (content) =>
      router.streamChatWithTools(
        local,
        [{ role: 'user', content }],
        [],
        (text) => events.push(text),
        undefined,
        undefined,
        { localReply }
      );
    await assert.rejects(ask('第一条'), (error) => error.streamInterrupted === true || error.status === 503);
    const reply = await ask('第一条');
    const next = await ask('下一条');
    assert.deepEqual(calls, [true, false, false, true]);
    assert.deepEqual(events, ['收到', '收到']);
    assert.equal(reply.usage.totalTokens, 827);
    assert.equal(next.usage.totalTokens, 13);
  });
}

test('the local fallback cannot recursively retry a model ignoring the thinking setting', async (t) => {
  const calls = [];
  const events = [];
  const f = fixture(t, {
    onChat(_url, body) {
      calls.push(body.chat_template_kwargs.enable_thinking);
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoded(hidden('x'.repeat(4096))));
            controller.enqueue(encoded(sseDelta({ content: '最后的回复' }) + finished));
            controller.close();
          }
        })
      );
    }
  });
  const router = new f.ModelRouter();
  const result = await router.streamChatWithTools(local, [{ role: 'user', content: '测试' }], [], (delta) =>
    events.push(delta)
  );
  assert.deepEqual(calls, [true, false]);
  assert.deepEqual(events, ['最后的回复']);
  assert.equal(result.content, '最后的回复');
});

test('HTTP 400 negotiation reads the error once and preserves the successful retry', async (t) => {
  const options = [];
  const f = fixture(t, {
    onChat(_url, body) {
      options.push(body.stream_options);
      if (options.length === 1)
        return Response.json({ error: { message: 'unsupported stream_options' } }, { status: 400 });
      return new Response('data: {"choices":[{"delta":{"content":"正常"}}]}\n\ndata: [DONE]\n\n');
    }
  });
  const router = new f.ModelRouter();
  const result = await router.streamChatWithTools(local, [{ role: 'user', content: '测试' }], [], () => {});
  assert.deepEqual(options, [{ include_usage: true }, undefined]);
  assert.equal(result.content, '正常');
});

for (const status of [400, 500]) {
  test('cancel during HTTP ' + status + ' discards partial error text before retry', async (t) => {
    let requests = 0;
    let cancels = 0;
    const first = Promise.withResolvers();
    const f = fixture(t, {
      onChat: () => {
        requests++;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"error":"stream_options'));
              first.resolve();
            },
            cancel() {
              cancels++;
            }
          }),
          { status }
        );
      }
    });
    const router = new f.ModelRouter();
    const active = new AbortController();
    const reply = router.streamChatWithTools(
      local,
      [{ role: 'user', content: '取消' }],
      [],
      assert.fail,
      active.signal
    );
    await first.promise;
    await nextTurn();
    active.abort();
    let timer;
    try {
      await Promise.race([
        assert.rejects(reply, { name: 'AbortError' }),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('the aborted HTTP error response retained the slot')),
            1500
          );
        })
      ]);
      assert.equal(requests, 1);
      assert.equal(cancels, 1);
    } finally {
      clearTimeout(timer);
    }
  });
}

test('replacing weights at the same path and unexpected process exits both invalidate readiness', async (t) => {
  const f = fixture(t);
  const ask = () => f.withBundledText(local, undefined, endpoint);
  const original = await ask();
  f.state('warm');
  fs.writeFileSync(f.weights, 'updated fixture');
  const ready = f.pauseLoading();
  const replacement = ask();
  await nextTurn();
  assert.equal(f.children[0].killed, true);
  f.state('loading');
  ready();
  const updated = await replacement;
  assert.notEqual(updated, original);
  f.state('warm');
  f.children[1].emit('exit', 1);
  f.state('cold');
  assert.notEqual(await ask(), updated);
  assert.equal(f.children.length, 3);
  f.state('warm');
});

test('a late probe from an exited prewarm cannot mark the replacement server ready', async (t) => {
  const f = fixture(t);
  const stale = f.pauseLoading();
  const warmup = f.prewarmBundledText(local);
  await nextTurn();
  f.children[0].emit('exit', 1);
  f.state('cold');
  const ready = f.pauseLoading();
  const answer = f.withBundledText(local, undefined, endpoint);
  await nextTurn();
  stale();
  assert.equal(await warmup, false);
  f.state('loading');
  ready();
  assert.equal(await answer, 'http://127.0.0.1:9001/v1');
  f.state('warm');
});

test('a low-memory device defers startup until a real request', async (t) => {
  const f = fixture(t, { memoryGiB: 8 });
  assert.equal(await f.prewarmBundledText(local), false);
  assert.equal(f.children.length, 0);
  assert.equal(await f.withBundledText(local, undefined, endpoint), 'http://127.0.0.1:9000/v1');
});

test('a quota failure requests transcription before any local inference and clears the stage at first output', async (t) => {
  const hosts = [];
  const f = fixture(t, {
    onChat: (url, body) => {
      hosts.push(url.hostname);
      if (url.hostname === 'cloud.invalid') {
        assert.equal(body.messages.at(-1).content.at(-1).type, 'image_url');
        return Response.json({ error: { code: 'insufficient_quota' } }, { status: 429 });
      }
      assert.equal(body.messages.at(-1).content, '图片识读资料');
      const chunks = ['1', '2'].map(
        (content) => 'data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n'
      );
      return new Response(chunks.join('') + 'data: [DONE]\n\n');
    }
  });
  const config = {
    provider: 'openai',
    apiKey: 'fixture',
    mainModel: 'mock-vision',
    modelMode: 'auto',
    baseUrl: 'https://cloud.invalid/v1'
  };
  const router = new f.ModelRouter();
  const events = [];
  const ask = (content) =>
    router.streamChatWithTools(
      config,
      [{ role: 'user', content }],
      [],
      (delta) => events.push('text ' + delta),
      undefined,
      undefined,
      { onFirstResponse: () => events.push('start'), onLocalStage: (stage) => events.push(stage) }
    );
  await assert.rejects(ask([{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }]), {
    status: 415,
    needsTranscription: true
  });
  assert.deepEqual(events, []);
  assert.equal(f.children.length, 0);
  assert.equal(router.usesBundledText(config), true);
  const response = await ask('图片识读资料');
  assert.equal(response.bundled, true);
  assert.equal(response.content, '12');
  assert.deepEqual(hosts, ['cloud.invalid', '127.0.0.1']);
  assert.deepEqual(events, ['loading', 'inference', 'start', undefined, 'text 1', 'text 2']);
});

test('local OCR is only used on eligible routes and a quota failure is remembered for the final answer', async (t) => {
  let api = 0,
    reads = 0;
  const f = fixture(t, {
    onChat: () => {
      api++;
      return Response.json({ error: { code: 'insufficient_quota' } }, { status: 429 });
    }
  });
  const config = {
    provider: 'openai',
    apiKey: 'fixture',
    mainModel: 'mock-vision',
    modelMode: 'auto',
    baseUrl: 'https://cloud.invalid/v1'
  };
  const router = new f.ModelRouter();
  const read = (cfg) =>
    router.analyzeUserImages(cfg, ['data:image/png;base64,AA=='], '读出截图编号', undefined, async () => {
      reads++;
      return 'CODE 7483';
    });
  await assert.rejects(read({ ...config, modelMode: 'configured' }), { status: 429 });
  assert.equal(reads, 0);
  const result = await read(config);
  assert.equal(api, 2);
  assert.equal(result.content, 'CODE 7483');
  assert.equal(result.usage.totalTokens, 0);
  assert.equal(router.usesBundledText(config), true);
  await read(config);
  assert.equal(api, 2);
  assert.equal(reads, 2);
  assert.equal(f.children.length, 0);
});
