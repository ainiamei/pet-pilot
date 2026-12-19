const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-change-blocks-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
const bundle = path.join(scratch, 'snapshots.cjs');
buildSync({
  stdin: {
    contents: [
      "export * from './src/main/store/fileChanges';",
      "export * from './src/shared/fileReview';"
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '..'),
    loader: 'ts'
  },
  bundle: true,
  platform: 'node',
  outfile: bundle
});
const {
  applyChangeSelection,
  beginSnapshot,
  finishSnapshot,
  isFileReview,
  parseChangeSelection,
  restoreSnapshot,
  reviewSnapshot
} = require(bundle);

const section = (name) => Array.from({ length: 12 }, (_, i) => name + ' ' + i + '\n').join('');
const note = (first, second) =>
  section('前言') + first + '\n' + section('正文') + second + '\n' + section('附录');
const original = note('初始标题', '初始结论');
const edited = note('修改标题', '修改结论');

function fixture(before = original, content = edited, operation = 'edit') {
  const dir = fs.mkdtempSync(path.join(scratch, 'change-'));
  const file = path.join(dir, '工作 文档.txt');
  const read = () => fs.readFileSync(file, 'utf8');
  const write = (text) => fs.writeFileSync(file, text);
  if (before !== null) write(before);
  const snapshot = beginSnapshot(dir, file);
  write(content);
  const change = finishSnapshot(dir, snapshot, { filePath: file, operation });
  assert.ok(change.review);
  return { dir, file, read, write, change };
}

function review({ dir, change }) {
  const value = reviewSnapshot(dir, change);
  assert.ok(isFileReview(value));
  return value;
}

function select(value, indexes, direction = 'undo') {
  assert.ok(value.blocks?.length, value.notice ?? 'Missing review blocks');
  return parseChangeSelection({
    revision: value.revision,
    blockIds: indexes.map((index) => value.blocks[index].id),
    direction
  });
}

function apply({ dir, change }, selection) {
  applyChangeSelection(dir, change, selection);
}

function blocked(doc, selection) {
  const bytes = fs.readFileSync(doc.file);
  const previous = structuredClone(doc.change);
  assert.throws(() => apply(doc, selection));
  assert.deepEqual(fs.readFileSync(doc.file), bytes);
  assert.deepEqual(doc.change, previous);
}

test('a selection round trip preserves BOM, mixed line endings, UTF-8 and a missing final newline', () => {
  const render = (a, b, c, d) => '\ufeff档案\r\n' + a + '相隔一行\r\n' + b + '保留\n' + c + '尾部\r\n' + d;
  const before = ['旧值\r\n', '移除\r\n两行\r\n', '', '旧尾'];
  const after = ['新值一\r\n新值二\r\n', '', '插入\n', '新尾'];
  const doc = fixture(render(...before), render(...after), 'write');
  const initial = review(doc);
  assert.equal(initial.blocks?.length, 4);
  const groups = initial.blocks.map(({ start, end }) =>
    initial.lines
      .slice(start, end)
      .filter((line) => line.kind !== 'gap')
      .map((line) => line.text)
  );
  assert.deepEqual(groups, [['旧值', '新值一', '新值二'], ['移除', '两行'], ['插入'], ['旧尾', '新尾']]);

  const first = select(initial, [3, 0]);
  apply(doc, first);
  assert.equal(doc.read(), render(before[0], after[1], after[2], before[3]));
  assert.deepEqual(new Set(doc.change.revertedBlocks), new Set(first.blockIds));
  assert.ok(!doc.change.reverted);
  doc.change = JSON.parse(JSON.stringify(doc.change));
  const partial = review(doc);
  assert.deepEqual(partial.lines, initial.lines);
  assert.deepEqual(
    partial.blocks.map((block) => block.state),
    ['reverted', 'active', 'active', 'reverted']
  );
  apply(doc, select(partial, [2, 1]));
  assert.equal(doc.change.reverted, true);
  assert.equal(doc.read(), render(...before));
  doc.change = JSON.parse(JSON.stringify(doc.change));
  apply(doc, select(review(doc), [2], 'redo'));
  assert.equal(doc.read(), render(before[0], before[1], after[2], before[3]));
  apply(doc, select(review(doc), [3, 0, 1], 'redo'));
  assert.equal(doc.read(), render(...after));
  assert.ok(!doc.change.reverted);
  assert.ok(review(doc).blocks.every((block) => block.state === 'active'));
  blocked(doc, first);
});

