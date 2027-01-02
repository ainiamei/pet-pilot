const assert = require('node:assert/strict');
const { mkdtemp, readFile, readdir, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { runInNewContext } = require('node:vm');
const { prepareActivation, takeAcceptanceLicense } = require('./packaged-first-turn.cjs');
const { verifyLocalLookup } = require('./packaged-local-lookup.cjs');
const { verifyOutputContentRepair } = require('./packaged-output-content.cjs');
const { requiredEvidence, verifyReleaseCases } = require('./release-case-evidence.cjs');

test('presentation acceptance loads on both platforms and requires original and revised deliveries', () => {
  const { verifyPresentation } = require('./packaged-presentation.cjs');
  assert.equal(typeof verifyPresentation, 'function');
  const required = requiredEvidence['bundled-presentation'];
  for (const field of [
    'visibleDraftProgress',
    'briefChoiceRetention',
    'briefDualDelivery',
    'briefDualRevision',
    'chartDualRevision'
  ])
    assert(required.includes(field), field);
});

test('only the activation driver keeps the code and strips unrelated issuer overrides', () => {
  const env = {
    PETPILOT_ACCEPT_LICENSE: '  sample  ',
    petpilot_bypass_activation: '1',
    PETPILOT_LICENSE_PRIVATE_KEY: 'private',
    PATH: '/bin'
  };
  assert.equal(takeAcceptanceLicense(env), 'sample');
  assert.deepEqual(env, { PATH: '/bin' });
});

function statusFixture(status) {
  return {
    evaluate: async () => status !== undefined,
    call: async () => status
  };
}

test('activation checks distinguish legacy releases, failed reads and lost activation', async () => {
  const legacy = statusFixture();
  const active = statusFixture({ activated: true, license: { id: 'test' } });
  const pending = statusFixture({ activated: false });
  assert.equal(await prepareActivation(legacy, '', { previous: true }), 'legacy');
  await assert.rejects(prepareActivation(legacy), /activation_interface_missing/);
  await assert.rejects(prepareActivation(statusFixture(null)), /unexpected_license_status/);
  await assert.rejects(prepareActivation(statusFixture({ activated: true })), /unexpected_license_status/);
  await assert.rejects(prepareActivation(pending), /acceptance_license_required/);
  await assert.rejects(prepareActivation(pending, 'invalid-private-test-value'), {
    message: 'acceptance_license_invalid'
  });
  await assert.rejects(prepareActivation(active), /unexpected_activated_profile/);
  await assert.rejects(
    prepareActivation(pending, '', { expectRetained: true }),
    /activation_lost_on_upgrade/
  );
  assert.equal(await prepareActivation(active, '', { expectRetained: true }), 'retained');
});

// Run the actual renderer probes over a disposable form, including input/focus and
// update events. No credential or device from the machine is used by these tests.
const fixtureCode = 'PP1.sample.test';
function activationFixture({ receipts = 1, inserted, rejected = false } = {}) {
  const events = [];
  const listeners = new Set();
  let active = false;
  const status = () => (active ? { activated: true, license: { id: 'sample' } } : { activated: false });
  const field = {
    value: '',
    focus: () => {
      document.activeElement = field;
    },
    getClientRects: () => [{}],
    checkVisibility: () => true,
    form: { querySelector: (selector) => selector === 'button[type=submit]:enabled' || rejected }
  };
  const document = {
    getElementById: (id) => (id === 'offline-activation-code' && !active ? field : null),
    querySelectorAll: (selector) => (selector === '#offline-activation-code' && !active ? [field] : []),
    querySelector: (selector) => (selector === '#offline-activation-code' && !active ? field : null)
  };
  const window = {
    pilotAPI: {
      getLicenseStatus: status,
      onLicenseUpdate(callback) {
        listeners.add(callback);
        return () => listeners.delete(callback);
      }
    }
  };
  return {
    events,
    listeners,
    field,
    document,
    window,
    async evaluate(source) {
      assert.ok(!source.includes(fixtureCode));
      return runInNewContext(source, { document, window, TextEncoder, crypto, btoa });
    },
    async call(method) {
      assert.equal(method, 'getLicenseStatus');
      return status();
    },
    async input(method, params) {
      events.push(params.type ?? method);
      if (method === 'insertText') {
        assert.equal(document.activeElement, field);
        field.value = inserted ?? params.text;
        return;
      }
      assert.equal(method, 'dispatchKeyEvent');
      assert.equal(params.key, 'Enter');
      assert.equal(params.modifiers, process.platform === 'darwin' ? 4 : 2);
      if (params.type === 'rawKeyDown' && !rejected) {
        active = true;
        for (let i = 0; i < receipts; i++) for (const notify of listeners) notify(status());
      }
    }
  };
}

test('startup diagnostics distinguish missing, busy, unusable and unsafe activation forms', async (t) => {
  let now = 0;
  t.mock.method(Date, 'now', () => (now += 16000));
  const withoutField =
    (...selectors) =>
    ({ document }) => {
      document.querySelectorAll = () => [];
      document.querySelector = (selector) => selectors.includes(selector);
    };
  const scenarios = {
    workbench_unmounted: withoutField(),
    field_missing: withoutField('.wb-shell'),
    status_checking: withoutField('.wb-shell', '[data-activation=checking]'),
    status_unavailable: withoutField('.wb-shell', '.activation-gate #activation-intro[role=alert]'),
    field_disabled: ({ field }) => {
      field.readOnly = true;
    },
    field_hidden: ({ field }) => {
      field.checkVisibility = () => false;
    },
    focus_failed: ({ field }) => {
      field.focus = () => {};
    },
    duplicate_field: ({ document, field }) => {
      document.querySelectorAll = () => [field, field];
    },
    field_prefilled: ({ field }) => {
      field.value = 'never_report_this';
    },
    form_timeout: (bench) => {
      bench.evaluate = async (source) => source.startsWith('typeof') || 'never_report_this';
    }
  };
  for (const [reason, inject] of Object.entries(scenarios)) {
    const bench = activationFixture();
    inject(bench);
    await assert.rejects(prepareActivation(bench, fixtureCode), { message: 'activation_' + reason });
    assert.deepEqual(bench.events, []);
  }
});

test('activation sends only the exact code and requires a single successful receipt on the current app', async () => {
  const wrong = activationFixture({ inserted: 'PP1.sample.typo' });
  await assert.rejects(prepareActivation(wrong, fixtureCode), { message: 'activation_input_mismatch' });
  assert.deepEqual(wrong.events, ['insertText']);
  assert.equal(wrong.listeners.size, 0);
  for (const [settings, error] of [
    [{ receipts: 0 }, 'activation_receipt_missing'],
    [{ receipts: 2 }, 'activation_duplicate_receipt'],
    [{ rejected: true }, 'acceptance_license_rejected'],
    [{}, null]
  ]) {
    const bench = activationFixture(settings);
    if (error) await assert.rejects(prepareActivation(bench, fixtureCode), { message: error });
    else assert.equal(await prepareActivation(bench, fixtureCode), 'activated');
    assert.deepEqual(bench.events, ['insertText', 'rawKeyDown', 'keyUp']);
    assert.equal(bench.listeners.size, 0);
    assert.equal(bench.window.finishActivationProbe, undefined);
  }
  const previous = activationFixture();
  delete previous.window.pilotAPI.onLicenseUpdate;
  assert.equal(await prepareActivation(previous, fixtureCode, { previous: true }), 'activated');
});

test('release evidence rejects identical omissions, repeated cases and hidden duplicate actions', () => {
  const cases = [
    { id: 'clean-install-and-overwrite-upgrade', status: 'installed', activation: 'retained' },
    { id: 'chat-text-selection', evidence: { oneRequest: true } },
    { id: 'same-chat-after-checkpoint', evidence: { singleWrite: true } }
  ].map((row) => ({ ...row, passed: true, falseCompletion: false, duplicateSubmissions: 0 }));
  const summary = { attempts: cases.length, passed: cases.length, taskAttempts: 0 };
  const report = { cases, summary };
  const check = () => verifyReleaseCases(report, 'chat-text-selection,same-chat-after-checkpoint');
  assert.throws(() => verifyReleaseCases(report, 'file-delivery'), /missing case file-delivery/);
  assert.throws(check, /composerCleared/);
  Object.assign(cases[1].evidence, {
    composerCleared: true,
    promptTextSelected: true,
    replyTextSelected: true,
    copyActionsAvailable: true,
    composerAvailable: true,
    petTextSelectable: true,
    invalidCopyRejected: true
  });
  assert.throws(check, /historyLocated/);
  cases[1].evidence.historyLocated = true;
  assert.throws(check, /findNavigated/);
  cases[1].evidence.findNavigated = true;
  assert.throws(check, /findClosed/);
  cases[1].duplicateSubmissions = 1;
  assert.throws(check, /chat-text-selection/);
  cases.push(cases[0]);
  assert.throws(check, /duplicate case/);
});

const lookupUsage = { promptTokens: 501, completionTokens: 4, totalTokens: 505, estimated: false };
const secondUsage = { promptTokens: 625, completionTokens: 5, totalTokens: 630, estimated: true };

test('local lookup checks the real source, turn identity and observed actions independently', async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'petpilot-lookup-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const screenshot = path.join(workspace, 'fixture-screen.png');
  let imageError;
  let documentError;
  let tamper = false;
  let apiRequests = 0;
  const fixture = { counts: () => ({ apiRequests, liveRequests: 0 }) };
  const sessions = [{ id: 'prior', messages: [] }];
  const window = { pilotAPI: { getInitState: async () => ({ sessions }) } };
  const workbench = {
    workspace,
    evaluate: (source) => runInNewContext(source, { window }),
    async send(prompt, mode, timeoutMs, attachments) {
      assert.equal(mode, attachments ? 'chat' : 'auto');
      assert.equal(timeoutMs, 150000);
      const documentFirst = attachments && prompt.startsWith('请从 ');
      const fault = documentFirst ? documentError : imageError;
      const [, token, name] = documentFirst
        ? /^请从 (@file:"(核对 B\.md)") 读取项目编号和截图中的四位数字，按文档、截图的顺序输出这两组数字，用英文逗号隔开，只输出数字和逗号。$/.exec(
            prompt
          )
        : attachments
          ? /^请读取截图中的四位数字和 (@file:(资料\.md)) 中的项目编号，按截图、文档的顺序输出这两组数字，用空格隔开。$/.exec(
              prompt
            )
          : /^请从 (@file:"([^"]+)") 读取项目编号，只输出四位数字。$/.exec(prompt);
      const source = path.join(workspace, name);
      const contents = await readFile(source, 'utf8');
      if (fault === 'timeout') throw new Error('task_timeout');
      const [, code] = /项目编号：(\d{4})\n/.exec(contents);
      let content = tamper ? '编号为' + code : code;
      const user = { role: 'user', executionId: 'job', content: prompt, mentionPin: { tokens: [token] } };
      if (attachments) {
        assert.deepEqual(attachments, [screenshot]);
        assert.notEqual(code, '7249');
        user.attachments = fault === 'wrong-file' ? ['other.png'] : attachments;
        user.attachmentDescription = fault === 'misread' ? 'CODE 72490' : 'CODE 7249';
        if (documentFirst) {
          const [, reference] = /^参考编号：([1-9]\d{3})\n项目编号：0[1-9]\d{2}\n$/.exec(contents);
          assert.notEqual(reference, '7249');
          content =
            {
              swapped: '7249,' + code,
              distractor: reference + ',7249',
              stripped: code.slice(1) + ',7249',
              separator: code + ' 7249',
              explanation: '不应写入报告的说明：' + code + ',7249'
            }[fault] ?? code + ',7249';
        } else {
          content =
            {
              swapped: code + ' 7249',
              explanation: '不应写入报告的说明：7249 ' + code,
              wrong: '7249 0000',
              missing: '7249',
              separator: '7249，' + code,
              spacing: '7249  ' + code
            }[fault] ?? '7249 ' + code;
        }
      }
      const answer = {
        id: 'reply',
        executionId: 'job',
        role: 'assistant',
        content: fault === 'storage' ? '不应写入报告的内容' : content,
        bundledInference: !tamper,
        lookupCheck: fault === 'unchecked' ? undefined : 'repaired',
        firstTokenMs: fault === 'metrics' ? '不应写入报告的内容' : documentFirst ? 4000 : 80000,
        usage: documentFirst ? secondUsage : lookupUsage
      };
      if (tamper) {
        apiRequests++;
        await writeFile(source, 'changed');
      }
      if (fault === 'provider') apiRequests++;
      const sessionId = tamper ? 'prior' : fault === 'reuse' ? sessions.at(-1).id : 'new-' + sessions.length;
      if (tamper) sessions[0].messages = [user, answer];
      else if (fault === 'reuse') sessions.at(-1).messages = [user, answer];
      else sessions.push({ id: sessionId, messages: [user, answer] });
      return {
        sessionId,
        replyId: answer.id,
        status: fault === 'status' ? 'completed' : 'answered',
        content,
        bundled: true,
        calls: tamper ? [{ name: 'write_file', status: 'done' }] : [],
        artifacts: []
      };
    }
  };
  const run = () => verifyLocalLookup(workbench, fixture, 150000);
  const valid = await run();
  assert.deepEqual(valid.metrics, { ...lookupUsage, firstTokenMs: 80000 });
  assert.deepEqual(
    valid.evidence,
    Object.fromEntries(requiredEvidence['bundled-local-lookup'].map((key) => [key, true]))
  );
  const mixed = () => verifyLocalLookup(workbench, fixture, 150000, screenshot);
  const mixedMetrics = { ...valid.metrics, documentFirst: { ...secondUsage, firstTokenMs: 4000 } };
  const both = await mixed();
  assert.deepEqual(both.metrics, mixedMetrics);
  assert.deepEqual(
    both.evidence,
    Object.fromEntries(requiredEvidence['bundled-mixed-evidence'].map((key) => [key, true]))
  );
  const verifyFailure = async (error, failed) => {
    const { evidence, metrics, reply } = await mixed();
    assert.deepEqual(
      Object.keys(evidence)
        .filter((key) => !evidence[key])
        .sort(),
      failed.sort(),
      error
    );
    assert.ok(Object.values(evidence).every((value) => typeof value === 'boolean'));
    assert.deepEqual(metrics, error === 'metrics' ? valid.metrics : mixedMetrics);
    assert.equal(reply.status, error === 'status' ? 'completed' : 'answered');
  };
  for (const [error, ...failed] of [
    ['wrong-file', 'screenshotBound'],
    ['unchecked', 'sourcesChecked'],
    ['misread', 'screenshotRead'],
    ['swapped', 'exactAnswer', 'answerOrderCorrect'],
    ['explanation', 'exactAnswer', 'noExtraExplanation'],
    ['wrong', 'exactAnswer', 'digitsCorrect', 'answerOrderCorrect'],
    [
      'missing',
      'exactAnswer',
      'digitGroupsPresent',
      'digitsCorrect',
      'answerOrderCorrect',
      'separatorCorrect'
    ],
    ['separator', 'exactAnswer', 'separatorCorrect'],
    ['spacing', 'exactAnswer', 'separatorCorrect'],
    ['status', 'exactAnswer'],
    ['storage', 'exactAnswer', 'answerStored']
  ]) {
    imageError = error;
    await verifyFailure(error, failed);
  }
  imageError = undefined;
  for (const [error, ...failed] of [
    ['swapped', 'ExactAnswer', 'AnswerOrderCorrect'],
    ['distractor', 'ExactAnswer', 'DigitsCorrect', 'AnswerOrderCorrect'],
    ['stripped', 'ExactAnswer', 'DigitsCorrect', 'AnswerOrderCorrect'],
    ['separator', 'ExactAnswer', 'SeparatorCorrect'],
    ['explanation', 'ExactAnswer', 'NoExtraExplanation'],
    ['storage', 'ExactAnswer', 'AnswerStored'],
    ['wrong-file', 'ScreenshotBound'],
    ['unchecked', 'SourcesChecked'],
    ['misread', 'ScreenshotRead'],
    ['reuse', 'NewSession', 'FreshTurn'],
    ['status', 'ExactAnswer'],
    ['metrics', 'MetricsRecorded'],
    ['provider', 'NoProviderRequest']
  ]) {
    documentError = error;
    await verifyFailure(
      error,
      failed.map((key) => 'documentFirst' + key)
    );
  }
  documentError = 'timeout';
  await assert.rejects(mixed, /task_timeout/);
  assert.deepEqual(await readdir(workspace), []);
  documentError = undefined;
  tamper = true;
  const invalid = await run();
  for (const key of [
    'freshTurn',
    'selectedBundled',
    'noProviderRequest',
    'exactAnswer',
    'noExtraExplanation',
    'noToolWrites',
    'sourcePreserved'
  ]) {
    assert.equal(invalid.evidence[key], false, key);
  }
  workbench.send = async () => {
    throw new Error('task_timeout');
  };
  await assert.rejects(run, /task_timeout/);
  assert.deepEqual(await readdir(workspace), []);
});

