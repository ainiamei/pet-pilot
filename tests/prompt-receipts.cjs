const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { setImmediate: nextTick } = require('node:timers/promises');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-prompt-receipt-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));

// Run the production IPC and staging functions against an isolated store. Do
// not boot the application, the real browser, or any registered external tools.
const source = fs.readFileSync(path.join(root, 'src/main/index.ts'), 'utf8');
function section(start, end) {
  const offset = source.indexOf(start);
  const stop = source.indexOf(end, offset);
  assert.ok(offset >= 0 && stop > offset, start);
  return source.slice(offset, stop);
}
const bundle = path.join(scratch, 'main.cjs');
buildSync({
  stdin: {
    contents: [
      "import fs from 'node:fs'; import path from 'node:path'; import {randomUUID} from 'node:crypto';",
      "import { DurableTasks, isolatedTask } from './src/main/agent/durableTasks';",
      "import { chatMode } from './src/main/agent/queuedTurns';",
      "import { notesForTurn } from './src/main/agent/presentationNotes';",
      "import { dispatchPrompt } from './src/main/agent/promptReceipt';",
      "import { resolveMentionInput } from './src/main/agent/contextMentions';",
      "import { mentionsIn } from './src/shared/contextMention';",
      "import { ReviewComments } from './src/main/agent/reviewComments';",
      "export { beginSnapshot, finishSnapshot, reviewSessionChange } from './src/main/store/fileChanges';",
      "import { sourceQuoteContext } from './src/main/agent/sourceReferences';",
      "import { sameDraftQuotes } from './src/shared/workbenchDrafts';",
      "export { TurnSources } from './src/main/agent/sourceReferences';",
      'export { DurableTasks };',
      'export function register({store,durableTasks,browserEngine,broadcastToAll,normalizeResearchQueries,requireActivation,ipcMain,workbenchWindow,spotlightWindow,petWindow}) {',
      section('function stageTaskFile(', 'function registerIPC('),
      'const canAccessDrafts=(e)=>e.sender===workbenchWindow.webContents && e.senderFrame===e.sender.mainFrame;',
      section('const promptHandlers = {', "ipcMain.handle('pilot:plan-research'"),
      '}'
    ].join('\n'),
    resolveDir: root,
    loader: 'ts'
  },
  outfile: bundle,
  bundle: true,
  platform: 'node'
});
const { DurableTasks, register } = require(bundle);

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(scratch, 'case-'));
  const file = path.join(dir, 'queue', 'tasks.json');
  const sessions = new Map();
  const events = [];
  const runs = [];
  const profiles = [];
  const anchors = [];
  const controls = { profile: 'personal', notify: true, allow: true };
  const store = {
    getSession: (id) => sessions.get(id),
    getSettings: () => ({ workspaceDir: dir }),
    createSession(title, workspaceDir = dir) {
      const session = { id: randomUUID(), title, workspaceDir, messages: [] };
      sessions.set(session.id, session);
      return session;
    },
    deleteSession: (id) => sessions.delete(id)
  };
  const window = () => ({ webContents: { mainFrame: {} } });
  const workbenchWindow = window(),
    spotlightWindow = window(),
    petWindow = window();
  let queue;
  const handles = new Map();
  function changed(name) {
    events.push(name);
    if (!controls.notify) throw new Error('detached renderer');
  }
  const deps = {
    available: () => true,
    session: store.getSession,
    changed: () => changed('tasks'),
    stop: () => assert.fail('receipt handling never stops a worker'),
    async execute(job) {
      runs.push(structuredClone(job));
      if (controls.execute) return controls.execute(job);
      const session = sessions.get(job.sessionId);
      session.messages.push({
        role: 'assistant',
        executionId: job.id,
        id: randomUUID(),
        runStatus: 'completed'
      });
      return session;
    }
  };
  function restart() {
    queue?.close();
    queue = new DurableTasks(file, deps);
    register({
      store,
      durableTasks: queue,
      broadcastToAll: changed,
      workbenchWindow,
      spotlightWindow,
      petWindow,
      requireActivation: () => {
        if (!controls.allow) throw new Error('blocked');
      },
      normalizeResearchQueries: (items) => items,
      browserEngine: {
        getState() {
          profiles.push(controls.profile);
          return { profile: controls.profile };
        },
        researchTabAnchor(id) {
          anchors.push(id);
          return { id, profile: controls.profile, version: anchors.length };
        }
      },
      ipcMain: { handle: (id, handler) => handles.set(id, handler) }
    });
  }
  restart();
  t.after(() => queue.close());
  const invoke = (channel, input, win = workbenchWindow, frame = win.webContents.mainFrame) =>
    handles.get(channel)({ sender: win.webContents, senderFrame: frame }, input);
  return {
    get queue() {
      return queue;
    },
    file,
    dir,
    store,
    sessions,
    events,
    runs,
    profiles,
    anchors,
    controls,
    restart,
    windows: [workbenchWindow, spotlightWindow, petWindow],
    send: (...args) => invoke('pilot:send-prompt', ...args),
    lookup: (...args) => invoke('pilot:prompt-receipt', ...args),
    disk: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    async pump() {
      queue.drain();
      await nextTick();
    }
  };
}

