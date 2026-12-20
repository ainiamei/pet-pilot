const assert = require('node:assert/strict');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');
const { buildSync } = require('esbuild');
const { resolve } = require('node:path');

const source = buildSync({
  stdin: {
    contents: `export {TaskAlerts} from './src/main/agent/taskAlerts';
      export * from './src/renderer/workbench/taskResults';
      export {taskKey} from './src/renderer/workbench/taskInbox';`,
    loader: 'ts',
    resolveDir: resolve(__dirname, '..')
  },
  platform: 'node',
  bundle: true,
  write: false
});
const compiled = { exports: {} };
compileFunction(source.outputFiles[0].text, ['module'])(compiled);
const { TaskAlerts, collectResults, resultCandidates, readTargets, threadActivity, taskKey } =
  compiled.exports;
const results = (sessions, tasks) => collectResults(sessions, resultCandidates(tasks));
function result(id, sessionId = 'owner') {
  return {
    id,
    sessionId,
    updatedAt: 1,
    status: 'completed',
    source: 'chat',
    lane: 'background',
    outcome: { id: 'outcome-' + id, messageId: 'reply-' + id, unread: true },
    detail: 'secret reasoning',
    label: 'secret label'
  };
}
function session(task) {
  return {
    id: task.sessionId,
    title: '同名',
    createdAt: 1,
    messages: [
      { id: 'ask', role: 'user', content: 'secret prompt' },
      {
        id: task.outcome.messageId,
        role: 'assistant',
        executionId: task.id,
        runStatus: 'completed',
        content: 'secret reply',
        artifacts: ['secret file']
      }
    ]
  };
}

test('The result view binds each task and duplicate session title to its own message and omits the raw content', () => {
  const a = result('first', 'a');
  const b = result('second', 'b');
  const one = session(a);
  const two = session(b);
  two.messages[1].runStatus = 'answered';
  two.messages[1].id = one.messages[1].id;
  b.outcome.messageId = one.messages[1].id;
  one.messages.push({ id: 'next', role: 'user' }, { id: 'other', role: 'assistant', executionId: 'third' });
  const rows = results([one, two], [a, b]);
  assert.notEqual(rows[0].title, rows[1].title);
  assert.equal(results([two, one], [a, b])[0].title, rows[0].title);
  assert.deepEqual(
    rows.map((row) => [row.sessionId, row.kind, row.messageId]),
    [
      ['a', 'completed', 'reply-first'],
      ['b', 'answered', 'reply-first']
    ]
  );
  assert.match(rows[0].info, /第 1 轮/);
  assert.match(rows[0].info, /1 个文件/);
  assert.doesNotMatch(JSON.stringify(rows), /secret/);
  assert.deepEqual(readTargets(rows), [
    { id: a.id, sessionId: 'a', outcomeId: a.outcome.id },
    { id: b.id, sessionId: 'b', outcomeId: b.outcome.id }
  ]);
  a.outcome.unread = false;
  const [ack] = results([one], [a]);
  assert.equal(taskKey(ack), taskKey(rows[0]));
  assert.deepEqual(readTargets([ack]), []);
  a.outcome.id = 'later';
  assert.notEqual(taskKey(results([one], [a])[0]), taskKey(ack));
});

test('A lost, inherited, ambiguous or still streaming reply cannot be linked or represented as verified', () => {
  const a = result('first');
  for (const changes of [
    { inherited: true },
    { role: 'user' },
    { runStatus: 'running' },
    { executionId: 'other' },
    { id: 'later' }
  ]) {
    const s = session(a);
    Object.assign(s.messages[1], changes);
    const [item] = results([s], [a]);
    assert.equal(item.kind, 'unverified');
    assert.equal(item.messageId, undefined);
  }
  const s = session(a);
  s.messages.push({ ...s.messages[1] });
  assert.equal(results([s], [a])[0].messageId, undefined);
  assert.deepEqual(results([], [a]), []);
  for (const overrides of [
    { outcome: undefined },
    { status: 'running' },
    { status: 'cancelled' },
    { status: 'waiting' }
  ]) {
    assert.deepEqual(results([s], [{ ...a, ...overrides }]), []);
  }
  const failed = { ...a, status: 'failed', outcome: { ...a.outcome, messageId: undefined } };
  const [orphan] = results([s], [failed]);
  assert.equal(orphan.kind, 'failed');
  assert.equal(orphan.messageId, undefined);
  assert.doesNotMatch(orphan.info, /secret/);
  failed.detail = '任务目录已变更。请核对目录后重新派单。';
  assert.match(results([s], [failed])[0].info, /工作目录已变更/);
});

