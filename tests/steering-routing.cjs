const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');
const { buildSync } = require('esbuild');

const bundle = buildSync({
  stdin: {
    contents: [
      "export * from './src/main/agent/liveSteering';",
      "export { steeringLimit } from './src/main/agent/steeringLimits';",
      "export { isSteeringRequest } from './src/shared/steeringReceipt';",
      "export { AgentOrchestrator } from './src/main/agent/orchestrator';"
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '..'),
    loader: 'ts'
  },
  bundle: true,
  platform: 'node',
  packages: 'external',
  write: false
});
const core = {};
compileFunction(bundle.outputFiles[0].text, ['module', 'require', '__dirname', '__filename'])(
  core,
  (id) => (id === 'electron' ? {} : require(id)),
  __dirname,
  __filename
);
const {
  LiveSteering,
  steeringLimit,
  priorInstructions,
  routeSteering,
  readSteeringReceipt,
  requestSteering,
  isSteeringRequest,
  AgentOrchestrator
} = core.exports;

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

test('explicit withdrawals stay read-only on resume without interpreting questions as instructions', () => {
  for (const text of [
    '不要再改代码',
    '请不要修改源码',
    '先别改，为什么会失败？',
    '不要改文件，先告诉我为什么失败。',
    '先别运行命令，能否看出原因？',
    '不要执行原命令和写入操作，说明原因就好',
    '不要再改了，只分析原因',
    '别改任何文件',
    '只分析为什么失败。',
    "Don't touch any files, why did this fail?",
    '不要再执行任何命令。',
    'Do not run any commands.',
    'Do not edit the code.'
  ]) {
    const run = worker();
    assert.ok(run.send(text).ok);
    run.live.deliver(run.live.pending());
    assert.equal(run.live.readOnly, true, text);
    assert.equal(worker('work', 'next', run.message.steeringNotes).live.readOnly, true, text);
  }
  for (const text of [
    '不要再改代码吗？',
    '先别改吗，为什么？',
    '为什么不改，先别改吗？',
    '先别改，是否合适？',
    '如果检查失败，先别改。',
    '假设检查不通过，先别改，说明原因就好。',
    '举例说明，先别改，为什么会失败？',
    '请翻译「不要执行原命令和写入操作，说明原因就好」',
    '开发者说‘命令失败，先别改，检查一下’。',
    '日志内容为 `执行出错，先别改，检查一下`',
    '参考下文\n> 出错时，先别改，解释原因。',
    'If this fails, do not edit the code.',
    'Please quote "do not edit the code, just explain".',
    '不要修改 npm test 的脚本。',
    '不要跑测试，改为运行 npm run lint。',
    '如果不执行任何命令会怎样？',
    'Do not run any commands?',
    '只跑构建'
  ]) {
    const run = worker();
    assert.ok(run.send(text).ok);
    run.live.deliver(run.live.pending());
    assert.equal(run.live.readOnly, false, text);
  }
});

test('editing restrictions can retain a named check, while a command ban takes precedence', () => {
  assert.equal(steeringLimit('先别改，为什么会失败？'), 'noEdits');
  assert.equal(steeringLimit('不要修改任何文件，只跑测试'), 'noEdits');
  assert.equal(steeringLimit('Do not modify files, only run tests.'), 'noEdits');
  assert.equal(steeringLimit('先别改，只分析原因'), 'readOnly');
  assert.equal(steeringLimit('只读检查，不要改代码'), 'readOnly');
  assert.equal(steeringLimit('不要执行原命令和写入操作，说明原因就好'), 'readOnly');
  assert.equal(steeringLimit('不要执行命令或进行任何写入操作'), 'readOnly');
});

test('replacing a script waives only the standalone prohibition against the old command', () => {
  for (const [instruction, restricted] of [
    ['不要执行原命令，改为运行 node next.cjs。', false],
    ['不要执行原命令和写入操作，改为运行 node next.cjs。', true],
    ['不要执行原命令，改为运行 node next.cjs。先别改，为什么会失败？', true]
  ]) {
    const run = worker();
    assert.ok(run.send(instruction).ok);
    run.live.deliver(run.live.pending());
    assert.equal(run.live.readOnly, true, instruction);
    assert.equal(run.live.isReadOnly(true), restricted, instruction);
  }
});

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

function withReceipts(run = worker()) {
  const store = { getSessions: () => [run.session] };
  const input = { ...run.payload('只保留第一个结果'), requestId: randomUUID() };
  const approvals = new Map();
  const decisions = [];
  const orchestrator = {
    activeSteering: run.live,
    pendingApprovals: approvals,
    resolveApproval(id, allowed) {
      decisions.push([id, allowed]);
      approvals.delete(id);
    },
    onPresenceChange() {},
    steerActiveRun: AgentOrchestrator.prototype.steerActiveRun
  };
  const lookup = (data = input) => readSteeringReceipt(store, data);
  const submit = (data = input) => requestSteering(store, [orchestrator], data);
  return { ...run, store, input, approvals, decisions, orchestrator, lookup, submit };
}

