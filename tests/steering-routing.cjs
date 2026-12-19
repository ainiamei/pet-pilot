const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-steering-routing-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }));
const bundle = path.join(scratch, 'steering.cjs');
buildSync({
  entryPoints: [path.resolve(__dirname, '../src/main/agent/liveSteering.ts')],
  bundle: true,
  platform: 'node',
  outfile: bundle
});
const { LiveSteering, priorInstructions, routeSteering } = require(bundle);

function worker(sessionId = 'work', assistantMessageId = 'turn', prior = []) {
  const message = { id: assistantMessageId, role: 'assistant', runStatus: 'running', content: '' };
  const history = prior.length
    ? [{ id: 'old', role: 'assistant', runStatus: 'stopped', steeringNotes: structuredClone(prior) }]
    : [];
  const session = { id: sessionId, messages: [...history, message] };
  const task = new AbortController();
  const storage = { fail: false, writes: [], updates: [] };
  const live = new LiveSteering(
    session,
    message,
    task.signal,
    (notes) => {
      if (storage.fail) throw new Error('disk full');
      storage.writes.push(structuredClone(notes));
    },
    () => storage.updates.push(structuredClone(session)),
    prior
  );
  live.open();
  const target = { steerActiveRun: live.submit.bind(live) };
  const payload = (instruction) => ({ sessionId, assistantMessageId, instruction });
  const send = (instruction) => routeSteering([target], payload(instruction));
  return { live, task, message, session, storage, target, payload, send };
}

const texts = (notes) => notes.map((note) => note.text);

test('routing requires both session and turn even when different workers reuse one ID', () => {
  const other = worker('personal', 'turn');
  const stale = worker('work', 'earlier');
  const current = worker();
  const workers = [other.target, stale.target, current.target];
  assert.deepEqual(routeSteering(workers, current.payload('按日期整理')), {
    ok: true,
    active: true,
    queued: 1
  });
  assert.equal(routeSteering(workers, other.payload('保留原图')).ok, true);
  assert.deepEqual(texts(current.live.pending()), ['按日期整理']);
  assert.deepEqual(texts(other.live.pending()), ['保留原图']);
  assert.deepEqual(stale.storage.writes, []);
  assert.equal(stale.message.steeringNotes, undefined);
  assert.equal(current.storage.writes.length, 1);
  assert.deepEqual(current.storage.writes[0], current.message.steeringNotes);
  assert.equal(current.message.steeringNotes[0].appliedAt, undefined);
});

test('invalid input, expired turns and mismatched sessions never reach a queue', () => {
  const run = worker();
  const valid = run.payload('只读检查');
  for (const payload of [
    undefined,
    null,
    42,
    'message',
    [],
    {},
    { ...valid, instruction: false },
    { ...valid, sessionId: '' },
    { ...valid, sessionId: 'other' },
    { ...valid, assistantMessageId: null },
    { ...valid, assistantMessageId: 'expired' }
  ]) {
    const result = routeSteering([run.target], payload);
    assert.equal(result.ok, false);
    assert.equal(result.active, false);
  }
  for (const text of ['', '   \n', '字'.repeat(4001)]) {
    const result = run.send(text);
    assert.equal(result.ok, false);
    assert.equal(result.active, true);
    assert.equal(result.queued, 0);
    assert.ok(result.error);
  }
  assert.deepEqual(run.live.pending(), []);
  assert.equal(run.message.steeringNotes, undefined);
  assert.deepEqual(run.storage.writes, []);
});

test('closed, aborted or terminal runs reject stale input even with a matching turn ID', () => {
  const closed = worker();
  closed.live.close();
  assert.equal(closed.message.acceptsSteering, undefined);
  assert.equal(closed.send('不要继续').active, false);
  const aborted = worker();
  aborted.task.abort();
  assert.equal(aborted.send('取消').ok, false);
  const ended = worker();
  for (const state of [
    'answered',
    'stopped',
    'completed',
    'failed',
    'awaiting_user',
    'partially_completed',
    'needs_verification'
  ]) {
    ended.message.runStatus = state;
    assert.equal(ended.send('继续吗').ok, false);
  }
  for (const run of [closed, aborted, ended]) assert.deepEqual(run.storage.writes, []);
});

test('a failed save rolls back the note, emits no success and does not fall through to another worker', () => {
  const run = worker();
  const fallback = worker();
  run.send('原始要求');
  const before = structuredClone(run.message);
  const updates = run.storage.updates.length;
  run.storage.fail = true;
  for (let i = 0; i < 8; i++) {
    const result = routeSteering([run.target, fallback.target], run.payload('写入失败' + i));
    assert.equal(result.active, true);
    assert.equal(result.ok, false);
    assert.equal(result.queued, 1);
    assert.match(result.error, /保存/);
  }
  assert.deepEqual(run.message, before);
  assert.deepEqual(texts(run.live.pending()), ['原始要求']);
  assert.equal(run.storage.updates.length, updates);
  assert.deepEqual(fallback.storage.writes, []);
  run.storage.fail = false;
  for (let i = 1; i < 8; i++) assert.equal(run.send('重试' + i).queued, i + 1);
  assert.deepEqual(run.storage.writes.at(-1), run.message.steeringNotes);
});

