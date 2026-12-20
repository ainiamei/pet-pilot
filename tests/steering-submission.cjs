const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-steering-submission-'));
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
const outfile = path.join(dir, 'steering.cjs');
buildSync({
  stdin: {
    contents: [
      "export { createSteeringSender } from './src/preload/steeringSubmission';",
      "export { LiveSteering, requestSteering, readSteeringReceipt } from './src/main/agent/liveSteering';"
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '..'),
    loader: 'ts'
  },
  bundle: true,
  platform: 'node',
  outfile
});
const { createSteeringSender, LiveSteering, requestSteering, readSteeringReceipt } = require(outfile);
const send = 'pilot:steer-run';
const lookup = 'pilot:steer-receipt';
const request = {
  sessionId: 'one',
  assistantMessageId: 'reply',
  instruction: '先核对文件，保留原有公式。',
  requestId: randomUUID()
};
const { sessionId, assistantMessageId, requestId } = request;
const accepted = { ok: true, active: true, queued: 1, sessionId, assistantMessageId, requestId };
const recovered = { ...accepted, active: false, queued: 0, recovered: true, applied: true };
const missing = { ok: false, notFound: true, error: 'private_main_error' };
const throws = () => {
  throw new Error('private_main_error');
};

function fixture(...steps) {
  const calls = [];
  const submit = createSteeringSender(
    (channel, input) => {
      calls.push([channel, structuredClone(input)]);
      const step = steps.shift();
      return typeof step === 'function' ? step(input) : Promise.resolve(step);
    },
    20,
    20
  );
  const run = (checkOnly = false, changes = {}) => {
    const item = { ...request, ...changes };
    return submit(item.sessionId, item.instruction, item.assistantMessageId, item.requestId, checkOnly);
  };
  const verify = (...channels) =>
    assert.deepEqual(
      calls,
      channels.map((channel) => [channel, request])
    );
  return { run, verify };
}

function uncertain(result) {
  assert.equal(result.ok, false);
  assert.equal(result.uncertain, true);
  assert.equal(result.notFound, undefined);
  assert.doesNotMatch(JSON.stringify(result), /private_main_error|先核对文件/);
}

test('only valid original-turn requests reach the bridge', async () => {
  const { run, verify } = fixture();
  for (const changes of [
    { sessionId: '' },
    { assistantMessageId: '../other' },
    { requestId: 'invalid' },
    { instruction: '' },
    { instruction: '  ' },
    { instruction: 'x'.repeat(4001) },
    { instruction: 'hidden\u0000' }
  ]) {
    for (const checkOnly of [false, true]) assert.equal((await run(checkOnly, changes)).ok, false);
  }
  assert.equal((await run('false')).ok, false);
  verify();
});

test('an explicit success or refusal is final and does not trigger a lookup', async () => {
  const refused = { ok: false, error: '这轮任务已经结束。' };
  const { run, verify } = fixture(accepted, refused, recovered);
  assert.deepEqual(await run(), accepted);
  assert.deepEqual(await run(), refused);
  assert.deepEqual(await run(), recovered);
  verify(send, send, send);
});

test('concurrent clicks share only an identical request while an explicit check stays read-only', async () => {
  const pending = Promise.withResolvers();
  const { run, verify } = fixture(pending.promise, recovered);
  const first = run();
  const duplicate = run();
  for (const changes of [
    { sessionId: 'two' },
    { assistantMessageId: 'other' },
    { instruction: '另一条要求' }
  ]) {
    assert.equal((await run(false, changes)).ok, false);
  }
  assert.deepEqual(await run(true), recovered);
  pending.resolve(accepted);
  assert.deepEqual(await first, accepted);
  assert.deepEqual(await duplicate, accepted);
  verify(send, lookup);
});

