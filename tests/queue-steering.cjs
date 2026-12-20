const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { setImmediate: nextTick } = require('node:timers/promises');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-queue-steering-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
const bundle = path.join(scratch, 'queue.cjs');
buildSync({
  stdin: {
    contents: [
      "export { DurableTasks } from './durableTasks';",
      "export { LiveSteering, requestSteering, readSteeringReceipt } from './liveSteering';"
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '../src/main/agent')
  },
  bundle: true,
  platform: 'node',
  outfile: bundle
});
const { DurableTasks, LiveSteering, requestSteering, readSteeringReceipt } = require(bundle);

function rejected(result) {
  assert.equal(result.ok, false);
  assert.ok(result.error?.trim());
}

function promptIdentity() {
  return { requestId: randomUUID(), digest: 'a'.repeat(64) };
}

// Use the real scheduler, queue file, live worker and receipt lookup. Gate the
// end of each turn so a transfer can race neither startup nor completion.
async function fixture(t, dispatch = (submit) => submit()) {
  const workspaceDir = fs.mkdtempSync(path.join(scratch, 'case-'));
  const file = path.join(workspaceDir, 'queue', 'tasks.json');
  const session = { id: 'one', workspaceDir, messages: [] };
  const store = { getSessions: () => [session] };
  const executions = [];
  const sent = [];
  const reads = [];
  let active;
  let queue;
  const deps = {
    session: (id) => (id === session.id ? session : undefined),
    available: () => true,
    changed() {},
    stop: () => assert.fail('A transfer must not stop the current worker'),
    execute(job) {
      executions.push(job.id);
      const message = { id: randomUUID(), role: 'assistant', runStatus: 'running', executionId: job.id };
      session.messages.push({ id: randomUUID(), role: 'user', executionId: job.id }, message);
      const live = new LiveSteering(
        session,
        message,
        new AbortController().signal,
        () => {},
        () => {}
      );
      live.open();
      const { promise, resolve } = Promise.withResolvers();
      active = { message, live, resolve };
      return promise;
    },
    steer(request) {
      sent.push(structuredClone(request));
      const worker = { steerActiveRun: active.live.submit.bind(active.live) };
      return dispatch(() => requestSteering(store, [worker], request), file);
    },
    readSteering(request) {
      reads.push(structuredClone(request));
      return readSteeringReceipt(store, request);
    }
  };
  async function restart() {
    queue?.close();
    queue = new DurableTasks(file, deps);
    queue.start();
    await nextTick();
  }
  function turns() {
    const result = queue.getQueuedTurns(session.id);
    assert.equal(result.ok, true, result.error);
    return result.turns;
  }
  function add(prompt, extra = {}) {
    const job = queue.enqueue({
      sessionId: session.id,
      workspaceDir,
      source: 'chat',
      label: prompt.slice(0, 60),
      prompt,
      mode: 'auto',
      ...extra
    });
    return turns().find(({ id }) => id === job.id);
  }
  function change({ sessionId, id, version }, action, fields = {}) {
    return queue.changeQueuedTurn({ sessionId, id, version, action, ...fields });
  }
  async function finish(runStatus = 'completed', extra = {}) {
    active.live.close();
    Object.assign(active.message, { runStatus, ...extra });
    active.resolve(session);
    active = undefined;
    // Let the worker settle and the scheduler run its next immediate.
    await nextTick();
    await nextTick();
  }
  function target() {
    return { assistantMessageId: active.message.id, executionId: active.message.executionId };
  }

  await restart();
  t.after(() => queue.close());
  const first = add('original task');
  await nextTick();
  assert.deepEqual(executions, [first.id]);
  return {
    get queue() {
      return queue;
    },
    get live() {
      return active.live;
    },
    file,
    session,
    first,
    executions,
    sent,
    reads,
    turns,
    add,
    change,
    finish,
    restart,
    target
  };
}

