const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { setImmediate: nextTick, setTimeout: delay } = require('node:timers/promises');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-turn-queue-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const bundle = path.join(scratch, 'tasks.cjs');
buildSync({
  entryPoints: [path.resolve(__dirname, '../src/main/agent/durableTasks.ts')],
  outfile: bundle,
  bundle: true,
  platform: 'node',
  logLevel: 'silent'
});
const { DurableTasks } = require(bundle);

// Real queue storage and scheduling. Only the worker is gated, so every interleaving is deterministic.
function fixture(t, onDispatch, onStop) {
  const dir = fs.mkdtempSync(path.join(scratch, 'case-'));
  const file = path.join(dir, 'queue', 'tasks.json');
  const sessions = new Map();
  const changes = [];
  const active = new Map();
  const calls = [];
  const session = (id) => {
    if (!sessions.has(id)) sessions.set(id, { id, workspaceDir: dir, messages: [] });
    return sessions.get(id);
  };
  const deps = {
    session,
    available: () => true,
    changed: (jobs) => changes.push(structuredClone(jobs)),
    stop: onStop ?? ((job) => assert.fail('Queue edits must not interrupt an active worker: ' + job.id)),
    execute: (job) =>
      new Promise((resolve, reject) => {
        calls.push(structuredClone(job));
        onDispatch?.(job, file);
        active.set(job.id, { resolve, reject });
      })
  };
  let queue;
  const restart = () => {
    queue?.close();
    active.clear();
    queue = new DurableTasks(file, deps);
  };
  restart();
  t.after(() => queue.close());
  const add = (prompt, mode = 'auto', extra = {}) => {
    const { id, sessionId } = queue.enqueue({
      sessionId: 'one',
      source: 'chat',
      workspaceDir: dir,
      prompt,
      label: prompt,
      mode,
      ...extra
    });
    return { id, sessionId };
  };
  const status = (job) => queue.list().find(({ id }) => id === job.id);
  const turns = (sessionId = 'one') => {
    const result = queue.getQueuedTurns(sessionId);
    assert.equal(result.ok, true, result.error);
    return result.turns;
  };
  const view = (job) => {
    const row = turns(job.sessionId).find(({ id }) => job.id === id);
    assert.ok(row, 'Expected queued message ' + job.id);
    return row;
  };
  const request = (row, action, args) =>
    queue.changeQueuedTurn({ sessionId: row.sessionId, id: row.id, version: row.version, action, ...args });
  const change = (job, action, args) => {
    const result = request(view(job), action, args);
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.turns, turns(job.sessionId));
    return result.turns;
  };
  const pump = async () => {
    queue.drain();
    await nextTick();
  };
  const record = (job, runStatus, options = {}) => {
    const state = session(job.sessionId);
    const id = job.id + '-' + state.messages.length;
    const userMessageId = 'request-' + job.id;
    if (!state.messages.some((message) => message.id === userMessageId)) {
      state.messages.push({ id: userMessageId, role: 'user', executionId: job.id });
    }
    state.messages.push({
      id,
      role: 'assistant',
      executionId: job.id,
      runStatus,
      retryable: options.retryable
    });
    if (options.checkpoint)
      state.checkpoint = {
        userMessageId,
        assistantMessageId: id,
        actionAttempted: true,
        reason: '待核实回执'
      };
    if (options.resolved) delete state.checkpoint;
    return id;
  };
  const finish = async (job, outcome = 'completed', options = {}) => {
    const control = active.get(job.id);
    assert.ok(control, 'Worker was not running ' + job.id);
    active.delete(job.id);
    let replyId;
    if (outcome === 'throw') control.reject(new Error('worker disconnected'));
    else {
      replyId = record(job, outcome, options);
      control.resolve(session(job.sessionId));
    }
    await nextTick();
    return replyId;
  };
  return {
    get queue() {
      return queue;
    },
    add,
    status,
    turns,
    view,
    request,
    change,
    session,
    pump,
    record,
    finish,
    restart,
    calls,
    changes,
    file,
    disk: () => JSON.parse(fs.readFileSync(file, 'utf8'))
  };
}

function rejected(result) {
  assert.equal(result.ok, false);
  assert.ok(result.error?.trim());
}