test('a fresh selection follows shifted lines while preserving unrelated user changes in both directions', () => {
  const doc = fixture();
  const stale = select(review(doc), [1]);
  const external = (text) =>
    '用户新增的标题\n' + text.replace('正文 5\n', '我的笔记\n另一行\n') + '附加说明\n';
  doc.write(external(edited));
  blocked(doc, stale);
  const shifted = review(doc);
  assert.equal(shifted.canRevert, false);
  assert.throws(() => restoreSnapshot(doc.dir, doc.change));
  assert.equal(doc.read(), external(edited));
  apply(doc, select(shifted, [1]));
  assert.equal(doc.read(), external(note('修改标题', '初始结论')));
  const staleRedo = select(review(doc), [1], 'redo');
  doc.write(doc.read() + '又一条说明\n');
  blocked(doc, staleRedo);
  apply(doc, select(review(doc), [1], 'redo'));
  assert.equal(doc.read(), external(edited) + '又一条说明\n');
  assert.equal(review(doc).canRevert, false);
});

for (const direction of ['undo', 'redo']) {
  test(
    'one overlapping edit blocks the whole ' + direction + ' request but not independent selections',
    () => {
      const doc = fixture();
      if (direction === 'redo') apply(doc, select(review(doc), [0, 1]));
      const undoing = direction === 'undo';
      doc.write(note('用户保留的标题', undoing ? '修改结论' : '初始结论'));
      const current = review(doc);
      assert.deepEqual(
        current.blocks?.map((block) => block.state),
        ['conflict', undoing ? 'active' : 'reverted']
      );
      blocked(doc, select(current, [1, 0], direction));
      apply(doc, select(current, [1], direction));
      assert.equal(doc.read(), note('用户保留的标题', undoing ? '初始结论' : '修改结论'));
    }
  );
}

test('a stale confirmation, wrong direction, mixed state or unknown ID cannot partially change a file', () => {
  const doc = fixture();
  const initial = review(doc);
  const first = select(initial, [0]);
  const second = select(initial, [1]);
  blocked(doc, select(initial, [1], 'redo'));
  blocked(doc, { ...first, blockIds: [...first.blockIds, 'block-999'] });
  apply(doc, first);
  assert.equal(doc.read(), note('初始标题', '修改结论'));
  blocked(doc, first);
  blocked(doc, second);
  const partial = review(doc);
  blocked(doc, select(partial, [1, 0]));
  blocked(doc, select(partial, [0, 1], 'redo'));
});

test('selecting the same block number from another review cannot authorize a write', () => {
  const a = fixture();
  const b = fixture();
  const selected = select(review(a), [0]);
  blocked(b, selected);
  assert.equal(a.read(), edited);
});

test('an ambiguous duplicated line is locked while a uniquely located block remains usable', () => {
  const doc = fixture();
  const duplicate = '修改标题\n修改标题';
  doc.write(note(duplicate, '修改结论'));
  const current = review(doc);
  assert.deepEqual(
    current.blocks.map((block) => block.state),
    ['conflict', 'active']
  );
  blocked(doc, select(current, [0, 1]));
  apply(doc, select(current, [1]));
  assert.equal(doc.read(), note(duplicate, '初始结论'));
});

