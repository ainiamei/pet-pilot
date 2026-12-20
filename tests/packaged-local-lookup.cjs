const { randomInt } = require('node:crypto');
const { readFile, rm, writeFile } = require('node:fs/promises');
const path = require('node:path');

// Only booleans reach the evidence report. Keep the exact answer check
// separate from these diagnostics so formatting mistakes never get normalized away.
function answerEvidence(reply, answer, expected) {
  const text = reply.content.trim();
  const required = expected.match(/[0-9]+/g);
  const groups = text.match(/[0-9]+/g) ?? [];
  const pair = required.length === 2;
  return {
    answerStored: answer?.content === reply.content,
    digitGroupsPresent: groups.length === required.length,
    digitsCorrect: required.every((value) => groups.includes(value)),
    noExtraExplanation: /^[0-9]+(?:[\p{P}\p{S}\s]+[0-9]+)*$/u.test(text),
    ...(pair && {
      answerOrderCorrect: groups[0] === required[0] && groups[1] === required[1],
      separatorCorrect: text.match(/[0-9]+([^0-9]+)[0-9]+/u)?.[1] === expected.match(/[^0-9]+/u)?.[0]
    })
  };
}

function validLookupMetrics(metrics) {
  return (
    Number.isSafeInteger(metrics?.firstTokenMs) &&
    metrics.firstTokenMs >= 0 &&
    [metrics.promptTokens, metrics.completionTokens, metrics.totalTokens].every(
      (value) => Number.isSafeInteger(value) && value > 0
    ) &&
    metrics.totalTokens === metrics.promptTokens + metrics.completionTokens &&
    typeof metrics.estimated === 'boolean'
  );
}

function randomCode() {
  let code = String(randomInt(1000, 10000));
  while (code === '7249') code = String(randomInt(1000, 10000));
  return code;
}

async function verifyLocalLookup(workbench, fixture, timeoutMs, screenshot) {
  const file = screenshot ? '资料.md' : '离线核对 A.md';
  const token = screenshot ? '@file:' + file : '@file:"' + file + '"';
  const code = randomCode();
  const first = await verifyTurn(workbench, fixture, timeoutMs, screenshot, {
    file,
    token,
    question: screenshot
      ? '请读取截图中的四位数字和 ' + token + ' 中的项目编号，按截图、文档的顺序输出这两组数字，用空格隔开。'
      : '请从 ' + token + ' 读取项目编号，只输出四位数字。',
    contents: '# 项目资料\n\n项目编号：' + code + '\n',
    expected: screenshot ? '7249 ' + code : code
  });
  if (!screenshot) return first;

  // Independent chat with a different file, a distractor and a leading zero.
  const project = '0' + randomInt(100, 1000);
  const documentToken = '@file:"核对 B.md"';
  const second = await verifyTurn(workbench, fixture, timeoutMs, screenshot, {
    file: '核对 B.md',
    token: documentToken,
    question:
      '请从 ' +
      documentToken +
      ' 读取项目编号和截图中的四位数字，按文档、截图的顺序输出这两组数字，用英文逗号隔开，只输出数字和逗号。',
    contents: '参考编号：' + randomCode() + '\n项目编号：' + project + '\n',
    expected: project + ',7249'
  });
  const evidence = {
    ...first.evidence,
    documentFirstNewSession: first.reply.sessionId !== second.reply.sessionId
  };
  for (const [key, passed] of Object.entries(second.evidence)) {
    evidence['documentFirst' + key[0].toUpperCase() + key.slice(1)] = passed;
  }
  return {
    // Do not report an answered case if either turn was interrupted or claimed completion.
    reply: second.reply.status === 'answered' ? first.reply : second.reply,
    metrics: { ...first.metrics, ...(second.metrics && { documentFirst: second.metrics }) },
    evidence
  };
}

async function verifyTurn(
  workbench,
  fixture,
  timeoutMs,
  screenshot,
  { file, token, question, contents, expected }
) {
  const source = path.join(workbench.workspace, file);
  await writeFile(source, contents, { flag: 'wx' });
  try {
    const existing = await workbench.evaluate(
      'window.pilotAPI.getInitState().then(({sessions}) => sessions.map(session => session.id))'
    );
    const before = fixture.counts();
    const reply = screenshot
      ? await workbench.send(question, 'chat', timeoutMs, [screenshot])
      : await workbench.send(question, 'auto', timeoutMs);
    const after = fixture.counts();
    // Read the exact turn behind the receipt, never the active chat or the session-wide totals.
    const messages = await workbench.evaluate(
      'window.pilotAPI.getInitState().then(({sessions}) => sessions.find(session => session.id === ' +
        JSON.stringify(reply.sessionId) +
        ')?.messages)'
    );
    const [user, answer] = messages ?? [];
    const metrics = {
      firstTokenMs: answer?.firstTokenMs,
      promptTokens: answer?.usage?.promptTokens,
      completionTokens: answer?.usage?.completionTokens,
      totalTokens: answer?.usage?.totalTokens,
      estimated: answer?.usage?.estimated ?? false
    };
    const recorded = validLookupMetrics(metrics);
    return {
      reply,
      ...(recorded && { metrics }),
      evidence: {
        freshTurn:
          !existing.includes(reply.sessionId) &&
          messages?.length === 2 &&
          user?.role === 'user' &&
          user.content === question &&
          answer?.role === 'assistant' &&
          answer.id === reply.replyId &&
          Boolean(user.executionId) &&
          user.executionId === answer.executionId,
        referencedSource: user?.mentionPin?.tokens?.length === 1 && user.mentionPin.tokens[0] === token,
        ...(screenshot && {
          screenshotBound: user?.attachments?.length === 1 && user.attachments[0] === screenshot,
          sourcesChecked: answer?.lookupCheck === 'matched' || answer?.lookupCheck === 'repaired',
          screenshotRead: /(?:^|\D)7249(?:\D|$)/u.test(user?.attachmentDescription ?? '')
        }),
        selectedBundled: reply.bundled === true && answer?.bundledInference === true && !reply.assisted,
        noProviderRequest:
          after.apiRequests === before.apiRequests && after.liveRequests === before.liveRequests,
        exactAnswer:
          reply.status === 'answered' &&
          reply.content.trim() === expected &&
          answer?.content === reply.content,
        ...answerEvidence(reply, answer, expected),
        noToolWrites:
          reply.calls.every(({ name, status }) => name === 'read_file' && status === 'done') &&
          !reply.artifacts.length &&
          !answer?.undoTransactionIds?.length &&
          !answer?.patchApplied,
        sourcePreserved: (await readFile(source, 'utf8').catch(() => null)) === contents,
        metricsRecorded: recorded
      }
    };
  } finally {
    await rm(source, { force: true });
  }
}

module.exports = { validLookupMetrics, verifyLocalLookup };
