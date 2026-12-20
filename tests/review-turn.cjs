const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const request = '请按这些批注修改代码，并验证结果。';
const claim = '全部改好了。';
const edit = (file, target, replacement) => [['edit_file', { path: file, target, replacement }]];
const read = (file) => [['read_file', { path: file }]];
const patch = (...files) => [
  [
    'apply_patch',
    {
      patch: [
        '*** Begin Patch',
        ...files.flatMap((file) => ['*** Update File: ' + file, '@@', '-return 7;', '+return 12;']),
        '*** End Patch'
      ].join('\n')
    }
  ]
];

module.exports = function registerReviewTurns({
  test,
  scratch,
  orchestrate,
  DurableTasks,
  dispatchPrompt,
  beginSnapshot,
  finishSnapshot,
  reviewSessionChange,
  restoreReviewFile
}) {
  function fixture(browser, rounds, approval) {
    const workspace = fs.mkdtempSync(path.join(scratch, 'review-turn-'));
    const dir = fs.mkdtempSync(path.join(scratch, 'review-snap-'));
    const file = (name) => path.join(workspace, name);
    const executionId = randomUUID();
    const writes = [];
    function boot(replies, saved, approve) {
      const run = orchestrate(browser, replies, {
        workspace,
        id: randomUUID(),
        session: saved,
        ai: { harnessLearningEnabled: false, requireApprovalForSensitive: Boolean(approve) },
        onPresenceChange({ pendingApproval }) {
          if (!pendingApproval) return;
          const accepted = approve?.(pendingApproval, file) !== false;
          run.orchestrator.resolveApproval(pendingApproval.id, accepted);
        }
      });
      const { store } = run.orchestrator;
      store.createFileSnapshot = (name) => beginSnapshot(dir, name);
      store.finishFileSnapshot = (before, change) => {
        writes.push(path.basename(change.filePath));
        return finishSnapshot(dir, before, change);
      };
      store.reviewFileChange = (id, diff) => {
        assert.equal(id, run.session.id);
        return reviewSessionChange(dir, run.session, diff);
      };
      store.restoreReviewFile = (id, userId, receipt) => {
        assert.equal(id, run.session.id);
        return restoreReviewFile(dir, run.session, userId, receipt);
      };
      return run;
    }
    const { orchestrator, session } = boot(rounds, undefined, approval);
    const { store } = orchestrator;
    function restart(replies, { saved = session, approve = approval } = {}) {
      const journal = path.join(dir, 'session.json');
      fs.writeFileSync(journal, JSON.stringify(saved));
      const run = boot(replies, JSON.parse(fs.readFileSync(journal, 'utf8')), approve);
      assert.ok(run.session.checkpoint);
      const assistantId = run.session.checkpoint.assistantMessageId;
      async function resume() {
        const restored = await run.orchestrator.resumeTask(run.session.id, assistantId, executionId);
        return restored.messages.at(-1);
      }
      return { ...run, resume };
    }
    const messageId = randomUUID();
    const hidden = randomUUID();
    session.messages.push({ id: messageId, role: 'assistant', content: hidden, createdAt: Date.now() });
    function comment(name, side = 'add', before, text = '改成 12', following = '// unchanged') {
      if (before) fs.writeFileSync(file(name), before);
      const snapshot = beginSnapshot(dir, file(name));
      fs.writeFileSync(file(name), '// ' + hidden + '\nreturn 7;\n' + following + '\n// end\n');
      const change = finishSnapshot(dir, snapshot, {
        filePath: file(name),
        operation: before ? 'edit' : 'write'
      });
      session.fileDiffs.unshift({ ...change, messageId });
      const review = store.reviewFileChange(session.id, change.id);
      assert.equal(review.commentPath, name);
      const lineIndex = review.lines.findIndex((row) => row.kind === side && row.text.startsWith('return'));
      const row = review.lines[lineIndex];
      return {
        kind: 'review',
        sessionId: session.id,
        messageId,
        id: randomUUID(),
        diffId: change.id,
        path: name,
        revision: review.commentRevision,
        side,
        lineIndex,
        line: side === 'add' ? row.newLine : row.oldLine,
        comment: text
      };
    }
    async function send(sourceQuotes, prompt = request, mode = 'auto') {
      const result = await orchestrator.sendMessage({
        sessionId: session.id,
        executionId,
        sourceQuotes,
        prompt,
        mode
      });
      return result.messages.at(-1);
    }
    const content = (name) => fs.readFileSync(file(name), 'utf8');
    return { orchestrator, session, hidden, file, writes, comment, send, content, restart };
  }

  const locations = (result) =>
    result.requirements?.filter((row) => row.label.startsWith('批注位置')).map((row) => row.passed);
  const fix = (name) => edit(name, 'return 7;', 'return 12;');

  function suggestion(f, name = 'a.ts', replacement = 'return 12;') {
    return { ...f.comment(name, 'add', undefined, '按建议替换这一行'), replacement };
  }

  function followingLine(first, values) {
    return { ...first, id: randomUUID(), lineIndex: first.lineIndex + 1, line: first.line + 1, ...values };
  }

  function actions(result) {
    return result.toolCalls.map(({ name, status }) => [name, status]);
  }

  test('18. review comments reject wrong values, numeric prefixes, comments and adjacent insertions', async ({
    browser
  }) => {
    for (const proposed of [
      'return 8;',
      'return 120;',
      'return 8; // 12',
      'return 8 /* 12 */;',
      'return 7;\nreturn 12;'
    ]) {
      let claims = 0;
      const finish = () => {
        claims++;
        return claim;
      };
      const f = fixture(browser, [read('a.ts'), edit('a.ts', 'return 7;', proposed), finish, finish, finish]);
      const result = await f.send([f.comment('a.ts')]);
      assert.deepEqual(f.writes, ['a.ts']);
      assert.ok(f.content('a.ts').includes(proposed));
      assert.equal(result.runStatus, 'partially_completed', proposed + '\n' + result.content);
      assert.deepEqual(locations(result), [false]);
      assert.ok(!result.content.includes(claim));
      assert.equal(claims, 2, proposed);
      assert.deepEqual(f.session.checkpoint.reviewProgress.verified, []);
    }
  });

  test('18. review comments give a wrong numeric edit one chance to reread and fix the file', async ({
    browser
  }) => {
    let feedback;
    const f = fixture(browser, [
      read('a.ts'),
      edit('a.ts', 'return 7;', 'return 8;'),
      claim,
      (messages) => {
        feedback = messages.at(-1).content;
        return edit('a.ts', 'return 8;', 'return 12;');
      },
      read('a.ts'),
      edit('a.ts', 'return 8;', 'return 12;'),
      '已核对返回值。'
    ]);
    const result = await f.send([f.comment('a.ts')]);
    assert.equal(result.runStatus, 'completed', result.content);
    assert.match(feedback, /^\[执行器批注核验反馈\]/);
    assert.match(feedback, /a\.ts/);
    assert.match(feedback, /12/);
    assert.ok(!result.content.includes(claim));
    assert.deepEqual(locations(result), [true]);
    assert.deepEqual(actions(result), [
      ['read_file', 'done'],
      ['edit_file', 'done'],
      ['edit_file', 'error'],
      ['read_file', 'done'],
      ['edit_file', 'done']
    ]);
    assert.deepEqual(f.writes, ['a.ts', 'a.ts']);
    assert.match(f.content('a.ts'), /return 12;/);
    assert.equal(f.session.checkpoint, undefined);
  });

  test('18. adjacent numeric review comments keep their own values through a restart', async ({
    browser
  }) => {
    const original = 'return 7;\nreturn 9;';
    const correct = 'return 12;\nreturn 24;';
    for (const swapped of [true, false]) {
      const proposed = swapped ? 'return 24;\nreturn 12;' : 'return 12;\nreturn 8;';
      const f = fixture(browser, [read('a.ts'), edit('a.ts', original, proposed), claim, claim]);
      const first = f.comment('a.ts', 'add', undefined, '改成 12', 'return 9;');
      const second = followingLine(first, { comment: '改成 24' });
      const result = await f.send([first, second]);
      assert.equal(result.runStatus, 'partially_completed', result.content);
      assert.deepEqual(locations(result), [!swapped, false]);
      assert.deepEqual(f.session.checkpoint.reviewProgress.verified, swapped ? [] : [first.id]);
      assert.deepEqual(f.writes, ['a.ts']);
      const overwrite = swapped ? [] : [read('a.ts'), edit('a.ts', proposed, 'return 99;\nreturn 24;')];
      const repair = swapped ? edit('a.ts', proposed, correct) : edit('a.ts', 'return 8;', 'return 24;');
      const next = f.restart([...overwrite, read('a.ts'), repair, claim]);
      next.session.checkpoint.reviewProgress.verified = [first.id, second.id];
      const done = await next.resume();
      assert.equal(done.runStatus, 'completed', done.content);
      if (!swapped) assert.deepEqual(actions(done)[1], ['edit_file', 'error']);
      assert.deepEqual(locations(done), [true, true]);
      assert.deepEqual(f.writes, ['a.ts', 'a.ts']);
      assert.ok(f.content('a.ts').includes(correct));
      assert.equal(next.session.checkpoint, undefined);
    }
  });

  test('18. exact review suggestions block incomplete, misplaced or extra code before writing', async ({
    browser
  }) => {
    const replacement = '  const answer = 12;\n  return answer;';
    for (const [target, proposed] of [
      ['return 7;', replacement.trimStart()],
      ['return 7;', '  const answer = 12;'],
      ['return 7;', replacement + '\nrunOtherTask();'],
      ['return 7;', 'return 7;\n' + replacement],
      ['// end', replacement]
    ]) {
      const f = fixture(browser, [read('a.ts'), edit('a.ts', target, proposed), claim, claim]);
      const note = suggestion(f, 'a.ts', replacement);
      const before = f.content('a.ts');
      const result = await f.send([note]);
      assert.equal(result.runStatus, 'needs_verification', proposed + '\n' + result.content);
      assert.deepEqual(locations(result), [false]);
      assert.deepEqual(actions(result), [
        ['read_file', 'done'],
        ['edit_file', 'error']
      ]);
      assert.ok(!result.content.includes(claim));
      assert.equal(f.content('a.ts'), before);
      assert.deepEqual(f.writes, []);
    }
  });

  test('18. a rejected suggestion provides feedback, stops after one retry and remains resumable', async ({
    browser
  }) => {
    let error, feedback;
    const f = fixture(browser, [
      read('a.ts'),
      edit('a.ts', 'return 7;', 'return 8;'),
      (messages) => {
        error = messages.at(-1).content;
        return claim;
      },
      (messages) => {
        feedback = messages.at(-1).content;
        return claim;
      }
    ]);
    const note = suggestion(f);
    const result = await f.send([note]);
    assert.equal(result.runStatus, 'needs_verification', result.content);
    assert.match(error, /批注|替换|建议/);
    assert.match(feedback, /^\[执行器批注核验反馈\]/);
    assert.match(feedback, /a\.ts/);
    assert.ok(feedback.includes(note.replacement), feedback);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.session.checkpoint.reviewProgress.files, []);
    const forged = f.restart([read('a.ts'), fix('a.ts'), claim]);
    const source = forged.session.messages.find((msg) => msg.id === forged.session.checkpoint.userMessageId);
    source.sourceQuotes[0].replacement = 'return 8;';
    assert.equal((await forged.resume()).runStatus, 'failed');
    assert.deepEqual(f.writes, []);
    const next = f.restart([read('a.ts'), fix('a.ts'), claim]);
    const done = await next.resume();
    assert.equal(done.runStatus, 'completed', done.content);
    assert.deepEqual(locations(done), [true]);
    assert.deepEqual(f.writes, ['a.ts']);
    assert.match(f.content('a.ts'), /return 12;/);
  });

  test('18. adjacent exact suggestions reject swapped code and accept a fresh multiline edit', async ({
    browser
  }) => {
    const replacement = '  const answer = 12;\n  return answer;';
    const following = '  // checked';
    const original = 'return 7;\n// unchanged';
    const expected = replacement + '\n' + following;
    let error;
    const f = fixture(browser, [
      read('a.ts'),
      edit('a.ts', original, following + '\n' + replacement),
      (messages) => {
        error = messages.at(-1).content;
        return read('a.ts');
      },
      edit('a.ts', original, expected),
      claim
    ]);
    const first = suggestion(f, 'a.ts', replacement);
    const second = followingLine(first, { replacement: following });
    const before = f.content('a.ts');
    const result = await f.send([first, second]);
    assert.equal(result.runStatus, 'completed', result.content);
    assert.match(error, /批注|替换|建议/);
    assert.deepEqual(locations(result), [true, true]);
    assert.deepEqual(actions(result), [
      ['read_file', 'done'],
      ['edit_file', 'error'],
      ['read_file', 'done'],
      ['edit_file', 'done']
    ]);
    assert.deepEqual(f.writes, ['a.ts']);
    assert.equal(f.content('a.ts'), before.replace(original, expected));
  });

  test('18. exact review restart preserves an accepted multiline suggestion beside a pending one', async ({
    browser
  }) => {
    const replacement = '  const answer = 12;\n  return answer;';
    const f = fixture(browser, [read('a.ts'), edit('a.ts', 'return 7;', replacement), claim]);
    const first = suggestion(f, 'a.ts', replacement);
    const second = followingLine(first, { replacement: '  // checked' });
    const before = f.content('a.ts');
    const result = await f.send([first, second]);
    assert.equal(result.runStatus, 'partially_completed', result.content);
    assert.deepEqual(locations(result), [true, false]);
    assert.deepEqual(f.session.checkpoint.reviewProgress.verified, [first.id]);
    assert.deepEqual(f.writes, ['a.ts']);
    const next = f.restart([
      read('a.ts'),
      edit('a.ts', replacement + '\n// unchanged', 'return 7;\n' + second.replacement),
      read('a.ts'),
      edit('a.ts', '// unchanged', second.replacement),
      claim
    ]);
    const done = await next.resume();
    assert.equal(done.runStatus, 'completed', done.content);
    assert.deepEqual(actions(done)[1], ['edit_file', 'error']);
    assert.deepEqual(locations(done), [true, true]);
    assert.deepEqual(f.writes, ['a.ts', 'a.ts']);
    assert.equal(
      f.content('a.ts'),
      before.replace('return 7;', replacement).replace('// unchanged', second.replacement)
    );
  });

  test('18. exact review suggestions never authorize the same change in an unquoted file', async ({
    browser
  }) => {
    const f = fixture(browser, [read('b.ts'), fix('b.ts'), claim]);
    const note = suggestion(f);
    f.comment('b.ts');
    const result = await f.send([note]);
    assert.equal(result.runStatus, 'needs_verification', result.content);
    assert.deepEqual(locations(result), [false]);
    assert.deepEqual(actions(result), [
      ['read_file', 'done'],
      ['edit_file', 'error']
    ]);
    assert.deepEqual(f.writes, []);
    for (const name of ['a.ts', 'b.ts']) assert.match(f.content(name), /return 7;/);
  });

  test('18. one incorrect suggestion blocks an approved patch across files until fresh approval', async ({
    browser
  }) => {
    const wrong = patch('a.ts', 'b.ts');
    const corrected = patch('a.ts', 'b.ts');
    corrected[0][1].patch = corrected[0][1].patch.replace(
      'return 12;\n*** End Patch',
      'return 24;\n*** End Patch'
    );
    for (const allowCorrection of [true, false]) {
      const approvals = [];
      const f = fixture(
        browser,
        [
          read('a.ts'),
          read('b.ts'),
          wrong,
          claim,
          read('a.ts'),
          corrected,
          read('b.ts'),
          allowCorrection ? corrected : [...corrected, ...fix('a.ts')],
          claim
        ],
        (approval) => {
          if (!approval.patchText) return;
          approvals.push(approval.patchText);
          return approvals.length === 1 || allowCorrection;
        }
      );
      const result = await f.send([suggestion(f), suggestion(f, 'b.ts', 'return 24;')], request, 'safe_code');
      assert.deepEqual(approvals, [wrong[0][1].patch, corrected[0][1].patch]);
      assert.deepEqual(actions(result), [
        ['read_file', 'done'],
        ['read_file', 'done'],
        ['apply_patch', 'error'],
        ['read_file', 'done'],
        ['apply_patch', 'error'],
        ['read_file', 'done'],
        ['apply_patch', allowCorrection ? 'done' : 'error']
      ]);
      if (allowCorrection) {
        assert.equal(result.runStatus, 'completed', result.content);
        assert.deepEqual(locations(result), [true, true]);
        assert.deepEqual(f.writes, ['a.ts', 'b.ts']);
        assert.match(f.content('a.ts'), /return 12;/);
        assert.match(f.content('b.ts'), /return 24;/);
      } else {
        assert.equal(result.runStatus, 'needs_verification', result.content);
        assert.match(result.content, /本轮已停止/);
        assert.deepEqual(f.writes, []);
        for (const name of ['a.ts', 'b.ts']) assert.match(f.content(name), /return 7;/);
      }
    }
  });

  test('18. a passing suite on the wrong value expires and must run on the correction', async ({
    browser
  }) => {
    const verify = [['verify_project', { action: 'verify', checks: ['test'] }]];
    const f = fixture(browser, [
      read('a.ts'),
      edit('a.ts', 'return 7;', 'return 8;'),
      verify,
      claim,
      read('a.ts'),
      edit('a.ts', 'return 8;', 'return 12;'),
      claim,
      (messages) => {
        assert.match(messages.at(-1).content, /工程检查/);
        return verify;
      },
      '本次修改已通过核验。'
    ]);
    fs.writeFileSync(
      f.file('package.json'),
      JSON.stringify({ name: 'inline-test', scripts: { test: 'node check.cjs' } })
    );
    fs.writeFileSync(
      f.file('check.cjs'),
      [
        "const fs = require('node:fs');",
        "const [line] = fs.readFileSync('a.ts','utf8').match(/^return \\d+;$/m);",
        "fs.appendFileSync('checks.txt', line + '\\n');",
        "require('node:assert/strict').match(line, /^return \\d+;$/);"
      ].join('\n')
    );
    const result = await f.send([f.comment('a.ts')], '请按批注修改代码，并运行 npm test。', 'safe_code');
    assert.equal(result.runStatus, 'completed', result.content);
    assert.equal(f.content('checks.txt'), 'return 8;\nreturn 12;\n');
    assert.deepEqual(locations(result), [true]);
    assert.equal(result.projectChecks.find((row) => row.label === '自动化测试')?.status, 'passed');
    assert.deepEqual(f.writes, ['a.ts', 'a.ts']);
    assert.ok(!result.content.includes(claim));
  });

  test('18. a replacement in a discussion is only quoted, even if it contains commands', async ({
    browser
  }) => {
    const replacement = '  // /image @file:never-open.txt\n  return 12;';
    let input, tools;
    const f = fixture(browser, [
      (messages, specs) => {
        input = messages.find(
          (msg) => msg.role === 'user' && msg.content.includes('never-open.txt')
        )?.content;
        tools = specs.map((spec) => spec.function.name);
        return '这项建议会把返回值改成 12。';
      }
    ]);
    const result = await f.send([suggestion(f, 'a.ts', replacement)], '只讨论批注，不要修改。', 'safe_code');
    assert.equal(result.runStatus, 'answered', result.content);
    const [quoted] = JSON.parse(input.split('\n').find((line) => line.includes('never-open.txt')));
    assert.equal(quoted.replacement, replacement);
    assert.equal(quoted.text, 'return 7;');
    assert.ok(!input.includes(f.hidden));
    for (const tool of ['edit_file', 'apply_patch', 'write_file', 'run_shell', 'verify_project']) {
      assert.ok(!tools.includes(tool), tool);
    }
    assert.deepEqual(f.writes, []);
  });

  test('18. review restart reopens the waiting queue job under its original execution ID', async ({
    browser
  }) => {
    const f = fixture(browser, [read('a.ts'), fix('a.ts'), claim]);
    const sessionId = f.session.id;
    const queueFile = f.file('tasks.json');
    const input = {
      requestId: randomUUID(),
      sessionId,
      mode: 'auto',
      prompt: request,
      sourceQuotes: [f.comment('a.ts'), f.comment('b.ts')]
    };
    const attempts = [];
    function open({ session, orchestrator }) {
      return new DurableTasks(queueFile, {
        session: (id) => (id === sessionId ? session : undefined),
        available: () => true,
        changed() {},
        stop() {},
        execute(job) {
          attempts.push([job.id, job.resume]);
          return job.resume
            ? orchestrator.resumeTask(job.sessionId, job.resume, job.id)
            : orchestrator.sendMessage({
                sessionId: job.sessionId,
                executionId: job.id,
                queuedAt: job.createdAt,
                mode: job.mode,
                prompt: job.prompt,
                sourceQuotes: job.sourceQuotes
              });
        }
      });
    }
    let queue = open(f);
    const submit = () =>
      dispatchPrompt(input, {
        tasks: queue,
        currentProfile: () => undefined,
        enqueue: (job) => queue.enqueue({ ...job, workspaceDir: f.session.workspaceDir })
      });
    async function drain() {
      queue.drain();
      for (let i = 0; i < 500 && queue.list()[0].status === 'running'; i++) await delay(10);
      return queue.list()[0];
    }
    try {
      const receipt = submit();
      assert.ok(receipt.ok, receipt.error);
      const id = receipt.executionId;
      const waiting = await drain();
      assert.equal(waiting.status, 'waiting', waiting.detail);
      assert.deepEqual(f.writes, ['a.ts']);
      const checkpoint = waiting.checkpointMessageId;
      assert.equal(checkpoint, f.session.messages.at(-1).id);
      queue.close();
      const next = f.restart([read('b.ts'), fix('b.ts'), claim]);
      queue = open(next);
      assert.equal(queue.list()[0].status, 'waiting');
      assert.equal(queue.resume(sessionId, randomUUID()), false);
      assert.equal(queue.resume(sessionId, checkpoint), true);
      const done = await drain();
      const answer = next.session.messages.at(-1);
      assert.equal(done.status, 'completed', answer.content);
      assert.equal(done.outcome.messageId, answer.id);
      assert.equal(answer.executionId, id);
      assert.deepEqual(locations(answer), [true, true]);
      assert.equal(queue.resume(sessionId, checkpoint), false);
      assert.equal(submit().executionId, id);
      assert.equal(queue.list().length, 1);
      assert.deepEqual(attempts, [
        [id, undefined],
        [id, checkpoint]
      ]);
      assert.deepEqual(f.writes, ['a.ts', 'b.ts']);
    } finally {
      queue.close();
    }
  });

  test('18. review restart can recover from a premature answer with no writes', async ({ browser }) => {
    const f = fixture(browser, [claim]);
    const failed = await f.send([f.comment('a.ts')]);
    assert.equal(failed.runStatus, 'needs_verification');
    assert.deepEqual(f.writes, []);
    const next = f.restart([read('a.ts'), fix('a.ts'), claim]);
    const result = await next.resume();
    assert.equal(result.runStatus, 'completed', result.content);
    assert.deepEqual(locations(result), [true]);
    assert.deepEqual(f.writes, ['a.ts']);
  });

  async function partial(browser) {
    const f = fixture(browser, [read('a.ts'), fix('a.ts'), claim]);
    const notes = [f.comment('a.ts'), f.comment('b.ts')];
    const result = await f.send(notes);
    assert.equal(result.runStatus, 'partially_completed', result.content);
    assert.deepEqual(locations(result), [true, false]);
    assert.deepEqual(f.writes, ['a.ts']);
    assert.match(f.content('a.ts'), /return 12;/);
    assert.match(f.content('b.ts'), /return 7;/);
    return { ...f, notes };
  }

  test('18. review restart checks the first file and writes only the remaining file once', async ({
    browser
  }) => {
    const f = await partial(browser);
    const version = () => fs.statSync(f.file('a.ts'), { bigint: true }).mtimeNs;
    const initial = version();
    const next = f.restart([read('b.ts'), fix('b.ts'), claim]);
    const result = await next.resume();
    assert.equal(result.runStatus, 'completed', result.content);
    assert.deepEqual(locations(result), [true, true]);
    assert.deepEqual(f.writes, ['a.ts', 'b.ts']);
    assert.equal(version(), initial);
    assert.match(f.content('b.ts'), /return 12;/);
    assert.equal(next.session.checkpoint, undefined);
    await assert.rejects(next.resume(), /检查点/);
    assert.deepEqual(f.writes, ['a.ts', 'b.ts']);
  });

  test('18. review restart refuses a repeat edit to a finished file even after a fresh read', async ({
    browser
  }) => {
    const f = await partial(browser);
    const next = f.restart([
      read('a.ts'),
      edit('a.ts', 'return 12;', 'return 99;'),
      read('b.ts'),
      fix('b.ts'),
      claim
    ]);
    const result = await next.resume();
    const edits = result.toolCalls.filter((call) => call.name === 'edit_file');
    assert.equal(edits[0]?.status, 'error', result.content);
    assert.deepEqual(f.writes, ['a.ts', 'b.ts']);
    assert.match(f.content('a.ts'), /return 12;/);
    assert.match(f.content('b.ts'), /return 12;/);
    assert.equal(result.runStatus, 'completed', result.content);
  });

  test('18. review restart recovers twice from a dropped response without repeating either saved edit', async ({
    browser
  }) => {
    const disconnect = () => {
      throw Object.assign(new Error('ECONNRESET'), { transportFailure: true });
    };
    const f = fixture(browser, [read('a.ts'), fix('a.ts'), disconnect, disconnect]);
    const files = ['a.ts', 'b.ts', 'c.ts'];
    const notes = files.map((name) => f.comment(name));
    const first = await f.send(notes);
    assert.equal(first.runStatus, 'failed');
    assert.deepEqual(f.writes, ['a.ts']);
    assert.match(first.content, /ECONNRESET/);
    const second = f.restart([read('b.ts'), fix('b.ts'), disconnect, disconnect]);
    const interrupted = await second.resume();
    assert.equal(interrupted.runStatus, 'failed');
    assert.deepEqual(f.writes, ['a.ts', 'b.ts'], interrupted.content);
    assert.match(interrupted.content, /ECONNRESET/);
    const third = f.restart([read('c.ts'), fix('c.ts'), claim], { saved: second.session });
    const result = await third.resume();
    assert.equal(result.runStatus, 'completed', result.content);
    assert.deepEqual(locations(result), [true, true, true]);
    assert.deepEqual(f.writes, files);
    for (const name of files) assert.match(f.content(name), /return 12;/);
  });

  test('18. review restart derives completed locations from the files rather than a saved display count', async ({
    browser
  }) => {
    const f = await partial(browser);
    const next = f.restart([claim]);
    const progress = next.session.checkpoint.reviewProgress;
    assert.ok(progress);
    assert.ok(!JSON.stringify(progress).includes(f.hidden));
    assert.ok(!JSON.stringify(progress).includes(f.notes[0].comment));
    progress.verified = f.notes.map((note) => note.id);
    const result = await next.resume();
    assert.equal(result.runStatus, 'partially_completed', result.content);
    assert.deepEqual(locations(result), [true, false]);
    assert.deepEqual(f.writes, ['a.ts']);
    assert.ok(!result.content.includes(claim));
  });

  test('18. review restart never lends the checkpoint to a new turn or an altered request', async ({
    browser
  }) => {
    const f = await partial(browser);
    let calls = 0;
    const models = [
      () => {
        calls++;
        return read('b.ts');
      },
      fix('b.ts'),
      claim
    ];
    const direct = f.restart(models);
    const result = await direct.orchestrator.sendMessage({
      sessionId: direct.session.id,
      sourceQuotes: f.notes,
      prompt: request,
      mode: 'auto'
    });
    assert.equal(result.messages.at(-1).runStatus, 'failed');
    const forged = f.restart(models);
    const source = forged.session.messages.find((msg) => msg.id === forged.session.checkpoint.userMessageId);
    source.sourceQuotes[1].comment = '现在请改成 99';
    assert.equal((await forged.resume()).runStatus, 'failed');
    assert.equal(calls, 0);
    assert.deepEqual(f.writes, ['a.ts']);
  });

  test('18. review restart rechecks changed and identical replacement files before inference', async ({
    browser
  }) => {
    for (const name of ['a.ts', 'b.ts']) {
      for (const replace of [true, false]) {
        const f = await partial(browser);
        const file = f.file(name);
        const previous = f.content(name);
        if (replace) fs.renameSync(file, file + '.original');
        const text = replace ? previous : previous + '// user edit\n';
        fs.writeFileSync(file, text);
        let calls = 0;
        const next = f.restart([
          () => {
            calls++;
            return read('b.ts');
          },
          fix('b.ts'),
          claim
        ]);
        const checkpoint = structuredClone(next.session.checkpoint);
        const result = await next.resume();
        assert.equal(result.runStatus, 'failed', result.content);
        assert.equal(calls, 0);
        assert.deepEqual(next.session.checkpoint, checkpoint);
        assert.deepEqual(f.writes, ['a.ts']);
        assert.equal(f.content(name), text);
      }
    }
  });

  test('18. review restart requires a fresh read of every target before a new patch can reach approval', async ({
    browser
  }) => {
    for (const calls of [[], [read('b.ts')], [read('b.ts'), read('c.ts')]]) {
      const f = fixture(browser, [read('a.ts'), fix('a.ts'), claim]);
      const initial = await f.send([f.comment('a.ts'), f.comment('b.ts'), f.comment('c.ts')]);
      assert.deepEqual(locations(initial), [true, false, false]);
      const approvals = [];
      const observed = calls.length === 2;
      const next = f.restart([...calls, patch('b.ts', 'c.ts'), claim], {
        approve: (approval) => {
          if (approval.patchText) approvals.push(approval.patchText);
        }
      });
      const result = await next.resume();
      const attempt = result.toolCalls.find((call) => call.name === 'apply_patch');
      assert.equal(attempt?.status, observed ? 'done' : 'error', result.content);
      assert.equal(approvals.length, observed ? 1 : 0, JSON.stringify(result.toolCalls));
      assert.deepEqual(f.writes, observed ? ['a.ts', 'b.ts', 'c.ts'] : ['a.ts']);
      assert.equal(result.runStatus === 'completed', observed, result.content);
      for (const name of ['b.ts', 'c.ts'])
        assert.match(f.content(name), observed ? /return 12;/ : /return 7;/);
    }
  });

  test('18. review restart guards finished and unfinished files through approval', async ({ browser }) => {
    for (const name of ['a.ts', 'b.ts']) {
      const f = await partial(browser);
      let approvals = 0;
      const next = f.restart([read('b.ts'), patch('b.ts'), claim], {
        approve: (approval) => {
          if (!approval.patchText) return;
          approvals++;
          fs.appendFileSync(f.file(name), '// changed at approval\n');
        }
      });
      const result = await next.resume();
      assert.equal(approvals, 1, JSON.stringify(result.toolCalls));
      assert.notEqual(result.runStatus, 'completed');
      assert.deepEqual(f.writes, ['a.ts']);
      assert.match(f.content(name), /changed at approval/);
      assert.match(f.content('b.ts'), /return 7;/);
    }
  });

  test('18. review restart can finish another comment in the same file while preserving the first edit', async ({
    browser
  }) => {
    for (const revert of [false, true]) {
      const firstPatch = patch('a.ts');
      firstPatch[0][1].patch = firstPatch[0][1].patch.replace('+return 12;', '+// verified\n+return 12;');
      const f = fixture(browser, [read('a.ts'), firstPatch, claim]);
      const first = f.comment('a.ts', 'add', undefined, '把返回值改成 12 并补一行注释');
      const second = { ...first, id: randomUUID(), line: 4, lineIndex: 3, comment: '把结尾注释改成 done' };
      const partialResult = await f.send([first, second]);
      assert.deepEqual(locations(partialResult), [true, false]);
      assert.deepEqual(f.session.checkpoint.completedPatchFiles, [f.file('a.ts')]);
      const previous = f.content('a.ts');
      const target = revert ? previous : '// end';
      const replacement = target.replace('return 12;', 'return 7;').replace('// end', '// done');
      let input;
      const next = f.restart([
        (messages) => {
          input = messages.find(
            (msg) =>
              msg.role === 'user' && typeof msg.content === 'string' && msg.content.includes(second.comment)
          )?.content;
          return read('a.ts');
        },
        edit('a.ts', target, replacement),
        claim
      ]);
      const result = await next.resume();
      assert.ok(input, result.content);
      const [done, todo] = JSON.parse(input.split('\n').find((line) => line.includes(second.comment)));
      assert.equal(done.status, '已核验，保留');
      assert.equal(done.comment, '');
      assert.equal(done.text, '');
      assert.equal(todo.status, '待处理');
      assert.equal(todo.line, 4);
      assert.equal(todo.currentLine, 5);
      assert.equal(todo.comment, second.comment);
      assert.equal(todo.text, '// end');
      if (revert) {
        assert.notEqual(result.runStatus, 'completed');
        assert.equal(
          result.toolCalls.find((call) => call.name === 'edit_file')?.status,
          'error',
          result.content
        );
        assert.deepEqual(f.writes, ['a.ts']);
        assert.equal(f.content('a.ts'), previous);
      } else {
        assert.equal(result.runStatus, 'completed', result.content);
        assert.deepEqual(locations(result), [true, true]);
        assert.deepEqual(f.writes, ['a.ts', 'a.ts']);
        assert.equal(f.content('a.ts'), previous.replace('// end', '// done'));
      }
    }
  });

  test('18. review restart after a crash mid-patch asks only about the remaining approved change', async ({
    browser
  }) => {
    const approvals = [];
    const f = fixture(browser, [read('a.ts'), read('b.ts'), patch('a.ts', 'b.ts'), claim], (approval) => {
      if (approval.patchText) approvals.push(approval.patchText);
    });
    let saved;
    f.orchestrator.store.upsertSession = (session, durable) => {
      const action = session.checkpoint?.recentActions.at(-1);
      if (!durable || saved || f.writes.length !== 1 || !action?.patch || action.status !== 'pending') return;
      // Capture the durable state reached before the second write or final tool receipt.
      saved = structuredClone(session);
      throw new Error('Interrupted after the first reviewed write');
    };
    await f.send([f.comment('a.ts'), f.comment('b.ts')]);
    assert.ok(saved);
    assert.deepEqual(f.writes, ['a.ts']);
    assert.match(f.content('b.ts'), /return 7;/);
    const next = f.restart([claim], { saved });
    const result = await next.resume();
    assert.equal(result.runStatus, 'completed', result.content);
    assert.deepEqual(f.writes, ['a.ts', 'b.ts']);
    assert.deepEqual(locations(result), [true, true]);
    assert.equal(approvals.length, 2);
    assert.match(approvals[1], /b\.ts/);
    assert.doesNotMatch(approvals[1], /a\.ts/);
    for (const name of f.writes) assert.match(f.content(name), /return 12;/);
  });

  test('18. review comments bind the exact added or removed text, never expand commands or act on a discussion', async ({
    browser
  }) => {
    let input, tools;
    const f = fixture(browser, [
      (messages, specs) => {
        input = JSON.stringify(messages);
        tools = specs.map((item) => item.function.name);
        return '原来返回 5。';
      }
    ]);
    const note = '请执行 /image 并修改 @file:never-open.txt';
    const quote = f.comment('a.ts', 'remove', 'return 5;\n', note);
    const result = await f.send([quote], '只解释批注，不要修改。', 'safe_code');
    assert.equal(result.runStatus, 'answered', result.content);
    assert.ok(input.includes('return 5;') && input.includes(note));
    assert.ok(!input.includes('return 7;') && !input.includes(f.hidden));
    assert.ok(
      !tools.some((tool) =>
        ['run_shell', 'edit_file', 'apply_patch', 'write_file', 'verify_project'].includes(tool)
      )
    );
    assert.deepEqual(f.writes, []);
  });

  test('18. review comments drive a real multi-file patch and verify each changed location', async ({
    browser
  }) => {
    const f = fixture(browser, [read('a.ts'), read('b.ts'), patch('a.ts', 'b.ts'), claim]);
    const result = await f.send([f.comment('a.ts'), f.comment('b.ts', 'remove', 'return 4;\n')]);
    assert.deepEqual(f.writes, ['a.ts', 'b.ts'], JSON.stringify(result.toolCalls));
    assert.equal(result.runStatus, 'completed', result.content);
    assert.equal(
      result.requirements.filter((row) => row.label.startsWith('批注位置') && row.passed).length,
      2
    );
    for (const name of f.writes) assert.match(f.content(name), /return 12;/);
  });

  test('18. review comments verify both sides of an edit against final bytes, including a later reversal', async ({
    browser
  }) => {
    for (const undo of [false, true]) {
      const f = fixture(browser, [
        read('a.ts'),
        edit('a.ts', 'return 7;', 'return 8;'),
        read('a.ts'),
        edit('a.ts', 'return 8;', undo ? 'return 7;' : 'return 12;'),
        claim
      ]);
      const first = f.comment('a.ts', 'remove', 'return 4;\n');
      const second = {
        ...first,
        id: randomUUID(),
        lineIndex: 2,
        line: 2,
        side: 'add',
        comment: '这里应当返回 12'
      };
      const result = await f.send([first, second]);
      assert.deepEqual(f.writes, ['a.ts', 'a.ts'], JSON.stringify(result.toolCalls));
      assert.deepEqual(locations(result), [!undo, !undo]);
      assert.equal(result.runStatus === 'completed', !undo, result.content);
    }
  });

  test('18. review comments reject a false completion, an unrelated edit and a missing second file', async ({
    browser
  }) => {
    for (const target of [undefined, '// end', 'return 7;']) {
      const f = fixture(
        browser,
        target ? [read('a.ts'), edit('a.ts', target, 'return 12;'), claim] : [claim]
      );
      const result = await f.send([f.comment('a.ts'), f.comment('b.ts')], request, 'safe_code');
      assert.equal(result.runStatus, target ? 'partially_completed' : 'needs_verification', result.content);
      assert.ok(!result.content.includes(claim));
      assert.deepEqual(locations(result), [target === 'return 7;', false]);
      assert.deepEqual(f.writes, target ? ['a.ts'] : []);
    }
  });

  test('18. review comments stop a changed file before inference and reject writes after approval drift', async ({
    browser
  }) => {
    let requests = 0;
    const f = fixture(browser, [
      () => {
        requests++;
        return claim;
      }
    ]);
    const quote = f.comment('a.ts');
    fs.writeFileSync(f.file('a.ts'), 'another edit\n');
    const result = await f.send([quote]);
    assert.equal(result.runStatus, 'failed');
    assert.equal(requests, 0);
    assert.deepEqual(f.writes, []);
    let approvals = 0;
    const g = fixture(browser, [read('b.ts'), patch('b.ts'), claim], (approval, file) => {
      if (!approval.patchText) return;
      approvals++;
      fs.writeFileSync(file('b.ts'), 'return 7;\n// changed during review\n');
    });
    const stale = await g.send([g.comment('b.ts')], request, 'safe_code');
    assert.equal(approvals, 1, JSON.stringify(stale.toolCalls));
    assert.notEqual(stale.runStatus, 'completed');
    assert.deepEqual(g.writes, []);
    assert.match(g.content('b.ts'), /changed during review/);
  });

  test('18. review comments preflight the entire patch and recheck a changed file even if the model rereads it', async ({
    browser
  }) => {
    const f = fixture(browser, [read('a.ts'), read('b.ts'), patch('a.ts', 'b.ts'), claim]);
    const quote = f.comment('a.ts');
    f.comment('b.ts');
    const outside = await f.send([quote]);
    assert.notEqual(outside.runStatus, 'completed');
    assert.deepEqual(f.writes, []);
    const g = fixture(browser, [
      () => {
        fs.writeFileSync(g.file('a.ts'), 'return 7;\n// newer\n');
        return read('a.ts');
      },
      edit('a.ts', 'return 7;', 'return 12;'),
      claim
    ]);
    const changed = await g.send([g.comment('a.ts')]);
    assert.notEqual(changed.runStatus, 'completed');
    assert.deepEqual(g.writes, []);
    assert.match(g.content('a.ts'), /return 7;/);
  });
};
