const { randomUUID } = require('node:crypto');
const { lstat } = require('node:fs/promises');
const path = require('node:path');
const { poll } = require('./packaged-workbench.cjs');

async function inventory(workbench, sessionId) {
  // Keep settings, other chats, and credentials inside the renderer.
  return workbench.evaluate(`(async () => {
    const api = window.pilotAPI;
    const [{ sessions }, tasks] = await Promise.all([api.getInitState(), api.backgroundTasks()]);
    const session = sessions.find(row => row.id === ${JSON.stringify(sessionId)});
    return {
      sessions: sessions.map(row => row.id),
      tasks: tasks.map(({id, sessionId, source, status}) => ({id, sessionId, source, status})),
      messages: (session?.messages ?? []).map(({id, role, executionId, runStatus, content, toolCalls, artifacts}) => ({
        id, role, executionId, runStatus, prompt: role === 'user' ? content : undefined, artifacts,
        writes: (toolCalls ?? []).filter(call => call.name === 'write_file').map(call => call.status)
      })),
      diffs: (session?.fileDiffs ?? []).map(({id, filePath, operation, existedBefore}) =>
        ({id, filePath, operation, existedBefore}))
    };
  })()`);
}

function recovered(value, params, task) {
  return (
    value?.ok === true &&
    value.recovered === true &&
    value.requestId === params.requestId &&
    value.sessionId === task.sessionId &&
    value.executionId === task.id &&
    value.session?.id === task.sessionId &&
    Array.isArray(value.session.messages) &&
    value.sessionMissing !== true &&
    ['queued', 'running', 'completed'].includes(value.status)
  );
}

async function checkReplay(workbench, params, task) {
  const duplicate = await workbench.call('sendAgentPrompt', params);
  const changed = { ...params, prompt: params.prompt + ' 修改目标文件的正文。' };
  const mismatch = await workbench.call('getPromptReceipt', changed);
  const rejected = await workbench.call('sendAgentPrompt', changed);
  const conflict = (value) =>
    value?.ok === false &&
    !value.notFound &&
    typeof value.error === 'string' &&
    Boolean(value.error.trim()) &&
    !value.sessionId &&
    !value.executionId &&
    !value.session;
  return {
    replay:
      recovered(duplicate, params, task) && (task.status !== 'completed' || duplicate.status === 'completed'),
    conflict: conflict(mismatch) && conflict(rejected)
  };
}

async function audit(workbench, { baseline, task, params, reply, expected, file, artifact }) {
  const state = await inventory(workbench, task.sessionId);
  const sessions = state.sessions.filter((id) => !baseline.sessions.includes(id));
  const jobs = state.tasks.filter((job) => !baseline.tasks.some((prior) => prior.id === job.id));
  const users = state.messages.filter((item) => item.role === 'user');
  const assistants = state.messages.filter((item) => item.role === 'assistant');
  const [user] = users;
  const [answer] = assistants;
  const [diff] = state.diffs;
  const bytes = await artifact(workbench.workspace, file, 4096);
  const stat = bytes && (await lstat(file, { bigint: true }));
  const evidence = {
    singleSession: sessions.length === 1 && sessions[0] === task.sessionId,
    singleTask:
      jobs.length === 1 &&
      jobs[0].sessionId === task.sessionId &&
      jobs[0].id === task.id &&
      jobs[0].source === 'chat' &&
      jobs[0].status === 'completed',
    singleUser: users.length === 1 && user.executionId === task.id && user.prompt === params.prompt,
    singleAssistant:
      assistants.length === 1 &&
      answer.executionId === task.id &&
      answer.id === reply.replyId &&
      answer.runStatus === 'completed' &&
      reply.status === 'completed',
    singleWrite:
      state.diffs.length === 1 &&
      diff.operation === 'write' &&
      diff.existedBefore === false &&
      path.relative(file, diff.filePath) === '' &&
      answer?.writes.length === 1 &&
      answer.writes[0] === 'done',
    exactBytes: bytes?.equals(Buffer.from(expected, 'utf8')) === true,
    linkedArtifact: reply.artifacts.includes(file) && answer?.artifacts?.includes(file) === true
  };
  // A rewrite with identical bytes can still change the on-disk identity or modification time.
  const stamp = [user?.id, answer?.id, diff?.id, stat?.dev, stat?.ino, stat?.mtimeNs, stat?.ctimeNs].join(
    ':'
  );
  return { evidence, stamp };
}

