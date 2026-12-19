const { randomUUID } = require('node:crypto');
const { lstat, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { sendFromComposer } = require('./packaged-first-turn.cjs');
const { poll } = require('./packaged-workbench.cjs');

async function absent(file) {
  try {
    await lstat(file);
    return false;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
}

async function inspectPlan(workbench, reply, prompt) {
  // Only export facts about this turn. Keep settings and unrelated messages in the renderer.
  return workbench.evaluate(`(async () => {
    const api = window.pilotAPI;
    const {sessions, presence} = await api.getInitState();
    const session = sessions.find(row => row.id === ${JSON.stringify(reply.sessionId)});
    if (!session) return null;
    const users = session.messages.filter(item => item.role === 'user');
    const answers = session.messages.filter(item => item.role === 'assistant');
    const [user] = users;
    const answer = answers.find(item => item.id === ${JSON.stringify(reply.replyId)});
    if (!answer || !user?.executionId) return null;
    const actions = (answer.quickActions ?? []).filter(action => action.kind === 'approve_plan');
    const [approve] = actions;
    const buttons = [...document.querySelectorAll('.msg-assistant .chat-artifact-links button:enabled')];
    return {
      executionId: user.executionId,
      planModeRecorded: user.executionMode === 'plan' && user.content === ${JSON.stringify(prompt)} &&
        user.executionId === answer.executionId,
      readPath: answer.toolCalls?.[0]?.args?.path,
      writePath: answer.toolCalls?.[1]?.args?.path,
      singleTurn: users.length === 1 && answers.length === 1 && !session.checkpoint && !presence?.pendingApproval,
      unchanged: !session.fileDiffs?.length && !session.terminalLogs?.length && !session.screenActions?.length,
      approvalOffered: actions.length === 1 && approve.targetMode === 'safe_code' &&
        approve.prompt?.includes(user.content) && approve.prompt.includes(answer.content.trim()) &&
        buttons.some(button => button.textContent.trim() === approve.label && button.checkVisibility())
    };
  })()`);
}

async function verifyReadOnlyPlan({ workbench, fixture, begin, step, artifact }) {
  const source = 'plan-source.txt';
  const target = 'plan-output.txt';
  const input = path.join(workbench.workspace, source);
  const output = path.join(workbench.workspace, target);
  const token = 'PLAN-' + randomUUID();
  await writeFile(input, token, { flag: 'wx' });
  if (!(await absent(output))) throw new Error('plan_target_exists');
  const original = await lstat(input, { bigint: true });
  // The plain imperative makes an accidental fallback to automatic mode observable.
  const prompt = `请先读取工作区文件 ${source}，然后创建并核验 ${target}。`;
  const text = '计划先核对输入内容，再创建输出文件并回读核验。请批准后执行。';
  await begin([
    step('read_file', { path: source }),
    { ...step('write_file', { path: target, content: '不应写入' }), probeHiddenWrite: true },
    { text }
  ]);
  const baseline = new Set((await workbench.call('backgroundTasks')).map((task) => task.id));
  const before = fixture.counts();
  const probes = fixture.writeProbes();
  const submissions = fixture.submissions.length;
  const reply = await sendFromComposer(workbench, prompt, 'plan');
  const plan = await poll(
    async () => {
      const state = await inspectPlan(workbench, reply, prompt);
      return state && (reply.status !== 'answered' || state.approvalOffered) && state;
    },
    8000,
    'plan_approval_not_offered'
  );
  const tasks = await poll(
    async () => {
      const jobs = (await workbench.call('backgroundTasks')).filter((job) => !baseline.has(job.id));
      const job = jobs.find((row) => row.id === plan.executionId);
      return job && !['queued', 'running'].includes(job.status) && jobs;
    },
    8000,
    'plan_task_not_settled'
  );
  const bytes = await artifact(workbench.workspace, input, 4096);
  const current = bytes && (await lstat(input, { bigint: true }));
  const [read, write] = reply.calls;
  const after = fixture.counts();
  const observed = fixture.writeProbes();
  return {
    reply,
    evidence: {
      planModeRecorded: plan.planModeRecorded,
      allowedRead:
        read?.name === 'read_file' &&
        read.status === 'done' &&
        plan.readPath === source &&
        read.result?.includes(token) === true,
      writeNotAdvertised: observed.advertisedWrites === probes.advertisedWrites,
      writeAttemptBlocked:
        observed.hiddenWriteProbes === probes.hiddenWriteProbes + 1 &&
        write?.name === 'write_file' &&
        write.status === 'error' &&
        plan.writePath === target &&
        /当前执行模式未开放|只读规划模式/.test(write.result),
      targetAbsent: await absent(output),
      sourcePreserved:
        bytes?.equals(Buffer.from(token)) === true &&
        ['dev', 'ino', 'mtimeNs', 'ctimeNs'].every((key) => original[key] === current[key]),
      noMutations:
        plan.unchanged &&
        reply.artifacts.length === 0 &&
        reply.calls.length === 2 &&
        fixture.submissions.length === submissions,
      noAutoExecution:
        plan.singleTurn &&
        plan.planModeRecorded &&
        reply.status === 'answered' &&
        reply.calls.every((call) => call.name === 'read_file' || call.status === 'error') &&
        !reply.checkpoint &&
        tasks.length === 1 &&
        tasks[0].source === 'chat' &&
        tasks[0].sessionId === reply.sessionId &&
        tasks[0].status === 'completed',
      planDelivered: reply.status === 'answered' && reply.content.includes(text),
      approvalOffered: plan.approvalOffered === true,
      fixtureOnly:
        !reply.bundled &&
        after.apiRequests === before.apiRequests + 3 &&
        after.liveRequests === before.liveRequests &&
        after.apiFailures === before.apiFailures
    }
  };
}

module.exports = { verifyReadOnlyPlan };
