const { randomUUID } = require('node:crypto');
const { readFile, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { poll } = require('./packaged-workbench.cjs');

async function verifyProjectRepair({ workbench, fixture, step, begin, restart, timeoutMs }) {
  const name = 'value-' + randomUUID().slice(0, 8);
  const source = name + '.cjs';
  const suite = name + '.test.cjs';
  const attempts = name + '.log';
  const command = 'node --test ' + suite;
  const file = (entry) => path.join(workbench.workspace, entry);
  const read = (entry) => readFile(file(entry), 'utf8');
  const line = (value) => 'module.exports = ' + value + ';';
  // The marker originates in the actual failed child process. Neither the
  // prompt nor any of the scripted model responses can supply it on restart.
  const testBody = [
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    "const fs = require('node:fs');",
    "test('expected module value', () => {",
    "  const value = require('./" + source + "');",
    "  const marker = 'failure-' + require('node:crypto').randomUUID().slice(0, 12);",
    "  fs.appendFileSync('" + attempts + "', value + ' ' + marker + '\\n');",
    "  if (value !== 42) console.error('" + source + ":1:1: ' + marker);",
    '  assert.equal(value, 42, marker);',
    '});',
    ''
  ].join('\n');
  await writeFile(file(source), line(1) + '\n', { flag: 'wx' });
  await writeFile(file(suite), testBody, { flag: 'wx' });

  const patch = [
    '*** Begin Patch',
    '*** Update File: ' + source,
    '@@',
    '-' + line(1),
    '+' + line(41),
    '*** End Patch'
  ].join('\n');
  const verify = () => step('verify_project', { action: 'verify', customCommand: command });
  const stop = { text: '请核验本次修改。' };
  const counts = fixture.counts();
  await begin([step('apply_patch', { patch }), verify(), stop, stop, stop]);
  const initial = await workbench.send(
    '请修改工作区文件 ' + source + ' 的导出值为 42。运行 ' + command + '，修复后复验。',
    'safe_code',
    timeoutMs
  );
  const state = () =>
    workbench.evaluate(`(async () => {
      const { sessions } = await window.pilotAPI.getInitState();
      const session = sessions.find(item => item.id === ${JSON.stringify(initial.sessionId)});
      if (!session) return null;
      return {
        checkpoint: session.checkpoint?.assistantMessageId,
        checks: session.messages.at(-1)?.projectChecks,
        logs: session.terminalLogs.map(({ id, messageId, command, exitCode }) => ({ id, messageId, command, exitCode })),
        edits: session.fileDiffs.map(({ id, filePath, messageId, operation }) => ({ id, filePath, messageId, operation }))
      };
    })()`);
  const edited = (row, reply) =>
    row?.operation === 'edit' &&
    row.messageId === reply.replyId &&
    path.relative(file(source), row.filePath) === '';
  const checked = (row, reply) => row?.command === command && row.messageId === reply.replyId;
  const original = await state();
  const first = await read(attempts);
  const failure = /^41 (failure-[0-9a-f-]{12})\n$/.exec(first)?.[1];
  const evidence = {
    firstFailure:
      Boolean(failure) &&
      initial.status === 'partially_completed' &&
      initial.checkpoint &&
      original?.checkpoint === initial.replyId &&
      original.logs.length === 1 &&
      checked(original.logs[0], initial) &&
      original.logs[0].exitCode === 1 &&
      original.checks?.some((row) => row.status === 'failed' && row.exitCode === 1) &&
      original.edits.length === 1 &&
      edited(original.edits[0], initial) &&
      (await read(source)) === line(41) + '\n'
  };
  if (!evidence.firstFailure) return { reply: initial, evidence };
  await poll(
    async () =>
      (await workbench.call('backgroundTasks')).some(
        (job) => job.sessionId === initial.sessionId && job.status === 'waiting'
      ),
    8000,
    'project_repair_task_not_waiting'
  );
  workbench = await restart();
  const saved = await state();
  evidence.restartBound =
    saved?.checkpoint === initial.replyId &&
    saved.logs.length === 1 &&
    saved.logs[0].id === original.logs[0].id &&
    saved.edits[0]?.id === original.edits[0].id &&
    (await read(attempts)) === first &&
    (await read(source)) === line(41) + '\n';
  if (!evidence.restartBound) return { reply: initial, evidence };

  await workbench.call('openWorkbench', 'tasks', initial.sessionId);
  const activity = '.chat-scroll [data-message-id="' + initial.replyId + '"] .turn-activity';
  await poll(
    () =>
      workbench.evaluate(`(() => {
    const details = document.querySelector(${JSON.stringify(activity)});
    if (!details) return false;
    if (!details.open) details.querySelector('summary').click();
    const button = [...details.querySelectorAll('.source-diagnostics .source-link')]
      .find(item => item.textContent === ${JSON.stringify(source + ':1:1')});
    if (!button?.checkVisibility()) return false;
    button.click();
    return true;
  })()`),
    10000,
    'project_diagnostic_link_missing'
  );
  evidence.diagnosticLocated = await poll(
    () =>
      workbench.evaluate(`(() => {
    const dialog = document.querySelector('dialog.source-preview[open]');
    const row = dialog?.querySelector('.source-line[data-highlighted="true"][data-line="1"] code');
    if (row?.textContent !== ${JSON.stringify(line(41))}) return false;
    dialog.querySelector('.source-close').click();
    return true;
  })()`),
    10000,
    'project_diagnostic_location_wrong'
  );
  const selector = '.chat-scroll [data-message-id="' + initial.replyId + '"] .turn-recovery button.btn';
  let restored = false;
  let reread = false;
  fixture.script([
    {
      ...step('read_file', { path: source }),
      inspectMessages(messages) {
        restored = messages.some((message) => message.role === 'tool' && message.content?.includes(failure));
      }
    },
    {
      ...step('edit_file', { path: source, target: line(41), replacement: line(42) }),
      inspectMessages(messages) {
        const result = messages.at(-1);
        reread = result?.role === 'tool' && result.content?.includes(line(41));
      }
    },
    verify(),
    { text: '已完成复验。' }
  ]);
  await poll(
    () =>
      workbench.evaluate(`(() => {
      const button = document.querySelector(${JSON.stringify(selector)});
      if (!button?.checkVisibility() || button.disabled) return false;
      button.click();
      return true;
    })()`),
    10000,
    'project_repair_button_missing'
  );
  const reply = await workbench.awaitTurn(initial.sessionId, {
    after: initial.replyId,
    timeoutMs: Math.min(timeoutMs, 60000)
  });
  const final = await state();
  evidence.diagnosticRestored = restored;
  evidence.targetReread = reread && reply.calls[0]?.name === 'read_file' && reply.calls[0].status === 'done';
  evidence.exactRepair =
    final.edits.length === 2 &&
    edited(final.edits[0], reply) &&
    final.edits[1].id === original.edits[0].id &&
    (await read(source)) === line(42) + '\n';
  evidence.testIntact = (await read(suite)) === testBody;
  const history = await read(attempts);
  evidence.singleRetest =
    history.startsWith(first) &&
    /^42 failure-[0-9a-f-]{12}\n$/.test(history.slice(first.length)) &&
    final.logs.length === 2 &&
    checked(final.logs[0], reply) &&
    final.logs[0].exitCode === 0 &&
    final.logs[1].id === original.logs[0].id;
  evidence.verified =
    reply.status === 'completed' &&
    !reply.checkpoint &&
    !final.checkpoint &&
    final.checks?.length === 1 &&
    final.checks[0].status === 'passed' &&
    final.checks[0].exitCode === 0;
  const after = fixture.counts();
  evidence.fixtureOnly =
    !initial.bundled &&
    !reply.bundled &&
    after.apiFailures === counts.apiFailures &&
    after.liveRequests === counts.liveRequests;
  return { reply, evidence };
}

module.exports = { verifyProjectRepair };
