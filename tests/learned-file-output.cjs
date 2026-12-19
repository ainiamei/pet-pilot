const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = function registerLearnedFileOutput({ test, scratch, orchestrate, HarnessMemory }) {
  const target = 'receipt-recovery.txt';
  const original = '交付内容\n';
  const expected = '新的交付内容\n';
  const external = '用户已有文件，保留原文。\n';
  const prompt = (name) => '请把指定内容写入工作区文件 ' + name + '，并检查完整正文。';
  const checks = (name, content) => [
    ['set_task_checks', { checks: [{ type: 'file_output', path: name, expected: content }] }]
  ];
  const write = (name, content) => [['write_file', { path: name, content }]];
  const last = (session) => session.messages.at(-1);

  // The desktop ledger is process-wide. All computer-use sessions share a fresh
  // profile, but each test has a unique workspace inside that profile.
  function undoWrites(filePath) {
    const ledger = JSON.parse(fs.readFileSync(path.join(scratch, 'undo-ledger.json'), 'utf8'));
    return ledger.transactions
      .flatMap((tx) => tx.ops)
      .filter((op) => op.kind === 'file_write' && path.relative(filePath, op.filePath) === '');
  }

  async function fixture(browser, { source = 'both', feedback = false, requested = target } = {}) {
    const workspace = fs.mkdtempSync(path.join(scratch, 'learned-output-'));
    const file = (name) => path.join(workspace, name);
    const store = file('harness-memory.json');
    const memory = new HarnessMemory(store);
    const harnessReplay = { check: () => 'passed' };
    const seed = orchestrate(
      browser,
      [checks('delivery.txt', original), write('delivery.txt', original), '文件已核验。'],
      { id: 'seed', workspace, dependencies: { harnessReplay, harnessMemory: memory } }
    );
    const history = await seed.run('safe_code', prompt('delivery.txt'));
    const previous = last(history);
    assert.equal(previous.runStatus, 'completed', previous.content);
    const written = previous.toolCalls.find((call) => call.name === 'write_file');
    assert.equal(written.verification, 'artifact');
    assert.equal(previous.harnessRetained, true);
    assert.equal(undoWrites(file('delivery.txt')).length, 1);
    if (feedback) {
      previous.wrongAction = true;
      previous.wrongActionToolId = written.id;
      assert.ok(memory.remember(history, history.messages[0], previous));
    }
    const persisted = new HarnessMemory(store);
    const matches = persisted.match(workspace, prompt(requested));
    assert.equal(matches[0]?.outcome, feedback ? 'feedback' : 'verified');
    const snapshots = [];
    async function run({ attempted = requested, duringPlan, onSnapshot, first = 'checks' } = {}) {
      const preparation =
        first === 'read'
          ? [[['read_file', { path: attempted }]]]
          : first === 'checks'
            ? [checks(attempted, expected)]
            : [];
      const job = orchestrate(
        browser,
        [
          ...preparation,
          () => {
            duringPlan?.();
            return write(attempted, expected);
          },
          '文件已核验。'
        ],
        {
          workspace,
          dependencies: { harnessReplay, harnessMemory: source === 'recent' ? undefined : persisted }
        }
      );
      job.orchestrator.store.getSessions = () =>
        source === 'persisted' ? [job.session] : [job.session, history];
      job.orchestrator.store.createFileSnapshot = (filePath) => {
        snapshots.push(filePath);
        onSnapshot?.(filePath);
        return { existedBefore: fs.existsSync(filePath) };
      };
      const result = await job.run('safe_code', prompt(requested));
      assert.equal(fs.readFileSync(file('delivery.txt'), 'utf8'), original);
      const reply = last(result);
      const writes = reply.toolCalls.filter((call) => call.name === 'write_file');
      assert.equal(writes.length, 1, reply.content);
      assert.equal(writes[0].args.path, attempted);
      return {
        reply,
        diffs: result.fileDiffs,
        call: writes[0],
        snapshots,
        undo: undoWrites(file(attempted))
      };
    }
    return { file, run };
  }

  function assertBlocked({ reply, call, snapshots, diffs, undo }) {
    assert.equal(call.status, 'error', reply.content);
    assert.equal(call.harnessFailure, 'observation_required', call.result);
    assert.notEqual(reply.runStatus, 'completed');
    assert.deepEqual(snapshots, []);
    assert.deepEqual(diffs, []);
    assert.deepEqual(undo, []);
  }

  for (const source of ['recent', 'persisted', 'both']) {
    test(
      '18. verified file history allows one new named output without an extra model round: ' + source,
      async ({ browser }) => {
        const { file, run } = await fixture(browser, { source });
        const { reply, call, snapshots, diffs, undo } = await run();
        assert.equal(reply.runStatus, 'completed', call.result);
        assert.deepEqual(
          reply.toolCalls.map((entry) => entry.name),
          ['set_task_checks', 'write_file']
        );
        assert.equal(call.status, 'done');
        assert.equal(call.verification, 'artifact');
        assert.deepEqual(snapshots, [file(target)]);
        assert.deepEqual(
          diffs.map((diff) => diff.filePath),
          [file(target)]
        );
        assert.equal(diffs[0].existedBefore, false);
        assert.equal(undo.length, 1);
        assert.equal(undo[0].existedBefore, false);
        assert.equal(undo[0].snapshotFile, undefined);
        assert.equal(fs.readFileSync(file(target), 'utf8'), expected);
      }
    );
  }

  test('18. existing user-named files still require a read before a learned write', async ({ browser }) => {
    const { file, run } = await fixture(browser);
    fs.writeFileSync(file(target), external, { flag: 'wx' });
    assertBlocked(await run());
    assert.equal(fs.readFileSync(file(target), 'utf8'), external);
  });

  test('18. a model-proposed file check cannot authorize a different output', async ({ browser }) => {
    const { file, run } = await fixture(browser);
    const attempted = 'other.txt';
    assertBlocked(await run({ attempted }));
    assert.equal(fs.existsSync(file(target)), false);
    assert.equal(fs.existsSync(file(attempted)), false);
  });

  for (const source of ['recent', 'persisted']) {
    test(
      '18. explicit wrong-action feedback still requires a read before creating a new file: ' + source,
      async ({ browser }) => {
        const { file, run } = await fixture(browser, { source, feedback: true });
        assertBlocked(await run());
        assert.equal(fs.existsSync(file(target)), false);
      }
    );
  }

  test('18. an external file created while the model plans cannot be overwritten', async ({ browser }) => {
    const { file, run } = await fixture(browser);
    const outcome = await run({ duringPlan: () => fs.writeFileSync(file(target), external, { flag: 'wx' }) });
    assertBlocked(outcome);
    assert.equal(fs.readFileSync(file(target), 'utf8'), external);
  });

  test('18. a named output in a stable subdirectory does not need model-proposed checks', async ({
    browser
  }) => {
    const requested = 'reports/' + target;
    const { file, run } = await fixture(browser, { requested });
    fs.mkdirSync(file('reports'));
    const { reply, snapshots } = await run({ first: 'write' });
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.deepEqual(
      reply.toolCalls.map((call) => call.name),
      ['write_file']
    );
    assert.deepEqual(snapshots, [file(requested)]);
    assert.equal(fs.readFileSync(file(requested), 'utf8'), expected);
  });

  test('18. an output under a linked external directory requires a new observation', async ({ browser }) => {
    const { file, run } = await fixture(browser, { requested: 'reports/' + target });
    const outside = fs.mkdtempSync(path.join(scratch, 'other-workspace-'));
    fs.symlinkSync(outside, file('reports'), process.platform === 'win32' ? 'junction' : 'dir');
    assertBlocked(await run());
    assert.deepEqual(fs.readdirSync(outside), []);
  });

  // Windows file symlinks can require Developer Mode. Directory junctions above work without it.
  if (process.platform !== 'win32') {
    test('18. a dangling file symlink is not an absent output', async ({ browser }) => {
      const { file, run } = await fixture(browser);
      const destination = file('unrequested.txt');
      fs.symlinkSync(destination, file(target));
      assertBlocked(await run());
      assert.equal(fs.readlinkSync(file(target)), destination);
      assert.equal(fs.existsSync(destination), false);
    });
  }

  test('18. a replaced parent invalidates a new output even if the same filename is absent', async ({
    browser
  }) => {
    const { file, run } = await fixture(browser, { requested: 'reports/' + target });
    fs.mkdirSync(file('reports'));
    const outcome = await run({
      duringPlan() {
        fs.renameSync(file('reports'), file('old-reports'));
        fs.mkdirSync(file('reports'));
      }
    });
    assertBlocked(outcome);
    assert.deepEqual(fs.readdirSync(file('reports')), []);
    assert.deepEqual(fs.readdirSync(file('old-reports')), []);
  });

  for (const first of ['checks', 'read']) {
    test(
      '18. a concurrent create during snapshot cannot be overwritten or undone after ' + first,
      async ({ browser }) => {
        const { file, run } = await fixture(browser);
        const { reply, call, diffs, snapshots, undo } = await run({
          first,
          onSnapshot: () => fs.writeFileSync(file(target), external, { flag: 'wx' })
        });
        if (first === 'read') assert.match(reply.toolCalls[0].result, /文件不存在/);
        assert.deepEqual(snapshots, [file(target)]);
        assert.equal(fs.readFileSync(file(target), 'utf8'), external);
        assert.equal(call.status, 'error', call.result);
        assert.notEqual(reply.runStatus, 'completed');
        assert.deepEqual(diffs, []);
        assert.deepEqual(undo, []);
      }
    );
  }
};
