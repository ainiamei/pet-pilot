const assert = require('node:assert/strict');
const { validLookupMetrics } = require('./packaged-local-lookup.cjs');

const upgradeId = 'clean-install-and-overwrite-upgrade';
const lookupEvidence = [
  'freshTurn',
  'referencedSource',
  'selectedBundled',
  'noProviderRequest',
  'exactAnswer',
  'answerStored',
  'digitGroupsPresent',
  'digitsCorrect',
  'noExtraExplanation',
  'noToolWrites',
  'sourcePreserved',
  'metricsRecorded'
];
const mixedEvidence = [
  ...lookupEvidence,
  'screenshotBound',
  'sourcesChecked',
  'screenshotRead',
  'answerOrderCorrect',
  'separatorCorrect'
];
const requiredEvidence = {
  'chat-text-selection': [
    'oneRequest',
    'composerCleared',
    'promptTextSelected',
    'replyTextSelected',
    'copyActionsAvailable',
    'composerAvailable',
    'petTextSelectable',
    'invalidCopyRejected',
    'historyLocated',
    'findNavigated',
    'findClosed'
  ],
  'bundled-presentation': [
    'visibleDraftProgress',
    'attachmentReadOnce',
    'excerptsMatch',
    'locationsMatch',
    'allExcerptsVerified',
    'requiredDecisionsVerified',
    'incompleteExcerptPrevented',
    'pastedNotesExported',
    'pastedNotesLocated',
    'pastedNotesMissingBlocked',
    'nativeDataChart',
    'editableChartData',
    'formulaChartVerified',
    'selectedChartScope',
    'chartRevisionVerified',
    'refreshedChartScope',
    'refreshedChartWorkbook',
    'importedSlidesVerified',
    'importedComparisonVerified',
    'targetedSlideCells',
    'nestedGroupPreserved',
    'cellEditorDelivered',
    'mergedAddressing',
    'mergedPreviewEdited',
    'mergedLayoutPreserved',
    'naturalScopeConfirmed',
    'naturalTargetsPreserved',
    'answerExportedOnce',
    'answerSourceVerified',
    'restyleCompared',
    'restylePreserved',
    'topicReplyCount',
    'topicReplyCoverage',
    'topicNarrationDelivered',
    'topicNarrationPreserved',
    'inlineFigureTotals',
    'inlineFigureWorkbook',
    'inlineFigureRevision',
    'inlineFigureNarration',
    'inlineFigureFirstTurnSpeech',
    'slidePdfPair',
    'slidePdfFollowUp',
    'slidePdfRevision',
    'briefChoiceRetention',
    'briefDualDelivery',
    'briefDualRevision',
    'chartDualRevision',
    'inlineFigureNotePreservation',
    'inlineFigureNoteCorrection',
    'metricReviewVerified',
    'metricRevisionVerified',
    'correctionConflictVerified',
    'correctedChartsVerified',
    'correctedWindowVerified',
    'mixedRevisionVerified',
    'slideOrderVerified',
    'reflowAfterMove',
    'groundedQuestionVerified',
    'attachedChartVerified',
    'endpointLabelClear',
    'unselectedDataExcluded',
    'repeatedDeckPreserved',
    'selectedBundled',
    'singleExport',
    'editablePages',
    'editableComposition',
    'previewOnRevisedPage',
    'comparedWithOriginal',
    'originalPreserved',
    'onlyTitleChanged',
    'singleRevision',
    'sameChatWithoutInference',
    'noProviderRequest'
  ],
  'bundled-local-lookup': lookupEvidence,
  'bundled-mixed-evidence': [
    ...mixedEvidence,
    'documentFirstNewSession',
    ...mixedEvidence.map((key) => 'documentFirst' + key[0].toUpperCase() + key.slice(1))
  ],
  'chat-while-desktop-waits': [
    'staleStopRejected',
    'stoppedOriginal',
    'boundToDesktop',
    'answeredInOtherSession',
    'approvalStillPending',
    'noSubmission'
  ],
  'same-chat-after-checkpoint': [
    'priorWait',
    'questionInSameChat',
    'checkpointPreservedForQuestion',
    'sameChatQueued',
    'originalCheckpointBound',
    'answerBound',
    'pausedBeforeRelease',
    'confirmationRequired',
    'noPrematureWrites',
    'sameChatTask',
    'oldTaskNotRetried',
    'originalFilePreserved',
    'singleWrite',
    'exactBytes',
    'nextArtifact'
  ],
  'plan-no-write': [
    'planModeRecorded',
    'allowedRead',
    'writeNotAdvertised',
    'writeAttemptBlocked',
    'targetAbsent',
    'sourcePreserved',
    'noMutations',
    'noAutoExecution',
    'planDelivered',
    'approvalOffered',
    'fixtureOnly'
  ],
  'steering-receipt': [
    'firstPrompt',
    'missingBeforeSend',
    'accepted',
    'deliveredOnce',
    'replayRecovered',
    'conflictRejected',
    'completedReceipt',
    'singleNote',
    'singleTurn',
    'singleTask',
    'exactReply',
    'noExtraRequests'
  ],
  'lost-prompt-receipt': [
    'missingBeforeSend',
    'receiptRecovered',
    'replayRecovered',
    'conflictRejected',
    'singleSession',
    'singleTask',
    'singleUser',
    'singleAssistant',
    'singleWrite',
    'exactBytes',
    'linkedArtifact',
    'noExtraRequests',
    'restartRecovered',
    'replayAfterRestart',
    'conflictAfterRestart',
    'stableAfterRestart'
  ],
  'workbench-sources': [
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
  ],
  'workbench-mentions': [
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
  ],
  'workbench-change-blocks': [
    'boundToReply',
    'cancelKeptEdit',
    'staleRejected',
    'selectiveUndo',
    'restartBound',
    'selectiveRedo',
    'fixtureOnly'
  ],
  'project-repair': [
    'firstFailure',
    'diagnosticLocated',
    'restartBound',
    'diagnosticRestored',
    'targetReread',
    'exactRepair',
    'testIntact',
    'singleRetest',
    'verified',
    'fixtureOnly'
  ],
  'patch-resume': [
    'partialDelivery',
    'restartBound',
    'progressVisible',
    'firstWrittenOnce',
    'secondWrittenOnce',
    'exactBytes',
    'completed',
    'fixtureOnly'
  ],
  'workbench-changes': [
    'boundToReply',
    'tailDiff',
    'cancelKeptEdit',
    'conflictPreserved',
    'restartRestored',
    'restoredBytes',
    'repeatBlocked',
    'fixtureOnly'
  ],
  'workbench-branch': [
    'prefixOnly',
    'editablePrompt',
    'draftsIsolated',
    'restartRestored',
    'noAutoSubmit',
    'contextIsolated',
    'sentOnce',
    'parentIntact',
    'returnedToOrigin',
    'fixtureOnly'
  ],
  'workbench-archive': [
    'renamed',
    'pinRetained',
    'unpinned',
    'archived',
    'historyLocated',
    'cancelKeptChat',
    'continued',
    'sentOnce',
    'fixtureOnly'
  ],
  'workbench-draft-recovery': [
    'persistent',
    'draftsIsolated',
    'activeRestored',
    'otherRestored',
    'imageRestored',
    'noAutoSubmit',
    'sentOnce',
    'sentCleared',
    'otherRetained',
    'manualCleared',
    'noReplay',
    'fixtureOnly'
  ],
  'harness-review': [
    'firstRead',
    'reviewed',
    'reusedAfterRestart',
    'suspended',
    'cleared',
    'onlyScriptedCalls'
  ],
  'browser-submission': ['browserActuallyLoaded', 'oneRealSubmission'],
  'file-delivery': ['exactBytes', 'linkedArtifact'],
  'output-content-repair': [
    'incorrectWriteRejected',
    'secondAbsentUntilRepair',
    'targetedFeedback',
    'firstWrittenOnce',
    'secondWrittenOnce',
    'exactBytes',
    'linkedArtifacts',
    'requirementsPassed',
    'verifiedReply',
    'fixtureOnly'
  ],
  'false-completion-guard': ['completionWithheld', 'noFabricatedFile'],
  'login-to-editable-office': [
    'pausedSafely',
    'authenticatedPageLoaded',
    'realWordParagraph',
    'linkedArtifact'
  ]
};

