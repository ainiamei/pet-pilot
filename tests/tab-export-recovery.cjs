const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');

module.exports = function register({ test, scratch, orchestrate, DurableTasks, getSharedUndoLedger }) {
  const prompt = '把当前表格的项目号和金额保存成 Excel';
  const mode = 'computer_use';
  function start({ browser, origin }, login = false) {
    const workspace = fs.mkdtempSync(path.join(scratch, 'tab-publish-'));
    const output = path.join(workspace, '表格.xlsx');
    const readId = randomUUID();
    const id = randomUUID();
    const sessionId = randomUUID();
    const readLines = ['项目号：P-71 | 金额：45'];
    const frames = {};
    let reads = 0;
    const job = orchestrate(browser, [], {
      id: sessionId,
      workspace,
      ai: { provider: 'openai', apiKey: '' },
      dependencies: {
        tabHandoff: {
          origin: () => origin,
          run: async () => {
            reads++;
            if (login && reads === 1) return { login: true, blocked: true };
            return {
              readId,
              readLines,
              text: readLines[0],
              readTables: [{ start: 0, count: 1, headers: ['项目号', '金额'], complete: true }]
            };
          }
        }
      },
      upsertSession(session, durable) {
        const state = session.checkpoint?.pageExport;
        if (!durable || !state) return;
        const key = state.publication ? 'publishing' : state.observed ? 'checking' : 'login';
        frames[key] ??= JSON.parse(JSON.stringify(session));
      }
    });
    job.session.tabHandoffOrigin = origin;
    const run = () => job.orchestrator.sendMessage({ sessionId, prompt, mode, executionId: id });
    return { frames, job, run, workspace, output, reads: () => reads };
  }

  function recover(browser, saved) {
    const session = structuredClone(saved);
    const job = orchestrate(browser, [], { session, ai: { provider: 'openai', apiKey: '' } });
    return job.orchestrator.resumeTask(
      session.id,
      session.checkpoint.assistantMessageId,
      session.messages.at(-1).executionId
    );
  }

  test('11. restarting during Excel approval or publication pauses the durable queue and verifies only the original inode', async (ctx) => {
    const { frames, run, workspace, output, reads } = start(ctx);
    const finished = (await run()).messages.at(-1);
    assert.equal(finished.runStatus, 'completed', finished.content);
    assert.equal(reads(), 2);
    assert.equal(frames.checking.checkpoint.actionAttempted, false);
    assert.equal(frames.publishing.checkpoint.actionAttempted, true);
    const execId = finished.executionId;
    const before = fs.statSync(output, { bigint: true });
    for (const stage of ['checking', 'publishing']) {
      const saved = structuredClone(frames[stage]);
      const queueFile = path.join(scratch, randomUUID() + '.json');
      const job = {
        sessionId: saved.id,
        workspaceDir: workspace,
        label: prompt,
        prompt,
        mode,
        source: 'chat',
        id: execId,
        status: 'running',
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      fs.writeFileSync(queueFile, JSON.stringify([job]));
      const executions = [];
      const app = orchestrate(ctx.browser, [], { session: saved, ai: { provider: 'openai', apiKey: '' } });
      const queue = new DurableTasks(queueFile, {
        session: () => saved,
        available: () => true,
        changed() {},
        stop() {},
        execute(task) {
          executions.push(task.resume);
          return app.orchestrator.resumeTask(saved.id, task.resume, task.id);
        }
      });
      try {
        queue.drain();
        await wait(20);
        assert.equal(queue.list()[0].status, 'waiting');
        assert.deepEqual(executions, []);
        const checkpoint = saved.checkpoint.assistantMessageId;
        assert.equal(queue.resume(saved.id, checkpoint), true);
        for (let i = 0; i < 125; i++) {
          queue.drain();
          if (['completed', 'failed'].includes(queue.list()[0].status)) break;
          await wait(12);
        }
        assert.deepEqual(executions, [checkpoint]);
        const result = saved.messages.at(-1);
        if (stage === 'checking') {
          assert.notEqual(result.runStatus, 'completed');
          assert.equal(result.artifacts, undefined);
        } else {
          assert.equal(result.runStatus, 'completed', result.content);
          assert.equal(queue.list()[0].status, 'completed');
          assert.deepEqual(result.artifacts, [output]);
          assert.deepEqual(result.undoTransactionIds, finished.undoTransactionIds);
          assert.deepEqual(
            result.toolCalls.map((call) => call.name),
            ['office_file']
          );
          assert.equal(saved.checkpoint, undefined);
        }
        assert.deepEqual(fs.readdirSync(workspace), ['表格.xlsx']);
        const after = fs.statSync(output, { bigint: true });
        assert.equal(after.ino, before.ino);
        assert.equal(after.mtimeNs, before.mtimeNs);
      } finally {
        queue.close();
      }
    }
    assert.equal(getSharedUndoLedger(scratch).rollback(finished.undoTransactionIds[0]).ok, true);
    assert.deepEqual(fs.readdirSync(workspace), []);
  });

  test('11. Excel recovery refuses missing, modified, byte-identical replacement files and redirected requests', async (ctx) => {
    for (const issue of ['lost', 'changed', 'replaced', 'prompt', 'directory']) {
      const { frames, run, output, workspace } = start(ctx);
      const result = (await run()).messages.at(-1);
      assert.equal(result.runStatus, 'completed', result.content);
      const saved = frames.publishing;
      if (issue === 'lost') fs.unlinkSync(output);
      if (issue === 'changed') fs.writeFileSync(output, 'edited');
      if (issue === 'replaced') {
        const moved = path.join(workspace, 'original.xlsx');
        fs.renameSync(output, moved);
        fs.copyFileSync(moved, output);
      }
      if (issue === 'prompt') saved.messages[0].content = '把当前表格的项目号保存成 Excel';
      if (issue === 'directory') saved.currentCwd = scratch;
      const current = fs.existsSync(output) ? fs.readFileSync(output) : null;
      const files = fs.readdirSync(workspace);
      const answer = (await recover(ctx.browser, saved)).messages.at(-1);
      assert.equal(answer.runStatus, 'needs_verification', issue + answer.content);
      assert.equal(answer.undoTransactionIds, undefined);
      assert.equal(answer.artifacts, undefined);
      assert.deepEqual(fs.readdirSync(workspace), files);
      if (current) assert.deepEqual(fs.readFileSync(output), current);
    }
  });

  test('11. login recovery pins the allocated Excel name and rejects a replaced workspace before any new read', async (ctx) => {
    for (const issue of ['occupied', 'parent']) {
      const { job, run, reads, workspace, output } = start(ctx, true);
      const session = await run();
      assert.equal(session.messages.at(-1).runStatus, 'awaiting_user');
      if (issue === 'occupied') fs.writeFileSync(output, 'different owner');
      else {
        fs.renameSync(workspace, workspace + '-previous');
        fs.mkdirSync(workspace);
      }
      const answer = (
        await job.orchestrator.resumeTask(session.id, session.checkpoint.assistantMessageId)
      ).messages.at(-1);
      assert.equal(answer.runStatus, 'needs_verification', answer.content);
      assert.equal(reads(), 1);
      assert.deepEqual(fs.readdirSync(workspace), issue === 'occupied' ? ['表格.xlsx'] : []);
      if (issue === 'occupied') assert.equal(fs.readFileSync(output, 'utf8'), 'different owner');
    }
  });
};