test('output repair verifies the rejected write before the final bytes and checks both requirements per file', async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'petpilot-output-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const run = async (tamper) => {
    let script;
    let session;
    let apiRequests = 0;
    const workbench = {
      workspace,
      evaluate: (expression) =>
        runInNewContext(expression, {
          window: { pilotAPI: { getInitState: async () => ({ sessions: [session] }) } }
        }),
      async send(prompt, mode) {
        assert.equal(mode, 'safe_code');
        const [first, wrong, premature, second, done] = script;
        const [a, b, c] = [first, wrong, second].map((item) => item.calls[0][1]);
        assert.equal(prompt, `创建 ${a.path}，内容为“${a.content}”；创建 ${c.path}，内容为“${c.content}”。`);
        assert.equal(b.path, c.path);
        assert.notEqual(b.content, c.content);
        const paths = [a, c].map((item) => path.join(workspace, item.path));
        await writeFile(paths[0], a.content, { flag: 'wx' });
        wrong.inspectMessages();
        if (tamper) await writeFile(paths[1], b.content);
        premature.inspectMessages();
        second.inspectMessages([{ role: 'user', content: '[执行器验收反馈] ' + (tamper ? a.path : c.path) }]);
        await writeFile(paths[1], c.content);
        done.inspectMessages();
        const requirements = [a, c].flatMap((item) => [
          { label: '交付 ' + item.path, passed: true },
          { label: '正文 ' + item.path + ' · ' + item.content, passed: true }
        ]);
        if (tamper) requirements.pop();
        const fileDiffs = paths.map((filePath) => ({ messageId: 'm', filePath, operation: 'write' }));
        if (tamper) fileDiffs.push(fileDiffs[0]);
        session = { id: 's', messages: [{ id: 'm', requirements }], fileDiffs };
        apiRequests = script.length;
        return {
          sessionId: 's',
          replyId: 'm',
          artifacts: paths,
          status: 'completed',
          content: (tamper ? premature.text : '') + done.text,
          calls: ['done', 'error', 'done'].map((status) => ({ name: 'write_file', status, result: '正文' }))
        };
      }
    };
    return verifyOutputContentRepair({
      workbench,
      fixture: { counts: () => ({ apiRequests, apiFailures: 0, liveRequests: 0 }) },
      step: (name, args) => ({ calls: [[name, args]] }),
      begin: async (steps) => {
        script = steps;
      }
    });
  };
  const { evidence } = await run(false);
  assert.deepEqual(
    evidence,
    Object.fromEntries(requiredEvidence['output-content-repair'].map((key) => [key, true]))
  );
  const bad = (await run(true)).evidence;
  assert.equal(bad.exactBytes, true);
  for (const key of [
    'secondAbsentUntilRepair',
    'targetedFeedback',
    'firstWrittenOnce',
    'requirementsPassed',
    'verifiedReply'
  ]) {
    assert.equal(bad[key], false, key);
  }
});