test('a middle message becomes one live instruction and leaves adjacent turns in order', async (t) => {
  const run = await fixture(t);
  const before = run.add('before');
  const identity = promptIdentity();
  const row = run.add('保留原来的时间格式', { promptIdentity: identity, attachments: [] });
  const after = run.add('after');
  const target = run.target();
  assert.equal(row.canSteer, true);
  const result = run.change(row, 'steer', target);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.turns, [before, after]);
  assert.deepEqual(run.turns(), result.turns);
  rejected(run.change(row, 'steer', target));
  assert.equal(run.sent.length, 1);
  const [note] = run.live.pending();
  assert.equal(note.id, 'steer_' + run.sent[0].requestId);
  assert.equal(note.text, row.prompt);
  run.live.deliver(run.live.pending());
  assert.equal(run.live.prompt(run.first.prompt), run.first.prompt + '\n' + row.prompt);
  await run.finish();
  await run.finish();
  await run.finish();
  await run.restart();
  assert.deepEqual(run.executions, [run.first.id, before.id, after.id]);
  assert.deepEqual(run.turns(), []);
  const receipt = run.queue.promptReceipt(identity);
  assert.equal(receipt.executionId, row.id);
  assert.equal(receipt.steeredTo, target.assistantMessageId);
});

test('only the saved edit transfers, and the in-flight hold cannot be cancelled or reconciled', async (t) => {
  let cancellation;
  let lookup;
  const run = await fixture(t, (submit) => {
    const [held] = run.turns();
    cancellation = run.queue.cancel(held.id, { sessionId: held.sessionId, queueVersion: held.version });
    lookup = run.change(held, 'checkSteering');
    return submit();
  });
  const original = run.add('previous wording');
  const [paused] = run.change(original, 'pause').turns;
  const [edited] = run.change(paused, 'edit', { prompt: 'final wording', release: false }).turns;
  assert.equal(edited.canSteer, true);
  rejected(run.change(paused, 'steer', run.target()));
  const result = run.change(edited, 'steer', run.target());
  assert.equal(result.ok, true, result.error);
  assert.equal(cancellation, false);
  rejected(lookup);
  assert.deepEqual(run.reads, []);
  assert.deepEqual(
    run.live.pending().map((note) => note.text),
    ['final wording']
  );
});

test('only the current version, latest accepting reply and active execution can receive the row', async (t) => {
  const run = await fixture(t);
  const row = run.add('keep this');
  const target = run.target();
  for (const invalid of [
    { sessionId: 'other' },
    { version: randomUUID() },
    { assistantMessageId: 'earlier' },
    { executionId: 'other' },
    { executionId: undefined },
    { assistantMessageId: null },
    { prompt: 'substitute' },
    { instruction: 'substitute' },
    { requestId: randomUUID() },
    { release: true }
  ]) {
    rejected(run.change(row, 'steer', { ...target, ...invalid }));
  }
  rejected(run.change(row, 'checkSteering'));
  run.session.messages.push({ ...run.live.message, id: 'newer' });
  rejected(run.change(row, 'steer', target));
  run.session.messages.pop();
  run.live.message.inherited = true;
  rejected(run.change(row, 'steer', target));
  delete run.live.message.inherited;
  run.live.close();
  rejected(run.change(row, 'steer', target));
  assert.deepEqual(run.turns(), [row]);
  assert.deepEqual(run.sent, []);
  assert.deepEqual(run.reads, []);
});

test('changing the workspace, browser profile or explicit execution mode blocks the transfer', async (t) => {
  const run = await fixture(t);
  for (const extra of [
    { workspaceDir: path.join(run.session.workspaceDir, 'other') },
    { browserProfile: 'personal' },
    { requestedMode: 'chat', mode: 'chat' }
  ]) {
    const row = run.add('do not redirect', extra);
    assert.ok(!row.canSteer);
    rejected(run.change(row, 'steer', run.target()));
  }
  assert.deepEqual(run.sent, []);
  assert.equal(run.turns().length, 3);
});

