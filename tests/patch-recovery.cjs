const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = function registerPatchRecovery({ test, scratch, orchestrate }) {
  const first = 'first.txt';
  const second = 'second.txt';
  const third = 'third.txt';
  const tool = (name, args) => [[name, args]];
  const update = (name) => ['*** Update File: ' + name, '@@', '-before', '+after'];
  const patch = (...ops) =>
    tool('apply_patch', { patch: ['*** Begin Patch', ...ops.flat(), '*** End Patch'].join('\n') });
  const finish = '已处理。';
  const last = (session) => session.messages.at(-1);

  function fixture(browser, review) {
    const workspace = fs.mkdtempSync(path.join(scratch, 'patch-recovery-'));
    const file = (name) => path.join(workspace, name);
    const read = (name) => fs.readFileSync(file(name), 'utf8');
    const version = (name) => fs.statSync(file(name), { bigint: true }).mtimeNs;
    for (const name of [first, second, third]) fs.writeFileSync(file(name), 'before\n');

    const writes = [];
    let saved;
    function job(rounds, interruptAfter) {
      const run = orchestrate(browser, rounds, {
        workspace,
        session: saved,
        ai: { requireApprovalForSensitive: Boolean(review), harnessLearningEnabled: false },
        onPresenceChange({ pendingApproval }) {
          if (!pendingApproval) return;
          const decision = pendingApproval.patchText ? review(pendingApproval.patchText) : true;
          run.orchestrator.resolveApproval(
            pendingApproval.id,
            Boolean(decision),
            typeof decision === 'object' ? { hunkDecisions: decision } : undefined
          );
        },
        upsertSession(session, durable) {
          const checkpoint = session.checkpoint;
          const action = checkpoint?.recentActions.at(-1);
          const interrupt =
            interruptAfter === 'creating'
              ? action?.patch?.targets.some((target) => target.creating)
              : writes.length === interruptAfter;
          if (
            !durable ||
            !interrupt ||
            action?.tool !== 'apply_patch' ||
            action.status !== 'pending' ||
            (!checkpoint.fileOutputs?.length && !checkpoint.removedFiles?.length)
          )
            return;
          // Restore only the journal that reached disk before the tool's final receipt.
          // The thrown error stops the real patch loop before it touches the next file.
          saved = JSON.parse(JSON.stringify(session));
          interruptAfter = undefined;
          throw new Error('Simulated shutdown during patch');
        }
      });
      run.orchestrator.store.finishFileSnapshot = (_snapshot, change) => {
        writes.push(path.basename(change.filePath));
        return { ...change, id: 'mutation-' + writes.length };
      };
      return run;
    }
    async function start(
      after = 1,
      prompt = '修改 first.txt 和 second.txt。',
      edit = patch(update(first), update(second))
    ) {
      await job([edit, finish], after).run('safe_code', prompt);
      assert.ok(saved, 'a durable checkpoint must precede the tool receipt');
      if (after !== 'creating') assert.equal(writes.length, after);
      return saved;
    }
    async function resume(rounds = [finish], after) {
      const snapshot = saved;
      const run = job(rounds, after);
      const restored = await run.orchestrator.resumeTask(snapshot.id, snapshot.checkpoint.assistantMessageId);
      if (after !== undefined) assert.notEqual(saved, snapshot, 'repeated interruption must save progress');
      return last(restored);
    }
    return { start, resume, file, read, version, writes, job };
  }

  test('18. lost patch receipt allows the next requested write after both edits are verified', async ({
    browser
  }) => {
    const run = fixture(browser);
    const saved = await run.start(2, '修改 first.txt 和 second.txt，然后更新 third.txt。');
    assert.equal(saved.checkpoint.fileOutputs.length, 2);
    assert.equal(run.read(first), 'after\n');
    assert.equal(run.read(second), 'after\n');
    const reply = await run.resume([
      tool('read_file', { path: third }),
      tool('write_file', { path: third, content: 'delivered\n' }),
      finish
    ]);
    assert.equal(run.read(third), 'delivered\n', JSON.stringify(reply.toolCalls));
    assert.deepEqual(run.writes, [first, second, third]);
    assert.equal(reply.runStatus, 'completed', reply.content);
  });

  test('18. restarting halfway through a patch applies only the outstanding approved edit', async ({
    browser
  }) => {
    const run = fixture(browser);
    const saved = await run.start();
    assert.equal(saved.checkpoint.fileOutputs.length, 2);
    assert.equal(run.read(first), 'after\n');
    assert.equal(run.read(second), 'before\n');
    const version = run.version(first);
    const reply = await run.resume();
    assert.equal(run.read(second), 'after\n', reply.content);
    assert.equal(run.version(first), version);
    assert.deepEqual(run.writes, [first, second]);
    assert.equal(reply.runStatus, 'completed', reply.content);
  });

  test('18. an uncertain create followed by a user deletion never resurrects the file', async ({
    browser
  }) => {
    const run = fixture(browser);
    await run.start(
      'creating',
      '创建两个文件。',
      patch(['*** Add File: a.txt', '+a'], ['*** Add File: b.txt', '+b'])
    );
    fs.writeFileSync(run.file('a.txt'), 'a\n');
    fs.unlinkSync(run.file('a.txt'));
    const reply = await run.resume();
    assert.notEqual(reply.runStatus, 'completed');
    assert.match(reply.content, /a\.txt/);
    assert.equal(fs.existsSync(run.file('a.txt')), false);
    assert.equal(fs.existsSync(run.file('b.txt')), false);
    assert.deepEqual(run.writes, []);
  });

  test('18. disconnect after a normal patch receipt also protects against cross-tool replay', async ({
    browser
  }) => {
    const run = fixture(browser);
    const agent = run.job([
      patch(update(first), update(second)),
      () => {
        throw new Error('interrupted model');
      },
      tool('read_file', { path: first }),
      tool('edit_file', { path: first, target: 'after', replacement: 'unrequested' }),
      finish
    ]);
    const session = await agent.run('safe_code', '修改 first.txt 和 second.txt。');
    const reply = last(
      await agent.orchestrator.resumeTask(session.id, session.checkpoint.assistantMessageId)
    );
    assert.equal(reply.toolCalls.find((call) => call.name === 'edit_file').status, 'error');
    assert.deepEqual(run.writes, [first, second]);
    assert.equal(run.read(first), 'after\n');
    assert.equal(reply.runStatus, 'completed', reply.content);
  });

  for (const content of ['after\n', 'wrong\n']) {
    test(
      '18. a resumed patch cannot be overwritten by write_file with ' + content.trim(),
      async ({ browser }) => {
        const run = fixture(browser);
        await run.start();
        const reply = await run.resume([
          tool('read_file', { path: first }),
          tool('write_file', { path: first, content }),
          finish
        ]);
        assert.deepEqual(run.writes, [first, second]);
        assert.equal(run.read(first), 'after\n');
        assert.equal(reply.toolCalls.find((call) => call.name === 'write_file').status, 'error');
        assert.equal(reply.runStatus, 'completed', reply.content);
      }
    );
  }

  test('18. only the missing patch edit and the required test run after the restart', async ({ browser }) => {
    const run = fixture(browser);
    fs.writeFileSync(
      run.file('package.json'),
      JSON.stringify({ name: 'recovery-test', scripts: { test: 'node check.cjs' } })
    );
    fs.writeFileSync(
      run.file('check.cjs'),
      [
        "const fs = require('node:fs');",
        "fs.appendFileSync('attempts.txt', 'test\\n');",
        "for (const file of ['first.txt','second.txt']) require('node:assert/strict').equal(fs.readFileSync(file,'utf8'), 'after\\n');"
      ].join('\n')
    );
    await run.start(1, '修改 first.txt 和 second.txt，然后运行 npm test。');
    const reply = await run.resume([tool('verify_project', { action: 'verify', checks: ['test'] }), finish]);
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.equal(run.read('attempts.txt'), 'test\n');
    assert.deepEqual(run.writes, [first, second]);
  });

  test('18. a second interruption retains prior progress without reapplying a completed edit', async ({
    browser
  }) => {
    const run = fixture(browser);
    await run.start(
      1,
      '修改 first.txt、second.txt 和 third.txt。',
      patch(update(first), update(second), update(third))
    );
    await run.resume([finish], 2);
    assert.deepEqual(run.writes, [first, second]);
    assert.equal(run.read(third), 'before\n');
    const reply = await run.resume();
    assert.deepEqual(run.writes, [first, second, third]);
    assert.deepEqual([first, second, third].map(run.read), Array(3).fill('after\n'));
    assert.equal(reply.runStatus, 'completed', reply.content);
  });

  test('18. mixed patch recovery preserves the completed deletion and finishes the rename and addition', async ({
    browser
  }) => {
    const run = fixture(browser);
    const patchText = patch(
      '*** Delete File: first.txt',
      ['*** Update File: second.txt', '*** Move to: moved.txt', '@@', '-before', '+moved'],
      ['*** Add File: fresh.txt', '+created']
    );
    await run.start(1, '删除首个文件、重命名第二个文件并创建新文件。', patchText);
    assert.equal(fs.existsSync(run.file(first)), false);
    const reply = await run.resume();
    assert.deepEqual(run.writes, [first, 'moved.txt', 'fresh.txt']);
    for (const name of [first, second]) assert.equal(fs.existsSync(run.file(name)), false);
    assert.equal(run.read('moved.txt'), 'moved\n');
    assert.equal(run.read('fresh.txt'), 'created\n');
    assert.equal(reply.runStatus, 'completed', reply.content);
  });

  test('18. a deletion-only patch can prove completion without repeating the deletion', async ({
    browser
  }) => {
    const run = fixture(browser);
    await run.start(1, '删除 first.txt，然后更新 third.txt。', patch('*** Delete File: first.txt'));
    const reply = await run.resume([
      tool('read_file', { path: third }),
      tool('write_file', { path: third, content: 'recorded\n' }),
      finish
    ]);
    assert.equal(fs.existsSync(run.file(first)), false);
    assert.equal(run.read(third), 'recorded\n');
    assert.deepEqual(run.writes, [first, third]);
    assert.equal(reply.runStatus, 'completed', reply.content);
  });

  test('18. resume requests approval only for the outstanding accepted hunk', async ({ browser }) => {
    const approvals = [];
    const run = fixture(browser, (text) => {
      approvals.push(text);
      return approvals.length === 1
        ? {
            'hunk-1': { action: 'accept' },
            'hunk-2': { action: 'accept' },
            'hunk-3': { action: 'reject' }
          }
        : true;
    });
    fs.writeFileSync(run.file(second), 'before\nkeep\n');
    await run.start(
      1,
      '修改 first.txt 和 second.txt。',
      patch(update(first), [...update(second), '@@', '-keep', '+rejected'])
    );
    const reply = await run.resume();
    assert.equal(approvals.length, 2);
    assert.match(approvals[1], /second\.txt/);
    assert.doesNotMatch(approvals[1], /first\.txt|rejected/);
    assert.equal(run.read(second), 'after\nkeep\n');
    assert.deepEqual(run.writes, [first, second]);
    assert.equal(reply.runStatus, 'completed', reply.content);
  });

  for (const reason of ['declined', 'a previous file changed']) {
    test('18. a resumed patch stops during approval when ' + reason, async ({ browser }) => {
      let reviews = 0;
      const run = fixture(browser, () => {
        if (++reviews === 1) return true;
        if (reason === 'declined') return false;
        fs.writeFileSync(run.file(first), 'updated by user\n');
        return true;
      });
      await run.start();
      const reply = await run.resume();
      assert.equal(reviews, 2);
      assert.notEqual(reply.runStatus, 'completed');
      assert.equal(run.read(first), reason === 'declined' ? 'after\n' : 'updated by user\n');
      assert.equal(run.read(second), 'before\n');
      assert.deepEqual(run.writes, [first]);
    });
  }

  test('18. a link matching the exact bytes of a completed edit is not a valid recovery target', async ({
    browser
  }) => {
    const run = fixture(browser);
    await run.start();
    fs.renameSync(run.file(first), run.file('outside.txt'));
    if (process.platform === 'win32') fs.linkSync(run.file('outside.txt'), run.file(first));
    else fs.symlinkSync(run.file('outside.txt'), run.file(first));
    const reply = await run.resume();
    assert.notEqual(reply.runStatus, 'completed');
    assert.deepEqual(run.writes, [first]);
    assert.equal(run.read(first), 'after\n');
    assert.equal(run.read(second), 'before\n');
  });

  for (const name of [first, second]) {
    test('18. user edits to ' + name + ' during interruption block all patch writes', async ({ browser }) => {
      const run = fixture(browser);
      await run.start();
      fs.writeFileSync(run.file(name), 'user change\n');
      const before = [run.read(first), run.read(second)];
      const reply = await run.resume();
      assert.notEqual(reply.runStatus, 'completed');
      assert.deepEqual(run.writes, [first]);
      assert.deepEqual([run.read(first), run.read(second)], before);
    });
  }

  for (const reason of ['pending command', 'unconfirmed browser effects', 'different workspace']) {
    test('18. interrupted patch cannot resume with ' + reason, async ({ browser }) => {
      const run = fixture(browser);
      const saved = await run.start();
      if (reason === 'pending command') {
        saved.checkpoint.recentActions.unshift({ tool: 'run_shell', status: 'pending' });
      } else if (reason === 'unconfirmed browser effects') {
        saved.checkpoint.browserEffectsNeedReview = true;
      } else {
        const dir = fs.mkdtempSync(path.join(scratch, 'other-workspace-'));
        saved.currentCwd = saved.workspaceDir = dir;
        fs.writeFileSync(path.join(dir, second), 'before\n');
      }
      const reply = await run.resume();
      assert.notEqual(reply.runStatus, 'completed');
      assert.deepEqual(run.writes, [first]);
      assert.equal(run.read(second), 'before\n');
      assert.equal(fs.readFileSync(path.join(saved.workspaceDir, second), 'utf8'), 'before\n');
    });
  }
};