// Make every real write fail regardless of whether the test runner has elevated permissions.
function blockStorage(file) {
  const dir = path.dirname(file);
  fs.renameSync(dir, dir + '.backup');
  fs.writeFileSync(dir, 'blocked');
  return () => {
    fs.unlinkSync(dir);
    fs.renameSync(dir + '.backup', dir);
  };
}

async function waitForDispatch(run, count) {
  const until = Date.now() + 5000;
  while (run.calls.length < count && Date.now() < until) await delay(20);
  assert.equal(run.calls.length, count, 'the live scheduler must resume after storage is restored');
}

test('pause before a scheduled drain, edit on disk, restart and release exactly once', async (t) => {
  const run = fixture(t);
  const attachment = path.join(scratch, 'private', 'input.csv');
  run.queue.start();
  const job = run.add('original', 'safe_code', { attachments: [attachment], browserProfile: 'personal' });
  const first = run.view(job);
  assert.ok(first.editable);
  assert.equal(first.mode, 'safe_code');
  assert.deepEqual(first.attachmentNames, ['input.csv']);
  assert.ok(!JSON.stringify(first).includes(scratch));
  assert.equal(first.version, run.status(job).queueVersion);
  rejected(run.request(first, 'edit', { prompt: 'cannot race dispatch', release: true }));
  run.change(job, 'pause');
  await nextTick();
  assert.equal(run.calls.length, 0);
  assert.equal(run.status(job).queueHeld, true);
  run.change(job, 'edit', { prompt: 'edited once', release: false });
  assert.equal(run.disk()[0].prompt, 'edited once');
  run.restart();
  assert.equal(run.view(job).hold, 'manual');
  assert.equal(run.view(job).prompt, 'edited once');
  await run.pump();
  assert.equal(run.calls.length, 0);
  run.change(job, 'edit', { prompt: 'final request', release: true });
  const queued = run.view(job);
  await run.pump();
  rejected(run.request(queued, 'cancel'));
  assert.deepEqual(run.turns(), []);
  assert.equal(run.calls[0].prompt, 'final request');
  assert.deepEqual(run.calls[0].attachments, [attachment]);
  assert.equal(run.calls[0].browserProfile, 'personal');
  await run.finish(job);
  run.restart();
  await run.pump();
  assert.deepEqual(
    run.calls.map(({ id }) => id),
    [job.id]
  );
  assert.equal(run.status(job).status, 'completed');
});

test('versions prevent stale edits, pause-release ABA and stale cancellation', (t) => {
  const run = fixture(t);
  const job = run.add('keep me');
  const original = run.view(job);
  assert.ok(original.version);
  run.change(job, 'pause');
  const paused = run.view(job);
  assert.notEqual(paused.version, original.version);
  rejected(run.request(original, 'edit', { prompt: 'stale', release: true }));
  rejected(run.request(paused, 'edit', { prompt: '   ', release: false }));
  run.change(job, 'release');
  assert.notEqual(run.view(job).version, original.version);
  rejected(run.request(original, 'cancel'));
  rejected(run.request(paused, 'edit', { prompt: 'stale', release: true }));
  assert.equal(run.view(job).prompt, 'keep me');
  run.change(job, 'cancel');
  run.restart();
  assert.deepEqual(run.turns(), []);
  assert.equal(run.status(job).status, 'cancelled');
});

test('a stop request cannot cross queue states, sessions, or attempts with the same task ID', async (t) => {
  const stopped = [];
  const run = fixture(t, undefined, (job) => {
    stopped.push(job.queueVersion);
    return true;
  });
  const job = run.add('export and verify');
  const { id, sessionId } = job;
  const target = () => ({ sessionId, queueVersion: run.status(job).queueVersion });
  const queued = target();
  await run.pump();
  const first = target();
  assert.ok(first.queueVersion);
  assert.notDeepEqual(first, queued);
  const originalReply = run.record(job, 'running');
  for (const input of [
    queued,
    null,
    {},
    { sessionId },
    { ...first, sessionId: 'other' },
    { ...first, assistantMessageId: originalReply },
    { sessionId, assistantMessageId: 'expired' }
  ]) {
    assert.equal(run.queue.cancel(id, input), false);
  }
  assert.deepEqual(stopped, []);
  assert.equal(run.queue.cancel(id, first), true);
  const checkpoint = await run.finish(job, 'stopped', { checkpoint: true });
  assert.ok(run.queue.resume(sessionId, checkpoint));
  assert.equal(run.queue.cancel(id, first), false);
  assert.equal(run.status(job).status, 'queued');
  await run.pump();
  const second = target();
  assert.notDeepEqual(first, second);
  assert.equal(run.calls[1].resume, checkpoint);
  const secondReply = run.record(job, 'running');
  assert.equal(run.queue.cancel(id, first), false);
  assert.equal(run.queue.cancel(id, { sessionId, assistantMessageId: originalReply }), false);
  assert.deepEqual(stopped, [first.queueVersion]);
  assert.equal(run.queue.cancel(id, { sessionId, assistantMessageId: secondReply }), true);
  assert.deepEqual(stopped, [first.queueVersion, second.queueVersion]);
  await run.finish(job, 'stopped', { checkpoint: true });
  assert.equal(run.queue.cancel(id, second), false);
});

