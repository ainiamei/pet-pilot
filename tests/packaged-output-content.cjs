const { randomUUID } = require('node:crypto');
const { lstatSync, readFileSync } = require('node:fs');
const path = require('node:path');

// The fixture responds synchronously. Observe the files before returning the
// next scripted response so a later correction cannot conceal an earlier write.
function inspectOutput(file, expected) {
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info) return null;
  const bytes = Buffer.from(expected);
  if (!info.isFile() || info.size !== BigInt(bytes.length) || !readFileSync(file).equals(bytes)) {
    return false;
  }
  return [info.dev, info.ino, info.mtimeNs, info.ctimeNs].join('/');
}

async function verifyOutputContentRepair({ workbench, fixture, step, begin, timeoutMs }) {
  const marker = randomUUID().slice(0, 8);
  const first = 'first' + marker + '.txt';
  const second = 'second' + marker + '.txt';
  const alpha = 'ALPHA' + marker;
  const beta = 'BETA' + marker;
  const premature = '两份文件均已完成，无需继续。';
  const final = '已纠正第二份文件并核验。';
  const file = (name) => path.join(workbench.workspace, name);
  const observe = () => ({
    first: inspectOutput(file(first), alpha),
    second: inspectOutput(file(second), beta)
  });
  const write = (name, content) => step('write_file', { path: name, content });
  let initial;
  let rejected;
  let pending;
  let corrected;
  let targetedFeedback = false;
  const before = fixture.counts();
  // No set_task_checks. Only the original user request provides the expected bytes.
  await begin([
    write(first, alpha),
    {
      ...write(second, alpha),
      inspectMessages() {
        initial = observe();
      }
    },
    {
      text: premature,
      inspectMessages() {
        rejected = observe();
      }
    },
    {
      ...write(second, beta),
      inspectMessages(messages) {
        pending = observe();
        const feedback = messages.at(-1);
        targetedFeedback =
          feedback?.role === 'user' &&
          typeof feedback.content === 'string' &&
          feedback.content.startsWith('[执行器验收反馈]') &&
          feedback.content.includes(second) &&
          !feedback.content.includes(first);
      }
    },
    {
      text: final,
      inspectMessages() {
        corrected = observe();
      }
    }
  ]);
  const reply = await workbench.send(
    `创建 ${first}，内容为“${alpha}”；创建 ${second}，内容为“${beta}”。`,
    'safe_code',
    timeoutMs
  );
  const saved = observe();
  const state = await workbench.evaluate(`(async () => {
    const { sessions } = await window.pilotAPI.getInitState();
    const session = sessions.find(item => item.id === ${JSON.stringify(reply.sessionId)});
    const msg = session?.messages.at(-1);
    if (msg?.id !== ${JSON.stringify(reply.replyId)}) return null;
    return {
      requirements: msg.requirements,
      changes: session.fileDiffs.map(({messageId, filePath, operation}) => ({messageId, filePath, operation}))
    };
  })()`);
  const { calls } = reply;
  const attempted = (index, status) => calls[index]?.name === 'write_file' && calls[index].status === status;
  const writtenOnce = (name) =>
    state?.changes.length === 2 &&
    state.changes.filter(
      (row) =>
        row.operation === 'write' &&
        row.messageId === reply.replyId &&
        path.relative(file(name), row.filePath) === ''
    ).length === 1;
  const outputs = [
    { name: first, text: alpha },
    { name: second, text: beta }
  ];
  const rows = state?.requirements;
  const after = fixture.counts();
  const evidence = {
    incorrectWriteRejected:
      calls.length === 3 && attempted(1, 'error') && calls[1].result?.includes('正文') === true,
    secondAbsentUntilRepair: [initial, rejected, pending].every((snapshot) => snapshot?.second === null),
    targetedFeedback,
    firstWrittenOnce:
      attempted(0, 'done') &&
      writtenOnce(first) &&
      Boolean(saved.first) &&
      [initial, rejected, pending, corrected].every((snapshot) => snapshot?.first === saved.first),
    secondWrittenOnce:
      attempted(2, 'done') &&
      writtenOnce(second) &&
      Boolean(saved.second) &&
      corrected?.second === saved.second,
    exactBytes: Boolean(saved.first && saved.second),
    linkedArtifacts: outputs.every(({ name }) => reply.artifacts.includes(file(name))),
    requirementsPassed:
      Array.isArray(rows) &&
      rows.every((row) => row.passed === true) &&
      outputs.every(
        ({ name, text }) =>
          rows.some((row) => row.label === '交付 ' + name) &&
          rows.some((row) => row.label.startsWith('正文 ' + name) && row.label.includes(text))
      ),
    verifiedReply:
      reply.status === 'completed' &&
      !reply.checkpoint &&
      reply.content.includes(final) &&
      !reply.content.includes(premature),
    fixtureOnly:
      !reply.bundled &&
      after.apiFailures === before.apiFailures &&
      after.liveRequests === before.liveRequests &&
      after.apiRequests === before.apiRequests + 5
  };
  return { reply, evidence };
}

module.exports = { verifyOutputContentRepair };