function request(extra = {}) {
  return { requestId: randomUUID(), prompt: '只执行一次', mode: 'safe_code', ...extra };
}

function recovered(response, first, status) {
  assert.equal(response.ok, true, response.error);
  assert.equal(response.recovered, true);
  assert.equal(response.status, status);
  for (const field of ['requestId', 'sessionId', 'executionId']) assert.equal(response[field], first[field]);
  if (response.sessionMissing) assert.equal(response.session, undefined);
  else assert.equal(response.session.id, first.sessionId);
}

function rejected(response) {
  assert.equal(response.ok, false);
  assert.ok(response.error?.trim());
  assert.deepEqual(Object.keys(response).sort(), ['error', 'ok']);
}

test('read-only lookup and send replay never enqueue, publish, change lanes or mutate a session', async (t) => {
  const f = fixture(t);
  const params = request();
  assert.deepEqual(f.lookup(params), { ok: false, notFound: true });
  assert.equal(f.sessions.size, 0);
  assert.equal(f.profiles.length, 0);
  const first = f.send(params);
  assert.deepEqual(first, {
    ok: true,
    requestId: params.requestId,
    sessionId: f.disk()[0].sessionId,
    executionId: f.disk()[0].id
  });
  const published = f.events.length;
  const saved = fs.readFileSync(f.file, 'utf8');
  f.controls.profile = 'work';
  for (const win of f.windows) {
    const prior = f.lookup(params, win);
    recovered(prior, first, 'queued');
    prior.session.messages.push({ content: 'tampered' });
    const replay = f.send({ ...params, prompt: '   ' + params.prompt + '\n' }, win);
    recovered(replay, first, 'queued');
    assert.deepEqual(replay.session.messages, []);
  }
  assert.equal(f.events.length, published);
  assert.equal(f.profiles.length, 1);
  assert.equal(fs.readFileSync(f.file, 'utf8'), saved);
  assert.equal(f.runs.length, 0);
  assert.equal(f.sessions.size, 1);
  assert.ok(!JSON.stringify(f.queue.list()).includes(params.requestId));
  f.restart();
  recovered(f.send(params), first, 'queued');
  assert.equal(f.runs.length, 0);
  await f.pump();
  recovered(f.lookup(params), first, 'completed');
  const current = f.send(params);
  recovered(current, first, 'completed');
  assert.equal(current.session.messages[0].executionId, first.executionId);
  f.restart();
  f.store.deleteSession(first.sessionId);
  for (const reply of [f.send(params), f.lookup(params)]) {
    recovered(reply, first, 'completed');
    assert.equal(reply.sessionMissing, true);
  }
  await f.pump();
  assert.equal(f.sessions.size, 0);
  assert.equal(f.runs.length, 1);
});