test('changing a routed prompt re-evaluates automatic mode while explicit chat stays read-only', (t) => {
  const run = fixture(t);
  const automatic = run.add('什么是 DNS？', 'chat', { requestedMode: 'auto' });
  const explicit = run.add('解释一下 DNS', 'chat', { requestedMode: 'chat' });
  for (const job of [automatic, explicit]) {
    run.change(job, 'pause');
    run.change(job, 'edit', { prompt: '生成 report.md', release: false });
  }
  run.restart();
  assert.equal(run.status(automatic).lane, 'foreground');
  assert.equal(run.status(explicit).lane, 'chat');
  run.change(automatic, 'edit', { prompt: '你好', release: true });
  assert.equal(run.status(automatic).lane, 'chat');
});

test('older queue files gain usable versions, and malformed commands cannot mutate them', (t) => {
  const run = fixture(t);
  const job = run.add('existing');
  const legacy = run.disk();
  delete legacy[0].queueVersion;
  fs.writeFileSync(run.file, JSON.stringify(legacy));
  run.restart();
  run.change(job, 'pause');
  const turn = run.view(job);
  const disk = run.disk();
  for (const input of [
    null,
    {},
    { ...turn, action: 'unknown' },
    { ...turn, action: 'move' },
    { ...turn, action: 'edit', prompt: 'override', release: 'true' },
    { ...turn, action: 'edit', prompt: 12, release: true }
  ]) {
    rejected(run.queue.changeQueuedTurn(input));
  }
  assert.deepEqual(run.disk(), disk);
  assert.deepEqual(run.view(job), turn);
});

test('only adjacent local messages can move, both versions expire and dispatch order survives restart', async (t) => {
  const run = fixture(t);
  const first = run.add('A', 'safe_code');
  const other = run.add('other', 'chat', { sessionId: 'two' });
  const second = run.add('B', 'chat');
  const third = run.add('C', 'computer_use');
  const before = run.view(first);
  const neighbor = run.view(second);
  rejected(run.request(before, 'move', { otherId: third.id }));
  rejected(run.request(before, 'move', { otherId: other.id }));
  rejected(run.request({ ...before, sessionId: other.sessionId }, 'cancel'));
  run.change(first, 'move', { otherId: second.id });
  rejected(run.request(before, 'cancel'));
  rejected(run.request(neighbor, 'move', { otherId: first.id }));
  run.restart();
  assert.deepEqual(
    run.turns().map((item) => item.prompt),
    ['B', 'A', 'C']
  );
  assert.deepEqual(
    run.turns('two').map((item) => item.id),
    [other.id]
  );
  run.change(other, 'cancel');
  for (const job of [second, first, third]) {
    await run.pump();
    assert.equal(run.calls.at(-1).id, job.id);
    await run.finish(job);
  }
  assert.deepEqual(
    run.calls.map((job) => job.id),
    [second.id, first.id, third.id]
  );
});

test('a failed storage write does not publish changes or leave edited jobs in memory', (t) => {
  const run = fixture(t);
  const first = run.add('before');
  const next = run.add('after');
  run.change(first, 'pause');
  const initial = run.turns();
  const events = run.changes.length;
  const bytes = fs.readFileSync(run.file);
  const restore = blockStorage(run.file);
  try {
    for (const [action, args] of [
      ['edit', { prompt: 'bad', release: true }],
      ['move', { otherId: next.id }],
      ['cancel'],
      ['release']
    ]) {
      rejected(run.request(initial[0], action, args));
      assert.deepEqual(run.turns(), initial);
      assert.equal(run.changes.length, events);
    }
  } finally {
    restore();
  }
  assert.deepEqual(fs.readFileSync(run.file), bytes);
  run.change(first, 'edit', { prompt: 'recovered', release: true });
  run.restart();
  assert.equal(run.view(first).prompt, 'recovered');
});