test('packaged release requires evidence of an exact archive jump and one submission per user turn', () => {
  const cases = [
    { id: 'clean-install-and-overwrite-upgrade', status: 'installed', activation: 'retained' },
    ...Object.entries(requiredEvidence).map(([id, fields]) => ({
      id,
      evidence: Object.fromEntries(fields.map((key) => [key, true]))
    }))
  ].map((row) => ({ ...row, passed: true, falseCompletion: false, duplicateSubmissions: 0 }));
  const lookups = ['bundled-local-lookup', 'bundled-mixed-evidence'].map((id) =>
    cases.find((row) => row.id === id)
  );
  const metrics = { ...lookupUsage, firstTokenMs: 2100 };
  for (const lookup of lookups)
    Object.assign(lookup, { route: 'bundled', task: true, status: 'answered', metrics });
  const mixed = lookups[1];
  const documentFirst = { ...secondUsage, firstTokenMs: 3200 };
  mixed.metrics = { ...metrics, documentFirst };
  const slides = cases.find((row) => row.id === 'bundled-presentation');
  Object.assign(slides, { route: 'bundled', status: 'completed', task: true });
  const output = cases.find((row) => row.id === 'output-content-repair');
  Object.assign(output, { route: 'api-fixture', status: 'completed', task: true });
  const summary = { attempts: cases.length, passed: cases.length, taskAttempts: lookups.length + 2 };
  const check = () =>
    verifyReleaseCases(
      { cases, summary },
      'workbench-archive,workbench-branch,bundled-local-lookup,bundled-mixed-evidence,output-content-repair'
    );
  check();
  const harness = cases.find((row) => row.id === 'harness-review');
  for (const key of requiredEvidence[harness.id]) {
    delete harness.evidence[key];
    assert.throws(check, new RegExp(harness.id + '[.]' + key));
    harness.evidence[key] = true;
  }
  for (const key of requiredEvidence[slides.id]) {
    delete slides.evidence[key];
    assert.throws(check, new RegExp(slides.id + '[.]' + key));
    slides.evidence[key] = true;
  }
  slides.status = 'answered';
  assert.throws(check, /bundled-presentation[.]status/);
  slides.status = 'completed';
  for (const key of requiredEvidence[output.id]) {
    delete output.evidence[key];
    assert.throws(check, new RegExp(output.id + '[.]' + key));
    output.evidence[key] = true;
  }
  output.status = 'answered';
  assert.throws(check, /output-content-repair[.]status/);
  output.status = 'completed';
  for (const lookup of lookups) {
    for (const key of requiredEvidence[lookup.id]) {
      delete lookup.evidence[key];
      assert.throws(check, new RegExp(lookup.id + '[.]' + key));
      lookup.evidence[key] = true;
    }
    for (const invalid of [
      undefined,
      { firstTokenMs: -1 },
      { promptTokens: 0 },
      { totalTokens: 4 },
      { estimated: 'yes' }
    ]) {
      lookup.metrics = invalid && { ...metrics, ...invalid };
      assert.throws(check, new RegExp(lookup.id + '[.]metrics'));
    }
    lookup.metrics = lookup === mixed ? { ...metrics, documentFirst } : metrics;
  }
  for (const invalid of [
    undefined,
    { ...documentFirst, firstTokenMs: -1 },
    { ...documentFirst, totalTokens: 1 }
  ]) {
    mixed.metrics.documentFirst = invalid;
    assert.throws(check, /bundled-mixed-evidence[.]metrics[.]documentFirst/);
  }
  mixed.metrics.documentFirst = documentFirst;
  const changes = cases.find((row) => row.id === 'workbench-changes').evidence;
  const blocks = cases.find((row) => row.id === 'workbench-change-blocks').evidence;
  const sources = cases.find((row) => row.id === 'workbench-sources').evidence;
  for (const key of [
    'localComparisonLinked',
    'missingSourceRepaired',
    'readVerified',
    'untrustedInert',
    'markdownLocated',
    'inlineLocated',
    'draftPreserved',
    'quoteNotSent',
    'quoteSelection',
    'quotePreview',
    'quoteHistory',
    'quoteRestored',
    'staleQuoteBlocked',
    'quotePayload',
    'quoteSentOnce',
    'restartRestored',
    'replacementBlocked',
    'fixtureOnly'
  ]) {
    delete sources[key];
    assert.throws(check, new RegExp('workbench-sources[.]' + key));
    sources[key] = true;
  }
  const mentions = cases.find((row) => row.id === 'workbench-mentions').evidence;
  for (const key of [
    'keyboardInserted',
    'noAutoSubmit',
    'missingDraftRetained',
    'missingBlocked',
    'exactPayload',
    'metadataOnly',
    'originalQuestions',
    'nextTurnIsolated',
    'sentOnce',
    'fixtureOnly'
  ]) {
    delete mentions[key];
    assert.throws(check, new RegExp('workbench-mentions[.]' + key));
    mentions[key] = true;
  }
  for (const key of ['staleRejected', 'selectiveUndo', 'restartBound', 'selectiveRedo']) {
    delete blocks[key];
    assert.throws(check, new RegExp('workbench-change-blocks[.]' + key));
    blocks[key] = true;
  }
  const recovery = cases.find((row) => row.id === 'patch-resume').evidence;
  const repair = cases.find((row) => row.id === 'project-repair').evidence;
  for (const key of [
    'firstFailure',
    'diagnosticLocated',
    'diagnosticRestored',
    'targetReread',
    'exactRepair',
    'testIntact',
    'singleRetest'
  ]) {
    delete repair[key];
    assert.throws(check, new RegExp('project-repair[.]' + key));
    repair[key] = true;
  }
  for (const key of [
    'partialDelivery',
    'restartBound',
    'progressVisible',
    'firstWrittenOnce',
    'secondWrittenOnce',
    'exactBytes'
  ]) {
    delete recovery[key];
    assert.throws(check, new RegExp('patch-resume[.]' + key));
    recovery[key] = true;
  }
  for (const key of ['tailDiff', 'conflictPreserved', 'restoredBytes', 'repeatBlocked']) {
    delete changes[key];
    assert.throws(check, new RegExp('workbench-changes[.]' + key));
    changes[key] = true;
  }
  const branch = cases.find((row) => row.id === 'workbench-branch').evidence;
  for (const key of ['contextIsolated', 'noAutoSubmit', 'sentOnce', 'returnedToOrigin']) {
    delete branch[key];
    assert.throws(check, new RegExp('workbench-branch[.]' + key));
    branch[key] = true;
  }
  const archive = cases.find((row) => row.id === 'workbench-archive').evidence;
  for (const key of [
    'pinRetained',
    'archived',
    'historyLocated',
    'cancelKeptChat',
    'continued',
    'sentOnce'
  ]) {
    delete archive[key];
    assert.throws(check, new RegExp('workbench-archive[.]' + key));
    archive[key] = true;
  }
});