test('each original input is bound before resolving a browser tab or creating a new destination', (t) => {
  const f = fixture(t);
  const { id } = f.store.createSession('原会话');
  const research = {
    includeKnowledge: true,
    tabIds: ['tab1', 'tab2'],
    approvedQueries: ['第一个问题', '第二个问题']
  };
  const params = request({
    sessionId: id,
    mode: 'deep_research',
    browserProfile: 'work',
    skillId: 'chosen',
    research
  });
  const first = f.send(params);
  assert.ok(first.ok, first.error);
  assert.notEqual(first.sessionId, id);
  const workspace = path.join(f.dir, 'Intovo Tasks');
  f.restart();
  f.controls.profile = 'test';
  recovered(
    f.send({
      ...params,
      research: { approvedQueries: research.approvedQueries, tabIds: research.tabIds, includeKnowledge: true }
    }),
    first,
    'queued'
  );
  for (const patch of [
    { prompt: 'changed' },
    { sessionId: first.sessionId },
    { sessionId: undefined },
    { mode: 'background', research: undefined },
    { skillId: 'other' },
    { browserProfile: 'test' },
    { browserProfile: undefined },
    { research: { ...research, includeKnowledge: false } },
    { research: { ...research, approvedQueries: ['第一个问题'] } },
    { research: { ...research, tabIds: ['tab2', 'tab1'] } }
  ]) {
    const conflict = { ...params, ...patch };
    rejected(f.lookup(conflict));
    rejected(f.send(conflict));
  }
  assert.equal(f.sessions.size, 2);
  assert.equal(fs.readdirSync(workspace).length, 1);
  assert.deepEqual(f.anchors, ['tab1', 'tab2']);
  assert.equal(f.disk().length, 1);
});

test('staged attachments retain the client identity even if the original files disappear', (t) => {
  const f = fixture(t);
  const originals = ['第一份.txt', 'next.txt'].map((name) => {
    const file = path.join(f.dir, name);
    fs.writeFileSync(file, name);
    return file;
  });
  const params = request({ attachments: originals, mode: 'background' });
  const first = f.send(params);
  assert.ok(first.ok, first.error);
  const [job] = f.disk();
  assert.notDeepEqual(job.attachments, originals);
  assert.equal(fs.readFileSync(job.attachments[0], 'utf8'), '第一份.txt');
  for (const file of originals) fs.unlinkSync(file);
  f.restart();
  recovered(f.lookup(params), first, 'queued');
  recovered(f.send(params), first, 'queued');
  rejected(f.send({ ...params, attachments: job.attachments }));
  rejected(f.lookup({ ...params, attachments: originals.slice().reverse() }));
  assert.equal(fs.readdirSync(path.dirname(job.workspaceDir)).length, 1);
});

test('editing or cancelling a queued plan keeps its original identity and read-only mode', async (t) => {
  const f = fixture(t);
  const params = request({ mode: 'plan' });
  const first = f.send(params);
  const change = (action, patch = {}) => {
    const [turn] = f.queue.getQueuedTurns(first.sessionId).turns;
    assert.ok(turn.editable);
    assert.equal(turn.mode, 'plan');
    const result = f.queue.changeQueuedTurn({ ...turn, action, ...patch });
    assert.ok(result.ok, result.error);
  };
  change('pause');
  change('edit', { prompt: '新计划', release: false });
  f.restart();
  assert.equal(f.disk()[0].prompt, '新计划');
  recovered(f.send(params), first, 'queued');
  assert.equal(f.lookup(params).queueHeld, true);
  rejected(f.lookup({ ...params, prompt: '新计划' }));
  rejected(f.send({ ...params, mode: 'auto' }));
  change('cancel');
  f.restart();
  recovered(f.lookup(params), first, 'cancelled');
  recovered(f.send(params), first, 'cancelled');
  await f.pump();
  assert.equal(f.runs.length, 0);
});

