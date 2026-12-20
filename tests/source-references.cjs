const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-source-references-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
const bundle = path.join(scratch, 'references.cjs');
buildSync({
  stdin: {
    contents: [
      "export * from './src/main/agent/sourceReferences';",
      "export {extractQuoteText,parseSourceQuotes} from './src/shared/sourceQuote';",
      "export {requireCompleteExcerpt} from './src/main/agent/quotedInput';",
      "export {trimMessagesToTokenBudget} from './src/main/agent/orchestratorWindowing';",
      "export {chatMode} from './src/main/agent/queuedTurns';",
      "export {parseStreamingMarkdown} from './src/renderer/workbench/components/chatMarkdown';",
      "export {parseSourcePreview} from './src/shared/sourceReference';",
      "export { captureFileVersion } from './src/main/store/fileVersionGuard';",
      "export { parseSourceRequest } from './src/shared/sourceReference';"
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '..'),
    loader: 'ts'
  },
  bundle: true,
  platform: 'node',
  outfile: bundle
});
const { TurnSources, accessSource, captureFileVersion, parseSourceRequest } = require(bundle);

function fixture() {
  const dir = fs.mkdtempSync(path.join(scratch, 'case-'));
  const root = path.join(dir, '中文 工作区');
  fs.mkdirSync(root);
  const write = (name, text = 'one\ntwo\nthree') => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { flag: 'wx' });
    return file;
  };
  return { root, write, turn: new TurnSources(root) };
}

function bind(root, ref) {
  const message = { id: randomUUID(), role: 'assistant', sourceReferences: [ref] };
  const session = { id: randomUUID(), workspaceDir: root, messages: [message] };
  const request = { sessionId: session.id, messageId: message.id, referenceId: ref.id };
  return { session, message, request };
}

function blocked(session, request, marker) {
  const result = accessSource(session, request, () => assert.fail('Revealed an unverified path'));
  assert.equal(result.ok, false);
  assert.equal('lines' in result, false);
  if (marker) assert.ok(!JSON.stringify(result).includes(marker));
}

test('binds Markdown and inline references to observed paths, with bounded CRLF context after persistence', () => {
  const { root, write, turn } = fixture();
  const name = '前端 模块/入口 定义.ts';
  const lines = Array.from({ length: 161 }, (_, i) => '第 ' + (i + 1) + ' 行 ' + randomUUID());
  const file = write(name, lines.join('\r\n'));
  assert.equal(turn.read(file), lines.join('\r\n'));
  turn.read(write('backup/入口 定义.ts'));
  write('other.ts');
  const answer = [
    '[核心定义](<' + name + '#L121-L123>)',
    '`backup/入口 定义.ts:2` `backup/入口 定义.ts:2`',
    '[未读取](other.ts#L2) `入口 定义.ts:2` `missing.ts:2`',
    '[外部](https://example.org/backup/入口%20定义.ts#L2)',
    '`backup/%2e%2e/backup/入口 定义.ts:1`',
    '```ts\nbackup/入口 定义.ts:3\n```'
  ].join('\n\n');
  const refs = turn.references(answer, root);
  assert.deepEqual(
    refs.map(({ path, line, endLine }) => [path, line, endLine]),
    [
      [name, 121, 123],
      ['backup/入口 定义.ts', 2, 2]
    ]
  );
  assert.notEqual(refs[0].id, refs[1].id);
  const stored = JSON.stringify(bind(root, refs[0]));
  assert.ok(!stored.includes(lines[120]));
  const { session, request } = JSON.parse(stored);
  const revealed = [];
  const page = accessSource(session, request, (target) => revealed.push(target));
  assert.equal(page.ok, true);
  assert.deepEqual(revealed, [fs.realpathSync.native(file)]);
  assert.equal(page.path, name);
  assert.equal(page.totalLines, lines.length);
  assert.ok(page.firstLine > 1 && page.lines.length <= 80);
  assert.deepEqual(page.lines, lines.slice(page.firstLine - 1, page.firstLine - 1 + page.lines.length));
  assert.equal(page.lines[121 - page.firstLine], lines[120]);
  assert.equal(page.lines[123 - page.firstLine], lines[122]);
  const tail = accessSource(session, { ...request, line: lines.length });
  assert.equal(tail.lines.at(-1), lines.at(-1));
  assert.equal(new TurnSources(root).references(answer, root), undefined);
});

