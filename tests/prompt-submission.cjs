const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-submission-'));
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
const outfile = path.join(dir, 'sender.cjs');
buildSync({
  entryPoints: [path.resolve(__dirname, '../src/preload/promptSubmission.ts')],
  bundle: true,
  platform: 'node',
  outfile
});
const { createPromptSender } = require(outfile);
const draft = 'workbench:a';
const params = { sessionId: 'a', prompt: '发出这份报告', mode: 'auto' };
const send = 'pilot:send-prompt';
const lookup = 'pilot:prompt-receipt';
const checkpoint = 'pilot:turn-checkpoint-record';
const missing = { ok: false, notFound: true };
const ack = ({ requestId, sessionId }) => ({
  ok: true,
  requestId,
  sessionId,
  executionId: 'job-' + requestId
});
const found = (input) => ({ ...ack(input), recovered: true, status: 'completed' });

function fixture(...steps) {
  const channels = [];
  const ids = [];
  const submit = createPromptSender(
    async (channel, input) => {
      channels.push(channel);
      if (channel === checkpoint) return true;
      ids.push(input.requestId);
      const result = steps.shift();
      return typeof result === 'function' ? result(input) : result;
    },
    15,
    15
  );
  return { submit, channels, ids };
}

test('a lost response is recovered once, then an intentional identical task gets a fresh ID', async () => {
  const { submit, channels, ids } = fixture(undefined, found, ack);
  const result = await submit(params, draft);
  assert.equal(result.recovered, true);
  assert.match(result.requestId, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  assert.equal(ids[0], ids[1]);
  assert.notEqual((await submit(params, draft)).executionId, result.executionId);
  assert.deepEqual(channels, [checkpoint, send, lookup, checkpoint, send]);
});

test('checkOnly never dispatches, and only explicit retry after a miss reuses the ID', async () => {
  const { submit, channels, ids } = fixture(undefined, missing, missing, missing, ack);
  for (const key of [draft, undefined]) assert.equal((await submit(params, key, true)).ok, false);
  assert.deepEqual(channels, []);
  assert.equal((await submit(params, draft)).uncertain, true);
  assert.equal((await submit({ ...params, prompt: '另一条消息' }, draft, true)).ok, false);
  assert.equal((await submit(params, draft, true)).uncertain, true);
  assert.deepEqual(channels, [checkpoint, send, lookup, lookup]);
  assert.equal((await submit({ mode: 'auto', prompt: params.prompt, sessionId: 'a' }, draft)).ok, true);
  assert.deepEqual(channels, [checkpoint, send, lookup, lookup, lookup, send]);
  assert.equal(new Set(ids).size, 1);
});

test('timeout checks storage first, a lookup timeout cannot authorize a resend, and late replies stay stale', async () => {
  const late = Promise.withResolvers();
  const { submit, channels, ids } = fixture(late.promise, missing, new Promise(() => {}), found, ack);
  assert.equal((await submit(params, draft)).uncertain, true);
  assert.deepEqual(channels, [checkpoint, send, lookup]);
  assert.equal((await submit(params, draft)).uncertain, true);
  late.resolve(ack({ ...params, requestId: ids[0] }));
  await Promise.resolve();
  assert.equal((await submit(params, draft, true)).recovered, true);
  assert.deepEqual(channels, [checkpoint, send, lookup, lookup, lookup]);
  assert.equal(new Set(ids).size, 1);
  assert.notEqual((await submit(params, draft)).requestId, ids[0]);
});

test('parallel clicks share a delivery but different drafts and changed prompts do not', async () => {
  const { submit, channels, ids } = fixture(ack, ack, ack);
  const [first, duplicate] = await Promise.all([
    submit(params, draft),
    submit(params, draft),
    submit(params, 'workbench:b'),
    submit({ ...params, prompt: '另一个目标' }, draft)
  ]);
  assert.deepEqual(first, duplicate);
  assert.equal(new Set(ids).size, 3);
  assert.deepEqual(channels, [checkpoint, send, checkpoint, send, checkpoint, send]);
});

test('foreign session, mismatched request or mismatched snapshot never confirms the original draft', async () => {
  const { submit, channels } = fixture(
    (input) => ({ ...ack(input), sessionId: 'b' }),
    (input) => ({ ...found(input), requestId: 'foreign' }),
    (input) => ({ ...found(input), session: { id: 'b', messages: [] } }),
    found
  );
  assert.equal((await submit(params, draft)).uncertain, true);
  assert.equal((await submit(params, draft)).uncertain, true);
  assert.equal((await submit(params, draft, true)).recovered, true);
  assert.deepEqual(channels, [checkpoint, send, lookup, lookup, lookup]);
});

test('deleted sessions remain registered without recreating the task', async () => {
  const deleted = (input) => ({ ...found(input), sessionMissing: true });
  const { submit, channels } = fixture(undefined, deleted, deleted);
  for (let i = 0; i < 2; i++) {
    const result = await submit(params, draft);
    assert.equal(result.ok, false);
    assert.match(result.error, /会话已删除/);
  }
  assert.deepEqual(channels, [checkpoint, send, lookup, lookup]);
});

test('read-only planning never records a rewind checkpoint', async () => {
  const { submit, channels } = fixture(ack, ack);
  assert.equal((await submit({ ...params, mode: 'plan' }, draft)).ok, true);
  assert.equal((await submit({ ...params, prompt: '/plan 安排交付' }, draft)).ok, true);
  assert.deepEqual(channels, [send, send]);
});

test('a restored workbench draft finds the original task after the sender loses its in-memory state', async () => {
  const requestId = crypto.randomUUID();
  const first = fixture(undefined, missing);
  assert.equal((await first.submit(params, draft, false, { requestId, recover: false })).uncertain, true);
  assert.deepEqual(first.channels, [checkpoint, send, lookup]);
  assert.deepEqual(first.ids, [requestId, requestId]);
  for (const checkOnly of [false, true]) {
    const restarted = fixture(found);
    const receipt = await restarted.submit(params, draft, checkOnly, { requestId, recover: true });
    assert.equal(receipt.executionId, 'job-' + requestId);
    assert.equal(receipt.recovered, true);
    assert.deepEqual(restarted.channels, [lookup]);
    assert.deepEqual(restarted.ids, [requestId]);
  }
});

test('after restart only an explicit retry following a confirmed miss may dispatch the saved ID', async () => {
  const identity = { requestId: crypto.randomUUID(), recover: true };
  const query = fixture(missing);
  await query.submit(params, draft, true, { ...identity, recover: false });
  assert.deepEqual(query.channels, [lookup]);
  const { submit, channels, ids } = fixture(missing, missing, ack);
  assert.equal((await submit(params, draft, true, identity)).uncertain, true);
  assert.deepEqual(channels, [lookup]);
  assert.equal((await submit(params, draft, false, identity)).requestId, identity.requestId);
  assert.deepEqual(channels, [lookup, lookup, send]);
  assert.deepEqual(ids, [identity.requestId, identity.requestId, identity.requestId]);
  for (const response of [
    undefined,
    { ok: false, notFound: 'true' },
    { ok: false, notFound: true, uncertain: true },
    (input) => ({ ...found(input), sessionId: 'another' }),
    (input) => ({ ...found(input), requestId: crypto.randomUUID() }),
    (input) => ({ ...found(input), sessionMissing: true })
  ]) {
    const restarted = fixture(response);
    assert.equal((await restarted.submit(params, draft, false, identity)).ok, false);
    assert.deepEqual(restarted.channels, [lookup]);
  }
});

test('persisted requests isolate different IDs and drafts while coalescing the same in-flight attempt', async () => {
  const one = { requestId: crypto.randomUUID(), recover: true };
  const two = { requestId: crypto.randomUUID(), recover: true };
  const { submit, channels, ids } = fixture(found, found, found);
  const [first, duplicate, second] = await Promise.all([
    submit(params, draft, false, one),
    submit(params, draft, true, one),
    submit(params, draft, false, two),
    submit(params, 'workbench:b', true, one)
  ]);
  assert.deepEqual(first, duplicate);
  assert.notEqual(first.executionId, second.executionId);
  assert.deepEqual(channels, [lookup, lookup, lookup]);
  assert.deepEqual(ids, [one.requestId, two.requestId, one.requestId]);
});

test('malformed recovery metadata fails closed and the original raw transport still passes through', async () => {
  const requestId = crypto.randomUUID();
  const valid = { requestId, recover: true };
  const { submit, channels, ids } = fixture(ack);
  for (const value of [
    null,
    [],
    Object.create(valid),
    { requestId },
    { ...valid, recover: 'false' },
    { ...valid, extra: true },
    { ...valid, requestId: ' ' + requestId },
    { ...valid, requestId: requestId.slice(0, 14) + '3' + requestId.slice(15) }
  ]) {
    assert.equal((await submit(params, draft, false, value)).ok, false);
  }
  assert.equal((await submit(params, undefined, false, valid)).ok, false);
  assert.equal((await submit({ ...params, requestId }, draft, false, valid)).ok, false);
  assert.equal((await submit(params, draft, 'false', valid)).ok, false);
  assert.deepEqual(channels, []);
  assert.equal((await submit({ ...params, requestId })).ok, true);
  assert.deepEqual(channels, [send]);
  assert.deepEqual(ids, [requestId]);
});
