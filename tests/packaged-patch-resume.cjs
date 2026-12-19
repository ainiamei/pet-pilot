const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { chmod, lstat, mkdir, readFile } = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { poll } = require('./packaged-workbench.cjs');

// Block creation only in the second file's new, disposable parent. The patch
// can still inspect both paths and record the complete plan before writing.
async function setWritable(dir, writable) {
  if (process.platform !== 'win32') return chmod(dir, writable ? 0o700 : 0o500);
  const rule = writable ? ['/remove:d', '*S-1-1-0'] : ['/deny', '*S-1-1-0:(WD)'];
  await promisify(execFile)('icacls.exe', [dir, ...rule], { windowsHide: true, timeout: 10000 });
}

async function version(file) {
  try {
    const info = await lstat(file, { bigint: true });
    if (!info.isFile()) throw new Error('patch_target_not_file');
    return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function verifyPatchResume({ workbench, fixture, begin, restart, step, timeoutMs }) {
  const marker = randomUUID().slice(0, 8);
  const folder = 'pending-' + marker;
  const first = 'first-' + marker + '.txt';
  const second = folder + '/second.txt';
  const firstLine = '已交付 ' + marker;
  const secondLine = '续写 ' + marker;
  const patch = [
    '*** Begin Patch',
    '*** Add File: ' + first,
    '+' + firstLine,
    '*** Add File: ' + second,
    '+' + secondLine,
    '*** End Patch'
  ].join('\n');
  const file = (name) => path.join(workbench.workspace, name);
  const matches = async (name, line) => (await readFile(file(name))).equals(Buffer.from(line + '\n'));
  await begin([step('apply_patch', { patch }), { text: '请核验两个文件。' }]);
  const counts = fixture.counts();
  const dir = file(folder);
  await mkdir(dir, { mode: 0o700 });
  let initial;
  try {
    await setWritable(dir, false);
    initial = await workbench.send(
      '请创建并检查两份文件 ' +
        first +
        ' 和 ' +
        second +
        '，内容依次为「' +
        firstLine +
        '」和「' +
        secondLine +
        '」。',
      'safe_code',
      timeoutMs
    );
  } finally {
    await setWritable(dir, true);
  }

  const state = () =>
    workbench.evaluate(`(async () => {
    const {sessions} = await window.pilotAPI.getInitState();
    const session = sessions.find(item => item.id === ${JSON.stringify(initial.sessionId)});
    if (!session) return null;
    return {checkpoint: session.checkpoint?.assistantMessageId,
      changes: session.fileDiffs.map(({id, messageId, filePath, operation}) => ({id, messageId, filePath, operation}))};
  })()`);
  const written = (snapshot, name, replyId) =>
    snapshot.changes.filter(
      (row) =>
        row.operation === 'write' &&
        row.messageId === replyId &&
        path.relative(file(name), row.filePath) === ''
    );
  const before = await version(file(first));
  const evidence = {
    partialDelivery:
      initial.status === 'partially_completed' &&
      initial.checkpoint &&
      initial.calls.some((call) => call.name === 'apply_patch' && call.status === 'error') &&
      Boolean(before) &&
      (await matches(first, firstLine)) &&
      (await version(file(second))) === null
  };
  if (!evidence.partialDelivery) return { reply: initial, evidence };
  await poll(
    async () =>
      (await workbench.call('backgroundTasks')).some(
        (job) => job.sessionId === initial.sessionId && job.status === 'waiting'
      ),
    8000,
    'patch_task_not_waiting'
  );
  workbench = await restart();
  const saved = await state();
  evidence.restartBound =
    saved?.checkpoint === initial.replyId &&
    saved.changes.length === 1 &&
    written(saved, first, initial.replyId).length === 1 &&
    (await version(file(first))) === before &&
    (await version(file(second))) === null;
  if (!evidence.restartBound) return { reply: initial, evidence };

  await workbench.call('openWorkbench', 'tasks', initial.sessionId);
  const recovery = '.chat-scroll [data-message-id="' + initial.replyId + '"] .turn-recovery';
  const root = 'document.querySelector(' + JSON.stringify(recovery) + ')';
  evidence.progressVisible = await poll(
    () =>
      workbench.evaluate(`(() => {
      const row = ${root};
      if (!row?.checkVisibility()) return false;
      const progress = row.querySelector('.patch-progress');
      const summary = progress?.querySelector('summary');
      if (!summary?.textContent.includes('1/2')) return false;
      if (!progress.open) summary.click();
      const paths = [...progress.querySelectorAll('li')];
      const button = row.querySelector('button.btn');
      if (!paths[0]?.textContent.includes(${JSON.stringify(first)}) || !paths[0].textContent.includes('已记录')
          || !paths[1]?.textContent.includes('second.txt') || !paths[1].textContent.includes('待核对')
          || button?.textContent !== '核对文件并继续' || button.disabled) return false;
      button.focus();
      return document.activeElement === button;
    })()`),
    10000,
    'patch_progress_missing'
  );
  // No tool calls are supplied on resume. Only the persisted plan can finish the patch.
  fixture.script([{ text: '已核对交付结果。' }]);
  // Chromium activates a native button on the Enter character, not on rawKeyDown alone.
  for (const type of ['keyDown', 'keyUp']) {
    await workbench.input('dispatchKeyEvent', {
      type,
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      text: type === 'keyDown' ? '\r' : ''
    });
  }
  const reply = await workbench.awaitTurn(initial.sessionId, {
    timeoutMs: Math.min(timeoutMs, 30_000),
    after: initial.replyId
  });
  const final = await state();
  evidence.completed = reply.status === 'completed' && !reply.checkpoint && !final.checkpoint;
  evidence.firstWrittenOnce =
    written(final, first, initial.replyId)[0]?.id === saved.changes[0].id &&
    (await version(file(first))) === before;
  evidence.secondWrittenOnce =
    final.changes.length === 2 && written(final, second, reply.replyId).length === 1;
  evidence.exactBytes =
    (await matches(first, firstLine)) &&
    Boolean(await version(file(second))) &&
    (await matches(second, secondLine));
  const after = fixture.counts();
  evidence.fixtureOnly =
    !initial.bundled &&
    !reply.bundled &&
    after.apiRequests === counts.apiRequests + 3 &&
    after.apiFailures === counts.apiFailures &&
    after.liveRequests === counts.liveRequests;
  return { reply, evidence };
}

module.exports = { verifyPatchResume };
