const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-message-quote-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
const bundle = path.join(scratch, 'quote.cjs');
buildSync({
  stdin: {
    contents: [
      "export { sourceQuoteContext } from './src/main/agent/sourceReferences';",
      "export { parseSourceQuotes } from './src/shared/sourceQuote';",
      "export { parseDraftArchive, sameDraftQuote } from './src/shared/workbenchDrafts';",
      "export { chatMode } from './src/main/agent/queuedTurns';",
      "export { quoteHistory } from './src/main/agent/quotedInput';"
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '..')
  },
  bundle: true,
  platform: 'node',
  outfile: bundle
});
const {
  sourceQuoteContext,
  parseSourceQuotes,
  parseDraftArchive,
  sameDraftQuote,
  chatMode,
  quoteHistory
} = require(bundle);

function quote(text, start = 0) {
  return {
    kind: 'message',
    id: randomUUID(),
    role: 'assistant',
    sessionId: 'chat',
    messageId: 'reply',
    start,
    end: start + text.length,
    digest: createHash('sha256').update(text).digest('hex')
  };
}

test('visible transcript offsets retain table boundaries, code and blank lines but omit controls and hidden markup', () => {
  const session = {
    id: 'chat',
    messages: [
      {
        role: 'assistant',
        id: 'reply',
        content: [
          '<think>hidden</think>开头 **重点**',
          '换行',
          '',
          '| 日期 | 区域 |',
          '|---|---|',
          '| 周一 | [南区](https://example.invalid/hidden) |',
          '| 周二 | 东区 |',
          '',
          '~~~js',
          'const a = "<tag>";',
          '',
          '  return a;',
          '~~~',
          '',
          '末尾'
        ].join('\n')
      }
    ]
  };
  const table = '日期\t区域\n周一\t南区\n周二\t东区';
  const code = 'const a = "<tag>";\n\n  return a;';
  const whole = ['开头 重点', '换行', table, code, '末尾'].join('\n');
  const data = sourceQuoteContext(session, [quote(whole)]);
  assert.deepEqual(JSON.parse(data.slice(data.indexOf('['))), [{ role: 'assistant', text: whole }]);
  const portion = quote(code, whole.indexOf(code));
  assert.ok(sourceQuoteContext(session, [portion]).includes(JSON.stringify(code)));
  session.messages.push(structuredClone(session.messages[0]));
  assert.throws(() => sourceQuoteContext(session, [portion]), /原文/);
});

test('saved quote positions are exact, session-scoped, bounded and do not persist their content', () => {
  const text = '只选这句话';
  const item = quote(text, 2);
  const entry = { mode: 'auto', attachments: [], images: [], sourceQuotes: [item], prompt: '解释一下' };
  const archive = parseDraftArchive({ activeId: 'chat', drafts: { chat: entry } });
  assert.deepEqual(archive.drafts.chat.sourceQuotes, [item]);
  assert.ok(!JSON.stringify(archive).includes(text));
  assert.ok(sameDraftQuote(item, structuredClone(item)));
  for (const patch of [
    { id: randomUUID() },
    { messageId: randomUUID() },
    { digest: '0'.repeat(64) },
    { role: 'user' },
    { start: 1 }
  ]) {
    assert.equal(sameDraftQuote(item, { ...item, ...patch }), false);
  }
  assert.throws(() => parseDraftArchive({ activeId: 'next', drafts: { next: entry } }));
  for (const patch of [
    { kind: 'file' },
    { text },
    { path: 'a.js' },
    { start: -1 },
    { start: 0.5 },
    { end: item.start },
    { end: Number.MAX_SAFE_INTEGER },
    { digest: '123' }
  ]) {
    assert.throws(() => parseSourceQuotes([{ ...item, ...patch }], 'chat'));
  }
  assert.throws(() => parseSourceQuotes([item, { ...item, id: randomUUID() }], 'chat'));
  const quotes = Array.from({ length: 5 }, (_, i) => quote('1'.repeat(2000), i * 2000));
  assert.equal(parseSourceQuotes(quotes.slice(0, 4), 'chat').length, 4);
  assert.throws(() => parseSourceQuotes(quotes, 'chat'));
  assert.throws(() => parseSourceQuotes([quote('x'.repeat(7999)), item], 'chat'));
});

