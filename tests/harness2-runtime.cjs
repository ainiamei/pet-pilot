const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async function ({
  browser,
  root,
  scratch,
  orchestrate,
  Harness2Learning,
  Harness2Worker,
  HarnessFeedback,
  prepareTrials,
  HarnessReplayGate,
  BUILTIN_TOOL_SPECS
}) {
  const folder = path.join(root, 'resources');
  const worker = new Harness2Worker(folder);
  const schemas = new Map(BUILTIN_TOOL_SPECS.map(({ function: fn }) => [fn.name, fn.parameters]));
  const db = path.join(scratch, 'rules.json');
  let enabled = true;
  const signal = new AbortController().signal;
  const inputs = [];
  const observe = {
    choose: async (columns, prior, stop) => {
      inputs.push({ columns, prior });
      return worker.choose(columns, prior, stop);
    }
  };
  const open = () => new Harness2Learning(db, observe, () => enabled);
  let optimizer = open();
  const prepare = (tool, args, work = scratch, session = 'sample-id') =>
    optimizer.prepare(work, tool, schemas.get(tool), args, session, signal);
  const original = 'sensitive-source-a.txt',
    other = 'source B.txt';
  fs.writeFileSync(path.join(scratch, original), '原始\nAX-793\n尾行');
  fs.writeFileSync(path.join(scratch, other), '排除\nBX-495\n不需要');
  const run = async (file, content, expected, use = undefined) => {
    const rounds = [
      (messages) => {
        const prompt = messages
          .filter((row) => row.role === 'system')
          .map((row) => row.content)
          .join('');
        assert.equal(prompt.includes('read_file 使用定义中的必填字段 path'), expected);
        return [['read_file', { file_path: file, startLine: '2', endLine: '2', lineNumbers: 'true' }]];
      },
      (messages) => {
        if (use !== false) {
          assert.match(messages.at(-1).content, new RegExp(content));
          assert.doesNotMatch(messages.at(-1).content, /尾行|不需要/);
        }
        return content;
      }
    ];
    const session = await orchestrate(browser, rounds, {
      dependencies: { optimizer },
      ai: { harnessFailureLearningEnabled: use }
    }).run('auto', '请读取本地文件 ' + file + ' 的第二行');
    const answer = session.messages.at(-1);
    if (use !== false) {
      assert.equal(answer.runStatus, 'answered', JSON.stringify(answer));
      assert.equal(answer.toolCalls.length, 1);
      const call = answer.toolCalls[0];
      assert.equal(call.status, 'done', JSON.stringify(call));
      assert.equal(call.harnessRepair.reused, expected);
      assert.equal(call.args.path, file);
      assert.equal(call.args.startLine, 2);
    } else assert.equal(answer.toolCalls[0].status, 'error');
    return answer;
  };

  try {
    assert.equal(worker.state, 'ready');
    assert.deepEqual(await worker.choose(['22', '32', '23', '33'], [1]), { agg: 3, seq: 3 });
    assert.equal(await worker.choose(['1', '0', '2', '3'], [4]), undefined);
    assert.equal(await worker.choose(['0', 'ok']), undefined);
    assert.equal(await worker.choose(['2', '3'], [], AbortSignal.abort()), undefined);
    const missing = new Harness2Worker(scratch);
    assert.equal(await missing.choose(['2', '3']), undefined);
    const evidence = { surfaces: {}, edits: [] };
    const desktop = new Harness2Learning(path.join(scratch, 'desktop.json'), undefined, () => true);
    const gate = new HarnessReplayGate(path.join(scratch, 'gate.json'), worker);
    for (const surface of ['browser', 'desktop', 'file']) {
      const result = await gate.validate(surface);
      assert.equal(result.promoted, true, JSON.stringify(result));
      assert.ok(result.selection && Object.values(result.selection).includes(3));
      assert.equal(result.heldOut.candidate.unintended, 0);
      assert.equal(result.heldOut.candidate.repeats, 0);
      assert.equal(result.heldOut.candidate.success, result.heldOut.candidate.fixtures);
      evidence.surfaces[surface] = result.heldOut.candidate;
      console.log('PASS upstream recovery', surface, result.selection, result.heldOut.candidate);
    }
    for (let mask = 1; mask < 8; mask++) {
      const args = {
        [mask & 1 ? 'file' : 'path']: 'input.txt',
        ...(mask & 2 ? { startLine: '2' } : {}),
        ...(mask & 4 ? { lineNumbers: 'false' } : {})
      };
      const trial = prepareTrials('read_file', schemas.get('read_file'), args);
      const selection = await worker.choose(trial.columns);
      const approved = trial.verify(selection);
      assert.ok(approved, 'Unverified edit ' + mask);
      if (process.env.INTOVO_EXPORT_POLICIES !== '1') {
        const repair = await desktop.prepare(
          scratch,
          'read_file',
          schemas.get('read_file'),
          args,
          'case-' + mask,
          signal
        );
        assert.deepEqual(repair?.args, approved.args);
        assert.equal(repair.finish('success'), true);
      }
      evidence.edits.push({ mask, checks: approved.checks });
    }
    const file = path.join(root, 'src/main/agent/verifiedPolicies.json');
    if (process.env.INTOVO_EXPORT_POLICIES === '1')
      fs.writeFileSync(file, JSON.stringify(evidence, null, 2) + '\n');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), evidence);
    // Prefetch must not bypass argument validation or execute an invalid query.
    const queried = [];
    const parallel = await orchestrate(
      browser,
      [
        [
          ['knowledge_base_search', { q: 'invalid' }],
          ['knowledge_base_search', { query: 'valid' }]
        ],
        '已查阅知识库。'
      ],
      {
        dependencies: {
          knowledgeBase: {
            getStatus: () => ({ totalChunks: 1 }),
            search: async (query) => {
              queried.push(query);
              return [];
            }
          }
        }
      }
    ).run('computer_use', '请检索知识库中的两份资料。');
    // The first lookup is ordinary context retrieval before the model runs.
    assert.deepEqual(queried, ['请检索知识库中的两份资料。', 'valid']);
    assert.deepEqual(
      parallel.messages.at(-1).toolCalls.map((call) => call.status),
      ['error', 'done']
    );
    await run(original, 'AX-793', false, false);
    assert.equal(inputs.length, 0);
    const first = await run(original, 'AX-793', false);
    assert.equal(first.harnessRetained, true);
    assert.equal(optimizer.status().active, 1);
    await optimizer.settled();
    assert.equal(optimizer.status().promoted, 1);
    assert.equal(inputs.length, 1);
    optimizer = open();
    const second = await run(other, 'BX-495', true);
    assert.equal(inputs.length, 1);
    assert.equal(optimizer.status().reuses, 1);
    const id = second.toolCalls[0].harnessRepair.id;
    const scoped = await prepare('read_file', { file_path: original });
    assert.ok(scoped);
    assert.equal(scoped.finish('success'), true);
    assert.equal(scoped.finish('success'), false);
    await optimizer.settled();
    assert.deepEqual(inputs.at(-1).prior, [7]);
    assert.equal(optimizer.status().promoted, 2);
    assert.equal(optimizer.status().active, 2);
    assert.deepEqual(
      optimizer.status().recent.map((rule) => rule.revision),
      [2, 1]
    );
    const unrelated = await prepare('read_file', { file_path: original }, path.join(scratch, 'other'));
    assert.equal(unrelated.reused, false);
    assert.equal(inputs.length, 2);
    assert.equal(unrelated.finish('discard'), false);
    assert.ok(
      ![
        ...Object.values(first.toolCalls[0].args).filter((v) => typeof v === 'string'),
        scratch,
        other,
        'AX-793',
        first.id
      ].some((v) => fs.readFileSync(db, 'utf8').includes(v))
    );
    for (const { columns } of inputs) assert.ok(columns.every((col) => /^[0123]+$/.test(col)));
    console.log(
      'PASS real orchestrator repaired the first malformed read and reused it for a different file after restart'
    );

    for (const [name, args] of [
      ['write_file', { file: original }],
      ['run_shell', { command: ['echo'] }],
      ['read_file', { file: original, filepath: other }],
      ['read_file', { path: [original] }],
      ['read_file', { file: other, path: original, startLine: '2' }],
      ['read_file', { file: other, maxLines: '700' }],
      ['grep_search', { query: 'abc', isRegex: 'yes' }],
      ['personal_mail', { action: 'create_draft', limit: '10' }],
      ['personal_agenda', { action: 'event', calendar: 'true' }],
      ['code_symbols', { action: 'rename', path: 'example.ts' }]
    ])
      assert.equal(await prepare(name, args), undefined, name);
    const validCases = [
      [
        'grep_search',
        { pattern: 'sample', contextLines: '0', isRegex: 'false' },
        { query: 'sample', contextLines: 0, isRegex: false }
      ],
      ['knowledge_base_search', { q: 'fixture', topK: '2' }, { query: 'fixture', topK: 2 }],
      ['personal_mail', { action: 'list_unread', limit: '10' }, { action: 'list_unread', limit: 10 }],
      ['personal_agenda', { action: 'list', calendar: 'true' }, { action: 'list', calendar: true }],
      ['code_symbols', { action: 'symbols', path: 'test.ts' }, { action: 'symbols', file: 'test.ts' }]
    ];
    for (const [name, args, expected] of validCases)
      assert.deepEqual((await prepare(name, args))?.args, expected, name);
    enabled = false;
    assert.equal(await prepare('read_file', { file_path: other }), undefined);
    enabled = true;
    const unsafe = new Harness2Learning(
      path.join(scratch, 'bad.json'),
      { choose: async () => ({ agg: 0, seq: 0 }) },
      () => true
    );
    const readSpec = schemas.get('read_file');
    const specs = new Map([['read_file', { parameters: readSpec }]]);
    const bad = await unsafe.prepare(scratch, 'read_file', readSpec, { file: original }, 'bad', signal);
    assert.equal(bad.finish('success'), true);
    await unsafe.settled();
    assert.equal(unsafe.status().recent[0].review, 'rejected');
    assert.equal(unsafe.guidance(scratch, specs, ['read_file']), '');
    assert.equal(optimizer.guidance(path.join(scratch, 'other'), specs, ['read_file']), '');
    assert.equal(optimizer.guidance(scratch, specs, ['personal_mail']), '');
    assert.equal(
      optimizer.guidance(scratch, new Map([['read_file', { parameters: {} }]]), ['read_file']),
      ''
    );
    const concurrent = new Harness2Learning(
      path.join(scratch, 'concurrent.json'),
      { choose: async () => ({ agg: 1, seq: 1 }) },
      () => true
    );
    const begin = (id) => concurrent.prepare(scratch, 'read_file', readSpec, { file: original }, id, signal);
    assert.ok((await begin('a')).finish('success'));
    const inFlight = await begin('b');
    await concurrent.settled();
    assert.equal(concurrent.status().promoted, 1);
    assert.ok(inFlight.finish('success'));
    assert.equal(concurrent.status().promoted, 1);
    assert.equal(concurrent.status().pending, 0);
    assert.equal(concurrent.status().reuses, 1);
    let resolveReview;
    let capturedSignal;
    const waiting = new Harness2Learning(
      path.join(scratch, 'delay.json'),
      {
        choose: (_columns, _prior, stop) => {
          capturedSignal = stop;
          return new Promise((resolve) => {
            resolveReview = resolve;
          });
        }
      },
      () => true
    );
    const userTurn = await waiting.prepare(
      scratch,
      'read_file',
      readSpec,
      { file: original },
      'delay',
      signal
    );
    assert.equal(userTurn.finish('success'), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(waiting.status().pending, 1);
    assert.equal(waiting.guidance(scratch, specs, ['read_file']), '');
    waiting.forgetAll();
    assert.equal(capturedSignal.aborted, true);
    resolveReview({ agg: 1, seq: 1 });
    await waiting.settled();
    assert.equal(waiting.status().active, 0);
    let experiments = 0;
    const feedback = new HarnessFeedback(
      {
        choose: async (columns, prior, stop) => {
          experiments++;
          assert.ok(columns.every((col) => /^[0-3]+$/.test(col)));
          return worker.choose(columns, prior, stop);
        }
      },
      () => true
    );
    assert.equal(feedback.check('browser'), 'passed');
    assert.equal(experiments, 0);
    feedback.review('browser');
    feedback.review('browser');
    assert.equal(feedback.check('browser'), 'pending');
    for (let i = 0; i < 200 && feedback.check('browser') === 'pending'; i++)
      await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(experiments, 1);
    assert.equal(feedback.check('browser'), 'passed');
    feedback.reset();
    assert.deepEqual(feedback.status(), []);
    console.log(
      'PASS no foreground wait, reviewed-only guidance, cancellation, feedback coalescing and holdouts'
    );
    assert.equal(optimizer.suspend(id), true);
    const sameShape = { file: other, startLine: '2', lineNumbers: 'false' };
    optimizer = open();
    assert.equal(await prepare('read_file', sameShape), undefined);
    const previous = await prepare('read_file', { file: other });
    assert.ok(previous.reused);
    previous.finish('failure');
    optimizer = open();
    assert.equal(optimizer.status().suspended, 2);
    assert.equal(optimizer.revoke(first.id), true);
    assert.equal(open().status().suspended, 1);
    const delayed = prepare('knowledge_base_search', { q: 'unrelated' });
    optimizer.forgetAll();
    assert.equal(await delayed, undefined);
    assert.deepEqual(open().status().recent, []);
    console.log(
      'PASS rejection, privacy, opt-out, tool isolation, suspension, automatic rollback, revocation and in-flight clearing'
    );
  } finally {
    worker.close();
  }
};
