const assert = require('node:assert/strict');
const test = require('node:test');
const { prepareActivation, takeAcceptanceLicense } = require('./packaged-first-turn.cjs');
const { requiredEvidence, verifyReleaseCases } = require('./release-case-evidence.cjs');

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
    replyTextSelected: true,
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

test('packaged release requires evidence of an exact archive jump and one submission per user turn', () => {
  const cases = [
    { id: 'clean-install-and-overwrite-upgrade', status: 'installed', activation: 'retained' },
    ...Object.entries(requiredEvidence).map(([id, fields]) => ({
      id,
      evidence: Object.fromEntries(fields.map((key) => [key, true]))
    }))
  ].map((row) => ({ ...row, passed: true, falseCompletion: false, duplicateSubmissions: 0 }));
  const summary = { attempts: cases.length, passed: cases.length, taskAttempts: 0 };
  const check = () => verifyReleaseCases({ cases, summary }, 'workbench-archive,workbench-branch');
  check();
  const changes = cases.find((row) => row.id === 'workbench-changes').evidence;
  const blocks = cases.find((row) => row.id === 'workbench-change-blocks').evidence;
  const sources = cases.find((row) => row.id === 'workbench-sources').evidence;
  for (const key of [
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