test('context, commands, request bindings and invalid instructions cannot become plain text', async (t) => {
  const run = await fixture(t);
  const quote = {
    id: 'selected',
    sessionId: run.session.id,
    messageId: 'original',
    referenceId: 'source',
    path: 'src/index.ts',
    line: 1,
    endLine: 1,
    startColumn: 1,
    endColumn: 3
  };
  for (const [prompt, extra] of [
    ['an attachment', { attachments: ['report.csv'] }],
    ['a code selection', { promptIdentity: promptIdentity(), sourceQuotes: [quote] }],
    ['a skill', { skillId: 'notes' }],
    ['/search recent news'],
    ['read @file:report.csv'],
    ['check @diff', { mentionPin: { tokens: ['@diff'], digest: 'b'.repeat(64) } }],
    ['bound request', { key: 'contact-choice:one:other' }],
    ['a plan', { sourcePlanId: 'plan' }],
    ['isolated work', { mode: 'background' }],
    ['approved research', { mode: 'deep_research', research: { approvedQueries: ['facts'] } }],
    ['too long'.repeat(501)],
    ['   '],
    ['bad\0text']
  ]) {
    const row = run.add(prompt, extra);
    assert.ok(!row.canSteer, row.prompt.slice(0, 60));
    rejected(run.change(row, 'steer', run.target()));
  }
  assert.deepEqual(run.sent, []);
});

test('a retry cannot be converted into a new instruction', async (t) => {
  const run = await fixture(t);
  const target = run.target();
  await run.finish('failed', { retryable: true });
  const [row] = run.turns();
  assert.equal(row.id, run.first.id);
  assert.ok(!row.canSteer);
  rejected(run.change(row, 'steer', target));
  assert.deepEqual(run.sent, []);
});

test('a failed predecessor still blocks transfer while a later chat question runs', async (t) => {
  const run = await fixture(t);
  run.add('write report');
  const chat = run.add('what happened?', { mode: 'chat' });
  await run.finish('failed');
  assert.equal(run.target().executionId, chat.id);
  const [blocked] = run.turns();
  assert.equal(blocked.hold, 'predecessor');
  assert.ok(!blocked.canSteer);
  rejected(run.change(blocked, 'steer', run.target()));
  assert.deepEqual(run.sent, []);
});

// A file in place of the parent directory blocks atomic writes on all platforms.
function blockStorage(file) {
  const dir = path.dirname(file);
  fs.renameSync(dir, dir + '.backup');
  fs.writeFileSync(dir, 'blocked');
  return () => {
    fs.unlinkSync(dir);
    fs.renameSync(dir + '.backup', dir);
  };
}

test('failure to save the hold leaves the row unchanged and never contacts the worker', async (t) => {
  const run = await fixture(t);
  const row = run.add('keep queued');
  const original = fs.readFileSync(run.file);
  const restore = blockStorage(run.file);
  try {
    const result = run.change(row, 'steer', run.target());
    rejected(result);
    assert.match(result.error, /尚未发送/);
    assert.ok(!result.error.includes(scratch));
  } finally {
    restore();
  }
  assert.deepEqual(run.sent, []);
  assert.deepEqual(run.turns(), [row]);
  assert.deepEqual(fs.readFileSync(run.file), original);
});

test('a definite refusal preserves the original text on manual hold across restart', async (t) => {
  const run = await fixture(t, () => ({ ok: false, error: 'worker refused' }));
  const row = run.add('keep this instruction');
  rejected(run.change(row, 'steer', run.target()));
  await run.finish();
  await run.restart();
  const [held] = run.turns();
  assert.equal(held.prompt, row.prompt);
  assert.equal(held.hold, 'manual');
  assert.ok(!held.steeringPending);
  assert.equal(run.sent.length, 1);
  assert.deepEqual(run.executions, [run.first.id]);
});

function uncertain() {
  return { ok: false, uncertain: true, error: 'receipt unavailable' };
}

test('unresolved steering prevents release, editing, retry and swaps in either direction but permits cancellation', async (t) => {
  const run = await fixture(t, uncertain);
  const row = run.add('pending');
  const peer = run.add('peer');
  const target = run.target();
  rejected(run.change(row, 'steer', target));
  const [pending] = run.turns();
  assert.equal(pending.steeringPending, true);
  assert.equal(pending.editable, false);
  assert.equal(pending.hold, 'manual');
  assert.ok(!pending.canSteer);
  assert.notEqual(pending.version, row.version);
  rejected(run.change(row, 'steer', target));
  rejected(run.change(pending, 'steer', target));
  rejected(run.change(pending, 'release'));
  rejected(run.change(pending, 'edit', { prompt: 'replacement', release: false }));
  rejected(run.change(pending, 'move', { otherId: peer.id }));
  rejected(run.change(peer, 'move', { otherId: pending.id }));
  rejected(run.change(pending, 'checkSteering', target));
  assert.deepEqual(run.turns(), [pending, peer]);
  assert.deepEqual(run.reads, []);
  const cancelled = run.change(pending, 'cancel');
  assert.equal(cancelled.ok, true, cancelled.error);
  await run.finish();
  assert.deepEqual(run.executions, [run.first.id, peer.id]);
  assert.equal(run.sent.length, 1);
});

