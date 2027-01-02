const { writeFile } = require('node:fs/promises');
const path = require('node:path');
const { poll } = require('./packaged-workbench.cjs');

// Exercise the installed binary through a disposable profile. Only the model
// responses are scripted. Files, tool dispatch, reviews and persistence are real.
async function verifyPackagedHarness({ workbench, fixture, begin, restart, timeoutMs }) {
  const before = fixture.counts();
  if (!(await workbench.call('clearHarnessPolicies'))) throw Error('harness_reset_failed');
  const read = async (name, value) => {
    await writeFile(path.join(workbench.workspace, name), 'head\n' + value + '\nignored-tail', {
      flag: 'wx'
    });
    let hinted = false;
    let exactRead = false;
    await begin([
      {
        calls: [['read_file', { file_path: name, startLine: '2', endLine: '2', lineNumbers: 'true' }]],
        inspectMessages(rows) {
          hinted = rows.some(
            (row) => row.role === 'system' && row.content.includes('read_file 使用定义中的必填字段 path')
          );
        }
      },
      {
        text: '第二行是 ' + value + '。',
        inspectMessages(rows) {
          const result = rows.filter((row) => row.role === 'tool').at(-1)?.content;
          exactRead =
            typeof result === 'string' && result.includes(value) && !result.includes('ignored-tail');
        }
      }
    ]);
    const reply = await workbench.send('请读取本地文件 ' + name + ' 的第二行', 'auto', timeoutMs);
    const status = await poll(
      async () => {
        const current = await workbench.call('harnessStatus');
        return current.pending === 0 && current.state !== 'running' && current;
      },
      20000,
      'harness_review_timeout'
    );
    const oneRead =
      reply.status === 'answered' &&
      reply.calls.length === 1 &&
      reply.calls[0].name === 'read_file' &&
      reply.calls[0].status === 'done' &&
      exactRead;
    return { oneRead, hinted, status };
  };
  const first = await read('harness-a.txt', 'ZP-317');
  workbench = await restart();
  const next = await read('harness-b.txt', 'MN-422');
  const rule = next.status.recent[0];
  const paused = rule && (await workbench.call('suspendHarnessPolicy', rule.id));
  const rollback = await workbench.call('harnessStatus');
  const cleared = await workbench.call('clearHarnessPolicies');
  const empty = await workbench.call('harnessStatus');
  const after = fixture.counts();
  return {
    status: 'harness_reviewed',
    evidence: {
      firstRead: first.oneRead && !first.hinted && first.status.reuses === 0,
      reviewed: first.status.state === 'ready' && first.status.promoted === 1,
      reusedAfterRestart:
        next.oneRead &&
        next.hinted &&
        next.status.reuses === 1 &&
        next.status.promoted === 1 &&
        rule?.id === first.status.recent[0]?.id,
      suspended: paused === true && rollback.suspended === 1 && rollback.promoted === 0,
      cleared: cleared && empty.recent.length === 0 && empty.pending === 0,
      onlyScriptedCalls:
        after.apiRequests === before.apiRequests + 4 &&
        after.apiFailures === before.apiFailures &&
        after.liveRequests === before.liveRequests
    }
  };
}

module.exports = { verifyPackagedHarness };
