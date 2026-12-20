const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { setImmediate: nextTick } = require('node:timers/promises');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-results-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));

// Exercise the production IPC guard and preload method without starting Electron.
function section(file, start, end) {
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, start);
  return source.slice(from, to);
}
const main = 'src/main/index.ts';
const bundle = path.join(scratch, 'results.cjs');
buildSync({
  stdin: {
    contents: [
      "import path from 'node:path'; import { pathToFileURL } from 'node:url';",
      "export { DurableTasks } from './src/main/agent/durableTasks';",
      'export function register(ipcMain,workbenchWindow,durableTasks) {const app={isPackaged:true};',
      section(main, 'const fromWorkbench =', 'const draftAccessDenied ='),
      section(
        main,
        "ipcMain.handle('pilot:mark-task-results-read'",
        "ipcMain.handle('pilot:get-queued-turns'"
      ),
      'return workbenchPage;}',
      'export function preload(ipcRenderer) { return {',
      section('src/preload/index.ts', 'markTaskResultsRead:', 'getQueuedTurns:'),
      '};}'
    ].join('\n'),
    loader: 'ts',
    resolveDir: root
  },
  outfile: bundle,
  platform: 'node',
  bundle: true
});
const { DurableTasks, register, preload } = require(bundle);
const target = ({ id, sessionId, outcome }) => ({ id, sessionId, outcomeId: outcome.id });
const reply = (job, runStatus, extra = {}) => ({
  id: randomUUID(),
  role: 'assistant',
  executionId: job.id,
  runStatus,
  content: 'private reply',
  ...extra
});

function fixture(t, run) {
  const dir = fs.mkdtempSync(path.join(scratch, 'case-'));
  const file = path.join(dir, 'tasks.json');
  const sessions = new Map();
  const calls = [];
  const updates = [];
  const deps = {
    session: (id) => sessions.get(id),
    changed: (rows) => updates.push(rows),
    available: () => true,
    stop() {
      assert.fail('reading a result must not stop any worker');
    },
    async execute(job) {
      calls.push(job.id);
      const session = sessions.get(job.sessionId);
      if (run) return run(job, session);
      session.messages.push(reply(job, 'completed'));
      return session;
    }
  };
  let queue;
  function restart() {
    queue?.close();
    queue = new DurableTasks(file, deps);
  }
  restart();
  t.after(() => queue.close());
  const disk = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const row = (job) => queue.list().find((item) => item.id === job.id);
  function add(sessionId, mode = 'auto') {
    if (!sessions.has(sessionId)) sessions.set(sessionId, { id: sessionId, messages: [], workspaceDir: dir });
    return queue.enqueue({
      sessionId,
      mode,
      label: 'local fixture',
      prompt: 'private prompt',
      source: 'chat',
      workspaceDir: dir
    });
  }
  return {
    get queue() {
      return queue;
    },
    calls,
    updates,
    sessions,
    add,
    row,
    disk,
    restart,
    pump: async () => {
      queue.drain();
      await nextTick();
    },
    load(rows) {
      fs.writeFileSync(file, JSON.stringify(rows));
      restart();
    },
    blockWrites() {
      fs.renameSync(file, file + '.saved');
      fs.mkdirSync(file);
      return () => {
        fs.rmdirSync(file);
        fs.renameSync(file + '.saved', file);
      };
    }
  };
}

test('new results bind the last reply of this execution and never publish its content', async (t) => {
  const f = fixture(t, (job, session) => {
    session.messages.push(
      reply(job, 'failed'),
      reply(job, 'answered', { id: 'answer' }),
      reply(job, 'completed', { executionId: 'neighbour' }),
      reply(job, 'completed', { role: 'user' })
    );
    return session;
  });
  const job = f.add('one', 'chat');
  assert.equal(f.row(job).outcome, undefined);
  await f.pump();
  const row = f.row(job);
  assert.equal(row.status, 'completed');
  assert.match(row.outcome.id, /^[a-f0-9-]{36}$/);
  assert.deepEqual(row.outcome, { id: row.outcome.id, messageId: 'answer', unread: true });
  assert.notEqual(row.outcome.id, job.id);
  assert.notEqual(row.outcome.id, f.disk()[0].queueVersion);
  assert.deepEqual(f.updates.at(-1), [row]);
  assert.doesNotMatch(JSON.stringify(f.updates), /private/);
  f.updates.at(-1)[0].outcome.unread = false;
  assert.equal(f.row(job).outcome.unread, true);
  f.restart();
  assert.deepEqual(f.row(job), row);
  const [saved] = f.disk();
  assert.equal(f.queue.markTaskResultsRead([target(row)]), true);
  assert.deepEqual(f.disk(), [{ ...saved, outcome: { ...saved.outcome, unread: false } }]);
  const updates = f.updates.length;
  assert.equal(f.queue.markTaskResultsRead([target(row), target(row)]), true);
  assert.equal(f.updates.length, updates);
  f.restart();
  assert.deepEqual(f.row(job).outcome, { ...row.outcome, unread: false });
  assert.deepEqual(f.calls, [job.id]);
});

