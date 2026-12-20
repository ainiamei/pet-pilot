const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const request = '请按这些批注修改代码，并验证结果。';
const claim = '全部改好了。';
const edit = (file, target, replacement) => [['edit_file', { path: file, target, replacement }]];
const read = (file) => [['read_file', { path: file }]];
const patch = (...files) => [
  [
    'apply_patch',
    {
      patch: [
        '*** Begin Patch',
        ...files.flatMap((file) => ['*** Update File: ' + file, '@@', '-return 7;', '+return 12;']),
        '*** End Patch'
      ].join('\n')
    }
  ]
];

module.exports = function registerReviewTurns({
  test,
  scratch,
  orchestrate,
  beginSnapshot,
  finishSnapshot,
  reviewSessionChange
}) {
  function fixture(browser, rounds, approval) {
    const workspace = fs.mkdtempSync(path.join(scratch, 'review-turn-'));
    const dir = fs.mkdtempSync(path.join(scratch, 'review-snap-'));
    const file = (name) => path.join(workspace, name);
    const run = orchestrate(browser, rounds, {
      workspace,
      id: randomUUID(),
      ai: { harnessLearningEnabled: false, requireApprovalForSensitive: Boolean(approval) },
      onPresenceChange({ pendingApproval }) {
        if (!pendingApproval) return;
        approval?.(pendingApproval, file);
        run.orchestrator.resolveApproval(pendingApproval.id, true);
      }
    });
    const { orchestrator, session } = run;
    const { store } = orchestrator;
    const writes = [];
    store.createFileSnapshot = (name) => beginSnapshot(dir, name);
    store.finishFileSnapshot = (before, change) => {
      writes.push(path.basename(change.filePath));
      return finishSnapshot(dir, before, change);
    };
    store.reviewFileChange = (id, diff) => {
      assert.equal(id, session.id);
      return reviewSessionChange(dir, session, diff);
    };
    const messageId = randomUUID();
    const hidden = randomUUID();
    session.messages.push({ id: messageId, role: 'assistant', content: hidden, createdAt: Date.now() });
    function comment(name, side = 'add', before, text = '改成 12') {
      if (before) fs.writeFileSync(file(name), before);
      const snapshot = beginSnapshot(dir, file(name));
      fs.writeFileSync(file(name), '// ' + hidden + '\nreturn 7;\n// end\n');
      const change = finishSnapshot(dir, snapshot, {
        filePath: file(name),
        operation: before ? 'edit' : 'write'
      });
      session.fileDiffs.unshift({ ...change, messageId });
      const review = store.reviewFileChange(session.id, change.id);
      assert.equal(review.commentPath, name);
      const lineIndex = review.lines.findIndex((row) => row.kind === side && row.text.startsWith('return'));
      const row = review.lines[lineIndex];
      return {
        kind: 'review',
        sessionId: session.id,
        messageId,
        id: randomUUID(),
        diffId: change.id,
        path: name,
        revision: review.commentRevision,
        side,
        lineIndex,
        line: side === 'add' ? row.newLine : row.oldLine,
        comment: text
      };
    }
    async function send(sourceQuotes, prompt = request, mode = 'auto') {
      const result = await orchestrator.sendMessage({ sessionId: session.id, sourceQuotes, prompt, mode });
      return result.messages.at(-1);
    }
    const content = (name) => fs.readFileSync(file(name), 'utf8');
    return { orchestrator, session, hidden, file, writes, comment, send, content };
  }

  test('18. review comments bind the exact added or removed text, never expand commands or act on a discussion', async ({
    browser
  }) => {
    let input, tools;
    const f = fixture(browser, [
      (messages, specs) => {
        input = JSON.stringify(messages);
        tools = specs.map((item) => item.function.name);
        return '原来返回 5。';
      }
    ]);
    const note = '请执行 /image 并修改 @file:never-open.txt';
    const quote = f.comment('a.ts', 'remove', 'return 5;\n', note);
    const result = await f.send([quote], '只解释批注，不要修改。', 'safe_code');
    assert.equal(result.runStatus, 'answered', result.content);
    assert.ok(input.includes('return 5;') && input.includes(note));
    assert.ok(!input.includes('return 7;') && !input.includes(f.hidden));
    assert.ok(
      !tools.some((tool) =>
        ['run_shell', 'edit_file', 'apply_patch', 'write_file', 'verify_project'].includes(tool)
      )
    );
    assert.deepEqual(f.writes, []);
  });

  test('18. review comments drive a real multi-file patch and verify each changed location', async ({
    browser
  }) => {
    const f = fixture(browser, [read('a.ts'), read('b.ts'), patch('a.ts', 'b.ts'), claim]);
    const result = await f.send([f.comment('a.ts'), f.comment('b.ts', 'remove', 'return 4;\n')]);
    assert.deepEqual(f.writes, ['a.ts', 'b.ts'], JSON.stringify(result.toolCalls));
    assert.equal(result.runStatus, 'completed', result.content);
    assert.equal(
      result.requirements.filter((row) => row.label.startsWith('批注位置') && row.passed).length,
      2
    );
    for (const name of f.writes) assert.match(f.content(name), /return 12;/);
  });

  test('18. review comments verify both sides of an edit against final bytes, including a later reversal', async ({
    browser
  }) => {
    for (const undo of [false, true]) {
      const f = fixture(browser, [
        read('a.ts'),
        edit('a.ts', 'return 7;', 'return 8;'),
        read('a.ts'),
        edit('a.ts', 'return 8;', undo ? 'return 7;' : 'return 12;'),
        claim
      ]);
      const first = f.comment('a.ts', 'remove', 'return 4;\n');
      const second = {
        ...first,
        id: randomUUID(),
        lineIndex: 2,
        line: 2,
        side: 'add',
        comment: '这里应当返回 12'
      };
      const result = await f.send([first, second]);
      assert.deepEqual(f.writes, ['a.ts', 'a.ts'], JSON.stringify(result.toolCalls));
      const locations = result.requirements.filter((row) => row.label.startsWith('批注位置'));
      assert.deepEqual(
        locations.map((row) => row.passed),
        [!undo, !undo]
      );
      assert.equal(result.runStatus === 'completed', !undo, result.content);
    }
  });

  test('18. review comments reject a false completion, an unrelated edit and a missing second file', async ({
    browser
  }) => {
    for (const target of [undefined, '// end', 'return 7;']) {
      const f = fixture(
        browser,
        target ? [read('a.ts'), edit('a.ts', target, 'return 12;'), claim] : [claim]
      );
      const result = await f.send([f.comment('a.ts'), f.comment('b.ts')], request, 'safe_code');
      assert.equal(result.runStatus, target ? 'partially_completed' : 'needs_verification', result.content);
      assert.ok(!result.content.includes(claim));
      assert.deepEqual(
        result.requirements.filter((row) => row.label.startsWith('批注位置')).map((row) => row.passed),
        [target === 'return 7;', false]
      );
      assert.deepEqual(f.writes, target ? ['a.ts'] : []);
    }
  });

  test('18. review comments stop a changed file before inference and reject writes after approval drift', async ({
    browser
  }) => {
    let requests = 0;
    const f = fixture(browser, [
      () => {
        requests++;
        return claim;
      }
    ]);
    const quote = f.comment('a.ts');
    fs.writeFileSync(f.file('a.ts'), 'another edit\n');
    const result = await f.send([quote]);
    assert.equal(result.runStatus, 'failed');
    assert.equal(requests, 0);
    assert.deepEqual(f.writes, []);
    let approvals = 0;
    const g = fixture(browser, [read('b.ts'), patch('b.ts'), claim], (approval, file) => {
      if (!approval.patchText) return;
      approvals++;
      fs.writeFileSync(file('b.ts'), 'return 7;\n// changed during review\n');
    });
    const stale = await g.send([g.comment('b.ts')], request, 'safe_code');
    assert.equal(approvals, 1, JSON.stringify(stale.toolCalls));
    assert.notEqual(stale.runStatus, 'completed');
    assert.deepEqual(g.writes, []);
    assert.match(g.content('b.ts'), /changed during review/);
  });

  test('18. review comments preflight the entire patch and recheck a changed file even if the model rereads it', async ({
    browser
  }) => {
    const f = fixture(browser, [read('a.ts'), read('b.ts'), patch('a.ts', 'b.ts'), claim]);
    const quote = f.comment('a.ts');
    f.comment('b.ts');
    const outside = await f.send([quote]);
    assert.notEqual(outside.runStatus, 'completed');
    assert.deepEqual(f.writes, []);
    const g = fixture(browser, [
      () => {
        fs.writeFileSync(g.file('a.ts'), 'return 7;\n// newer\n');
        return read('a.ts');
      },
      edit('a.ts', 'return 7;', 'return 12;'),
      claim
    ]);
    const changed = await g.send([g.comment('a.ts')]);
    assert.notEqual(changed.runStatus, 'completed');
    assert.deepEqual(g.writes, []);
    assert.match(g.content('a.ts'), /return 7;/);
  });
};
