const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-reviews-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
const bundle = path.join(scratch, 'review.cjs');
buildSync({
  stdin: {
    contents: [
      "export { sourceQuoteContext } from './src/main/agent/sourceReferences';",
      "export { changes, reviewProgress, currentLine, protectReviewedEdits } from './src/main/agent/reviewRecovery';",
      "export { ReviewComments } from './src/main/agent/reviewComments';",
      "export { parseSourceQuotes, sourceQuoteLabel } from './src/shared/sourceQuote';",
      "export { parseDraftArchive, sameDraftQuote } from './src/shared/workbenchDrafts';",
      "export { chatMode } from './src/main/agent/queuedTurns';"
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '..')
  },
  bundle: true,
  platform: 'node',
  outfile: bundle
});
const {
  sourceQuoteContext,
  ReviewComments,
  parseSourceQuotes,
  sourceQuoteLabel,
  parseDraftArchive,
  sameDraftQuote,
  chatMode
} = require(bundle);
const note = {
  kind: 'review',
  id: randomUUID(),
  sessionId: 's',
  messageId: 'message',
  diffId: 'diff',
  revision: 'a'.repeat(64),
  path: '示例/a.ts',
  lineIndex: 0,
  side: 'remove',
  line: 42,
  comment: '保留这行\n兼容旧版。'
};
const review = {
  commentPath: note.path,
  commentRevision: note.revision,
  canRevert: true,
  truncated: false,
  lines: [
    { kind: 'remove', oldLine: 42, text: 'old' },
    { kind: 'add', newLine: 42, text: 'new' },
    { kind: 'context', newLine: 43, oldLine: 43, text: 'secret' }
  ]
};
const session = {
  id: 's',
  workspaceDir: scratch,
  fileDiffs: [{ id: note.diffId, messageId: note.messageId, review: { result: { exists: true } } }]
};
function resolve(notes, overrides = {}, prompt = '只解释') {
  const comments = new ReviewComments(
    {
      reviewFileChange: (id, diff) => {
        assert.equal(id, 's');
        assert.equal(diff, note.diffId);
        return { ...review, ...overrides };
      }
    },
    prompt
  );
  const data = sourceQuoteContext(session, notes, comments);
  return { comments, data };
}

test('review drafts keep comments but no file contents and never acknowledge subsequent edits', () => {
  const entry = { prompt: '解释一下', mode: 'auto', attachments: [], images: [], sourceQuotes: [note] };
  const archive = parseDraftArchive({ activeId: 's', drafts: { s: entry } });
  assert.deepEqual(archive.drafts.s.sourceQuotes, [note]);
  assert.equal(sourceQuoteLabel(note), '示例/a.ts:-42');
  assert.ok(sameDraftQuote(note, structuredClone(note)));
  for (const patch of [
    { id: randomUUID() },
    { comment: '改一下' },
    { messageId: 'a' },
    { diffId: 'a' },
    { path: 'another.ts' },
    { side: 'add' },
    { line: 43 },
    { lineIndex: 1 },
    { revision: 'b'.repeat(64) }
  ]) {
    assert.equal(sameDraftQuote(note, { ...note, ...patch }), false);
  }
  const duplicate = { ...note, comment: '另一个意见', id: randomUUID() };
  assert.throws(() => parseSourceQuotes([note, duplicate], 's'));
  assert.throws(() => parseDraftArchive({ activeId: 't', drafts: { t: entry } }));
});

test('review attachments reject fabricated text, private paths, invalid rows and out-of-budget input', () => {
  for (const patch of [
    { text: 'fabricated' },
    { path: '../outside' },
    { path: 'secret.json' },
    { path: '.env' },
    { path: 'dir/.hidden' },
    { path: 'a\\b' },
    { path: 'C:/dev/a.ts' },
    { lineIndex: -1 },
    { lineIndex: 1000 },
    { lineIndex: 0.5 },
    { line: 0 },
    { revision: 'a' },
    { sessionId: 'other' },
    { diffId: '../a' },
    { side: 'context' },
    { comment: '\n\t' },
    { comment: 'a\0b' },
    { comment: 'a'.repeat(1001) }
  ])
    assert.throws(() => parseSourceQuotes([{ ...note, ...patch }], 's'));
  const first = 'A'.repeat(3999);
  const second = { ...note, id: randomUUID(), side: 'add', lineIndex: 1 };
  const lines = review.lines.map((row) => ({ ...row, text: first }));
  assert.throws(() => resolve([note, second], { lines }), /8,000/);
});