test('cancelling a pending transfer from the task list cannot manufacture a positive receipt', async (t) => {
  const run = await fixture(t, uncertain);
  const identity = promptIdentity();
  const row = run.add('withdraw pending', { promptIdentity: identity });
  rejected(run.change(row, 'steer', run.target()));
  const [pending] = run.turns();
  assert.equal(run.queue.promptReceipt(identity).queueHeld, true);
  assert.equal(run.queue.cancel(row.id, { sessionId: row.sessionId, queueVersion: pending.version }), true);
  await run.finish();
  await run.restart();
  const receipt = run.queue.promptReceipt(identity);
  assert.equal(receipt.status, 'cancelled');
  assert.equal(receipt.steeredTo, undefined);
  assert.deepEqual(run.executions, [run.first.id]);
});

test('a mismatched acknowledgement and a missing owner both keep the message on hold', async (t) => {
  const run = await fixture(t, (submit) => ({ ...submit(), assistantMessageId: 'different-reply' }));
  const row = run.add('confirm the original receipt');
  rejected(run.change(row, 'steer', run.target()));
  const [held] = run.turns();
  assert.equal(held.steeringPending, true);
  const owner = run.session.messages.pop();
  rejected(run.change(held, 'checkSteering'));
  assert.deepEqual(run.turns(), [held]);
  run.session.messages.push(owner);
  const checked = run.change(held, 'checkSteering');
  assert.equal(checked.ok, true, checked.error);
  assert.deepEqual(run.turns(), []);
  assert.equal(run.sent.length, 1);
  assert.deepEqual(run.reads, [run.sent[0], run.sent[0]]);
});

for (const delivered of [true, false]) {
  test('lost receipt after restart is checked without sending again, delivered=' + delivered, async (t) => {
    const run = await fixture(t, (submit) => {
      if (delivered) submit();
      return uncertain();
    });
    const row = run.add('send only once');
    rejected(run.change(row, 'steer', run.target()));
    assert.equal(run.turns()[0].steeringPending, true);
    assert.equal(run.live.pending().length, Number(delivered));
    await run.finish();
    await run.restart();
    const [pending] = run.turns();
    assert.equal(pending.steeringPending, true);
    assert.equal(pending.id, row.id);
    assert.deepEqual(run.reads, []);
    assert.deepEqual(run.executions, [run.first.id]);

    const result = run.change(pending, 'checkSteering');
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.turns, run.turns());
    assert.deepEqual(run.reads, run.sent);
    rejected(run.change(pending, 'checkSteering'));
    await run.restart();
    if (delivered) {
      assert.deepEqual(run.turns(), []);
    } else {
      const [held] = run.turns();
      assert.equal(held.id, row.id);
      assert.equal(held.prompt, row.prompt);
      assert.equal(held.hold, 'manual');
      assert.ok(!held.steeringPending);
    }
    assert.equal(run.sent.length, 1);
    assert.equal(run.reads.length, 1);
    assert.deepEqual(run.executions, [run.first.id]);
  });
}

test('a failed final queue write can recover the already submitted receipt', async (t) => {
  let restore;
  const run = await fixture(t, (submit, file) => {
    const receipt = submit();
    restore = blockStorage(file);
    return receipt;
  });
  const row = run.add('preserve the receipt');
  try {
    rejected(run.change(row, 'steer', run.target()));
  } finally {
    restore?.();
  }
  assert.equal(run.live.pending().length, 1);
  // Simulate a crash after the reply is stored but before the queue can
  // commit any further write, including its normal completion update.
  run.live.close();
  run.live.message.runStatus = 'completed';
  await run.restart();
  const [held] = run.turns();
  assert.equal(held.steeringPending, true);
  const result = run.change(held, 'checkSteering');
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(run.turns(), []);
  assert.equal(run.sent.length, 1);
  assert.deepEqual(run.reads, run.sent);
  assert.deepEqual(run.executions, [run.first.id]);
});