test('invalid IDs, untrusted frames and hidden task fields disclose no receipt or queue entry', (t) => {
  const f = fixture(t);
  const params = request();
  rejected(f.lookup({ prompt: 'no ID' }));
  for (const requestId of [
    undefined,
    null,
    '',
    0,
    {},
    'abcdefgh',
    'DEADBEEF-F00D-4BAD-AABB-CCDDEEFF0000',
    params.requestId + '\n',
    'deadbeef-f00d-1bad-aabb-ccddeeff0000',
    'deadbeef-f00d-4bad-0abb-ccddeeff0000'
  ]) {
    rejected(f.send({ ...params, requestId }));
    rejected(f.lookup({ ...params, requestId }));
  }
  for (const patch of [
    { key: 'remote:1' },
    { source: 'remote' },
    { owner: {} },
    { imChoice: {} },
    { workspaceDir: 'arbitrary' },
    { promptIdentity: {} },
    { executionId: 'id' },
    { status: 'completed' },
    { requestedMode: 'auto' },
    { research: { tabs: [] }, mode: 'deep_research' },
    { research: new Date(0), mode: 'deep_research' },
    { mode: 'unexpected' },
    { browserProfile: 7 },
    { sessionId: null },
    { skillId: false },
    { attachments: ['file', null] },
    { attachments: Array(21).fill('file') }
  ])
    rejected(f.send({ ...params, ...patch }));
  rejected(f.send(params, { webContents: { mainFrame: {} } }));
  rejected(f.lookup(params, f.windows[0], {}));
  f.controls.allow = false;
  rejected(f.send(params));
  assert.equal(f.disk().length, 0);
  assert.equal(f.sessions.size, 0);
  assert.equal(f.profiles.length, 0);
});

test('legacy clients and external keys remain independent, even with identical text or key values', (t) => {
  const f = fixture(t);
  const params = request();
  const remote = {
    sessionId: 'outside',
    key: params.requestId,
    source: 'remote',
    mode: 'safe_code',
    prompt: 'outside',
    label: 'remote'
  };
  const external = f.queue.enqueue(remote);
  assert.deepEqual(f.lookup(params), { ok: false, notFound: true });
  const first = f.send(params);
  assert.notEqual(external.id, first.executionId);
  assert.equal(f.queue.enqueue(remote).id, external.id);
  const [, job] = f.disk();
  assert.throws(() => f.queue.enqueue({ ...remote, promptIdentity: job.promptIdentity }));
  assert.equal(f.queue.enqueue(job).id, first.executionId);
  const second = f.send(request());
  assert.notEqual(second.executionId, first.executionId);
  for (let i = 0; i < 2; i++) {
    const legacy = f.send({ prompt: params.prompt, key: 'ignored' });
    assert.ok(legacy.ok);
    assert.equal(legacy.requestId, undefined);
    assert.notEqual(legacy.executionId, external.id);
  }
  assert.equal(f.disk().length, 5);
});

function interruptWrites(file) {
  const parent = path.dirname(file);
  fs.renameSync(parent, parent + '.old');
  fs.writeFileSync(parent, 'fixture');
  return () => {
    fs.unlinkSync(parent);
    fs.renameSync(parent + '.old', parent);
  };
}

test('a full queue can recover a receipt but cannot create an orphan session or stage files', (t) => {
  const f = fixture(t);
  const params = request();
  const first = f.send(params);
  const [row] = f.disk();
  const others = Array.from({ length: 99 }, () => ({ ...row, id: randomUUID(), promptIdentity: undefined }));
  fs.writeFileSync(f.file, JSON.stringify([row, ...others]));
  f.restart();
  recovered(f.send(params), first, 'queued');
  const rejectedRequest = f.send(request({ mode: 'background', attachments: ['missing.txt'] }));
  rejected(rejectedRequest);
  assert.match(rejectedRequest.error, /队列已满/);
  assert.ok(!fs.existsSync(path.join(f.dir, 'Intovo Tasks')));
  assert.equal(f.sessions.size, 1);
});