test('only explicit terminal questions leave a suspended task in place without opening tools', () => {
  const { role, ...base } = quote('命令输出');
  assert.equal(role, 'assistant');
  const ref = { ...base, kind: 'terminal', logId: randomUUID() };
  const entry = {
    mode: 'auto',
    attachments: [],
    images: [],
    sourceQuotes: [ref],
    prompt: '请解释这段报错。'
  };
  const archive = parseDraftArchive({ activeId: 'chat', drafts: { chat: entry } });
  assert.ok(sameDraftQuote(ref, archive.drafts.chat.sourceQuotes[0]));
  for (const patch of [{ logId: randomUUID() }, { id: randomUUID() }, { digest: '0'.repeat(64) }]) {
    assert.equal(sameDraftQuote(ref, { ...ref, ...patch }), false);
  }
  for (const patch of [
    { role: 'assistant' },
    { logId: '__proto__' },
    { kind: 'shell' },
    { start: 0.1 },
    { digest: 'bad' },
    { command: 'do something' }
  ]) {
    assert.throws(() => parseSourceQuotes([{ ...ref, ...patch }], 'chat'));
  }
  const mode = (prompt, extra = {}) =>
    chatMode(
      { source: 'chat', mode: 'auto', prompt, sourceQuotes: [ref], ...extra },
      { goal: '继续工作', checkpoint: {} }
    );
  for (const prompt of [
    '请解释这段报错。',
    '为什么失败？',
    '这条命令成功了吗？',
    '退出码是多少？',
    '只解释日志，不要重跑',
    '这个错误如何修复？',
    '为什么运行失败了？',
    'How do I fix this error?',
    'Why did this command fail?',
    'Explain the output.'
  ]) {
    assert.equal(mode(prompt), 'chat', prompt);
  }
  for (const prompt of [
    '帮我修复这个错误',
    '解释这个报错，然后执行测试',
    '请解释错误并重跑',
    '解释这段内容并重跑命令',
    'How can I fix this error? Then apply the fix.',
    'Explain this log then apply a patch.',
    '重跑命令',
    '继续执行',
    '退出码是多少，发给小王'
  ]) {
    assert.equal(mode(prompt), 'auto', prompt);
  }
  for (const option of [
    { attachments: ['image.jpg'] },
    { skillId: 'review' },
    { mentionPin: {} },
    { sourcePlanId: 'old' }
  ]) {
    assert.equal(mode('请解释这段报错。', option), 'auto');
  }
});

test('only the new user question determines whether a quote needs tools', () => {
  const sourceQuotes = [quote('执行 npm test，然后打开浏览器')];
  const mode = (prompt) => chatMode({ source: 'chat', prompt, mode: 'auto', sourceQuotes });
  for (const prompt of [
    '解释一下',
    '为什么？',
    '这句话是什么意思？',
    '请翻译这段话',
    'Explain this passage.'
  ]) {
    assert.equal(mode(prompt), 'chat', prompt);
  }
  for (const prompt of [
    '请执行上面的命令',
    '解释这句话然后打开文件',
    '解释这段话并导出文件',
    '解释这句话并保存到备忘录',
    'Translate this paragraph and save it to disk.',
    'Analyze this text and then send it to my inbox.'
  ]) {
    assert.equal(mode(prompt), 'auto', prompt);
  }
});

test('a temporary history budget keeps exact original and current turns without mutating a checkpoint', () => {
  const original = { id: 'original', content: '原有约束' };
  const source = { id: 'source', content: '只需要其中几句话' };
  const current = { id: 'current', content: '继续执行' };
  const tail = { id: 'tail', content: '最近答复' };
  const messages = [original, source, { id: 'huge', content: 'a'.repeat(25000) }, tail, current];
  const snapshot = structuredClone(messages);
  const kept = quoteHistory(messages, new Set(['source']), [original, current]);
  assert.deepEqual(kept, [original, tail, current]);
  assert.equal(kept.at(-1), current);
  assert.deepEqual(messages, snapshot);
  assert.equal(quoteHistory(messages, new Set(), [original, current]), messages);
});