test('does not guess a basename or choose between working directory and workspace matches', () => {
  const { root, write, turn } = fixture();
  const nested = write('pkg/main.ts');
  const cwd = path.dirname(nested);
  turn.read(nested);
  assert.equal(turn.references('`main.ts:2`', root), undefined);
  assert.equal(turn.references('`main.ts:2`', cwd)[0].path, 'pkg/main.ts');
  turn.read(write('main.ts'));
  assert.equal(turn.references('`main.ts:2` [main](./main.ts#L2)', cwd), undefined);
  assert.equal(turn.references('`pkg/main.ts:2`', cwd)[0].path, 'pkg/main.ts');
  assert.equal(turn.references('`main.ts:2`', root)[0].path, 'main.ts');
});

test('rejects invalid line ranges, malformed requests and paths supplied by the renderer', () => {
  const { root, write, turn } = fixture();
  turn.read(write('app.ts', Array(100).fill('x').join('\n')));
  for (const target of ['app.ts:0', 'app.ts:101', 'app.ts:1-81', 'app.ts:6-2', 'app.ts#L99-L101']) {
    assert.equal(turn.references('`' + target + '`', root), undefined, target);
  }
  const [ref] = turn.references('`app.ts:1-80`', root);
  const { session, request } = bind(root, ref);
  assert.equal(accessSource(session, request).lines.length, 80);
  assert.deepEqual(parseSourceRequest({ ...request, line: 1 }), { ...request, line: 1 });
  assert.equal(parseSourceRequest({ ...request, path: 'app.ts' }), undefined);
  assert.equal(parseSourceRequest({ ...request, referenceId: '../app.ts' }), undefined);
  for (const line of [0, -1, 1.5, '2', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(parseSourceRequest({ ...request, line }), undefined);
    blocked(session, { ...request, line });
  }
  blocked(session, { ...request, line: 101 });
  const modified = bind(root, { ...ref, endLine: 101 });
  blocked(modified.session, modified.request);
});

test('requires the same session, original assistant turn and reference identity', () => {
  const { root, write, turn } = fixture();
  turn.read(write('app.ts'));
  const [ref, other] = turn.references('`app.ts:1` `app.ts:2`', root);
  const { session, message, request } = bind(root, ref);
  const next = { ...message, id: randomUUID(), sourceReferences: [other] };
  session.messages.push(next);
  assert.equal(accessSource(session, request).ok, true);
  blocked(undefined, request);
  blocked({ ...session, id: randomUUID() }, request);
  blocked(session, { ...request, messageId: next.id });
  blocked(session, { ...request, referenceId: other.id });
  blocked({ ...session, messages: [{ ...message, role: 'user' }] }, request);
  blocked({ ...session, messages: [{ ...message, inherited: true }] }, request);
  const copy = fixture();
  copy.write('app.ts');
  blocked({ ...session, workspaceDir: copy.root }, request);
});

test('rejects same-size edits and same-byte replacements, even when the previous file still exists', () => {
  const { root, write, turn } = fixture();
  const original = randomUUID();
  const file = write('app.ts', original);
  const observe = () => {
    turn.read(file);
    const [ref] = turn.references('`app.ts:1`', root);
    return bind(root, ref);
  };
  const old = observe();
  const current = randomUUID();
  fs.writeFileSync(file, current);
  blocked(old.session, old.request, current);
  const fresh = observe();
  assert.deepEqual(accessSource(fresh.session, fresh.request).lines, [current]);
  fs.renameSync(file, file + '.old');
  write('app.ts', current);
  blocked(fresh.session, fresh.request, current);
  fs.unlinkSync(file);
  assert.equal(turn.read(file), undefined);
  assert.equal(turn.references('`app.ts:1`', root), undefined);
});

test('rejects hard links introduced before or after reading', () => {
  const { root, write, turn } = fixture();
  const file = write('main.ts');
  turn.read(file);
  const [ref] = turn.references('`main.ts:2`', root);
  const { session, request } = bind(root, ref);
  const alias = path.join(root, 'alias.ts');
  fs.linkSync(file, alias);
  blocked(session, request);
  assert.equal(turn.read(alias), undefined);
  assert.equal(turn.read(file), undefined);
  assert.equal(turn.references('`alias.ts` `main.ts`', root), undefined);
});

test('refuses a symlink at the leaf even if its target is inside the workspace', (t) => {
  const { root, write, turn } = fixture();
  const file = write('main.ts');
  const alias = path.join(root, 'alias.ts');
  try {
    fs.symlinkSync(file, alias, 'file');
  } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM')
      return t.skip('File symlink permission unavailable');
    throw error;
  }
  assert.equal(turn.read(alias), undefined);
  turn.terminal({ id: randomUUID(), cwd: root, output: 'alias.ts:1: error' });
  assert.equal(turn.references('`alias.ts:1`', root), undefined);
});

