const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = function registerApprovalBoundary({ test, scratch, orchestrate }) {
  const patch = (...files) => [
    'apply_patch',
    {
      patch: [
        '*** Begin Patch',
        ...files.flatMap((file) => ['*** Add File: ' + file, '+created']),
        '*** End Patch'
      ].join('\n')
    }
  ];
  const write = (file) => ['write_file', { path: file, content: 'fallback' }];
  const single = patch('demo.txt');
  const fallback = write('demo.txt');
  const prompt = '请创建 demo.txt 文件。';

  function fixture(browser, batch, decide, sandboxMode = 'workspace-write', next = [fallback]) {
    const workspace = fs.mkdtempSync(path.join(scratch, 'approval-boundary-'));
    const file = (name) => path.join(workspace, name);
    const approvals = [];
    const writes = [];
    let rounds = 0;
    const run = orchestrate(
      browser,
      [
        () => {
          rounds++;
          return batch;
        },
        () => {
          rounds++;
          return next;
        },
        '已完成。'
      ],
      {
        workspace,
        ai: {
          requireApprovalForSensitive: true,
          approvalPolicy: 'on-request',
          sandboxMode,
          harnessLearningEnabled: false
        },
        onPresenceChange({ pendingApproval }) {
          if (!pendingApproval) return;
          approvals.push(pendingApproval);
          decide(pendingApproval, run.orchestrator, file);
        }
      }
    );
    run.orchestrator.store.finishFileSnapshot = (_snapshot, change) => {
      writes.push(path.basename(change.filePath));
      return { ...change, id: 'mutation-' + writes.length };
    };
    return { ...run, file, approvals, writes, rounds: () => rounds };
  }

  async function stopped(run, partial = false) {
    const { messages } = await run.run('safe_code', prompt);
    const reply = messages.at(-1);
    assert.equal(run.rounds(), 1);
    assert.equal(run.approvals.length, 1);
    assert.equal(reply.runStatus, partial ? 'partially_completed' : 'needs_verification', reply.content);
    assert.match(reply.content, /本轮已停止/);
    assert.equal(fs.existsSync(run.file('demo.txt')), false);
    assert.equal(fs.existsSync(run.file('extra.txt')), false);
    assert.equal(run.orchestrator.pendingApprovals.size, 0);
    return reply;
  }

  for (const sameBatch of [true, false]) {
    test(`18. declining a patch prevents a fallback write in the ${sameBatch ? 'same batch' : 'next round'}`, async ({
      browser
    }) => {
      const run = fixture(browser, sameBatch ? [single, fallback] : [single], ({ id }, worker) => {
        worker.resolveApproval(id, false);
      });
      const reply = await stopped(run);
      assert.equal(reply.toolCalls.length, 1);
      assert.equal(reply.toolCalls[0].status, 'error');
      assert.equal(run.session.checkpoint, undefined);
      assert.deepEqual(run.writes, []);
    });
  }

  test('18. rejecting every hunk stops without recording a fictitious patch attempt', async ({ browser }) => {
    const run = fixture(browser, [single, fallback], ({ id }, worker) => {
      worker.resolveApproval(id, true, { hunkDecisions: { 'hunk-1': { action: 'reject' } } });
    });
    const reply = await stopped(run);
    assert.equal(reply.toolCalls[0].status, 'error');
    assert.match(reply.content, /驳回全部/);
    assert.equal(run.session.checkpoint, undefined);
    assert.deepEqual(run.writes, []);
  });

  for (const action of ['comment', 'reject']) {
    test(`18. a partial patch preserves approved writes and ${action} feedback only`, async ({ browser }) => {
      const run = fixture(
        browser,
        [patch('demo.txt', 'kept.txt'), fallback, write('extra.txt')],
        ({ id }, worker) => {
          worker.resolveApproval(id, true, {
            hunkDecisions: {
              'hunk-1': { action, comment: '这一份先不要创建' },
              'hunk-2': { action: 'accept' }
            }
          });
        }
      );
      const reply = await stopped(run, true);
      assert.match(reply.content, /这一份先不要创建/);
      assert.doesNotMatch(reply.content, /请针对以下未采纳块/);
      assert.equal(reply.toolCalls.length, 1);
      assert.equal(reply.toolCalls[0].status, 'done');
      assert.deepEqual(run.writes, ['kept.txt']);
      assert.equal(fs.readFileSync(run.file('kept.txt'), 'utf8'), 'created\n');
      assert.deepEqual(run.session.checkpoint.completedPatchFiles, [run.file('kept.txt')]);
      assert.deepEqual(
        run.session.checkpoint.fileOutputs.map((entry) => entry.path),
        [run.file('kept.txt')]
      );
    });
  }

  test('18. an ordinary refusal stops without another prompt and does not poison a new turn', async ({
    browser
  }) => {
    const run = fixture(
      browser,
      [fallback, write('extra.txt')],
      ({ id }, worker) => {
        worker.resolveApproval(id, run.approvals.length > 1);
      },
      'read-only'
    );
    await stopped(run);
    const next = await run.run('safe_code', prompt);
    assert.equal(run.approvals.length, 2);
    assert.equal(next.messages.at(-1).runStatus, 'completed');
    assert.equal(fs.readFileSync(run.file('demo.txt'), 'utf8'), 'fallback');
  });

  test('18. an expired decision cannot authorize either a patch or a fallback', async ({ browser }) => {
    const receipts = [];
    const run = fixture(browser, [single, fallback], ({ id, createdAt }, worker) => {
      const now = Date.now;
      try {
        // Simulate wake from sleep before the timeout callback has run.
        Date.now = () => createdAt + 11 * 60_000;
        receipts.push(worker.resolveApproval(id, true), worker.resolveApproval(id, false));
      } finally {
        Date.now = now;
        if (worker.pendingApprovals.has(id)) worker.resolveApproval(id, false);
      }
    });
    const reply = await stopped(run);
    assert.deepEqual(receipts, [false, false]);
    assert.match(reply.content, /过期|超时/);
    assert.deepEqual(run.writes, []);
  });

  test('18. a replacement file during delete approval survives the rest of the batch', async ({
    browser
  }) => {
    const remove = ['apply_patch', { patch: '*** Begin Patch\n*** Delete File: target.txt\n*** End Patch' }];
    const run = fixture(browser, [remove, fallback], ({ id }, worker, file) => {
      fs.renameSync(file('target.txt'), file('original.txt'));
      fs.writeFileSync(file('target.txt'), 'user replacement');
      worker.resolveApproval(id, true);
    });
    fs.writeFileSync(run.file('target.txt'), 'original');
    await stopped(run);
    assert.equal(fs.readFileSync(run.file('target.txt'), 'utf8'), 'user replacement');
    assert.deepEqual(run.writes, []);
  });

  test('18. a fully approved patch permits the remaining requested actions', async ({ browser }) => {
    const run = fixture(
      browser,
      [single, write('extra.txt')],
      ({ id }, worker) => {
        worker.resolveApproval(id, true);
      },
      'workspace-write',
      '已完成。'
    );
    const result = await run.run('safe_code', '请创建 demo.txt 和 extra.txt。');
    assert.equal(run.approvals.length, 1);
    assert.equal(result.messages.at(-1).runStatus, 'completed');
    assert.equal(fs.readFileSync(run.file('demo.txt'), 'utf8'), 'created\n');
    assert.equal(fs.readFileSync(run.file('extra.txt'), 'utf8'), 'fallback');
  });

  test('18. malformed and incomplete hunk decisions leave the approval unresolved', async ({ browser }) => {
    const accept = { action: 'accept' };
    const invalid = [
      ['false'],
      [1],
      [true, null],
      [true, { rememberPrefix: true }],
      [true, { hunkDecisions: {} }],
      [true, { hunkDecisions: [accept, accept] }],
      [true, { hunkDecisions: { 'hunk-1': accept } }],
      [true, { hunkDecisions: { 'hunk-1': accept, 'hunk-3': accept } }],
      [true, { hunkDecisions: { 'hunk-1': accept, 'hunk-2': { action: 'bogus' } } }],
      [true, { hunkDecisions: { 'hunk-1': accept, 'hunk-2': { action: 'comment', comment: 1 } } }],
      [false, { hunkDecisions: { 'hunk-1': accept, 'hunk-2': accept } }]
    ];
    const observations = [];
    const run = fixture(browser, [patch('demo.txt', 'extra.txt')], ({ id }, worker) => {
      for (const args of invalid) {
        observations.push([worker.resolveApproval(id, ...args), worker.isApprovalPending(id)]);
      }
      worker.resolveApproval(id, false);
    });
    await stopped(run);
    assert.deepEqual(
      observations,
      invalid.map(() => [false, true])
    );
    assert.deepEqual(run.writes, []);
  });

  for (const approve of [true, false]) {
    test(`18. only the first valid receipt counts when initial approval is ${approve}`, async ({
      browser
    }) => {
      const receipts = [];
      const run = fixture(
        browser,
        [single],
        ({ id }, worker) => {
          receipts.push(
            worker.resolveApproval('unknown-id', true),
            worker.resolveApproval(id, approve),
            worker.resolveApproval(id, approve),
            worker.resolveApproval(id, !approve)
          );
        },
        'workspace-write',
        '已完成。'
      );
      if (approve) {
        const session = await run.run('safe_code', prompt);
        assert.equal(session.messages.at(-1).runStatus, 'completed');
        assert.equal(fs.readFileSync(run.file('demo.txt'), 'utf8'), 'created\n');
      } else await stopped(run);
      assert.deepEqual(receipts, [false, true, false, false]);
      assert.deepEqual(run.writes, approve ? ['demo.txt'] : []);
    });
  }

  // Exercise the real approval gate and project policy store, never the command runner.
  function commandFixture(browser) {
    const workspace = fs.mkdtempSync(path.join(scratch, 'approval-policy-'));
    const home = fs.mkdtempSync(path.join(scratch, 'approval-home-'));
    const script = path.join(workspace, 'test.js');
    const directory = path.join(workspace, '.petpilot');
    const policy = path.join(directory, 'execpolicy.json');
    fs.writeFileSync(
      path.join(workspace, 'package.json'),
      JSON.stringify({ scripts: { test: 'node test.js' } })
    );
    fs.writeFileSync(script, '// original');
    const prompts = [];
    const receipts = [];
    const check = async (decide, command = 'npm test') => {
      const run = orchestrate(browser, [], {
        workspace,
        ai: {
          approvalPolicy: 'untrusted',
          requireApprovalForSensitive: true,
          sandboxMode: 'workspace-write'
        },
        onPresenceChange({ pendingApproval }) {
          if (!pendingApproval) return;
          const { id, rememberPrefix } = pendingApproval;
          prompts.push(rememberPrefix);
          const submit = (approved, options) => {
            receipts.push(run.orchestrator.resolveApproval(id, approved, options));
          };
          if (decide) decide(submit, pendingApproval);
          if (run.orchestrator.pendingApprovals.has(id)) submit(false);
        }
      });
      const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
      try {
        process.env.HOME = home;
        process.env.USERPROFILE = home;
        return await run.orchestrator.authorize(
          'run_shell',
          { command },
          run.session,
          true,
          new AbortController().signal
        );
      } finally {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    };
    const rules = () => (fs.existsSync(policy) ? JSON.parse(fs.readFileSync(policy, 'utf8')).rules : []);
    return { script, directory, policy, prompts, receipts, check, rules };
  }

  for (const command of ['npm test', 'node test.js']) {
    test(`18. changing the script for ${command} before approval cannot grant a later command permission`, async ({
      browser
    }) => {
      const run = commandFixture(browser);
      const reason = await run.check((submit) => {
        fs.writeFileSync(run.script, '// changed during review');
        submit(true, { rememberPrefix: true });
      }, command);
      assert.match(reason, /变化/);
      assert.deepEqual(run.rules(), []);
      assert.match(await run.check(undefined, command), /拒绝/);
      assert.deepEqual(run.prompts, [command, command]);
    });
  }

  test('18. remembering a Node script does not grant permission for another script', async ({ browser }) => {
    const run = commandFixture(browser);
    fs.writeFileSync(path.join(path.dirname(run.script), 'other.js'), '// different script');
    const command = 'node test.js';
    assert.equal(await run.check((submit) => submit(true, { rememberPrefix: true }), command), undefined);
    assert.deepEqual(
      run.rules().map(({ prefix, effect }) => [prefix, effect]),
      [[command, 'allow']]
    );
    assert.equal(await run.check(undefined, command), undefined);
    assert.match(await run.check(undefined, 'node other.js'), /拒绝/);
    assert.deepEqual(run.prompts, [command, 'node other.js']);
  });

  test('18. a newer deny rule survives a stale remember request', async ({ browser }) => {
    const run = commandFixture(browser);
    const rules = [{ prefix: 'npm test', effect: 'deny' }];
    const reason = await run.check((submit) => {
      fs.mkdirSync(run.directory);
      fs.writeFileSync(run.policy, JSON.stringify({ version: 1, rules }));
      submit(true, { rememberPrefix: true });
    });
    assert.match(reason, /禁止|拦截/);
    assert.deepEqual(run.rules(), rules);
    assert.match(await run.check(), /禁止|拦截/);
    assert.deepEqual(run.prompts, ['npm test']);
  });

  test('18. a failed rule write does not silently grant one-time or future permission', async ({
    browser
  }) => {
    const run = commandFixture(browser);
    const reason = await run.check((submit) => {
      fs.writeFileSync(run.directory, 'reserved');
      submit(true, { rememberPrefix: true });
    });
    assert.match(reason, /保存/);
    assert.equal(fs.readFileSync(run.directory, 'utf8'), 'reserved');
    assert.deepEqual(run.rules(), []);
    assert.match(await run.check(), /拒绝/);
    assert.deepEqual(run.prompts, ['npm test', 'npm test']);
  });

  test('18. only a valid remembered approval persists across workers', async ({ browser }) => {
    const run = commandFixture(browser);
    assert.equal(
      await run.check((submit) => {
        submit(true, { rememberPrefix: 'false' });
        submit(false, { rememberPrefix: true });
        submit(true, { hunkDecisions: { 'hunk-1': { action: 'accept' } } });
        submit(true);
        submit(true, { rememberPrefix: true });
      }),
      undefined
    );
    assert.deepEqual(run.receipts, [false, false, false, true, false]);
    assert.deepEqual(run.rules(), []);
    assert.equal(await run.check((submit) => submit(true, { rememberPrefix: true })), undefined);
    assert.deepEqual(
      run.rules().map(({ prefix, effect }) => [prefix, effect]),
      [['npm test', 'allow']]
    );
    assert.equal(await run.check(), undefined);
    assert.deepEqual(run.prompts, ['npm test', 'npm test']);
    assert.deepEqual(run.receipts, [false, false, false, true, false, true]);
  });

  test('18. an expired approval cannot remember a command after wake', async ({ browser }) => {
    const run = commandFixture(browser);
    const reason = await run.check((submit, { createdAt }) => {
      const now = Date.now;
      try {
        Date.now = () => createdAt + 11 * 60_000;
        submit(true, { rememberPrefix: true });
      } finally {
        Date.now = now;
      }
    });
    assert.match(reason, /过期|超时/);
    assert.deepEqual(run.receipts, [false]);
    assert.deepEqual(run.rules(), []);
    assert.match(await run.check(), /拒绝/);
    assert.deepEqual(run.prompts, ['npm test', 'npm test']);
  });
};