test('an existing queued job runs once when storage returns after dispatch could not be saved', async (t) => {
  const run = fixture(t);
  const job = run.add('submit only once');
  const original = run.disk();
  const restore = blockStorage(run.file);
  try {
    run.queue.start();
    await nextTick();
    assert.equal(run.calls.length, 0);
    assert.equal(run.status(job).status, 'queued');
  } finally {
    restore();
  }
  assert.deepEqual(run.disk(), original);
  await waitForDispatch(run, 1);
  assert.equal(run.disk()[0].status, 'running');
  await run.finish(job);
  run.restart();
  await run.pump();
  assert.equal(run.status(job).status, 'completed');
  assert.deepEqual(
    run.calls.map(({ id }) => id),
    [job.id]
  );
});

test('a lost completion write is retried before dependent work starts, without rerunning the worker', async (t) => {
  const snapshots = [];
  const run = fixture(t, (_job, file) =>
    snapshots.push(JSON.parse(fs.readFileSync(file, 'utf8')).map((row) => row.status))
  );
  const first = run.add('export once');
  const dependent = run.add('publish after successful export');
  run.queue.start();
  await waitForDispatch(run, 1);
  const restore = blockStorage(run.file);
  try {
    await run.finish(first);
    await nextTick();
    assert.equal(run.calls.length, 1);
    assert.equal(run.status(dependent).status, 'queued');
  } finally {
    restore();
  }
  assert.deepEqual(
    run.disk().map((row) => row.status),
    ['running', 'queued']
  );
  await waitForDispatch(run, 2);
  assert.deepEqual(snapshots, [
    ['running', 'queued'],
    ['completed', 'running']
  ]);
  assert.equal(run.calls[1].id, dependent.id);
  await run.finish(dependent);
  run.restart();
  await run.pump();
  assert.deepEqual(
    run.calls.map(({ id }) => id),
    [first.id, dependent.id]
  );
  assert.ok(run.disk().every((row) => row.status === 'completed'));
});

for (const source of ['schedule', 'remote', 'event']) {
  test('queue controls cannot inspect or alter a ' + source + ' task', (t) => {
    const run = fixture(t);
    const job = run.add('private payload', 'safe_code', { source });
    const result = run.queue.getQueuedTurns('one');
    if (result.ok) assert.deepEqual(result.turns, []);
    assert.doesNotMatch(JSON.stringify(result), /private payload/);
    const original = run.disk();
    rejected(run.request({ ...job, version: run.status(job).queueVersion ?? 'unknown' }, 'cancel'));
    assert.deepEqual(run.disk(), original);
    assert.equal(run.status(job).status, 'queued');
  });
}

const imChoice = {
  app: 'wechat',
  alias: '同事',
  resolvedName: '小王',
  pendingAction: 'send_text',
  text: '你好'
};

for (const [kind, mode, extra] of [
  ['bound recipient', 'computer_use', { imChoice }],
  ['approved research', 'deep_research', { research: { approvedQueries: ['confirmed query'] } }]
]) {
  test(kind + ' can be withdrawn but cannot be rewritten or moved', (t) => {
    const run = fixture(t);
    const first = run.add('bound', mode, extra);
    const second = run.add('new');
    const item = run.view(first);
    assert.equal(item.editable, false);
    rejected(run.request(item, 'edit', { prompt: 'different target', release: true }));
    rejected(run.request(item, 'move', { otherId: second.id }));
    rejected(run.request(run.view(second), 'move', { otherId: first.id }));
    run.change(first, 'cancel');
    assert.equal(run.status(first).status, 'cancelled');
  });
}