async function verifyLostPromptReceipt({ workbench, fixture, begin, step, artifact, restart, timeoutMs }) {
  const name = 'receipt-recovery.txt';
  const file = path.join(workbench.workspace, name);
  const expected = '本地回执验收 ' + randomUUID() + '\n';
  const params = {
    requestId: randomUUID(),
    prompt: '请把指定内容写入工作区文件 ' + name + '，并检查完整正文。',
    mode: 'safe_code'
  };
  await begin([
    step('set_task_checks', { checks: [{ type: 'file_output', path: name, expected }] }),
    step('write_file', { path: name, content: expected }),
    { text: '文件已写入并核验。' }
  ]);
  const before = fixture.counts();
  const baseline = await inventory(workbench);
  const missing = await workbench.call('getPromptReceipt', params);
  const evidence = {
    missingBeforeSend:
      missing?.ok === false &&
      missing.notFound === true &&
      !missing.sessionId &&
      !missing.executionId &&
      !missing.session
  };
  if (!evidence.missingBeforeSend) return { status: 'receipt_unexpected_lookup', evidence };
  // Drop the first response inside the renderer. No session or execution ID from
  // the send is available to the recovery path, even to locate a conversation.
  await workbench.evaluate(
    `window.pilotAPI.sendAgentPrompt(${JSON.stringify(params)}).then(() => undefined)`
  );
  const receipt = await workbench.call('getPromptReceipt', params);
  const created = (await workbench.call('backgroundTasks')).filter(
    (job) => !baseline.tasks.some((row) => row.id === job.id)
  );
  const [task] = created;
  evidence.receiptRecovered = created.length === 1 && recovered(receipt, params, task);
  if (!evidence.receiptRecovered) return { status: 'receipt_not_recovered', evidence };
  const replay = await checkReplay(workbench, params, task);
  evidence.replayRecovered = replay.replay;
  evidence.conflictRejected = replay.conflict;
  const reply = await workbench.awaitTurn(receipt.sessionId, { executionId: receipt.executionId, timeoutMs });
  if (reply.status !== 'completed') return { reply, evidence: { ...evidence, singleTask: false } };
  const completed = await poll(
    async () => {
      const job = (await workbench.call('backgroundTasks')).find((row) => row.id === task.id);
      return job?.status === 'completed' && job;
    },
    8000,
    'receipt_task_not_settled'
  );
  const context = { baseline, task, params, reply, expected, file, artifact };
  const first = await audit(workbench, context);
  Object.assign(evidence, first.evidence);
  if (!Object.values(evidence).every((value) => value === true)) return { reply, evidence };

  const relaunched = await restart();
  const restored = await relaunched.call('getPromptReceipt', params);
  evidence.restartRecovered =
    recovered(restored, params, completed) &&
    restored.status === 'completed' &&
    restored.session.messages.some(
      (item) =>
        item.role === 'assistant' &&
        item.executionId === task.id &&
        item.id === reply.replyId &&
        item.runStatus === 'completed'
    );
  // Never resubmit without positive evidence that the original request survived.
  if (!evidence.restartRecovered) return { reply, evidence };
  const retried = await checkReplay(relaunched, params, completed);
  evidence.replayAfterRestart = retried.replay;
  evidence.conflictAfterRestart = retried.conflict;
  const last = await audit(relaunched, context);
  Object.assign(evidence, last.evidence);
  evidence.stableAfterRestart =
    first.stamp === last.stamp && Object.values(last.evidence).every((value) => value === true);
  const after = fixture.counts();
  evidence.noExtraRequests =
    after.apiRequests === before.apiRequests + 3 && after.liveRequests === before.liveRequests;
  return { reply, evidence };
}

module.exports = { verifyLostPromptReceipt };