test('refuses sibling paths and a directory replaced by an external symlink or junction', () => {
  const { root, write, turn } = fixture();
  const file = write('src/main.ts');
  const token = randomUUID();
  const outside = write('../outside/main.ts', token);
  assert.equal(turn.read(outside), undefined);
  turn.read(file);
  const [ref] = turn.references('`src/main.ts:1`', root);
  const { session, request } = bind(root, ref);
  const folder = path.dirname(file);
  fs.renameSync(folder, folder + '.old');
  fs.symlinkSync(path.dirname(outside), folder, process.platform === 'win32' ? 'junction' : 'dir');
  blocked(session, request, token);
  assert.equal(turn.read(file), undefined);
  turn.terminal({ id: randomUUID(), cwd: folder, output: 'main.ts:1: error' });
  assert.equal(turn.references('`src/main.ts`', root), undefined);
});

test('skips hidden files, credentials, key material, binary data and unbounded inputs', () => {
  const { root, write, turn } = fixture();
  const excluded = [
    '.env',
    '.env.local',
    '.git/config.ts',
    'src/.internal.ts',
    'private.key',
    'certificate.pem',
    'credentials.json',
    'config/Secrets/app.ts',
    'src/private-key.ts',
    'id_rsa.pub',
    'node_modules/pkg/app.ts'
  ];
  for (const name of excluded) assert.equal(turn.read(write(name)), undefined, name);
  turn.terminal({
    id: randomUUID(),
    cwd: root,
    output: excluded.map((name) => name + ':1: error').join('\n')
  });
  assert.equal(turn.references(excluded.map((name) => '`' + name + ':1`').join(' '), root), undefined);
  assert.equal(turn.read(write('binary.ts', 'a\0b')), undefined);
  assert.equal(turn.read(write('invalid.ts', Buffer.from([0xff, 0xfe]))), undefined);
  assert.equal(turn.read(write('large.ts', 'a'.repeat(2 * 1024 * 1024 + 1))), undefined);
  assert.equal(turn.read(write('many.ts', '\n'.repeat(100000))), undefined);
  turn.read(write('long.ts', 'x'.repeat(8193)));
  const [ref] = turn.references('`long.ts:1`', root);
  const { session, request } = bind(root, ref);
  blocked(session, request);
});

test('binds terminal locations to each command cwd and log, filtering out non-code and invalid lines', () => {
  const { root, write, turn } = fixture();
  const left = write('left/main.ts', 'first\nleft');
  const right = write('right/main.ts', 'first\nright');
  write('main.ts', 'first\nroot');
  write('left/notes.md');
  write('../external.ts');
  turn.terminal({ id: 'bad', cwd: 'left', output: 'main.ts:1: error' });
  turn.terminal({
    id: 'a',
    cwd: path.dirname(left),
    output: [
      'main.ts(2,5): error TS1234',
      'main.ts:2:5: error',
      'main.ts:3: error',
      'notes.md:1: error',
      '../../external.ts:1: error'
    ].join('\n')
  });
  turn.terminal({ id: 'b', cwd: path.dirname(right), output: 'main.ts:2:5: error' });
  const refs = turn.references('`main.ts:2`', root);
  assert.deepEqual(
    refs.map((ref) => [ref.logId, ref.path, ref.line, ref.column]),
    [
      ['a', 'left/main.ts', 2, 5],
      ['b', 'right/main.ts', 2, 5]
    ]
  );
  for (const ref of refs) {
    const { session, request } = bind(root, ref);
    assert.equal(accessSource(session, request).lines[1], path.dirname(ref.path));
  }
  fs.writeFileSync(right, 'first\nother');
  const { session, request } = bind(root, refs[1]);
  blocked(session, request, 'other');
});