test('only adjacent pending duplicates collapse, without another write or notification', () => {
  const run = worker();
  const first = run.send(' 先核对 ');
  const updates = run.storage.updates.length;
  assert.deepEqual(run.send('先核对'), first);
  assert.equal(run.storage.writes.length, 1);
  assert.equal(run.storage.updates.length, updates);
  run.send('更换文件');
  run.send('先核对');
  assert.deepEqual(texts(run.live.pending()), ['先核对', '更换文件', '先核对']);
  run.live.deliver(run.live.pending());
  assert.equal(run.send('先核对').queued, 1);
  assert.equal(run.live.applied.length, 3);
  assert.equal(new Set(run.message.steeringNotes.map((note) => note.id)).size, 4);
});

test('pending slots recycle on delivery but per-turn count and text limits remain in effect', () => {
  const run = worker();
  for (let batch = 0; batch < 3; batch++) {
    for (let i = 1; i <= 8; i++) {
      assert.deepEqual(run.send(batch + '-' + i), { ok: true, active: true, queued: i });
    }
    assert.equal(run.send(batch + '-8').ok, true);
    assert.equal(run.send('超出待处理上限').ok, false);
    assert.equal(run.live.pending().length, 8);
    run.live.deliver(run.live.pending());
  }
  assert.equal(run.send('超出整轮上限').ok, false);
  assert.equal(run.live.applied.length, 24);
  assert.equal(run.live.changed, false);
  const long = worker();
  for (const char of ['甲', '乙', '丙']) {
    assert.equal(long.send(char.repeat(4000)).ok, true);
    long.live.deliver(long.live.pending());
  }
  assert.equal(long.send('丁').ok, false);
  assert.equal(long.live.applied.length, 3);
});

test('resumed delivery updates the original bubble once and excludes duplicates from history', () => {
  const prior = [{ id: 'saved', text: '保留公式', createdAt: 1 }];
  const run = worker('work', 'retry', prior);
  assert.equal(run.send('保留公式').queued, 1);
  assert.equal(run.message.steeringNotes, undefined);
  assert.equal(run.live.prompt('原任务'), '原任务');
  run.live.deliver(run.live.pending());
  const original = run.session.messages[0];
  assert.ok(original.steeringNotes[0].appliedAt);
  assert.equal(prior[0].appliedAt, undefined);
  assert.deepEqual(original.steeringNotes, run.storage.writes.at(-1));
  assert.equal(run.live.prompt('原任务'), '原任务\n保留公式');
  assert.match(priorInstructions(original), /保留公式/);
  assert.equal(priorInstructions(original, new Set(['saved'])), '');
});

test('a failed delivery save cannot report a pending instruction as applied on resume', () => {
  const run = worker('work', 'retry', [{ id: 'saved', text: '核对公式', createdAt: 1 }]);
  run.send('只读检查');
  const before = structuredClone(run.session);
  const updates = run.storage.updates.length;
  run.storage.fail = true;
  assert.throws(() => run.live.deliver(run.live.pending()), /disk full/);
  assert.deepEqual(run.session, before);
  assert.equal(run.storage.updates.length, updates);
  assert.deepEqual(texts(run.live.pending()), ['核对公式', '只读检查']);
  assert.equal(run.live.applied.length, 0);
  run.storage.fail = false;
  run.live.deliver(run.live.pending());
  assert.equal(run.live.applied.length, 2);
  assert.deepEqual(run.storage.writes.at(-1), run.live.applied);
  assert.deepEqual(run.storage.updates.at(-1), run.session);
});

test('a correction interrupts only its own inference after saving, not the task or another inference', async () => {
  const run = worker();
  const other = worker('personal');
  const workers = [run.target, other.target];
  let obsoleteSignal, otherSignal, finishOther;
  const obsolete = run.live.infer(
    (signal) =>
      new Promise((_resolve, reject) => {
        obsoleteSignal = signal;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      })
  );
  const concurrent = other.live.infer(
    (signal) =>
      new Promise((resolve) => {
        otherSignal = signal;
        finishOther = resolve;
      })
  );
  run.storage.fail = true;
  assert.equal(routeSteering(workers, run.payload('核对')).ok, false);
  assert.equal(obsoleteSignal.aborted, false);
  run.storage.fail = false;
  assert.equal(routeSteering(workers, run.payload('核对')).ok, true);
  assert.equal(obsoleteSignal.aborted, true);
  assert.equal(otherSignal.aborted, false);
  assert.equal(run.task.signal.aborted, false);
  finishOther('独立任务');
  assert.deepEqual(await Promise.all([obsolete, concurrent]), [undefined, '独立任务']);
  await run.live.infer(() => assert.fail('pending notes must be delivered first'));
  run.live.deliver(run.live.pending());
  assert.equal(await run.live.infer(async () => run.live.prompt('原任务')), '原任务\n核对');
  run.task.abort();
  await assert.rejects(
    run.live.infer(() => assert.fail('stopped task ran inference')),
    { name: 'AbortError' }
  );
});
