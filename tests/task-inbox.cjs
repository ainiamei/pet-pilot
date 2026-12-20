const assert = require('node:assert/strict');
const { test } = require('node:test');
const { resolve } = require('node:path');
const { compileFunction } = require('node:vm');
const { buildSync } = require('esbuild');

const source = buildSync({
  entryPoints: [resolve(__dirname, '../src/renderer/workbench/taskInbox.ts')],
  platform: 'node',
  bundle: true,
  write: false
});
const compiled = { exports: {} };
compileFunction(source.outputFiles[0].text, ['module'])(compiled);
const { collectInbox, liveApproval, resumeMessage, taskKey } = compiled.exports;

const idle = { phase: 'idle' };
function fixture() {
  const user = { id: 'request', role: 'user', executionId: 'original', content: 'private request' };
  const reply = { id: 'result', role: 'assistant', executionId: 'original', runStatus: 'awaiting_user' };
  const session = {
    id: 'one',
    title: '同名会话',
    messages: [user, reply],
    checkpoint: { userMessageId: user.id, assistantMessageId: reply.id }
  };
  const task = {
    id: 'original',
    sessionId: session.id,
    status: 'waiting',
    source: 'chat',
    updatedAt: 1,
    lane: 'foreground',
    queueVersion: 'revision',
    label: 'private label',
    detail: 'private reason',
    checkpointMessageId: reply.id
  };
  return { user, reply, session, task };
}

test('Inbox locates an original wait beyond the history limit without reading message or task bodies', () => {
  const { session, task, reply } = fixture();
  const recent = Array.from({ length: 40 }, (_, i) => {
    const id = 'other' + i;
    session.messages.push({ ...reply, id, executionId: id, runStatus: 'answered' });
    return { ...task, id, status: 'completed' };
  });
  const tasks = [...recent, task];
  assert.equal(resumeMessage(session, tasks), reply);
  const rows = collectInbox([session], tasks, idle);
  assert.deepEqual(
    rows.map((row) => [row.id, row.kind, row.messageId]),
    [['original', 'takeover', 'result']]
  );
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  session.messages.push({ ...reply, id: 'superseded', runStatus: 'completed' });
  assert.equal(resumeMessage(session, tasks), undefined);
  assert.equal(collectInbox([session], tasks, idle)[0].kind, 'review');
});

test('Checkpoint actions bind both original messages and the exact live queue entry', () => {
  const { user, session, task, reply } = fixture();
  for (const overrides of [
    { sessionId: 'two' },
    { id: 'new' },
    { checkpointMessageId: 'old' },
    { checkpointMessageId: undefined },
    { status: 'queued' },
    { status: 'running' },
    { status: 'cancelled' },
    { status: 'failed' }
  ]) {
    assert.equal(resumeMessage(session, [{ ...task, ...overrides }]), undefined);
  }
  for (const overrides of [
    { inherited: true },
    { requiresForegroundApproval: true },
    { runStatus: 'answered' },
    { runStatus: 'completed' },
    { taskOriginId: 'old' }
  ]) {
    assert.equal(
      resumeMessage({ ...session, messages: [user, { ...reply, ...overrides }] }, [task]),
      undefined
    );
  }
  for (const overrides of [{ inherited: true }, { executionId: 'old' }, { role: 'assistant' }]) {
    assert.equal(
      resumeMessage({ ...session, messages: [{ ...user, ...overrides }, reply] }, [task]),
      undefined
    );
  }
  user.executionId = 'old';
  reply.taskOriginId = user.id;
  assert.equal(resumeMessage(session, [task]), reply);
  session.messages.shift();
  assert.equal(resumeMessage(session, [task]), undefined);
});

test('Manual stop can be resumed locally, cancelled waits and interrupted remote tasks cannot', () => {
  const { reply, session, task, user } = fixture();
  task.status = 'cancelled';
  assert.equal(resumeMessage(session, [task]), undefined);
  assert.deepEqual(collectInbox([session], [task], idle), []);
  reply.runStatus = 'stopped';
  assert.equal(resumeMessage(session, [task]), reply);
  assert.equal(resumeMessage(session, [{ ...task, source: 'remote' }]), undefined);
  assert.equal(resumeMessage(session, []), undefined);
  reply.interruptedOnShutdown = true;
  assert.equal(resumeMessage(session, [task]), undefined);
  delete reply.interruptedOnShutdown;
  delete reply.executionId;
  assert.equal(resumeMessage(session, []), undefined);
  delete user.executionId;
  assert.equal(resumeMessage(session, []), reply);
  assert.equal(resumeMessage(session, [{ ...task, status: 'waiting' }]), undefined);
});

test('A new approval invalidates old links, including on jobs with the same title and different sessions', () => {
  const { session, task, reply } = fixture();
  const other = { ...session, id: 'two' };
  const sessions = [session, other];
  reply.runStatus = 'running';
  reply.toolCalls = [{ status: 'done', args: 'private' }, { status: 'running' }];
  task.status = 'running';
  const tasks = [{ ...task, sessionId: other.id }, task];
  const request = { id: 'ask', sessionId: 'one', executionId: 'original', detail: 'private' };
  const presence = { phase: 'approval_needed', sessionId: 'one', pendingApproval: request };
  const rows = collectInbox(sessions, tasks, presence);
  assert.deepEqual(
    rows.map((r) => [r.kind, r.sessionId]),
    [
      ['approval', 'one'],
      ['running', 'two']
    ]
  );
  assert.match(rows[0].info, /1\/2/);
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  assert.equal(liveApproval(presence, [tasks[0]]), undefined);
  assert.equal(liveApproval({ ...presence, sessionId: 'two' }, tasks), undefined);
  assert.equal(liveApproval(presence, [{ ...task, status: 'waiting' }]), undefined);
  request.id = 'replacement';
  assert.notEqual(taskKey(rows[0]), taskKey(collectInbox(sessions, tasks, presence)[0]));
  delete request.executionId;
  assert.equal(collectInbox(sessions, [], presence)[0].approvalId, 'replacement');
});

test('Paused queue links keep local positions, ignore unrelated jobs and change when reordered', () => {
  const { session, task } = fixture();
  const second = { ...session, id: 'two' };
  const queue = ['first', 'remote', 'other', 'second']
    .map((id) => ({
      ...task,
      id,
      status: 'queued',
      sessionId: id === 'other' ? 'two' : 'one',
      source: id === 'remote' ? 'remote' : 'chat',
      queueHeld: id === 'second'
    }))
    .reverse();
  const rows = collectInbox([session, second], queue, idle);
  assert.equal(rows[0].kind, 'held');
  assert.match(rows[0].info, /第 2 条/);
  assert.equal(rows[0].queue.id, 'second');
  assert.match(rows.find((row) => row.id === 'other').info, /第 1 条/);
  assert.equal(rows.find((row) => row.id === 'remote').queue, undefined);
  queue[0].queueVersion = 'reordered';
  assert.notEqual(taskKey(rows[0]), taskKey(collectInbox([session, second], queue, idle)[0]));
});

test('Transfer to foreground is available for the last blocked reply only', () => {
  const { session, task, reply } = fixture();
  task.status = 'failed';
  reply.requiresForegroundApproval = true;
  assert.equal(collectInbox([session], [task], idle)[0].kind, 'foreground');
  session.messages.push({ id: 'later', role: 'user' });
  assert.deepEqual(collectInbox([session], [task], idle), []);
});