for (const checkpoint of [true, false]) {
  test('a current contact choice still dispatches once, checkpoint=' + checkpoint, async (t) => {
    const run = fixture(t);
    const first = run.add('choose a recipient');
    await run.pump();
    const id = await run.finish(first, checkpoint ? 'needs_verification' : 'answered', { checkpoint });
    const choose = run.add('confirmed recipient', 'computer_use', {
      key: 'contact-choice:one:' + id,
      imChoice
    });
    run.restart();
    await run.pump();
    assert.equal(run.calls.at(-1).id, choose.id);
    assert.deepEqual(run.calls.at(-1).imChoice, imChoice);
    await run.finish(choose, 'completed', { resolved: true });
    run.restart();
    await run.pump();
    assert.equal(run.calls.filter((job) => job.id === choose.id).length, 1);
  });

  test(
    'a stale recipient selection expires without reaching the worker, checkpoint=' + checkpoint,
    async (t) => {
      const run = fixture(t);
      const first = run.add('choose a recipient');
      await run.pump();
      const id = await run.finish(first, checkpoint ? 'needs_verification' : 'answered', { checkpoint });
      const choose = run.add('confirmed recipient', 'computer_use', {
        key: 'contact-choice:one:' + id,
        imChoice
      });
      const stale = run.view(choose);
      const dependent = run.add('archive after sending');
      const state = run.session('one');
      if (checkpoint) state.checkpoint = { assistantMessageId: 'newer-reply', actionAttempted: true };
      else state.messages.push({ id: 'newer-reply', role: 'assistant', runStatus: 'answered' });
      run.restart();
      await run.pump();
      await run.pump();
      assert.equal(run.calls.length, 1);
      assert.equal(run.status(choose).status, 'failed');
      assert.equal(run.view(dependent).hold, 'predecessor');
      rejected(run.request(stale, 'release'));
      if (checkpoint) assert.equal(state.checkpoint.assistantMessageId, 'newer-reply');
    }
  );
}

test('automatic retry and checkpoint resume are not editable as fresh requests', async (t) => {
  const run = fixture(t);
  const retry = run.add('network retry');
  await run.pump();
  await run.finish(retry, 'failed', { retryable: true });
  assert.equal(run.view(retry).editable, false);
  run.change(retry, 'cancel');
  const previous = run.add('resume from receipt');
  await run.pump();
  const id = await run.finish(previous, 'awaiting_user', { checkpoint: true });
  assert.ok(run.queue.resume(previous.sessionId, id));
  assert.equal(run.view(previous).editable, false);
  rejected(run.request(run.view(previous), 'edit', { prompt: 'different objective', release: false }));
  const dependent = run.add('deliver once');
  run.change(previous, 'cancel');
  assert.equal(run.session('one').checkpoint.assistantMessageId, id);
  run.restart();
  await run.pump();
  assert.equal(run.view(dependent).hold, 'predecessor');
  assert.ok(run.queue.resume('one', id));
  await run.pump();
  assert.equal(run.calls.at(-1).resume, id);
  await run.finish(previous, 'completed', { resolved: true });
  await run.pump();
  assert.equal(run.calls.at(-1).id, dependent.id);
  await run.finish(dependent);
});

for (const outcome of ['failed', 'stopped', 'throw', 'needs_verification']) {
  test(
    outcome + ' holds all pending operations in that session but leaves other sessions alone',
    async (t) => {
      const run = fixture(t);
      const first = run.add('export');
      await run.pump();
      const write = run.add('update XLSX', 'safe_code');
      const send = run.add('send results', 'computer_use');
      const other = run.add('different session', 'auto', { sessionId: 'two' });
      await run.finish(first, outcome);
      await run.pump();
      assert.deepEqual(
        run.calls.map(({ id }) => id),
        [first.id, other.id]
      );
      assert.equal(run.view(write).hold, 'predecessor');
      assert.equal(run.view(send).hold, 'predecessor');
      await run.finish(other);
      run.restart();
      await run.pump();
      assert.equal(run.calls.length, 2);
      assert.equal(run.view(write).hold, 'predecessor');
      run.change(write, 'release');
      await run.pump();
      assert.equal(run.calls.at(-1).id, write.id);
      await run.finish(write);
      assert.equal(run.view(send).hold, 'predecessor');
    }
  );
}