test('a mixed batch reads only displayed versions and never newer or cross-session results', async (t) => {
  const f = fixture(t);
  const first = f.add('one');
  const second = f.add('two');
  await f.pump();
  await f.pump();
  const a = target(f.row(first)),
    b = target(f.row(second));
  const later = f.add('one');
  await f.pump();
  const untouched = f.row(later);
  const updates = f.updates.length;
  const read = (targets) => f.queue.markTaskResultsRead(targets);
  for (const invalid of [
    undefined,
    null,
    [],
    [null],
    [a, {}],
    [{ ...a, outcomeId: 1 }],
    [{ ...a, sessionId: b.sessionId }],
    [{ ...a, id: b.id }],
    [{ ...a, outcomeId: b.outcomeId }]
  ]) {
    assert.equal(read(invalid), false);
  }
  assert.equal(f.updates.length, updates);
  assert.equal(read([a, a, { ...b, outcomeId: randomUUID() }]), false);
  assert.equal(f.updates.length, updates + 1);
  assert.equal(f.row(first).outcome.unread, false);
  assert.equal(f.row(second).outcome.unread, true);
  assert.equal(read([a, b]), true);
  assert.deepEqual(f.row(later), untouched);
  assert.equal(read([a, b, target(untouched)]), true);
  assert.equal(
    f.queue.list().some((row) => row.outcome.unread),
    false
  );
  assert.equal(f.calls.length, 3);
});

test('no reply and foreign replies do not produce a link to an unrelated message', async (t) => {
  const f = fixture(t, (job, session) => {
    if (job.sessionId === 'thrown') throw Error('worker unavailable');
    session.messages.push(reply(job, 'failed', { id: 'error' }));
    if (job.sessionId === 'foreign') return { ...session, id: 'someone-else' };
    return session;
  });
  const missing = f.add('missing');
  f.sessions.delete('missing');
  const thrown = f.add('thrown');
  const foreign = f.add('foreign');
  const failed = f.add('failed');
  for (const job of [missing, thrown, foreign, failed]) {
    await f.pump();
    const row = f.row(job);
    assert.equal(row.status, 'failed');
    assert.equal(row.outcome.unread, true);
    assert.equal(row.outcome.messageId, job === failed ? 'error' : undefined);
    assert.equal(f.queue.markTaskResultsRead([target(row)]), true);
  }
  assert.deepEqual(f.calls, [thrown.id, foreign.id, failed.id]);
});

test('waiting, cancellation, and automatic retry are not unread results', async (t) => {
  const f = fixture(t, (job, session) => {
    if (job.sessionId === 'waiting') {
      const message = reply(job, 'awaiting_user');
      session.messages.push(message);
      session.checkpoint = { assistantMessageId: message.id, actionAttempted: true };
    } else if (!job.retries) {
      session.messages.push(reply(job, 'failed', { retryable: true }));
    } else throw Error('no new reply');
    return session;
  });
  const waiting = f.add('waiting');
  const retry = f.add('retry');
  await f.pump();
  assert.equal(f.row(waiting).status, 'waiting');
  assert.equal(f.row(waiting).outcome, undefined);
  assert.equal(f.queue.cancel(waiting.id), true);
  await f.pump();
  assert.equal(f.row(retry).status, 'queued');
  assert.ok(f.queue.list().every((row) => !row.outcome));
  f.load(f.disk().map((row) => ({ ...row, retryAt: 0 })));
  await f.pump();
  assert.equal(f.row(waiting).outcome, undefined);
  assert.equal(f.row(retry).status, 'failed');
  assert.equal(f.row(retry).outcome.unread, true);
  assert.equal(f.row(retry).outcome.messageId, undefined);
  assert.equal(f.calls.length, 3);
});