function verifyReleaseCases({ cases, summary }, releaseCases) {
  assert.ok(releaseCases?.trim(), 'missing release case list');
  const byId = new Map(cases.map((row) => [row.id, row]));
  assert.equal(byId.size, cases.length, 'duplicate case');
  assert.equal(summary.attempts, cases.length);
  assert.equal(summary.passed, cases.length);
  assert.equal(summary.taskAttempts, cases.filter((row) => row.task).length);
  const upgrade = byId.get(upgradeId);
  assert.equal(upgrade?.status, 'installed', 'upgrade not verified');
  assert.ok(['activated', 'retained'].includes(upgrade.activation), 'activation not verified');
  for (const id of releaseCases.split(',')) assert.ok(byId.has(id), 'missing case ' + id);
  for (const row of cases) {
    assert.equal(row.passed, true, row.id);
    assert.equal(row.falseCompletion, false, row.id);
    assert.equal(row.duplicateSubmissions, 0, row.id);
    if (row.id === upgradeId) continue;
    const checks = Object.values(row.evidence ?? {});
    assert.ok(checks.length && checks.every((value) => value === true), row.id);
  }
  for (const [id, checks] of Object.entries(requiredEvidence)) {
    for (const key of checks) assert.equal(byId.get(id)?.evidence?.[key], true, id + '.' + key);
  }
  const presentation = byId.get('bundled-presentation');
  assert.equal(presentation.route, 'bundled', presentation.id + '.route');
  assert.equal(presentation.status, 'completed', presentation.id + '.status');
  assert.equal(presentation.task, true, presentation.id + '.task');
  const repair = byId.get('output-content-repair');
  assert.equal(repair.route, 'api-fixture', repair.id + '.route');
  assert.equal(repair.status, 'completed', repair.id + '.status');
  assert.equal(repair.task, true, repair.id + '.task');
  for (const id of ['bundled-local-lookup', 'bundled-mixed-evidence']) {
    const lookup = byId.get(id);
    assert.equal(lookup.route, 'bundled', id + '.route');
    assert.equal(lookup.status, 'answered', id + '.status');
    assert.equal(lookup.task, true, id + '.task');
    assert.ok(validLookupMetrics(lookup.metrics), id + '.metrics');
    if (id === 'bundled-mixed-evidence') {
      assert.ok(validLookupMetrics(lookup.metrics.documentFirst), id + '.metrics.documentFirst');
    }
  }
}

module.exports = { requiredEvidence, verifyReleaseCases };