test('an incomplete task never yields its checkpoint to an earlier queued write without permission', async (t) => {
  const run = fixture(t);
  const first = run.add('export from browser');
  await run.pump();
  const write = run.add('write report');
  const id = await run.finish(first, 'partially_completed', { checkpoint: true });
  await run.pump();
  assert.equal(run.status(first).status, 'waiting');
  assert.equal(run.calls.length, 1);
  const pending = run.view(write);
  assert.equal(pending.hold, 'predecessor');
  assert.equal(pending.replacesCheckpoint, true);
  assert.equal(run.session('one').checkpoint.assistantMessageId, id);
  run.change(write, 'release');
  await run.pump();
  assert.equal(run.calls.at(-1).id, write.id);
  assert.equal(run.status(first).status, 'cancelled');
  await run.finish(write, 'completed', { resolved: true });
});

test('confirmation for one checkpoint cannot authorize replacing a newer checkpoint', async (t) => {
  const run = fixture(t);
  const first = run.add('export one');
  await run.pump();
  const write = run.add('deliver one');
  await run.finish(first, 'awaiting_user', { checkpoint: true });
  const held = run.view(write);
  assert.equal(held.replacesCheckpoint, true);
  run.session('one').checkpoint = { assistantMessageId: 'changed', actionAttempted: true };
  rejected(run.request(held, 'release'));
  await run.pump();
  assert.equal(run.calls.length, 1);
  assert.equal(run.view(write).hold, 'predecessor');
  assert.equal(run.session('one').checkpoint.assistantMessageId, 'changed');
  assert.notEqual(run.view(write).version, held.version);
  rejected(run.request(held, 'release'));
  run.change(write, 'release');
  await run.pump();
  assert.equal(run.calls.at(-1).id, write.id);
  await run.finish(write, 'completed', { resolved: true });
});

test('the checkpoint is checked again after release and before dispatch', async (t) => {
  const run = fixture(t);
  const first = run.add('export');
  await run.pump();
  const next = run.add('new task');
  await run.finish(first, 'awaiting_user', { checkpoint: true });
  run.change(next, 'release');
  run.session('one').checkpoint = { assistantMessageId: 'different-checkpoint', actionAttempted: true };
  await run.pump();
  assert.equal(run.calls.length, 1);
  assert.equal(run.view(next).replacesCheckpoint, true);
  assert.equal(run.status(first).status, 'waiting');
});

test('a paused question edited into an operation must still respect a new checkpoint', async (t) => {
  const run = fixture(t);
  const first = run.add('submit form');
  await run.pump();
  const next = run.add('什么是 DNS？', 'chat', { requestedMode: 'auto' });
  run.change(next, 'pause');
  run.record(first, 'running', { checkpoint: true });
  await run.finish(first, 'throw');
  run.change(next, 'edit', { prompt: '创建 after.md', release: true });
  await run.pump();
  assert.equal(run.status(first).status, 'waiting');
  assert.equal(run.view(next).replacesCheckpoint, true);
  assert.equal(run.calls.length, 1);
});

test('pure chat and image preview may proceed while a prior result awaits verification', async (t) => {
  const run = fixture(t);
  const first = run.add('export from browser');
  await run.pump();
  const chat = run.add('解释一下这个结果', 'chat');
  const preview = run.add('图片呢');
  const operation = run.add('打开图片并提交表单');
  const id = await run.finish(first, 'awaiting_user', { checkpoint: true });
  for (const job of [chat, preview]) {
    await run.pump();
    assert.equal(run.calls.at(-1).id, job.id);
    await run.finish(job, 'answered');
    assert.equal(run.status(first).status, 'waiting');
    assert.equal(run.session('one').checkpoint.assistantMessageId, id);
  }
  await run.pump();
  assert.equal(run.calls.length, 3);
  assert.equal(run.view(operation).hold, 'predecessor');
});

test('a question and preview behind an automatically held write bypass only that hold', async (t) => {
  const run = fixture(t);
  const first = run.add('export a file');
  await run.pump();
  const write = run.add('save report');
  const chat = run.add('什么是 DNS？', 'chat');
  const preview = run.add('给我看刚才生成的图片');
  const manual = run.add('manual stop');
  run.change(manual, 'pause');
  run.add('不应绕过手动暂停', 'chat');
  await run.finish(first, 'needs_verification', { checkpoint: true });
  for (const job of [chat, preview]) {
    await run.pump();
    assert.equal(run.calls.at(-1).id, job.id);
    await run.finish(job, 'answered');
  }
  await run.pump();
  assert.equal(run.calls.length, 3);
  assert.equal(run.view(write).hold, 'predecessor');
  assert.equal(run.view(manual).hold, 'manual');
  assert.equal(run.status(first).status, 'waiting');
});