test('lost and delayed acknowledgements recover the same instruction without another write', async () => {
  const late = Promise.withResolvers();
  for (const step of [
    throws,
    async () => throws(),
    undefined,
    late.promise,
    (input) => {
      input.instruction = '已改变的内容';
      return Promise.resolve(undefined);
    }
  ]) {
    const { run, verify } = fixture(step, recovered);
    assert.deepEqual(await run(), recovered);
    verify(send, lookup);
  }
  late.reject(new Error('private_main_error'));
  await new Promise((resolve) => setImmediate(resolve));
});

test('a malformed or foreign success must never confirm the instruction on send or lookup', async () => {
  for (const change of [
    { ok: 1 },
    { requestId: randomUUID() },
    { sessionId: 'other' },
    { assistantMessageId: 'other' },
    { queued: '1' },
    { queued: -1 },
    { queued: 0.5 },
    { queued: Number.MAX_SAFE_INTEGER + 1 },
    { active: 1 },
    { active: undefined },
    { recovered: 'yes' },
    { applied: 0 },
    { error: 'private_main_error' },
    { uncertain: true },
    { instruction: request.instruction }
  ]) {
    const { run, verify } = fixture({ ...accepted, ...change }, { ...recovered, ...change });
    uncertain(await run());
    verify(send, lookup);
  }
  for (const value of [
    null,
    [],
    Object.create(accepted),
    { ...accepted, active: false },
    { ok: false, error: 'private_main_error', uncertain: true },
    { ok: false, error: '' },
    { ok: false, error: 'private_main_error', requestId: randomUUID() },
    {
      get ok() {
        throw new Error('private_main_error');
      }
    }
  ]) {
    const { run, verify } = fixture(value, recovered);
    assert.deepEqual(await run(), recovered);
    verify(send, lookup);
  }
});

test('unknown submissions remain uncertain after misses, malformed lookups, transport errors or timeouts', async () => {
  for (const step of [
    missing,
    accepted,
    { ...recovered, recovered: false },
    throws,
    async () => throws(),
    { ok: false, error: 'private_main_error' },
    new Promise(() => {})
  ]) {
    const { run, verify } = fixture(undefined, step);
    uncertain(await run());
    verify(send, lookup);
  }
});

test('a restarted sender can only check the saved request and does not expose lookup errors', async () => {
  const { run, verify } = fixture(
    missing,
    throws,
    { ...missing, uncertain: true },
    { ...recovered, assistantMessageId: 'old' },
    recovered
  );
  const absent = await run(true);
  assert.equal(absent.ok, false);
  assert.equal(absent.notFound, true);
  assert.doesNotMatch(absent.error, /private_main_error/);
  for (let i = 0; i < 3; i++) uncertain(await run(true));
  assert.deepEqual(await run(true), recovered);
  verify(lookup, lookup, lookup, lookup, lookup);
});

test('a persisted note is found after losing both IPC responses and restarting without a second delivery', async () => {
  const message = { id: assistantMessageId, role: 'assistant', runStatus: 'running' };
  const session = { id: sessionId, messages: [message] };
  const writes = [];
  const note = new LiveSteering(
    session,
    message,
    new AbortController().signal,
    () => {
      writes.push(JSON.stringify(session));
    },
    () => {}
  );
  note.open();
  const worker = { steerActiveRun: (...args) => note.submit(...args) };
  const store = { getSessions: () => [session] };
  const first = fixture((input) => {
    requestSteering(store, [worker], input);
    throw new Error('private_main_error');
  }, throws);
  uncertain(await first.run());
  first.verify(send, lookup);
  assert.equal(writes.length, 1);
  const saved = JSON.parse(writes[0]);
  const [reply] = saved.messages;
  assert.equal(reply.steeringNotes.length, 1);
  assert.equal(reply.steeringNotes[0].text, request.instruction);
  reply.runStatus = 'stopped';
  delete reply.acceptsSteering;
  const restarted = fixture(async (input) => readSteeringReceipt({ getSessions: () => [saved] }, input));
  assert.deepEqual(await restarted.run(true), {
    ...accepted,
    active: false,
    recovered: true,
    applied: false
  });
  restarted.verify(lookup);
  assert.equal(writes.length, 1);
});