test('a user rewrite and an appended copy cannot redirect the old selection into the copy', () => {
  const doc = fixture();
  const stale = select(review(doc), [0]);
  const external = note('用户写的新标题', '修改结论') + edited;
  doc.write(external);
  blocked(doc, stale);
  // The original changed line now occurs only once, inside a different copy.
  // Matching its text or even a longest common subsequence would edit that copy.
  const current = review(doc);
  assert.equal(current.blocks[0].state, 'conflict');
  blocked(doc, select(current, [0]));
  assert.equal(doc.read(), external);
});

test('restoring deleted lines cannot displace user text inserted into the original gap', () => {
  const doc = fixture('甲\n原文\n乙\n留白\n丙\n', '甲\n乙\n丙\n');
  doc.write('甲\n用户新写\n乙\n丙\n');
  const current = review(doc);
  assert.deepEqual(
    current.blocks.map((block) => block.state),
    ['conflict', 'active']
  );
  blocked(doc, select(current, [1, 0]));
  apply(doc, select(current, [1]));
  assert.equal(doc.read(), '甲\n用户新写\n乙\n留白\n丙\n');
});

test('a user insertion inside a multi-line replacement disallows restoring it as one range', () => {
  const doc = fixture(original, note('新标题\n新副标题', '修改结论'));
  doc.write(note('新标题\n用户补充说明\n新副标题', '修改结论'));
  const current = review(doc);
  assert.deepEqual(
    current.blocks.map((block) => block.state),
    ['conflict', 'active']
  );
  blocked(doc, select(current, [0]));
});

test('malformed selections and overlapping or out-of-range review rows are rejected at the boundary', () => {
  const value = review(fixture());
  const valid = select(value, [0]);
  for (const request of [
    null,
    { ...valid, blockIds: [] },
    { ...valid, blockIds: new Array(1) },
    { ...valid, blockIds: ['block-1', 'block-1'] },
    { ...valid, blockIds: [0] },
    { ...valid, blockIds: ['../other'] },
    { ...valid, direction: 'restore' },
    { ...valid, revision: '' }
  ])
    assert.throws(() => parseChangeSelection(request));
  const [first, second] = value.blocks;
  assert.equal(isFileReview({ ...value, blocks: new Array(1) }), false);
  assert.equal(isFileReview({ ...value, lines: new Array(value.lines.length) }), false);
  for (const invalid of [
    { ...second, start: first.end - 1 },
    { ...second, end: value.lines.length + 1 },
    { ...second, id: first.id },
    { ...second, state: 'other' }
  ])
    assert.equal(isFileReview({ ...value, blocks: [first, invalid] }), false);
});

for (const cause of ['identical replacement', 'hard link', 'backup corruption', 'preview corruption']) {
  test('block writes refuse ' + cause + ' even after a refresh', () => {
    const doc = fixture();
    const request = select(review(doc), [0]);
    if (cause === 'identical replacement') {
      fs.renameSync(doc.file, path.join(doc.dir, 'previous'));
      doc.write(edited);
    }
    if (cause === 'hard link') fs.linkSync(doc.file, path.join(doc.dir, 'other'));
    if (cause === 'backup corruption') fs.writeFileSync(doc.change.review.backup.realPath, 'tampered');
    if (cause === 'preview corruption') fs.writeFileSync(doc.change.review.preview.realPath, '{}');
    blocked(doc, request);
    const current = review(doc);
    assert.ok(!current.blocks?.some((block) => block.state !== 'conflict'));
    if (current.blocks?.length) blocked(doc, select(current, [0]));
  });
}

test('new files, binary data and truncated previews do not offer partial undo', () => {
  for (const doc of [
    fixture(null, edited, 'write'),
    fixture(original, edited + '\0'),
    fixture(original, edited + 'x'.repeat(5000))
  ]) {
    const value = review(doc);
    assert.ok(!value.blocks?.length);
    assert.equal(value.revision, undefined);
  }
});