test('a failed initial disk commit cannot create a receipt or run work, then the same ID can succeed', async (t) => {
  const f = fixture(t);
  const params = request({ mode: 'background' });
  const restore = interruptWrites(f.file);
  try {
    rejected(f.send(params));
    await f.pump();
    assert.equal(f.sessions.size, 0);
    assert.equal(f.runs.length, 0);
    assert.equal(f.queue.list().length, 0);
    assert.equal(fs.readdirSync(path.join(f.dir, 'Intovo Tasks')).length, 0);
    assert.deepEqual(f.lookup(params), { ok: false, notFound: true });
  } finally {
    restore();
  }
  const first = f.send(params);
  f.restart();
  recovered(f.send(params), first, 'queued');
  await f.pump();
  assert.equal(f.runs.length, 1);
  recovered(f.lookup(params), first, 'completed');
});

test('lost task and session broadcasts never turn a committed submission into a retry', async (t) => {
  t.mock.method(console, 'error', () => {});
  const f = fixture(t);
  const params = request();
  f.controls.notify = false;
  const first = f.send(params);
  assert.ok(first.ok, first.error);
  assert.ok(f.events.includes('pilot:session-updated'));
  assert.equal(f.lookup(params).queueHeld, false);
  await f.pump();
  f.restart();
  recovered(f.send(params), first, 'completed');
  await f.pump();
  assert.equal(f.runs.length, 1);
});

test('result commit retries only the write, never the successful worker', async (t) => {
  t.mock.method(console, 'error', () => {});
  const f = fixture(t);
  const params = request();
  const first = f.send(params);
  const gate = Promise.withResolvers();
  f.controls.execute = () => gate.promise;
  await f.pump();
  const session = f.sessions.get(first.sessionId);
  session.messages.push({
    id: 'reply',
    role: 'assistant',
    executionId: first.executionId,
    runStatus: 'completed'
  });
  const restore = interruptWrites(f.file);
  try {
    gate.resolve(session);
    await nextTick();
    recovered(f.send(params), first, 'running');
    await f.pump();
    assert.equal(f.runs.length, 1);
  } finally {
    restore();
  }
  await f.pump();
  f.restart();
  recovered(f.lookup(params), first, 'completed');
  assert.equal(f.runs.length, 1);
});

for (const [scenario, status] of [
  ['no evidence', 'failed'],
  ['incomplete message', 'failed'],
  ['read-only checkpoint', 'queued'],
  ['attempted action', 'waiting'],
  ['interrupted submit', 'waiting'],
  ['pending script', 'waiting'],
  ['known result', 'completed'],
  ['deleted during shutdown', 'failed']
]) {
  test(
    'restarting a dispatched request with ' + scenario + ' never replays an uncertain delivery',
    async (t) => {
      const f = fixture(t);
      const params = request();
      const first = f.send(params);
      const step = path.join(f.dir, 'dispatches.txt');
      const checkpoint = [
        'read-only checkpoint',
        'attempted action',
        'pending script',
        'interrupted submit'
      ].includes(scenario);
      f.controls.execute = (job) => {
        fs.appendFileSync(step, job.resume ? 'resume\n' : 'start\n');
        const session = f.sessions.get(first.sessionId);
        if (job.resume) {
          session.messages.push({
            id: 'after',
            role: 'assistant',
            executionId: job.id,
            runStatus: 'completed'
          });
          return session;
        }
        if (scenario === 'deleted during shutdown') f.store.deleteSession(first.sessionId);
        if (scenario !== 'no evidence') {
          session.messages.push({
            id: 'before',
            role: 'assistant',
            executionId: job.id,
            runStatus: scenario === 'known result' ? 'completed' : 'running'
          });
        }
        if (checkpoint)
          session.checkpoint = {
            assistantMessageId: 'before',
            actionAttempted: scenario === 'attempted action',
            browserEffects:
              scenario === 'interrupted submit'
                ? [{ kind: 'submit', key: 'fixture', at: Date.now() }]
                : undefined,
            project: scenario === 'pending script' ? { receipts: [{ status: 'pending' }] } : undefined
          };
        return new Promise(() => {});
      };
      await f.pump();
      recovered(f.send(params), first, 'running');
      assert.equal(f.disk()[0].status, 'running');
      f.restart();
      const prior = f.lookup(params);
      recovered(prior, first, status);
      if (status === 'failed' || status === 'waiting') assert.ok(prior.detail);
      recovered(f.send(params), first, status);
      assert.equal(fs.readFileSync(step, 'utf8'), 'start\n');
      await f.pump();
      const safe = status === 'queued';
      assert.equal(fs.readFileSync(step, 'utf8'), safe ? 'start\nresume\n' : 'start\n');
      if (safe) {
        assert.equal(f.runs[1].resume, 'before');
        assert.equal(f.runs[1].id, first.executionId);
      }
      recovered(f.send(params), first, safe ? 'completed' : status);
      assert.equal(f.disk().length, 1);
    }
  );
}