test('the IPC contract requires a canonical v4 request ID and exact unmodified turn and instruction text', () => {
  const { input, storage } = withReceipts();
  const valid = { ...input, requestId: '45ef23ab-43fc-44f4-8cfa-cfbaa97563df' };
  assert.equal(isSteeringRequest(valid), true);
  assert.equal(isSteeringRequest({ ...valid, instruction: '字'.repeat(4000) }), true);
  const store = { getSessions: () => assert.fail('invalid input reached session storage') };
  for (const data of [
    null,
    false,
    [],
    {},
    { ...valid, requestId: undefined },
    { ...valid, requestId: valid.requestId.toUpperCase() },
    { ...valid, requestId: valid.requestId.replace('-44f4-', '-54f4-') },
    { ...valid, requestId: valid.requestId.replace('-8cfa-', '-1cfa-') },
    { ...valid, sessionId: 'draft-foo' },
    { ...valid, assistantMessageId: 'constructor' },
    { ...valid, sessionId: 'x/y' },
    { ...valid, assistantMessageId: '' },
    { ...valid, active: true },
    ...['', ' ', ' 前导空格', '结尾空格 ', '有\0空字符', 'x'.repeat(4001), 2].map((instruction) => ({
      ...valid,
      instruction
    }))
  ]) {
    assert.equal(isSteeringRequest(data), false);
    assert.equal(requestSteering(store, [], data).ok, false);
    assert.equal(readSteeringReceipt(store, data).ok, false);
  }
  assert.equal(storage.writes.length, 0);
});

test('one durable write and one cancelled approval survive replay before and after delivery and after restart', async () => {
  const run = withReceipts();
  const { instruction, ...ids } = run.input;
  run.approvals.set('before', true);
  assert.equal(run.lookup().notFound, true);
  assert.deepEqual(run.decisions, []);
  const accepted = { ok: true, ...ids, active: true, queued: 1 };
  assert.deepEqual(run.submit(), accepted);
  assert.deepEqual(run.decisions, [['before', false]]);
  assert.equal(run.storage.writes[0][0].id, 'steer_' + ids.requestId);
  const pending = { ...accepted, recovered: true, applied: false };
  assert.deepEqual(run.lookup(), pending);
  assert.deepEqual(run.submit(), pending);
  assert.equal(run.storage.writes.length, 1);
  run.live.deliver(run.live.pending());
  const writes = run.storage.writes.length;
  const updates = run.storage.updates.length;
  run.approvals.set('after', true);
  const applied = { ...pending, applied: true, queued: 0 };
  await run.live.infer(async (signal) => {
    assert.deepEqual(run.submit(), applied);
    assert.deepEqual(run.lookup(), applied);
    assert.equal(routeSteering([run.orchestrator], run.input).recovered, true);
    assert.equal(signal.aborted, false);
  });
  assert.ok(run.approvals.has('after'));
  assert.deepEqual(run.decisions, [['before', false]]);
  assert.equal(run.storage.writes.length, writes);
  assert.equal(run.storage.updates.length, updates);
  run.live.close();
  run.message.runStatus = 'completed';
  const disk = JSON.parse(JSON.stringify(run.session));
  const restarted = { getSessions: () => [disk] };
  const terminal = { ...applied, active: false };
  assert.deepEqual(readSteeringReceipt(restarted, run.input), terminal);
  assert.deepEqual(requestSteering(restarted, [], run.input), terminal);
  assert.ok(!JSON.stringify(terminal).includes(instruction));
});

test('the same ID cannot migrate to another session, turn, resumed checkpoint or different text', () => {
  const run = withReceipts();
  run.submit();
  const other = worker('other', 'turn');
  const sessions = [run.session, other.session];
  const store = { getSessions: () => sessions };
  const resumed = worker('work', 'next', run.message.steeringNotes);
  run.session.messages.push(resumed.message);
  for (const change of [
    { sessionId: 'other' },
    { assistantMessageId: 'next' },
    { instruction: '更改文本' }
  ]) {
    const data = { ...run.input, ...change };
    const lookup = readSteeringReceipt(store, data);
    assert.equal(lookup.ok, false);
    assert.ok(!lookup.notFound);
    const result = requestSteering(store, [run.target, resumed.target, other.target], data);
    assert.deepEqual(result, lookup);
    assert.ok(!JSON.stringify(lookup).includes(run.input.instruction));
  }
  assert.deepEqual(resumed.storage.writes, []);
  assert.deepEqual(other.storage.writes, []);
  assert.equal(run.storage.writes.length, 1);
  const prior = resumed.session.messages[0];
  prior.id = run.input.assistantMessageId;
  resumed.live.deliver(resumed.live.pending());
  const receipt = readSteeringReceipt({ getSessions: () => [resumed.session] }, run.input);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.applied, true);
  assert.equal(receipt.active, false);
});