test('keeps only the reviewed result of a change, dropping renamed, reverted and stale paths', () => {
  const { root, write, turn } = fixture();
  const previousPath = write('old.ts', 'before');
  const filePath = path.join(root, 'new.ts');
  turn.read(previousPath);
  fs.renameSync(previousPath, filePath);
  const diff = { previousPath, filePath, review: { result: captureFileVersion(filePath) } };
  const answer = '`old.ts:1` `new.ts:1`';
  turn.changed(diff);
  const refs = turn.references(answer, root);
  assert.deepEqual(
    refs.map((ref) => ref.path),
    ['new.ts']
  );
  assert.deepEqual(refs[0].version, diff.review.result);
  turn.changed({ ...diff, reverted: true });
  assert.equal(turn.references(answer, root), undefined);
  turn.read(filePath);
  fs.writeFileSync(filePath, 'latest');
  turn.changed(diff);
  assert.equal(turn.references(answer, root), undefined);
  turn.read(filePath);
  turn.changed({ filePath });
  assert.equal(turn.references(answer, root), undefined);
  turn.read(filePath);
  fs.unlinkSync(filePath);
  turn.changed({ filePath, review: { result: captureFileVersion(filePath) } });
  assert.equal(turn.references(answer, root), undefined);
});

test('corrupt historical references and malformed preview results cannot expose content', () => {
  const { root, write, turn } = fixture();
  turn.read(write('index.ts'));
  const [ref] = turn.references('`index.ts`', root);
  const { session, message, request } = bind(root, ref);
  for (const invalid of [{}, [null], [{ ...ref, version: undefined }], [ref, null]]) {
    message.sourceReferences = invalid;
    blocked(session, request);
  }
  const { parseSourcePreview } = require(bundle);
  const data = { ok: true, path: 'index.ts', firstLine: 1, totalLines: 2, lines: ['one', 'two'] };
  assert.deepEqual(parseSourcePreview(data), data);
  for (const malformed of [
    { ...data, lines: [123] },
    { ...data, firstLine: 2 },
    { ...data, lines: ['a'.repeat(9000)] }
  ]) {
    assert.equal(parseSourcePreview(malformed).ok, false);
  }
});