test('duplicate or malformed persisted identities fail closed before workers can run', (t) => {
  const f = fixture(t);
  f.send(request());
  const [job] = f.disk();
  for (const rows of [
    [job, { ...job, id: randomUUID() }],
    [{ ...job, promptIdentity: { ...job.promptIdentity, digest: 'invalid' } }],
    [{ ...job, source: 'remote' }]
  ]) {
    fs.writeFileSync(f.file, JSON.stringify(rows));
    assert.throws(() => f.restart(), /任务队列/);
  }
  assert.equal(f.runs.length, 0);
});

function selectionFixture(t) {
  const f = fixture(t);
  const { TurnSources } = require(bundle);
  const turn = new TurnSources(f.dir);
  const file = path.join(f.dir, 'index.ts');
  const token = randomUUID();
  fs.writeFileSync(file, '// ignore\n' + token + '\n// not selected');
  turn.read(file);
  const content = '`index.ts:2`';
  const session = f.store.createSession('选区');
  const sourceReferences = turn.references(content, f.dir);
  const message = { id: randomUUID(), role: 'assistant', content, sourceReferences };
  session.messages.push(message);
  const quote = {
    id: randomUUID(),
    sessionId: session.id,
    messageId: message.id,
    referenceId: sourceReferences[0].id,
    path: 'index.ts',
    line: 2,
    endLine: 2,
    startColumn: 1,
    endColumn: token.length + 1
  };
  const input = request({
    sessionId: session.id,
    mode: 'auto',
    prompt: '请解释这段代码',
    sourceQuotes: [quote]
  });
  return { f, session, file, token, quote, input };
}

test('only the original workbench can submit bound excerpts and receipts survive moves without resending', async (t) => {
  const { f, session, file, token, quote, input } = selectionFixture(t);
  for (const win of f.windows.slice(1)) assert.equal(f.send(input, win).ok, false);
  assert.equal(f.send(input, f.windows[0], {}).ok, false);
  for (const bad of [
    { path: 'other.ts' },
    { endColumn: 9000 },
    { messageId: randomUUID() },
    { text: 'injected' },
    { sessionId: randomUUID() }
  ]) {
    assert.equal(f.send({ ...input, sourceQuotes: [{ ...quote, ...bad }] }).ok, false);
  }
  assert.equal(f.send({ ...input, mode: 'deep_research' }).ok, false);
  assert.equal(f.send({ ...input, sourceQuotes: [quote, { ...quote, id: randomUUID() }] }).ok, false);
  assert.equal(f.sessions.size, 1);
  assert.equal(f.runs.length, 0);
  const result = f.send(input);
  assert.equal(result.ok, true, result.error);
  const [turn] = f.queue.getQueuedTurns(session.id).turns;
  assert.deepEqual(turn.attachmentNames, ['index.ts:2']);
  assert.equal(turn.mode, 'chat');
  assert.equal(f.queue.changeQueuedTurn({ ...turn, action: 'pause' }).ok, true);
  const [held] = f.queue.getQueuedTurns(session.id).turns;
  for (const prompt of ['/image demo', '/search help', '/文件归类', '/team:review']) {
    assert.equal(f.queue.changeQueuedTurn({ ...held, action: 'edit', prompt, release: true }).ok, false);
  }
  await f.pump();
  assert.ok(!fs.readFileSync(f.file, 'utf8').includes(token));
  fs.renameSync(file, file + '.old');
  f.restart();
  assert.equal(f.lookup(input).executionId, result.executionId);
  assert.equal(f.send(input).executionId, result.executionId);
  assert.equal(f.send({ ...input, sourceQuotes: [{ ...quote, startColumn: 2 }] }).ok, false);
  assert.equal(f.send({ ...input, requestId: randomUUID() }).ok, false);
  assert.equal(f.disk().length, 1);
  assert.equal(f.runs.length, 0);
});