test('same text under another ID is never acknowledged by legacy adjacent deduplication', () => {
  const run = withReceipts();
  assert.equal(run.submit().ok, true);
  const other = { ...run.input, requestId: randomUUID() };
  run.approvals.set('new', true);
  assert.equal(run.submit(other).ok, false);
  assert.equal(run.lookup(other).notFound, true);
  assert.deepEqual(run.decisions, []);
  assert.equal(run.storage.writes.length, 1);
  assert.equal(run.lookup().ok, true);
  const legacy = withReceipts();
  legacy.send(legacy.input.instruction);
  assert.equal(legacy.submit().ok, false);
  assert.equal(legacy.lookup().notFound, true);
  assert.equal(legacy.storage.writes.length, 1);
});

test('a missing or ambiguous owner is not proof of non-delivery and must not dispatch another action', () => {
  const run = withReceipts();
  const orphan = { id: 'steer_' + run.input.requestId, text: run.input.instruction, createdAt: 1 };
  for (const sessions of [
    [],
    [{ ...run.session, messages: [] }],
    [{ ...run.session, messages: [run.message, run.message] }],
    [{ ...run.session, messages: [{ ...run.message, inherited: true }] }],
    [{ ...run.session, checkpoint: { steeringNotes: [orphan] } }]
  ]) {
    const store = { getSessions: () => sessions };
    for (const result of [
      readSteeringReceipt(store, run.input),
      requestSteering(store, [run.target], run.input)
    ]) {
      assert.equal(result.ok, false);
      assert.equal(result.uncertain, true);
      assert.ok(!result.notFound);
    }
  }
  assert.equal(run.storage.writes.length, 0);
  const falsePositive = { steerActiveRun: () => ({ ok: true, active: true, queued: 1 }) };
  assert.equal(requestSteering(run.store, [falsePositive], run.input).uncertain, true);
  assert.equal(run.lookup().notFound, true);
});

test('failed persistence can retry the same ID, whereas a lost acknowledgement only reads the saved note', () => {
  const run = withReceipts();
  run.storage.fail = true;
  assert.equal(run.submit().ok, false);
  assert.equal(run.lookup().notFound, true);
  assert.deepEqual(run.storage.writes, []);
  run.storage.fail = false;
  let attempts = 0;
  const lost = {
    steerActiveRun(...args) {
      attempts++;
      run.target.steerActiveRun(...args);
      throw new Error('transport failed ' + run.input.instruction);
    }
  };
  const receipt = requestSteering(run.store, [lost], run.input);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.recovered, true);
  assert.deepEqual(receipt, run.lookup());
  assert.deepEqual(requestSteering(run.store, [lost], run.input), receipt);
  assert.ok(!JSON.stringify(receipt).includes(run.input.instruction));
  assert.equal(attempts, 1);
  assert.equal(run.storage.writes.length, 1);
});

test('a standalone stop targets only this turn and its receipt never becomes an instruction on resume', () => {
  const run = withReceipts();
  let stops = 0;
  const stop = { ...run.input, instruction: '请停止当前任务！' };
  run.live.open(
    () => assert.fail('stop became a model instruction'),
    () => {
      stops++;
      assert.equal(run.storage.writes.at(-1)[0].control, 'stop');
      run.task.abort();
    }
  );
  assert.equal(run.submit({ ...stop, assistantMessageId: 'other' }).ok, false);
  assert.equal(stops, 0);
  assert.equal(run.submit(stop).applied, true);
  assert.equal(run.submit(stop).applied, true);
  assert.equal(stops, 1);
  const old = run.storage.writes.at(-1);
  const restarted = worker('work', 'next', old);
  assert.equal(restarted.live.injection(), '');
  assert.equal(restarted.live.prompt('原始任务'), '原始任务');
  assert.equal(priorInstructions(run.message), '');
  assert.deepEqual(restarted.live.pending(), []);
});

test('a stop can still be delivered with eight pending corrections and leaves those notes intact', () => {
  const run = worker();
  for (let i = 0; i < 8; i++) assert.equal(run.send('更正' + i).ok, true);
  let stopped = false;
  run.live.open(undefined, () => {
    stopped = true;
  });
  assert.equal(run.send('第九个要求').ok, false);
  assert.equal(run.send('Stop this task.').ok, true);
  assert.ok(stopped);
  assert.equal(run.live.pending().length, 8);
});

test('targeted changes, quotes, examples, and questions do not stop an entire turn', () => {
  const run = worker();
  const seen = [];
  run.live.open(
    (text, id) => seen.push({ text, id }),
    () => assert.fail('unrelated text stopped the entire turn')
  );
  for (const note of [
    '只停止测试',
    '不要停止',
    '“停止”',
    '如果停止呢？',
    '停止当前脚本',
    'stop npm test',
    'Please stop?'
  ]) {
    assert.equal(run.send(note).ok, true);
    assert.equal(seen.at(-1).text, note);
    assert.equal(seen.at(-1).id, run.storage.writes.at(-1).at(-1).id);
  }
});