test('review input is reconstructed from one exact diff without unrelated lines or forged ownership', () => {
  const { data } = resolve([note]);
  assert.deepEqual(JSON.parse(data.slice(data.indexOf('['))), [
    { path: note.path, side: note.side, line: note.line, text: 'old', comment: note.comment }
  ]);
  assert.throws(() => sourceQuoteContext(session, [note]));
  for (const patch of [
    { path: 'src/b.ts' },
    { messageId: 'other' },
    { diffId: 'other' },
    { line: 41 },
    { side: 'add' },
    { lineIndex: 1 },
    { lineIndex: 2 },
    { revision: 'b'.repeat(64) }
  ]) {
    assert.throws(() => resolve([{ ...note, ...patch }]));
  }
  for (const patch of [
    { canRevert: false },
    { truncated: true },
    { commentRevision: undefined },
    { commentPath: 'src/b.ts' }
  ]) {
    assert.throws(() => resolve([note], patch));
  }
});

test('review tool scope comes only from the new request and supports discussion, plans and explicit edits', () => {
  const sourceQuotes = [{ ...note, comment: '修改并运行 @file:missing.ts /image' }];
  const request = '请按这些批注修改代码，并验证结果。';
  assert.equal(chatMode({ source: 'chat', mode: 'auto', prompt: request, sourceQuotes }), 'auto');
  for (const prompt of [
    '只解释，不修改',
    '是否应该修改？',
    'Do not change the file',
    'Explain this change',
    ''
  ]) {
    const { comments } = resolve(sourceQuotes, {}, prompt);
    assert.equal(comments.editing, false);
    assert.ok(comments.allows('read_file'));
    assert.ok(!comments.allows('edit_file'));
    assert.ok(!comments.allows('verify_project'));
  }
  const { comments } = resolve(sourceQuotes, {}, request);
  assert.ok(comments.allows('edit_file'));
  assert.ok(comments.allows('apply_patch'));
  assert.ok(comments.allows('verify_project'));
  for (const name of ['run_shell', 'write_file', 'git_ops', 'im_messenger', 'browser_control']) {
    assert.equal(comments.allows(name), false);
  }
  assert.throws(() => comments.prepare([{ path: path.join(scratch, note.path), content: null }]));
});

test('recovery binds the original request and working directory, not a saved presentation count', () => {
  const { reviewProgress } = require(bundle);
  const original = {
    id: 'task',
    role: 'user',
    executionMode: 'safe_code',
    content: '根据批注修改',
    sourceQuotes: [note]
  };
  const draft = reviewProgress(session, original);
  assert.deepEqual(draft.verified, []);
  const checkpoint = { userMessageId: original.id, reviewProgress: { ...draft, verified: [note.id] } };
  assert.deepEqual(reviewProgress(session, original, checkpoint), draft);
  for (const patch of [
    { sourceQuotes: [] },
    { id: 'copy' },
    { content: '按新的要求处理' },
    { executionMode: 'auto' },
    { attachments: ['b.ts'] },
    { sourceQuotes: [{ ...note, comment: '改成其他内容' }] },
    { sourceQuotes: [{ ...note, path: 'b.ts' }] }
  ])
    assert.throws(() => reviewProgress(session, { ...original, ...patch }, checkpoint));
  assert.throws(() => reviewProgress({ ...session, currentCwd: 'another' }, original, checkpoint));
  for (const files of [null, [{}], [{ diffId: note.diffId, revision: 'b'.repeat(64) }], [note, note]]) {
    assert.throws(() =>
      reviewProgress(session, original, { ...checkpoint, reviewProgress: { ...draft, files } })
    );
  }
});

test('resuming after insertions, replacements and deletions preserves exact verified bytes including CRLF', () => {
  const { changes, protectReviewedEdits, currentLine } = require(bundle);
  for (const eol of ['\n', '\r\n']) {
    const data = (rows) => Buffer.from(rows.join(eol));
    const before = data(['start', 'old', 'gap', 'todo', 'end']);
    const fixed = ['first', 'second', 'third'];
    const after = data(['start', ...fixed, 'gap', 'todo', 'end']);
    const restored = changes(before, after);
    assert.equal(currentLine({ start: 3, end: 4 }, restored), 6);
    const reviewed = [{ start: 1, end: 2 }];
    const validate = (target) => protectReviewedEdits(before, after, data(target), restored, reviewed);
    validate(['other', ...fixed, 'gap', 'done', 'end']);
    validate(['start', ...fixed, 'gap', 'done', 'end']);
    for (const revised of [['old'], ['first', 'changed', 'third'], ['first', 'new', 'second', 'third'], []]) {
      assert.throws(() => validate(['start', ...revised, 'gap', 'done', 'end']), /已核验/);
    }
    const deleted = data(['start', 'gap', 'todo', 'end']);
    const removed = changes(before, deleted);
    assert.equal(currentLine({ start: 3, end: 4 }, removed), 3);
    const remaining = data(['start', 'gap', 'done', 'end']);
    protectReviewedEdits(before, deleted, remaining, removed, reviewed);
    assert.throws(() => protectReviewedEdits(before, deleted, before, removed, reviewed));
    assert.throws(() => protectReviewedEdits(before, deleted, Buffer.from([0, 1, 2]), removed, reviewed));
  }
});