test('startup creates results once for recovered executions and leaves historical rows alone', (t) => {
  const f = fixture(t);
  const finished = f.add('finished');
  const crashed = f.add('crashed');
  const stopped = f.add('stopped');
  const history = f.add('history');
  const stale = f.add('stale');
  const damaged = f.add('damaged');
  const old = { id: randomUUID(), unread: true, messageId: 'obsolete' };
  f.sessions.get('finished').messages.push(reply(finished, 'completed', { id: 'restored' }));
  f.sessions.get('crashed').messages.push(reply(crashed, 'failed', { id: 'failed-reply' }));
  f.sessions.get('stopped').messages.push(reply(stopped, 'stopped'));
  f.load(
    f.disk().map((row) => {
      if (row.id === history.id) return { ...row, status: 'completed' };
      if (row.id === stale.id) return { ...row, status: 'failed' };
      if (row.id === damaged.id) return { ...row, status: 'failed', outcome: { unread: 'bad' } };
      return { ...row, status: 'running', outcome: old };
    })
  );
  for (const job of [history, stale, stopped, damaged]) assert.equal(f.row(job).outcome, undefined);
  assert.equal(f.row(finished).outcome.messageId, 'restored');
  assert.equal(f.row(crashed).outcome.messageId, 'failed-reply');
  assert.notEqual(f.row(finished).outcome.id, old.id);
  assert.equal(f.queue.markTaskResultsRead([target({ ...finished, outcome: old })]), false);
  const before = f.queue.list();
  f.restart();
  assert.deepEqual(f.queue.list(), before);
  assert.deepEqual(f.calls, []);
});

test('a large batch is committed once and published without saved message bodies', (t) => {
  const f = fixture(t);
  const base = f.add('batch');
  f.load(
    Array.from({ length: 1200 }, () => ({
      ...base,
      id: randomUUID(),
      status: 'completed',
      outcome: { id: randomUUID(), unread: true, body: 'private reply' }
    }))
  );
  const rows = f.queue.list();
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  const updates = f.updates.length;
  assert.equal(f.queue.markTaskResultsRead(rows.map(target)), true);
  assert.equal(f.updates.length, updates + 1);
  assert.ok(f.disk().every((row) => row.outcome.unread === false));
  assert.deepEqual(f.calls, []);
});

test('a result save retry preserves concurrent reads without dispatching the worker twice', async (t) => {
  let release;
  const f = fixture(t, async (job, session) => {
    if (job.sessionId === 'second')
      await new Promise((resolve) => {
        release = resolve;
      });
    session.messages.push(reply(job, 'completed'));
    return session;
  });
  const first = f.add('first');
  const second = f.add('second');
  await f.pump();
  await f.pump();
  const errors = t.mock.method(console, 'error', () => {});
  const restore = f.blockWrites();
  try {
    release();
    await nextTick();
    assert.equal(errors.mock.callCount(), 1);
    assert.equal(f.row(second).status, 'running');
    assert.equal(f.row(second).outcome, undefined);
  } finally {
    restore();
  }
  const previous = target(f.row(first));
  assert.equal(f.queue.markTaskResultsRead([previous]), true);
  await f.pump();
  f.restart();
  assert.equal(f.row(first).outcome.unread, false);
  assert.equal(f.row(second).outcome.unread, true);
  assert.deepEqual(f.calls, [first.id, second.id]);
});

test('failed acknowledgement keeps unread state in memory and on disk without rerunning work', async (t) => {
  const f = fixture(t);
  const job = f.add('done');
  await f.pump();
  const row = f.row(job);
  const active = f.add('queued');
  const queued = f.row(active);
  const updates = f.updates.length;
  const restore = f.blockWrites();
  try {
    assert.equal(f.queue.markTaskResultsRead([target(row)]), false);
    assert.equal(f.updates.length, updates);
    assert.deepEqual(f.row(job), row);
  } finally {
    restore();
  }
  f.restart();
  assert.deepEqual(f.row(job), row);
  assert.equal(f.queue.markTaskResultsRead([target(row)]), true);
  assert.deepEqual(f.row(active), queued);
  assert.deepEqual(f.calls, [job.id]);
});

test('only the workbench main document can acknowledge results through preload and IPC', async (t) => {
  const f = fixture(t);
  const job = f.add('one');
  await f.pump();
  const handlers = new Map();
  const sender = { mainFrame: {} };
  const page = register({ handle: (name, fn) => handlers.set(name, fn) }, { webContents: sender }, f.queue);
  const event = { sender, senderFrame: sender.mainFrame };
  const api = preload({ invoke: (channel, targets) => handlers.get(channel)(event, targets) });
  const read = () => api.markTaskResultsRead([target(f.row(job))]);
  sender.mainFrame.url = 'https://fixture.invalid/';
  assert.equal(await read(), false);
  sender.mainFrame.url = page + '#tasks';
  event.senderFrame = { url: page };
  assert.equal(await read(), false);
  event.sender = { mainFrame: event.senderFrame };
  assert.equal(await read(), false);
  assert.equal(f.row(job).outcome.unread, true);
  event.sender = sender;
  event.senderFrame = sender.mainFrame;
  assert.equal(await read(), true);
  assert.equal(f.row(job).outcome.unread, false);
});