test('Recent history keeps all unread results beyond fifty newer items and prioritizes active approvals', () => {
  const task = result('old');
  const s = session(task);
  const history = Array.from({ length: 65 }, (_, i) => {
    const job = result('recent' + i);
    job.updatedAt = 100 + i;
    job.outcome.unread = false;
    s.messages.push(session(job).messages[1]);
    return job;
  });
  const rows = results([s], [...history, task]);
  assert.equal(rows.length, 51);
  assert.equal(rows[0].id, 'recent64');
  assert.equal(readTargets(rows).length, 1);
  const active = { kind: 'running', sessionId: s.id };
  const approval = { ...active, kind: 'approval' };
  assert.equal(threadActivity([active], rows).get(s.id).id, 'old');
  assert.equal(threadActivity([approval, active], rows).get(s.id), approval);
  assert.equal(threadActivity([active], rows.slice(0, 50)).get(s.id), active);
});

function notifications(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const fixture = { enabled: true, opened: 0, calls, tick: () => t.mock.timers.tick(700) };
  fixture.alerts = new TaskAlerts(
    () => fixture.enabled,
    (body, open) => {
      const call = { body, open, closed: false };
      calls.push(call);
      return () => {
        call.closed = true;
      };
    },
    () => fixture.opened++
  );
  return fixture;
}
test('No startup flood, no replay when enabled later, and no notification after focus returns', (t) => {
  const f = notifications(t);
  const old = result('old');
  f.alerts.updateTasks([old]);
  f.tick();
  f.enabled = false;
  const hidden = result('disabled');
  f.alerts.updateTasks([old, hidden]);
  f.enabled = true;
  f.alerts.updateTasks([old, hidden]);
  f.tick();
  f.alerts.updateTasks([old, hidden, result('new')]);
  f.enabled = false;
  f.tick();
  assert.deepEqual(f.calls, []);
});

test('Burst alerts are generic, deduplicated, clickable once and disarmed after reading', (t) => {
  const f = notifications(t);
  const a = result('secret id');
  const b = { ...result('b'), status: 'failed' };
  f.alerts.updateTasks([]);
  f.alerts.updateTasks([a]);
  f.alerts.updateTasks([a, b]);
  f.tick();
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].body, /2 项/);
  assert.doesNotMatch(f.calls[0].body, /secret|owner/);
  f.alerts.updateTasks([a, b]);
  f.tick();
  assert.equal(f.calls.length, 1);
  f.calls[0].open();
  f.calls[0].open();
  assert.equal(f.opened, 1);
  assert.equal(f.calls[0].closed, true);
  const next = result('fresh');
  f.alerts.updateTasks([a, b, next]);
  f.tick();
  assert.equal(f.calls.length, 2);
  next.outcome.unread = false;
  f.alerts.updateTasks([a, b, next]);
  f.calls[1].open();
  assert.equal(f.calls[1].closed, true);
  assert.equal(f.opened, 1);
});
test('Suppressed cancelled waits and outdated approvals cannot bring back old requests', (t) => {
  const f = notifications(t);
  const waiting = { ...result('one'), status: 'waiting', checkpointMessageId: 'gate', queueVersion: 'v1' };
  f.alerts.updateTasks([]);
  f.alerts.updateTasks([waiting]);
  f.alerts.updateTasks([{ ...waiting, status: 'cancelled' }]);
  f.tick();
  assert.equal(f.calls.length, 0);
  f.alerts.updateTasks([{ ...waiting, queueVersion: 'v2' }]);
  f.tick();
  assert.match(f.calls[0].body, /接管/);
  const request = {
    phase: 'approval_needed',
    sessionId: 'owner',
    pendingApproval: { sessionId: 'owner', id: 'secret', executionId: 'two', detail: 'secret' }
  };
  f.alerts.updateTasks([{ ...waiting, status: 'running' }]);
  f.alerts.updatePresence(request);
  f.tick();
  assert.equal(f.calls.length, 1);
  f.alerts.updateTasks([{ ...waiting, status: 'running', id: 'two' }]);
  f.tick();
  assert.equal(f.calls.length, 2);
  assert.match(f.calls[1].body, /审批/);
  assert.doesNotMatch(f.calls[1].body, /secret/);
  f.alerts.updatePresence({ phase: 'idle' });
  f.calls[1].open();
  assert.equal(f.opened, 0);
});
test('Notification failures never stop the queue or make old results new', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0;
  const alerts = new TaskAlerts(
    () => true,
    () => {
      attempts++;
      throw Error('OS denied');
    },
    () => assert.fail('unexpected open')
  );
  alerts.updateTasks([]);
  for (let i = 0; i < 2; i++) {
    alerts.updateTasks([result('error')]);
    t.mock.timers.tick(700);
  }
  assert.equal(attempts, 1);
});
