const assert = require('node:assert/strict');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { buildSync } = require('esbuild');
const bundle = buildSync({
  stdin: {
    resolveDir: __dirname,
    loader: 'ts',
    contents: [
      "export * from '../src/shared/chatMarkdown';",
      "export * from '../src/main/agent/resourceTurn';",
      "export * from '../src/main/research/publicWeb';",
      "export * from '../src/main/agent/orchestratorWindowing';"
    ].join('\n')
  },
  platform: 'node',
  bundle: true,
  write: false,
  external: ['electron', 'typescript']
});
const load = compileFunction(bundle.outputFiles[0].text, ['module', 'require']);
function api() {
  const mod = {};
  const urls = [];
  const get = (url, options, handle) => {
    urls.push(url.href);
    const mock = new EventEmitter();
    queueMicrotask(() => {
      const html = '<nav>忽略</nav><article>生产线验收 &amp; 试点<script>bad()</script></article>';
      const redirect = url.pathname === '/redirect';
      const auth = url.pathname === '/auth';
      const stream = Readable.from([Buffer.from(auth ? '<input type="password">' : html)]);
      stream.statusCode = redirect ? 302 : 200;
      stream.headers = { 'content-type': 'text/html', location: 'http://127.0.0.1/admin' };
      handle(stream);
    });
    return mock;
  };
  const mocks = {
    'node:https': { get },
    'node:http': { get },
    'node:dns/promises': {
      lookup: async (host) => [
        { address: host === 'example.test' ? '93.184.216.34' : '127.0.0.1', family: 4 }
      ]
    }
  };
  load(mod, (name) => mocks[name] ?? require(name));
  return { ...mod.exports, urls };
}
test('delivery text, code spans and encoded links resolve without opening untrusted paths', () => {
  const { parseStreamingMarkdown } = api();
  const name = '大模型前沿技术与试点建议-Intovo.pdf';
  const file = '/workspace/' + name;
  const ppt = '大模型前沿技术汇报-Intovo自动原稿.pptx';
  const deck = '/workspace/' + ppt;
  const examples = [
    '**' + name + '**（167KB）',
    '\x60' + name + '\x60',
    '[报告](file://' + encodeURI(file) + ')',
    '[备份](sandbox:/mnt/data/' + ppt + ')',
    ppt + '（104KB）'
  ];
  const result = parseStreamingMarkdown(examples.join('\n\n'), [], false, [file, deck]);
  assert.deepEqual(
    result.links.map((item) => item.path),
    [file, file, file, deck, deck]
  );
  assert.ok(result.links.every((item) => item.action === 'preview'));
  const ambiguous = parseStreamingMarkdown(name, [], false, [file, '/another/' + name]);
  assert.equal(ambiguous.links[0].action, 'ambiguous');
  const plain = parseStreamingMarkdown(
    '[报告](javascript:alert(1)) [链接](https://example.test/a.pdf)\n\n\x60\x60\x60sh\n' +
      name +
      '\n\x60\x60\x60',
    [],
    false,
    [file]
  );
  assert.equal(plain.links.length, 0);
  assert.doesNotMatch(plain.html, /javascript:/);
  assert.match(plain.html, /https:\/\/example.test/);
});
test('bare link analysis preserves query order, strips scripts and fails closed on login and private redirects', async () => {
  const { readLinkedPage, resourceRequest, urls, runResourceTurn } = api();
  const signal = new AbortController().signal;
  const url = 'https://example.test/a?z=1&b=2';
  for (const text of [url, '请分析 ' + url, '读取这个链接 ' + url + '，有什么风险？'])
    assert.equal(resourceRequest(text).uri, url);
  for (const text of ['不要读取 ' + url, '把这个链接发送给小王 ' + url, '/search ' + url, url + ' ' + url])
    assert.equal(resourceRequest(text), undefined);
  const reply = {};
  const ctx = {
    session: { id: 'local' },
    assistantMsg: reply,
    signal,
    onPresenceChange() {},
    publishReply() {},
    markTool() {}
  };
  await runResourceTurn(resourceRequest(url), ctx, async (_system, input) => {
    const data = JSON.parse(input);
    assert.equal(data.excerpt, '生产线验收 & 试点');
    return '先核对验收单。';
  });
  assert.equal(reply.runStatus, 'answered', reply.content);
  assert.ok(reply.content.includes('先核对验收单。') && reply.content.includes(url));
  assert.deepEqual(urls, [url]);
  await assert.rejects(readLinkedPage('https://example.test/auth', signal), /登录/);
  await assert.rejects(readLinkedPage('https://example.test/redirect', signal), /公网/);
  assert.equal(urls.length, 3);
});
test('long resource analysis selects only verified source passages across the full document', async () => {
  const { relevantPassages } = api();
  const text = '先'.repeat(4000) + '后'.repeat(4000) + '最终数据为 A-71';
  const calls = [];
  const chosen = await relevantPassages(
    text,
    '数据是什么',
    4200,
    async (_instruction, payload) => {
      const { lines } = JSON.parse(payload);
      calls.push(lines.length);
      return '[1,99999,1]';
    },
    new AbortController().signal,
    () => {}
  );
  assert.deepEqual(calls, [20, 20, 1]);
  assert.ok(chosen.includes('最终数据为 A-71'));
  assert.ok(chosen.length < 4200);
  assert.doesNotMatch(chosen, /99999/);
});
test('windowing keeps the latest prompt and complete tool pairs together', () => {
  const { trimMessagesToTokenBudget } = api();
  const input = [
    { role: 'system', content: '约束不可删除' },
    { role: 'user', content: '按模板写 PPT 并保留图标' }
  ];
  for (const id of ['a', 'b'])
    input.push(
      { role: 'assistant', tool_calls: [{ id, function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: id, content: '证据'.repeat(5000) }
    );
  const result = trimMessagesToTokenBudget(input, 1500);
  assert.deepEqual(result.slice(0, 2), input.slice(0, 2));
  assert.equal(result.length, 4);
  assert.equal(result[2].tool_calls[0].id, result[3].tool_call_id);
  assert.equal(result[3].tool_call_id, 'b');
  assert.ok(result[3].content.length < input[5].content.length);
});
