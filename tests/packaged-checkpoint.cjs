const { lstat } = require('node:fs/promises');
const path = require('node:path');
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

// The two Enter presses must go through the workbench's confirmation UI. A direct
// queue mutation would not catch a missing warning or the wrong row being released.
async function pressEnter(workbench, id, action) {
  const selector = '.turn-queue li[data-turn-id="' + id + '"]';
  await poll(
    () =>
      workbench.evaluate(`(() => {
    const row = document.querySelector(${JSON.stringify(selector)});
    if (!row?.querySelector('.queued-state[data-held="true"]')) return false;
    const button = row.querySelector('button[data-action="${action}"]');
    if (!button?.checkVisibility() || button.disabled) return false;
    if (${action === 'confirm-release'} && !row.querySelector('.queue-confirm[role="alert"]')?.textContent.includes('检查点')) return false;
    button.focus();
    return document.activeElement === button;
  })()`),
    8000,
    'checkpoint_' + action.replace('-', '_') + '_missing'
  );
  for (const type of ['keyDown', 'keyUp']) {
    await workbench.input('dispatchKeyEvent', {
      type,
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      text: type === 'keyDown' ? '\r' : ''
    });
  }
}

module.exports = async function verifyReplacement({
  workbench,
  initial,
  prior,
  ask,
  answer,
  next,
  kept,
  original,
  missing,
  newFile,
  expected,
  artifact,
  timeoutMs
}) {
  const { sessionId, workspace } = initial;
  const file = (name) => path.join(workspace, name);
  const contents = async (name) => (await artifact(workbench.workspace, file(name), 4096))?.toString('utf8');
  const state = () =>
    workbench.evaluate(`(async () => {
    const { sessions } = await window.pilotAPI.getInitState();
    const session = sessions.find(item => item.id === ${JSON.stringify(sessionId)});
    return {
      checkpoint: session.checkpoint?.assistantMessageId,
      replies: session.messages.filter(item => item.role === 'assistant').map(({id, executionId}) => ({id, executionId})),
      writes: session.fileDiffs.map(({filePath, operation}) => ({filePath, operation}))
    };
  })()`);
  const job = async (id) =>
    (await workbench.call('backgroundTasks')).find((item) => item.sessionId === sessionId && item.id === id);
  const held = async () => {
    const queue = await workbench.call('getQueuedTurns', sessionId);
    const row = queue.ok && queue.turns.find((item) => item.id === next.executionId);
    return row?.hold === 'predecessor' && row.replacesCheckpoint && row.sessionId === sessionId;
  };
  const wrote = (snapshot, name) =>
    snapshot.writes.filter(
      (diff) => diff.operation === 'write' && path.relative(file(name), diff.filePath) === ''
    ).length;
  const originalIntact = async (snapshot) =>
    wrote(snapshot, kept) === 1 && (await contents(kept)) === original && (await absent(file(missing)));
  const matches = (snapshot, executionId, replyId) =>
    snapshot.replies.some((reply) => reply.executionId === executionId && reply.id === replyId);
  const evidence = {
    priorWait: initial.checkpoint && prior.sessionId === sessionId,
    questionInSameChat:
      ask.sessionId === sessionId && answer.status === 'answered' && answer.content.includes('域名系统'),
    checkpointPreservedForQuestion: answer.checkpoint,
    sameChatQueued: next.sessionId === sessionId && Boolean(next.executionId)
  };
  const failed = () => Object.values(evidence).some((value) => value !== true);
  if (failed()) return { status: 'checkpoint_followup_failed', evidence };

  await poll(held, 8000, 'replacement_not_paused');
  const paused = await state();
  evidence.originalCheckpointBound =
    paused.checkpoint === initial.replyId && matches(paused, prior.id, initial.replyId);
  evidence.answerBound = matches(paused, ask.executionId, answer.replyId);
  evidence.pausedBeforeRelease =
    paused.writes.length === 1 && (await originalIntact(paused)) && (await absent(file(newFile)));
  if (failed()) return { status: 'checkpoint_changed_before_release', evidence };

  await workbench.call('openWorkbench', 'tasks', sessionId);
  await pressEnter(workbench, next.executionId, 'release');
  const pending = await state();
  evidence.confirmationRequired =
    (await held()) &&
    (await job(prior.id))?.status === 'waiting' &&
    pending.checkpoint === initial.replyId &&
    !pending.replies.some((reply) => reply.executionId === next.executionId);
  evidence.noPrematureWrites =
    pending.writes.length === 1 && (await originalIntact(pending)) && (await absent(file(newFile)));
  if (failed()) return { status: 'checkpoint_released_too_early', evidence };

  await pressEnter(workbench, next.executionId, 'confirm-release');
  await poll(
    async () => {
      const status = (await job(next.executionId))?.status;
      if (!status || status === 'cancelled' || status === 'failed') throw new Error('replacement_job_lost');
      return status !== 'queued';
    },
    8000,
    'checkpoint_release_failed'
  );
  const second = await workbench.awaitTurn(sessionId, {
    after: answer.replyId,
    timeoutMs,
    executionId: next.executionId
  });
  const final = await state();
  evidence.sameChatTask = second.status === 'completed' && matches(final, next.executionId, second.replyId);
  evidence.oldTaskNotRetried =
    (await job(prior.id))?.status === 'cancelled' &&
    !final.checkpoint &&
    final.replies.filter((reply) => reply.executionId === prior.id).length === 1;
  evidence.originalFilePreserved = await originalIntact(final);
  evidence.singleWrite =
    final.writes.length === 2 &&
    wrote(final, newFile) === 1 &&
    second.calls.filter((call) => call.name === 'write_file' && call.status === 'done').length === 1;
  evidence.exactBytes = (await contents(newFile)) === expected;
  evidence.nextArtifact = second.artifacts.includes(file(newFile));
  return { reply: second, evidence };
};
