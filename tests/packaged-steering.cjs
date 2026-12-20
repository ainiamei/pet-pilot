const { randomUUID } = require('node:crypto');
const { poll } = require('./packaged-workbench.cjs');

async function inventory(workbench, sessionId) {
  // Keep settings, credentials and unrelated conversation text in the workbench.
  return workbench.evaluate(`(async () => {
    const api = window.pilotAPI;
    const [{ sessions }, tasks] = await Promise.all([api.getInitState(), api.backgroundTasks()]);
    const session = sessions.find(row => row.id === ${JSON.stringify(sessionId)});
    return {
      sessions: sessions.map(row => row.id),
      tasks: tasks.map(({id, sessionId, source, status}) => ({id, sessionId, source, status})),
      messages: (session?.messages ?? []).map(({id, role, executionId, runStatus, content, acceptsSteering, steeringNotes}) =>
        ({id, role, executionId, runStatus, content, acceptsSteering, steeringNotes}))
    };
  })()`);
}

// Hold each response until the workbench has submitted the corresponding IPC calls.
// A fixed sleep here could make the replay arrive after the turn had already closed.
async function verifySteering(workbench, fixture, timeoutMs) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(fixture.origin) || !fixture.token.startsWith('test-only-')) {
    throw new Error('steering_requires_local_fixture');
  }
  await workbench.settings({
    provider: 'openai',
    apiKey: fixture.token,
    modelMode: 'configured',
    baseUrl: fixture.origin + '/api/v1',
    mainModel: 'petpilot-openai-compatible-fixture'
  });
  const before = fixture.counts();
  const baseline = await inventory(workbench);
  const prompt = '请用一句话介绍图书馆 ' + randomUUID().slice(0, 8) + '。';
  const answer = '阅览室编号为 ' + randomUUID().slice(0, 8) + '。';
  const instruction = '请改为只回答“' + answer + '”';
  const conflict = '改为介绍博物馆。';
  const requestId = randomUUID();
  const initial = Promise.withResolvers();
  const revised = Promise.withResolvers();
  const evidence = {};
  fixture.script([
    {
      text: '图书馆是阅读的好地方。',
      inspectMessages(messages) {
        const users = messages.filter((row) => row.role === 'user');
        evidence.firstPrompt =
          users.length === 1 &&
          users[0].content === prompt &&
          !JSON.stringify(messages).includes(instruction);
        return initial.promise;
      }
    },
    {
      text: answer,
      inspectMessages(messages) {
        const users = messages.filter((row) => row.role === 'user');
        const payload = JSON.stringify(messages);
        evidence.deliveredOnce =
          users.length === 1 &&
          typeof users[0].content === 'string' &&
          users[0].content.startsWith(prompt) &&
          users[0].content.includes(instruction) &&
          payload.split(instruction).length === 2 &&
          !payload.includes(conflict);
        return revised.promise;
      }
    }
  ]);

  try {
    const task = await workbench.call('sendAgentPrompt', { prompt, mode: 'chat', requestId: randomUUID() });
    if (!task?.ok || !task.sessionId || !task.executionId) throw new Error('steering_not_queued');
    const { sessionId, executionId } = task;
    const waitMs = Math.min(timeoutMs ?? 15000, 15000);
    await poll(() => evidence.firstPrompt !== undefined, waitMs, 'steering_first_request_missing');
    const running = (await inventory(workbench, sessionId)).messages.at(-1);
    if (
      running?.role !== 'assistant' ||
      running.executionId !== executionId ||
      running.runStatus !== 'running' ||
      running.acceptsSteering !== true
    ) {
      throw new Error('steering_turn_unavailable');
    }
    const steer = (checkOnly, text = instruction) =>
      workbench.call('steerAgentRun', sessionId, text, running.id, requestId, checkOnly);
    const matches = (reply) =>
      reply?.ok === true &&
      reply.requestId === requestId &&
      reply.sessionId === sessionId &&
      reply.assistantMessageId === running.id;
    const recovered = (reply, active) =>
      matches(reply) &&
      reply.active === active &&
      reply.recovered === true &&
      reply.applied === true &&
      reply.queued === 0;

    const missing = await steer(true);
    evidence.missingBeforeSend = missing?.ok === false && missing.notFound === true && !missing.uncertain;
    const accepted = await steer(false);
    evidence.accepted =
      matches(accepted) && accepted.active === true && accepted.queued === 1 && !accepted.recovered;
    initial.resolve();

    await poll(() => evidence.deliveredOnce !== undefined, waitMs, 'steering_second_request_missing');
    const replay = await steer(false);
    const checked = await steer(true);
    evidence.replayRecovered = recovered(replay, true) && recovered(checked, true);
    const rejected = await steer(false, conflict);
    evidence.conflictRejected =
      rejected?.ok === false &&
      !rejected.uncertain &&
      !rejected.notFound &&
      typeof rejected.error === 'string' &&
      Boolean(rejected.error.trim());
    revised.resolve();

    const reply = await workbench.awaitTurn(sessionId, { executionId, timeoutMs });
    evidence.exactReply =
      reply.status === 'answered' &&
      reply.replyId === running.id &&
      reply.content === answer &&
      !reply.bundled &&
      reply.calls.length === 0;
    const finished = await steer(true);
    const repeated = await steer(false);
    evidence.completedReceipt = recovered(finished, false) && recovered(repeated, false);

    const state = await poll(
      async () => {
        const snapshot = await inventory(workbench, sessionId);
        return snapshot.tasks.some((job) => job.id === executionId && job.status === 'completed') && snapshot;
      },
      waitMs,
      'steering_task_not_settled'
    );
    const jobs = state.tasks.filter((job) => !baseline.tasks.some((prior) => prior.id === job.id));
    const sessions = state.sessions.filter((id) => !baseline.sessions.includes(id));
    evidence.singleTask =
      jobs.length === 1 &&
      jobs[0].id === executionId &&
      jobs[0].sessionId === sessionId &&
      jobs[0].source === 'chat';
    const [user, assistant] = state.messages;
    evidence.singleTurn =
      sessions.length === 1 &&
      sessions[0] === sessionId &&
      state.messages.length === 2 &&
      user.role === 'user' &&
      user.executionId === executionId &&
      user.content === prompt &&
      assistant.role === 'assistant' &&
      assistant.id === running.id &&
      assistant.executionId === executionId &&
      assistant.runStatus === 'answered' &&
      assistant.content === answer;
    const notes = state.messages.flatMap((message) => message.steeringNotes ?? []);
    evidence.singleNote =
      notes.length === 1 &&
      assistant?.steeringNotes?.length === 1 &&
      notes[0].id === 'steer_' + requestId &&
      notes[0].text === instruction &&
      Number.isFinite(notes[0].appliedAt) &&
      notes[0].appliedAt >= notes[0].createdAt;
    const after = fixture.counts();
    evidence.noExtraRequests =
      after.apiRequests === before.apiRequests + 2 &&
      after.apiFailures === before.apiFailures &&
      after.liveRequests === before.liveRequests;
    return { status: 'steering_verified', evidence };
  } finally {
    initial.resolve();
    revised.resolve();
  }
}

module.exports = { verifySteering };