test('manual holds and dependencies in another session survive a successful resume', async (t) => {
  const run = fixture(t);
  const first = run.add('export');
  await run.pump();
  const dependent = run.add('update report');
  const manual = run.add('send');
  run.change(manual, 'pause');
  const firstId = await run.finish(first, 'needs_verification', { checkpoint: true });
  const second = run.add('work in another session', 'safe_code', { sessionId: 'two' });
  await run.pump();
  const unrelated = run.add('send in another session', 'auto', { sessionId: 'two' });
  await run.finish(second, 'awaiting_user', { checkpoint: true });
  run.restart();
  assert.equal(run.view(dependent).hold, 'predecessor');
  assert.equal(run.view(manual).hold, 'manual');
  assert.equal(run.view(unrelated).hold, 'predecessor');
  assert.equal(run.queue.resume('one', firstId), true);
  await run.pump();
  assert.equal(run.calls.at(-1).resume, firstId);
  assert.equal(run.calls.at(-1).id, first.id);
  await run.finish(first, 'completed', { resolved: true });
  assert.equal(run.view(dependent).hold, undefined);
  assert.equal(run.view(manual).hold, 'manual');
  assert.equal(run.view(unrelated).hold, 'predecessor');
  await run.pump();
  assert.equal(run.calls.at(-1).id, dependent.id);
  await run.finish(dependent);
  await run.pump();
  assert.deepEqual(
    run.calls.map(({ id }) => id),
    [first.id, second.id, first.id, dependent.id]
  );
});

test('restart after a side effect keeps later operations on hold and resumes the original receipt only once', async (t) => {
  const run = fixture(t);
  const first = run.add('submit one order', 'computer_use');
  await run.pump();
  const dependent = run.add('export order');
  const id = run.record(first, 'running', { checkpoint: true });
  assert.equal(run.disk()[0].status, 'running');
  run.restart();
  await run.pump();
  assert.equal(run.status(first).status, 'waiting');
  assert.equal(run.calls.length, 1);
  assert.equal(run.view(dependent).hold, 'predecessor');
  assert.equal(run.queue.resume('one', 'obsolete'), false);
  assert.equal(run.queue.resume('one', id), true);
  assert.equal(run.queue.resume('one', id), false);
  await run.pump();
  assert.equal(run.calls.at(-1).resume, id);
  await run.finish(first, 'completed', { resolved: true });
  run.restart();
  await run.pump();
  assert.equal(run.calls.at(-1).id, dependent.id);
  await run.finish(dependent);
  assert.equal(run.calls.filter((job) => job.id === first.id && !job.resume).length, 1);
});

test('recovery of an unsuccessful final reply does not dispatch the dependent write', async (t) => {
  const run = fixture(t);
  const first = run.add('download');
  await run.pump();
  const dependent = run.add('update document', 'safe_code');
  run.record(first, 'failed');
  run.restart();
  await run.pump();
  assert.equal(run.status(first).status, 'failed');
  assert.equal(run.calls.length, 1);
  assert.equal(run.view(dependent).hold, 'predecessor');
});

test('resuming a different task in the same session cannot clear an earlier failure hold', async (t) => {
  const run = fixture(t);
  const first = run.add('original request');
  await run.pump();
  const step = run.add('second request');
  const dangerous = run.add('send the result', 'computer_use');
  await run.finish(first, 'failed');
  run.change(step, 'release');
  await run.pump();
  const checkpoint = await run.finish(step, 'awaiting_user', { checkpoint: true });
  assert.equal(run.queue.resume('one', checkpoint), true);
  await run.pump();
  await run.finish(step, 'completed', { resolved: true });
  run.restart();
  await run.pump();
  assert.equal(run.view(dangerous).hold, 'predecessor');
  assert.ok(!run.calls.some(({ id }) => id === dangerous.id));
});

test('cancelling between scheduler selection and worker startup prevents the first side effect', async (t) => {
  const run = fixture(t);
  const job = run.add('do not execute');
  run.queue.drain();
  run.queue.cancel(job.id);
  await nextTick();
  run.restart();
  await run.pump();
  assert.deepEqual(run.calls, []);
  assert.equal(run.status(job).status, 'cancelled');
});