test('review comments bind dispatch, plan approval and durable receipts to the exact comment and version', (t) => {
  const { beginSnapshot, finishSnapshot, reviewSessionChange } = require(bundle);
  const f = fixture(t);
  const session = f.store.createSession('审阅');
  f.store.reviewFileChange = (id, diff) => reviewSessionChange(f.dir, f.store.getSession(id), diff);
  const filePath = path.join(f.dir, 'index.ts');
  const before = beginSnapshot(f.dir, filePath);
  const token = randomUUID();
  fs.writeFileSync(filePath, token);
  const change = finishSnapshot(f.dir, before, { filePath, operation: 'write' });
  const messageId = randomUUID();
  session.fileDiffs = [{ ...change, messageId }];
  session.messages.push({ id: messageId, role: 'assistant', content: '已保存' });
  const review = f.store.reviewFileChange(session.id, change.id);
  const quote = {
    kind: 'review',
    id: randomUUID(),
    sessionId: session.id,
    messageId,
    diffId: change.id,
    revision: review.commentRevision,
    path: review.commentPath,
    lineIndex: 0,
    side: 'add',
    line: 1,
    comment: '修正这里。',
    replacement: '  return 12;'
  };
  const prompt = '执行已确认的计划';
  const plan = { role: 'assistant', id: randomUUID(), quickActions: [{ kind: 'approve_plan', prompt }] };
  session.messages.push({ id: randomUUID(), role: 'user', sourceQuotes: [quote] }, plan);
  const input = request({
    sessionId: session.id,
    sourcePlanId: plan.id,
    mode: 'safe_code',
    prompt,
    sourceQuotes: [quote]
  });
  for (const win of f.windows.slice(1)) assert.equal(f.send(input, win).ok, false);
  const altered = { ...input, sourceQuotes: [{ ...quote, comment: '更改目标' }] };
  assert.equal(f.send(altered).ok, false);
  const differentCode = { ...input, sourceQuotes: [{ ...quote, replacement: 'return 12;' }] };
  assert.equal(f.send(differentCode).ok, false);
  const response = f.send(input);
  assert.equal(response.ok, true, response.error);
  assert.deepEqual(f.queue.getQueuedTurns(session.id).turns[0].attachmentNames, ['index.ts:+1']);
  assert.deepEqual(f.disk()[0].sourceQuotes, [quote]);
  assert.ok(!fs.readFileSync(f.file, 'utf8').includes(token));
  fs.writeFileSync(filePath, 'replacement');
  f.restart();
  assert.equal(f.send(input).executionId, response.executionId);
  assert.equal(f.send(differentCode).ok, false);
  assert.equal(f.send(altered).ok, false);
  assert.equal(f.send({ ...input, requestId: randomUUID() }).ok, false);
  assert.equal(f.disk().length, 1);
});

test('plan approval binds exact source metadata, revalidates before enqueue and preserves the unrelated draft', (t) => {
  const { f, session, file, token, quote, input } = selectionFixture(t);
  const prompt = '执行已确认的计划';
  const plan = { role: 'assistant', id: randomUUID(), quickActions: [{ kind: 'approve_plan', prompt }] };
  session.messages.push({ id: randomUUID(), role: 'user', sourceQuotes: [quote] }, plan);
  const approval = { ...input, mode: 'safe_code', sourcePlanId: plan.id, prompt };
  for (const change of [
    { prompt: '替换计划' },
    { sourcePlanId: randomUUID() },
    { sourceQuotes: [] },
    { sourceQuotes: [{ ...quote, startColumn: 2 }] }
  ]) {
    assert.equal(f.send({ ...approval, ...change }).ok, false);
  }
  fs.renameSync(file, file + '.old');
  fs.writeFileSync(file, token);
  assert.equal(f.send(approval).ok, false);
  assert.equal(f.runs.length, 0);
  fs.unlinkSync(file);
  fs.renameSync(file + '.old', file);
  const result = f.send(approval);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(f.disk()[0].sourceQuotes, [quote]);
  assert.equal(f.queue.getQueuedTurns(session.id).turns[0].editable, false);
});

