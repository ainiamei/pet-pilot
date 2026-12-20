const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = function registerSteeredOutputs({ test, scratch, orchestrate }) {
  const prompt = '创建 keep.txt，内容为“保留”；创建 note.txt，内容为“旧版”。';
  const correction = '把 note.txt 的内容改为“新版”。';
  const write = (name, content) => ['write_file', { path: name, content }];
  const read = (name) => ['read_file', { path: name }];
  const last = (session) => session.messages.at(-1);
  const ai = { harnessLearningEnabled: false, requireApprovalForSensitive: false };
  const checks = [
    { type: 'file_output', path: 'keep.txt', expected: '保留' },
    { type: 'file_output', path: 'note.txt', expected: '旧版' }
  ];
  const original = [
    [['set_task_checks', { checks }]],
    [write('keep.txt', '保留'), write('note.txt', '旧版')]
  ];
  const inspect = [read('note.txt'), read('keep.txt')];

  async function exercise(browser, { stop, manual = false, replace = false }) {
    const workspace = fs.mkdtempSync(path.join(scratch, 'steered-output-'));
    const note = path.join(workspace, 'note.txt');
    const keep = path.join(workspace, 'keep.txt');
    const writes = [];
    // Observe actual disk writes, including same-byte overwrites. User edits
    // bypass the observer. The suite runs one isolated fixture at a time.
    const writeFile = fs.writeFileSync;
    fs.writeFileSync = (file, ...args) => {
      const result = writeFile(file, ...args);
      if (file === note || file === keep) writes.push([path.basename(file), fs.readFileSync(file, 'utf8')]);
      return result;
    };
    try {
      let accepted;
      let requested = false;
      let stopped = false;
      let replaced = false;
      const after = [
        inspect,
        ...(stop ? [[write('keep.txt', '保留')]] : []),
        () => {
          if (replace) {
            const replacement = path.join(workspace, 'replacement.txt');
            writeFile(replacement, '旧版');
            fs.renameSync(replacement, note);
            replaced = true;
          }
          return [write('note.txt', '新版')];
        },
        '已更新。',
        '已完成。',
        '完成。'
      ];
      const rounds = stop ? [...original, inspect] : [...original, ...after];
      const run = orchestrate(browser, rounds, {
        workspace,
        ai,
        dependencies: {
          onSessionUpdate(session) {
            const reply = last(session);
            const done = (name) =>
              reply?.toolCalls?.filter((call) => call.name === name && call.status === 'done').length;
            if (!requested && done('write_file') === 2) {
              requested = true;
              accepted = run.orchestrator.steerActiveRun(session.id, correction, reply.id);
            }
            if (!accepted || !stop || stopped || (stop === 'applied' && !done('read_file'))) return;
            stopped = true;
            run.orchestrator.stopActiveRun();
          }
        }
      });
      let result = await run.run('safe_code', prompt);
      assert.equal(accepted?.ok, true, JSON.stringify(last(result).toolCalls));
      const originals = [
        ['keep.txt', '保留'],
        ['note.txt', '旧版']
      ];
      assert.deepEqual(writes.slice(0, 2), originals);
      assert.equal(last(result).toolCalls[0].status, 'done');
      assert.deepEqual(
        last(result).steeringNotes.map((entry) => entry.text),
        [correction]
      );
      if (stop) {
        assert.equal(last(result).runStatus, 'stopped');
        assert.equal(Boolean(last(result).steeringNotes[0].appliedAt), stop === 'applied');
        assert.equal(writes.length, 2);
        if (manual) writeFile(note, '用户自行修改');
        const restored = JSON.parse(JSON.stringify(result));
        const next = orchestrate(browser, after, { session: restored, ai });
        result = await next.orchestrator.resumeTask(restored.id, restored.checkpoint.assistantMessageId);
      }
      const reply = last(result);
      const diagnostics = JSON.stringify({
        status: reply.runStatus,
        errors: reply.toolCalls?.filter((call) => call.status === 'error').map((call) => call.result),
        writes,
        failed: reply.requirements?.filter((row) => !row.passed).map((row) => row.label)
      });
      assert.equal(replaced, replace, diagnostics);
      assert.equal(fs.readFileSync(keep, 'utf8'), '保留');
      assert.equal(
        fs.readFileSync(note, 'utf8'),
        manual ? '用户自行修改' : replace ? '旧版' : '新版',
        diagnostics
      );
      if (manual || replace) {
        assert.deepEqual(writes, originals, diagnostics);
        assert.ok(['partially_completed', 'needs_verification'].includes(reply.runStatus), diagnostics);
        assert.ok(
          reply.requirements?.some((row) => !row.passed && row.label.includes('note.txt')),
          diagnostics
        );
        assert.ok(result.checkpoint, diagnostics);
      } else {
        assert.deepEqual(writes, [...originals, ['note.txt', '新版']], diagnostics);
        assert.equal(reply.runStatus, 'completed', diagnostics);
        assert.equal(reply.requirements.length, 4);
        assert.ok(reply.requirements.every((row) => row.passed));
        assert.ok(
          reply.requirements.some((row) => row.label.includes('note.txt') && row.label.includes('新版'))
        );
        assert.equal(result.checkpoint, undefined);
      }
    } finally {
      fs.writeFileSync = writeFile;
    }
  }
  test('18. steered output replaces a previously registered exact body after writing it', ({ browser }) =>
    exercise(browser, {}));
  test('18. steered output survives a stop and restart without rewriting its verified sibling', ({
    browser
  }) => exercise(browser, { stop: 'pending' }));
  test('18. steered output resumes after the correction has already been applied', ({ browser }) =>
    exercise(browser, { stop: 'applied' }));
  test('18. steered output cannot replace a user edit made before restart', ({ browser }) =>
    exercise(browser, { stop: 'pending', manual: true }));
  test('18. steered output cannot overwrite a different file with identical bytes', ({ browser }) =>
    exercise(browser, { replace: true }));

  test('18. steered output cannot overwrite an edit during backup, even on another attempt', async ({
    browser
  }) => {
    const workspace = fs.mkdtempSync(path.join(scratch, 'steered-race-'));
    const note = path.join(workspace, 'note.txt');
    const run = orchestrate(
      browser,
      [
        ...original,
        () => {
          const result = run.orchestrator.steerActiveRun(run.session.id, correction, last(run.session).id);
          assert.ok(result.ok);
          return '旧版已写入。';
        },
        [write('note.txt', '新版')],
        [read('note.txt')],
        [write('note.txt', '新版')],
        '已更新。',
        '完成。'
      ],
      { workspace, ai }
    );
    let snapshots = 0;
    run.orchestrator.store.createFileSnapshot = (file) => {
      const existedBefore = fs.existsSync(file);
      if (file === note && ++snapshots === 2) fs.writeFileSync(note, '人工修订');
      return { existedBefore };
    };
    const session = await run.run('safe_code', prompt);
    const reply = last(session);
    assert.equal(fs.readFileSync(note, 'utf8'), '人工修订', reply.content);
    assert.equal(snapshots, 2);
    assert.equal(session.fileDiffs.length, 2);
    assert.deepEqual(
      reply.toolCalls.filter((call) => call.name === 'write_file').map((call) => call.status),
      ['done', 'done', 'error', 'error']
    );
    assert.equal(reply.runStatus, 'partially_completed');
    assert.ok(session.checkpoint);
  });

  test('18. steered output honors a change before the first write and keeps unrelated checks', async ({
    browser
  }) => {
    const workspace = fs.mkdtempSync(path.join(scratch, 'steered-pending-'));
    const extra = { type: 'file_output', path: 'unrelated.txt', expected: '另一个条件' };
    const run = orchestrate(
      browser,
      [
        [['set_task_checks', { checks: [...checks, extra] }]],
        () => {
          const result = run.orchestrator.steerActiveRun(run.session.id, correction, last(run.session).id);
          assert.ok(result.ok);
          return [write('note.txt', '旧版')];
        },
        [write('note.txt', '新版'), write('keep.txt', '保留')],
        '已更新。'
      ],
      { workspace, ai }
    );
    const session = await run.run('safe_code', prompt);
    const reply = last(session);
    assert.equal(reply.runStatus, 'partially_completed', reply.content);
    assert.ok(reply.requirements.every((row) => row.passed));
    assert.equal(session.fileDiffs.length, 2);
    assert.equal(fs.readFileSync(path.join(workspace, 'note.txt'), 'utf8'), '新版');
    const saved = session.checkpoint.checks;
    assert.equal(saved.length, 3);
    assert.equal(saved[0].content.bytes, Buffer.byteLength('保留'));
    assert.equal(saved[2].content.bytes, Buffer.byteLength('另一个条件'));
    assert.equal(saved[2].path, path.join(workspace, extra.path));
  });
};
