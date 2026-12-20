const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-mention-turn-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 4 }));
const bundle = path.join(scratch, 'references.cjs');
buildSync({
  stdin: {
    contents: [
      "export * from './src/main/agent/contextMentions';",
      "export * from './src/shared/contextMention';",
      "export * from './src/main/agent/queuedTurns';",
      "export * from './src/main/agent/promptReceipt';"
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '..'),
    loader: 'ts'
  },
  platform: 'node',
  bundle: true,
  outfile: bundle
});
const {
  formatMention,
  parseContextMentions,
  resolveMentionInput,
  mentionDirectory,
  mentionAt,
  insertMention,
  chatMode,
  updateQueuedTurn,
  dispatchPrompt
} = require(bundle);
function workspace() {
  const root = fs.mkdtempSync(path.join(scratch, '工程-'));
  const session = { workspaceDir: root, id: 'local', messages: [] };
  return {
    root,
    session,
    write: (name, body) => fs.writeFileSync(path.join(root, name), body),
    read: (prompt, pin) => resolveMentionInput(prompt, session, root, pin)
  };
}
test('inline completion and roundtrip keep whitespace, Chinese punctuation and replacement pattern characters', () => {
  const { write, read, root } = workspace();
  write('方案', 'must-not-leak');
  const file = '方案 A ($1)，最终.md';
  write(file, '所选正文');
  const text = '总结 @方案，保留这里';
  const result = insertMention(text, mentionAt(text, text.indexOf('，')), formatMention('file', file));
  assert.equal(result.text, '总结 @file:"方案 A ($1)，最终.md"，保留这里');
  assert.equal(result.caret, result.text.indexOf('，保留'));
  const sent = read(result.text);
  assert.match(sent.contextBlock, /所选正文/);
  assert.doesNotMatch(sent.contextBlock, /must-not-leak/);
  assert.deepEqual(read('批准时只核对原始引用 @file:方案', sent.pin).pin, sent.pin);
  assert.throws(() => read('@file:方案 A.md'), /歧义/);
  assert.throws(() => read('@file:"方案 A.md'), /引号/);
  write('中文.ts', 'scope');
  assert.deepEqual(
    parseContextMentions('检查@file:中文.ts？ @中文.ts @file:./中文.ts @diff @git-diff', root).map(
      (item) => item.target
    ),
    ['中文.ts', 'workspace']
  );
});
test('email, code examples and literal markers are not references', () => {
  const { write, read } = workspace();
  write('note.md', 'not attached');
  for (const line of [
    'mail@example.com',
    '\\@file:note.md',
    '\x60@file:note.md\x60',
    '~~~\n@file:note.md\n~~~',
    '\x60\x60\x60txt\n@file:note.md\n\x60\x60\x60'
  ]) {
    assert.equal(read(line), undefined, line);
    assert.equal(mentionAt(line, line.length), undefined, line);
  }
});
test('sensitive or non-text references, symlinks, hard links and sibling workspaces are rejected before dispatch', () => {
  const { root, session, read, write } = workspace();
  const outside = workspace();
  outside.write('other.md', 'private');
  write('ok.txt', 'valid');
  write('.env', 'private');
  write('secret.key', 'private');
  write('binary.txt', Buffer.from([0, 255]));
  write('huge.txt', Buffer.alloc(2 * 1024 * 1024 + 1, 'x'));
  fs.linkSync(path.join(outside.root, 'other.md'), path.join(root, 'linked.md'));
  fs.symlinkSync(outside.root, path.join(root, 'nested'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const target of [
    '.env',
    'secret.key',
    'binary.txt',
    'huge.txt',
    'linked.md',
    'nested/other.md',
    '../other.txt',
    'not-here.md',
    '/absolute.txt',
    'C:\\outside.txt'
  ]) {
    assert.throws(() => read('@file:ok.txt ' + formatMention('file', target)), /引用|文件/, target);
  }
  assert.throws(() => read(Array.from({ length: 9 }, (_, i) => '@file:' + i + '.txt').join(' ')), /8 项/);
  session.currentCwd = outside.root;
  assert.throws(() => mentionDirectory(session, root), /目录/);
  session.currentCwd = path.join(root, 'nested');
  assert.throws(() => read('@file:other.md'), /目录/);
});
test('old approval and paused queue edits cannot silently rebind a source, plain edits still work', () => {
  const { root, session, read, write } = workspace();
  write('邮件.md', 'first');
  const prompt = '总结 @file:邮件.md';
  const job = {
    sessionId: session.id,
    workspaceDir: root,
    prompt,
    source: 'chat',
    id: 'job',
    queueVersion: 'v',
    mode: 'auto',
    requestedMode: 'auto',
    status: 'queued',
    paused: true,
    mentionPin: read(prompt).pin
  };
  const edit = (prompt) =>
    updateQueuedTurn(
      [job],
      { sessionId: session.id, id: 'job', version: 'v', action: 'edit', prompt, release: false },
      session
    )[0];
  assert.equal(chatMode(job, session), 'chat');
  assert.equal(edit('请重写 @file:邮件.md 并保存').mode, 'auto');
  assert.equal(edit('请解释 @file:邮件.md').mode, 'chat');
  assert.deepEqual(edit('请解释 @file:邮件.md').mentionPin, job.mentionPin);
  write('邮件.md', 'second');
  assert.throws(() => read('已批准 ' + prompt, job.mentionPin), /变化/);
  assert.throws(() => edit('请总结 @file:邮件.md'), /变化/);
  assert.equal(edit('改为纯文字').mentionPin, undefined);
  assert.throws(() => edit('@file:no-such-file.txt'), /引用/);
});
test('receipt identity includes the selected directory and ignores a renderer-supplied fingerprint', () => {
  const { randomUUID } = require('node:crypto');
  const input = {
    prompt: '解释 @file:x.ts',
    sessionId: 's',
    requestId: randomUUID(),
    mode: 'chat',
    mentionCwd: 'A'
  };
  let identity;
  const deps = {
    tasks: {
      promptReceipt: ({ digest }) => {
        if (identity && identity !== digest) throw new Error('changed scope');
      }
    },
    currentProfile: () => undefined,
    enqueue: (request) => {
      identity = request.promptIdentity.digest;
      return { id: 'q', sessionId: 's' };
    }
  };
  assert.equal(dispatchPrompt(input, deps).ok, true);
  assert.equal(dispatchPrompt({ ...input, mentionCwd: 'B' }, deps).ok, false);
  assert.equal(dispatchPrompt({ ...input, mentionPin: { digest: 'arbitrary' } }, deps).ok, false);
});
test('git references are scoped to the selected subdirectory and invalidated by a later edit', () => {
  const { root, session, write, read } = workspace();
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init');
  fs.mkdirSync(path.join(root, 'sub'));
  write('other.md', 'before');
  write('sub/file.md', 'before');
  git('add', '.');
  git(
    '-c',
    'user.name=QA',
    '-c',
    'user.email=qa@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-m',
    'start'
  );
  write('other.md', 'outer marker');
  write('sub/file.md', 'inner marker');
  session.currentCwd = path.join(root, 'sub');
  const diff = read('@diff');
  assert.match(diff.contextBlock, /inner marker/);
  assert.doesNotMatch(diff.contextBlock, /outer marker/);
  write('sub/file.md', 'new marker');
  assert.throws(() => read('@diff', diff.pin), /变化/);
});