test('withdrawing an unstarted ordinary message does not mark later messages as failed dependencies', async (t) => {
  const run = fixture(t);
  const first = run.add('withdraw');
  const second = run.add('keep');
  run.change(first, 'cancel');
  run.restart();
  await run.pump();
  assert.deepEqual(
    run.calls.map(({ id }) => id),
    [second.id]
  );
  await run.finish(second);
});

test('a queued resume cannot dispatch against a replaced checkpoint after restart', async (t) => {
  const run = fixture(t);
  const first = run.add('original');
  await run.pump();
  const dependent = run.add('follow up');
  const id = await run.finish(first, 'awaiting_user', { checkpoint: true });
  assert.ok(run.queue.resume('one', id));
  run.session('one').checkpoint = { assistantMessageId: 'replacement', actionAttempted: true };
  run.restart();
  await run.pump();
  assert.equal(run.calls.length, 1, 'obsolete resume must not reach a worker');
  assert.equal(run.session('one').checkpoint.assistantMessageId, 'replacement');
  assert.equal(run.view(dependent).hold, 'predecessor');
});

test('a stopped turn stays stopped after a crash between saving its reply and settling the queue', async (t) => {
  const run = fixture(t);
  const first = run.add('wait for permission');
  await run.pump();
  const dependent = run.add('write after permission');
  const id = run.record(first, 'stopped', { checkpoint: true });
  run.session('one').checkpoint.actionAttempted = false;
  run.restart();
  await run.pump();
  assert.equal(run.calls.length, 1, 'a user stop is not a request for an automatic retry');
  assert.equal(run.view(dependent).hold, 'predecessor');
  assert.equal(run.queue.resume('one', id), true);
  await run.pump();
  assert.equal(run.calls.at(-1).resume, id);
  await run.finish(first, 'completed', { resolved: true });
});

test('an application interruption without prior side effects is distinct from a deliberate stop', async (t) => {
  const run = fixture(t);
  const first = run.add('read the document');
  await run.pump();
  const id = run.record(first, 'stopped', { checkpoint: true });
  const session = run.session('one');
  session.messages.at(-1).interruptedOnShutdown = true;
  session.checkpoint.actionAttempted = false;
  run.restart();
  await run.pump();
  assert.equal(run.calls.at(-1).resume, id);
  await run.finish(first, 'completed', { resolved: true });
});

for (const status of ['failed', 'partially_completed', 'needs_verification']) {
  test(
    'a saved terminal ' + status + ' reply without side effects still requires an explicit resume',
    async (t) => {
      const run = fixture(t);
      const first = run.add('verify the inputs');
      await run.pump();
      const dependent = run.add('publish after verification');
      run.record(first, status, { checkpoint: true, retryable: false });
      run.session('one').checkpoint.actionAttempted = false;
      run.restart();
      await run.pump();
      assert.equal(run.calls.length, 1);
      assert.equal(run.status(first).status, 'waiting');
      assert.equal(run.view(dependent).hold, 'predecessor');
    }
  );
}

test('replacing a checkpoint retires its old confirmation requirement but not manual holds', async (t) => {
  const run = fixture(t);
  const first = run.add('original');
  await run.pump();
  const next = run.add('replace original');
  const manual = run.add('save this for later');
  run.change(manual, 'pause');
  const beforeFailure = run.view(manual);
  await run.finish(first, 'partially_completed', { checkpoint: true });
  rejected(run.request(beforeFailure, 'release'));
  const held = run.view(manual);
  assert.equal(held.hold, 'manual');
  assert.equal(held.replacesCheckpoint, true);
  assert.equal(held.predecessorFailed, true);
  rejected(run.request(held, 'edit', { prompt: 'replace immediately', release: true }));
  run.change(next, 'release');
  await run.pump();
  await run.finish(next, 'completed', { resolved: true });
  run.restart();
  rejected(run.request(held, 'release'));
  assert.equal(run.view(manual).hold, 'manual');
  assert.ok(!run.view(manual).replacesCheckpoint);
  run.change(manual, 'release');
  await run.pump();
  assert.equal(run.calls.at(-1).id, manual.id);
  await run.finish(manual);
});