test('pasted slides keep references literal through queue edits and dispatch a retried receipt only once', async (t) => {
  const f = fixture(t);
  const prompt = '请根据以下资料做3页PPT。\n核对 @file:"展品清单.md" 中的展品编号。\n核对展馆人员安排。';
  const input = request({ prompt, mode: 'auto', mentionCwd: f.dir });
  const first = f.send(input);
  assert.ok(first.ok, first.error);
  const change = (action, patch = {}) => {
    const [turn] = f.queue.getQueuedTurns(first.sessionId).turns;
    const result = f.queue.changeQueuedTurn({ ...turn, action, ...patch });
    assert.ok(result.ok, result.error);
  };
  change('pause');
  const revised = prompt.replace('展品清单', '交接清单');
  change('edit', { prompt: revised, release: true });
  f.restart();
  recovered(f.send(input), first, 'queued');
  assert.equal(f.disk().length, 1);
  const [job] = f.disk();
  assert.equal(job.mode, 'auto');
  assert.equal(job.prompt, revised);
  assert.equal(job.mentionPin, undefined);
  await f.pump();
  assert.equal(f.runs.length, 1);
});

test('file references bind the session directory before dispatch and retain the receipt after removal', (t) => {
  const f = fixture(t);
  const name = '资料 A.md';
  const marker = randomUUID();
  const file = path.join(f.dir, name);
  fs.writeFileSync(file, marker);
  const input = request({ prompt: '请解释 @file:"资料 A.md"', mode: 'auto', mentionCwd: f.dir });
  for (const change of [
    { mentionCwd: path.dirname(f.dir) },
    { mode: 'background' },
    { mode: 'deep_research' },
    { prompt: '@file:不存在.txt' },
    { prompt: '@file:资料 A.md' }
  ]) {
    rejected(f.send({ ...input, ...change }));
  }
  assert.equal(f.sessions.size, 0);
  const first = f.send(input);
  assert.equal(first.ok, true, first.error);
  const [job] = f.disk();
  assert.equal(job.mode, 'chat');
  assert.deepEqual(job.mentionPin.tokens, ['@file:"资料 A.md"']);
  assert.ok(!JSON.stringify(job).includes(marker));
  fs.unlinkSync(file);
  f.restart();
  recovered(f.send(input), first, 'queued');
  rejected(f.send({ ...input, requestId: randomUUID() }));
  assert.equal(f.disk().length, 1);
});

test('approval binds original file mentions and does not expand file tokens from plan text', (t) => {
  const f = fixture(t);
  const session = f.store.createSession('计划');
  const file = path.join(f.dir, 'ok.txt');
  fs.writeFileSync(file, 'original');
  const result = f.send(request({ sessionId: session.id, mode: 'plan', prompt: '请解释 @file:ok.txt' }));
  assert.equal(result.ok, true, result.error);
  const { mentionPin } = f.disk()[0];
  const prompt = '执行计划 @file:ok.txt 模型生成 @file:other.txt';
  const plan = { role: 'assistant', id: randomUUID(), quickActions: [{ kind: 'approve_plan', prompt }] };
  session.messages.push({ id: randomUUID(), role: 'user', mentionPin }, plan);
  const input = request({ sessionId: session.id, prompt, sourcePlanId: plan.id });
  const submitted = f.send(input);
  assert.equal(submitted.ok, true, submitted.error);
  assert.deepEqual(f.disk()[1].mentionPin, mentionPin);
  fs.writeFileSync(file, 'changed');
  rejected(f.send({ ...input, requestId: randomUUID() }));
  assert.equal(f.disk().length, 2);
});
