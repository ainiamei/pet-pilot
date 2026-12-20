const { randomInt } = require('node:crypto');
const { readFile, rm, writeFile } = require('node:fs/promises');
const path = require('node:path');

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

async function verifyLocalLookup(workbench, fixture, timeoutMs, screenshot) {
  const file = screenshot ? '资料.md' : '离线核对 A.md';
  const token = screenshot ? '@file:' + file : '@file:"' + file + '"';
  const question = screenshot
    ? '请读取截图中的四位数字和 ' + token + ' 中的项目编号，按截图、文档的顺序输出这两组数字，用空格隔开。'
    : '请从 ' + token + ' 读取项目编号，只输出四位数字。';
  const source = path.join(workbench.workspace, file);
  let code = String(randomInt(1000, 10000));
  while (screenshot && code === '7249') code = String(randomInt(1000, 10000));
  const expected = screenshot ? '7249 ' + code : code;
  const contents = '# 项目资料\n\n项目编号：' + code + '\n';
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
          user.role === 'user' &&
          user.content === question &&
          answer.role === 'assistant' &&
          answer.id === reply.replyId &&
          Boolean(user.executionId) &&
          user.executionId === answer.executionId,
        referencedSource: user?.mentionPin?.tokens?.length === 1 && user.mentionPin.tokens[0] === token,
        ...(screenshot && {
          screenshotBound: user?.attachments?.length === 1 && user.attachments[0] === screenshot,
          screenshotRead: /(?:^|\D)7249(?:\D|$)/u.test(user?.attachmentDescription ?? '')
        }),
        selectedBundled: reply.bundled && answer?.bundledInference === true && !reply.assisted,
        noProviderRequest:
          after.apiRequests === before.apiRequests && after.liveRequests === before.liveRequests,
        exactAnswer:
          reply.status === 'answered' &&
          reply.content.trim() === expected &&
          answer?.content === reply.content,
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