test('only matching Markdown targets can navigate, and subsequent messages do not inherit links', () => {
  const { root, write, turn } = fixture();
  const { parseStreamingMarkdown } = require(bundle);
  turn.read(write('index.ts'));
  const answer = [
    '[**定义**](index.ts#L1) 和 `index.ts:2`',
    '[网站](https://example.org/) [无权](missing.ts:2) ![本地](file:///tmp/image.png)',
    '<button data-source-id="fake">伪造</button>',
    '```ts\nindex.ts:2\n```'
  ].join('\n\n');
  const refs = turn.references(answer, root);
  const html = parseStreamingMarkdown(answer, refs).html;
  assert.equal(html.match(/class="source-link"/g)?.length, 2);
  assert.ok(refs.every((ref) => html.includes('data-source-id="' + ref.id + '"')));
  assert.match(html, /<strong>定义<\/strong>/);
  assert.match(html, /href="https:\/\/example.org\//);
  assert.doesNotMatch(html, /file:\/\/|<button data-source-id="fake"/);
  assert.doesNotMatch(parseStreamingMarkdown(answer).html, /source-link/);
  assert.doesNotMatch(
    parseStreamingMarkdown('[`index.ts:2`](https://example.org/)', refs).html,
    /source-link/
  );
});

test('recognizes compiler diagnostics under the physical workspace name but rejects root redirection', () => {
  const { root, write } = fixture();
  const file = write('source.cjs');
  const alias = path.join(path.dirname(root), 'workspace-link');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(root, alias, linkType);
  const turn = new TurnSources(alias);
  turn.terminal({
    id: 'test',
    cwd: fs.realpathSync.native(root),
    output: 'TAP version 13\n# source.cjs:2:1: diagnostic'
  });
  const [ref] = turn.references('', alias);
  assert.equal(ref.path, 'source.cjs');
  const { session, request } = bind(alias, ref);
  assert.equal(accessSource(session, request).lines[1], 'two');
  const other = path.join(path.dirname(root), 'replacement');
  fs.mkdirSync(other);
  fs.copyFileSync(file, path.join(other, 'source.cjs'));
  fs.unlinkSync(alias);
  fs.symlinkSync(other, alias, linkType);
  blocked(session, request);
  assert.equal(turn.read(fs.realpathSync.native(file)), undefined);
});

test('quoted text is exact across emoji, blank lines and trailing indentation, never rounded', () => {
  const { extractQuoteText } = require(bundle);
  const lines = ['abc🌕title', '', '  tail🌕!'];
  const span = { line: 11, endLine: 13, startColumn: 6, endColumn: 7 };
  assert.equal(extractQuoteText(lines, 11, span), 'title\n\n  tail');
  for (const patch of [
    { line: 10 },
    { endLine: 14 },
    { startColumn: 5 },
    { endColumn: 8 },
    { endColumn: 11 },
    { line: 12, endLine: 12, startColumn: 1, endColumn: 1 }
  ])
    assert.throws(() => extractQuoteText(lines, 11, { ...span, ...patch }));
  assert.equal(
    extractQuoteText(['    '], 1, { line: 1, endLine: 1, startColumn: 2, endColumn: 4 }, 'copy'),
    '  '
  );
});

test('a selection can cover the full eighty-line preview without including the adjacent lines', () => {
  const { root, write, turn } = fixture();
  const { sourceQuoteContext } = require(bundle);
  turn.read(write('part.ts', Array.from({ length: 82 }, (_, i) => 'row ' + (i + 1)).join('\r\n')));
  const [ref] = turn.references('`part.ts:3`', root);
  const { session, request } = bind(root, ref);
  const range = { ...request, line: 2, endLine: 81 };
  const quote = { ...range, path: ref.path, id: randomUUID(), startColumn: 1, endColumn: 7 };
  const page = accessSource(session, parseSourceRequest(range));
  assert.equal(page.lines.length, 80);
  assert.equal(page.firstLine, 2);
  const data = sourceQuoteContext(session, [quote]);
  assert.ok(data.includes(JSON.stringify(page.lines.join('\n'))));
  assert.ok(!data.includes('row 82'));
  assert.equal(parseSourceRequest({ ...range, endLine: 82 }), undefined);
  assert.throws(() =>
    sourceQuoteContext(session, [quote, { ...quote, referenceId: randomUUID(), id: randomUUID() }])
  );
});

test('enforces complete excerpt in the local window and accepts a real multimodal text part', () => {
  const { requireCompleteExcerpt, trimMessagesToTokenBudget } = require(bundle);
  const text = '已引用的代码片段' + '中文'.repeat(3900);
  const input = [
    { role: 'system', content: '提示'.repeat(2350) },
    { role: 'user', content: '解释' + text }
  ];
  const cut = trimMessagesToTokenBudget(input, 4096);
  assert.throws(() => requireCompleteExcerpt(cut, text), /完整代码引用/);
  assert.throws(() => requireCompleteExcerpt([{ role: 'assistant', content: text }], text));
  requireCompleteExcerpt(input, text);
  requireCompleteExcerpt(
    [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: {} },
          { type: 'text', text }
        ]
      }
    ],
    text
  );
});

test('explanation of a selection never requires looking up personal data, explicit actions keep their route', () => {
  const { chatMode } = require(bundle);
  const route = (prompt, mode = 'auto') => chatMode({ prompt, mode, source: 'chat', sourceQuotes: [{}] });
  for (const text of [
    '帮我看看这段代码里的邮箱校验有什么问题',
    '列出这段代码中的日历事件类型',
    '请看看选中的代码里微信登录的逻辑',
    'Explain the selected code'
  ]) {
    assert.equal(route(text), 'chat', text);
  }
  for (const text of [
    '修改这段代码并运行测试',
    '分析这段代码，然后查我的收件箱',
    '修复这段代码中的逻辑并提交'
  ]) {
    assert.equal(route(text), 'auto', text);
  }
  for (const text of ['画一张小狗', '帮我打开图片']) assert.equal(route(text, 'chat'), 'chat');
});
