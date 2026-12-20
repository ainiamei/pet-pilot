const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = ({ test, scratch, orchestrate }) => {
  const prompt = '创建 first.txt，内容为“FIRST”；创建 folder/next.txt，内容为“NEXT”。';
  const incorrect = '已全部交付。';
  const write = (path, content) => [['write_file', { path, content }]];
  const initial = write('first.txt', 'FIRST');
  const repair = write('folder/next.txt', 'NEXT');
  const last = (session) => session.messages.at(-1);
  const failed = () => {
    throw Object.assign(new Error('connection closed'), { transportFailure: true });
  };
  function setup() {
    const workspace = fs.mkdtempSync(path.join(scratch, 'review-files-'));
    const file = (name) => path.join(workspace, name);
    fs.mkdirSync(file('folder'));
    return { workspace, file };
  }

  test('18. a file planted before the first verification cannot satisfy an omitted write', async ({
    browser
  }) => {
    const { workspace, file } = setup();
    const target = file('folder/next.txt');
    const turn = orchestrate(
      browser,
      [
        initial,
        () => {
          fs.writeFileSync(target, 'NEXT', { flag: 'wx' });
          return incorrect;
        }
      ],
      { workspace }
    );
    const session = await turn.run('safe_code', prompt);
    assert.equal(last(session).runStatus, 'partially_completed', last(session).content);
    assert.ok(last(session).requirements.some((row) => row.contentPath === target && !row.passed));
    assert.equal(fs.readFileSync(target, 'utf8'), 'NEXT');
    assert.equal(session.fileDiffs.length, 1);
  });

  test('18. repair gets complete content rules even when the display label abbreviates the text', async ({
    browser
  }) => {
    const { workspace, file } = setup();
    const expected = '请原样保留这一句。'.repeat(14) + '结束标记';
    let feedback;
    const turn = orchestrate(
      browser,
      [
        initial,
        incorrect,
        (messages) => {
          feedback = messages.at(-1).content;
          return write('folder/next.txt', expected);
        },
        '已核验。'
      ],
      { workspace }
    );
    const session = await turn.run('safe_code', prompt.replace('NEXT', expected));
    assert.ok(feedback?.includes(expected));
    assert.equal(last(session).runStatus, 'completed', last(session).content);
    assert.equal(fs.readFileSync(file('folder/next.txt'), 'utf8'), expected);
    assert.equal(session.fileDiffs.length, 2);
  });

  test('18. an unwritten model check is not evidence of a changed write', async ({ browser }) => {
    const { workspace, file } = setup();
    const checks = ['first.txt', 'folder/next.txt'].map((name, index) => ({
      type: 'file_output',
      path: name,
      expected: index ? 'NEXT' : 'FIRST'
    }));
    const turn = orchestrate(
      browser,
      [[['set_task_checks', { checks }]], initial, incorrect, repair, '读回确认。'],
      { workspace }
    );
    const session = await turn.run('safe_code', prompt);
    assert.equal(last(session).runStatus, 'completed', last(session).content);
    assert.equal(fs.readFileSync(file('folder/next.txt'), 'utf8'), 'NEXT');
    assert.equal(session.fileDiffs.length, 2);
  });

  for (const change of [
    'swap directory',
    'alias directory',
    'replace sibling',
    'same bytes',
    'swap during backup',
    'delete sibling'
  ]) {
    test('18. automatic repair stops on ' + change, async ({ browser }) => {
      const { workspace, file } = setup();
      const directory = file('folder');
      const target = file('folder/next.txt');
      const first = file('first.txt');
      let triggered = false;
      function replaceDirectory(redirect) {
        fs.renameSync(directory, file('original'));
        if (redirect) {
          fs.mkdirSync(file('redirect'));
          fs.symlinkSync(file('redirect'), directory, process.platform === 'win32' ? 'junction' : 'dir');
        } else fs.mkdirSync(directory);
        triggered = true;
      }
      const turn = orchestrate(
        browser,
        [
          initial,
          incorrect,
          () => {
            if (change === 'swap directory' || change === 'alias directory') {
              replaceDirectory(change === 'alias directory');
            } else if (change === 'same bytes') {
              fs.writeFileSync(target, 'NEXT', { flag: 'wx' });
              triggered = true;
            } else if (change !== 'swap during backup') {
              fs.renameSync(first, file('saved-first.txt'));
              if (change === 'replace sibling') fs.writeFileSync(first, 'FIRST', { flag: 'wx' });
              triggered = true;
            }
            return repair;
          },
          incorrect
        ],
        { workspace }
      );
      if (change === 'swap during backup') {
        turn.orchestrator.store.createFileSnapshot = (destination) => {
          if (destination === target) replaceDirectory(false);
          return { existedBefore: false };
        };
      }
      const result = await turn.run('safe_code', prompt);
      const reply = last(result);
      assert.equal(triggered, true, reply.content);
      assert.equal(fs.existsSync(target), change === 'same bytes');
      assert.equal(result.fileDiffs.length, 1);
      assert.equal(reply.toolCalls.at(-1).status, 'error');
      assert.ok(['partially_completed', 'needs_verification'].includes(reply.runStatus), reply.content);
      assert.ok(
        reply.requirements.some(
          (row) => row.contentPath === target && !row.passed && row.repair === 'incomplete'
        )
      );
      assert.ok(!reply.content.includes(incorrect));
      assert.ok(result.checkpoint);
    });
  }

  for (const afterWrite of [false, true]) {
    test(
      '18. a failed connection ' + (afterWrite ? 'after' : 'before') + ' repair still reports disk evidence',
      async ({ browser }) => {
        const { workspace, file } = setup();
        const turn = orchestrate(
          browser,
          [initial, incorrect, ...(afterWrite ? [repair] : []), failed, failed],
          { workspace }
        );
        const result = await turn.run('safe_code', prompt);
        const reply = last(result);
        assert.equal(reply.runStatus, afterWrite ? 'completed' : 'partially_completed', reply.content);
        assert.ok(!reply.content.includes(incorrect));
        assert.match(reply.content, /模型|连接/);
        assert.equal(reply.requirements.filter((row) => row.passed).length, afterWrite ? 4 : 2);
        assert.ok(reply.requirements.some((row) => row.repair === (afterWrite ? 'verified' : 'incomplete')));
        assert.equal(Boolean(result.checkpoint), !afterWrite);
        assert.equal(fs.existsSync(file('folder/next.txt')), afterWrite);
        assert.equal(result.fileDiffs.length, afterWrite ? 2 : 1);
      }
    );
  }

  test('18. the session budget stops a correction without hiding a verified sibling', async ({ browser }) => {
    const { workspace, file } = setup();
    let asked = false;
    const turn = orchestrate(
      browser,
      [
        initial,
        () => {
          turn.session.tokenStats = { promptTokens: 1, completionTokens: 1, totalTokens: 2, costUsd: 2 };
          return incorrect;
        },
        () => {
          asked = true;
          return repair;
        }
      ],
      { workspace, ai: { sessionBudgetUsd: 1 } }
    );
    const result = await turn.run('safe_code', prompt);
    const reply = last(result);
    assert.equal(asked, false);
    assert.equal(reply.runStatus, 'partially_completed', reply.content);
    assert.match(reply.content, /预算/);
    assert.ok(reply.requirements.some((row) => row.repair === 'incomplete'));
    assert.ok(result.checkpoint);
    assert.equal(fs.existsSync(file('folder/next.txt')), false);
    assert.equal(result.fileDiffs.length, 1);
  });
};
