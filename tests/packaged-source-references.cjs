const { randomUUID } = require('node:crypto');
const { mkdir, rename, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { sendFromComposer } = require('./packaged-first-turn.cjs');
const { poll } = require('./packaged-workbench.cjs');

const literal = JSON.stringify;
const editor = "document.querySelector('.composer-textarea')";
const dialog = 'dialog.source-preview[open]';

async function verifySourceReferences({ workbench, begin, step, fixture, restart, timeoutMs }) {
  const dir = 'src-' + randomUUID().slice(0, 8);
  const entry = dir + '/入口 定义.ts';
  const helper = dir + '/helper.ts';
  const unread = dir + '/private.ts';
  const file = path.join(workbench.workspace, entry);
  const makeLines = (count, token) =>
    Array.from({ length: count }, (_, i) => '// 第 ' + (i + 1) + ' 行 ' + token);
  const primary = makeLines(160, randomUUID());
  const secondary = makeLines(48, randomUUID());
  const privateToken = randomUUID();
  await mkdir(path.join(workbench.workspace, dir));
  await writeFile(file, primary.join('\r\n'), { flag: 'wx' });
  await writeFile(path.join(workbench.workspace, helper), secondary.join('\n'), { flag: 'wx' });
  await writeFile(path.join(workbench.workspace, unread), makeLines(4, privateToken).join('\n'), {
    flag: 'wx'
  });

  // Only two files are read. The other file exists, but a model-generated
  // link to it must not acquire the right to preview it.
  const inline = helper + ':32';
  const invalid = helper + ':9999';
  const response = [
    '入口在 [核心定义](<' + entry + '#L121>)，辅助逻辑在 `' + inline + '`。',
    '未核实 [其它](<' + unread + '#L3>) 和 `' + invalid + '`。'
  ].join('\n\n');
  let readVerified = false;
  await begin([
    step('read_file', { path: entry, startLine: 110, endLine: 126 }),
    step('read_file', { path: helper, startLine: 29, endLine: 34 }),
    {
      text: response,
      inspectMessages(messages) {
        const results = messages.filter((m) => m.role === 'tool' && typeof m.content === 'string');
        readVerified =
          results.some((m) => m.content.includes(primary[120])) &&
          results.some((m) => m.content.includes(secondary[31])) &&
          !JSON.stringify(messages).includes(privateToken);
      }
    }
  ]);
  const before = fixture.counts();
  const reply = await sendFromComposer(
    workbench,
    '请读取工作区的 ' + entry + ' 和 ' + helper + '，告诉我入口和辅助逻辑的具体行号。',
    'safe_code'
  );
  if (!['answered', 'completed'].includes(reply.status) || !readVerified) {
    throw new Error('source_read_not_verified');
  }

  const root = '.chat-scroll [data-message-id="' + reply.replyId + '"] .md-content';
  const wait = (expr, code) =>
    poll(() => workbench.evaluate(expr), Math.min(timeoutMs ?? 10000, 10000), code);
  const click = (selector, code, index = 0) =>
    wait(
      `(() => {
        const button = document.querySelectorAll(${literal(selector)})[${index}];
        if (!button?.checkVisibility() || button.disabled) return false;
        button.click();
        return true;
      })()`,
      code
    );
  const open = (index) => click(root + ' button.source-link', 'source_link_missing', index);
  const close = async () => {
    await click(dialog + ' .source-close', 'source_close_missing');
    await wait(`!document.querySelector('${dialog}')`, 'source_dialog_not_closed');
  };
  const located = (name, lines, number, code) =>
    wait(
      `(() => {
        const modal = document.querySelector('${dialog}');
        if (!modal?.matches(':modal') || !modal.querySelector('.source-path')?.textContent.includes(${literal(name)})) return false;
        const rows = modal.querySelectorAll('.source-lines .source-line[data-highlighted="true"]');
        if (rows.length !== 1 || rows[0].dataset.line !== "${number}" ||
            rows[0].querySelector('code')?.textContent !== ${literal(lines[number - 1])}) return false;
        const line = rows[0].getBoundingClientRect();
        const view = modal.querySelector('.source-lines').getBoundingClientRect();
        return line.height > 0 && line.top >= view.top - 1 && line.bottom <= view.bottom + 1;
      })()`,
      code
    );
  const references = await workbench.evaluate(
    `window.pilotAPI.getInitState().then(({ sessions }) =>
      sessions.find(s => s.id === ${literal(reply.sessionId)})?.messages
        .find(m => m.id === ${literal(reply.replyId)})?.sourceReferences
        ?.map(({id, path, line}) => ({id, path, line})))`
  );
  const referenceId = references?.find((ref) => ref.path === entry && ref.line === 121)?.id;
  if (
    !referenceId ||
    references.length !== 2 ||
    !references.some((ref) => ref.path === helper && ref.line === 32)
  ) {
    throw new Error('source_reference_binding_invalid');
  }
  const evidence = { readVerified };
  evidence.untrustedInert = await wait(
    `(() => {
      const text = document.querySelector(${literal(root)});
      if (!text?.textContent.includes('其它') || !text.textContent.includes(${literal(invalid)})) return false;
      const links = text.querySelectorAll('a, button, [role="link"], [role="button"]');
      return links.length === 2 && [...links].every(b => b.matches('button.source-link')) &&
        links[0].textContent.includes('核心定义') && links[1].textContent.includes(${literal(inline)});
    })()`,
    'source_untrusted_link_exposed'
  );
  const draft = '请解释这段代码 ' + randomUUID();
  await wait(
    `(() => {
      const input = ${editor};
      if (!input || input.value || input.disabled || input.readOnly) return false;
      input.focus();
      return document.activeElement === input;
    })()`,
    'source_composer_unavailable'
  );
  await workbench.input('insertText', { text: draft });
  await wait(`${editor}.value === ${literal(draft)}`, 'source_draft_missing');
  await open(1);
  evidence.inlineLocated = await located(helper, secondary, 32, 'source_inline_wrong_line');
  await close();
  await open(0);
  evidence.markdownLocated = await located(entry, primary, 121, 'source_markdown_wrong_line');
  await workbench.evaluate(`(() => {
    const field = document.querySelector('${dialog} .source-goto-input');
    field.focus();
    field.select();
  })()`);
  await workbench.input('insertText', { text: '115' });
  await click(dialog + ' .source-goto', 'source_goto_missing');
  await located(entry, primary, 115, 'source_goto_wrong_line');
  await click(dialog + ' .source-quote', 'source_quote_missing');
  evidence.draftPreserved = await wait(
    `(() => {
      const input = ${editor};
      return !document.querySelector('${dialog}') && document.activeElement === input &&
        input.value.startsWith(${literal(draft)}) && input.value.includes(${literal(entry + ':115')});
    })()`,
    'source_quote_lost_draft'
  );
  const unchanged = () =>
    workbench.evaluate(
      `window.pilotAPI.getInitState().then(({ sessions }) => {
      const messages = sessions.find(s => s.id === ${literal(reply.sessionId)})?.messages;
      return messages?.length === 2 && messages[1].id === ${literal(reply.replyId)} &&
        !sessions.some(s => s.messages.some(m => m.content.includes(${literal(draft)})));
    })`
    );
  evidence.quoteNotSent = await unchanged();
  workbench = await restart();
  await workbench.call('openWorkbench', 'tasks', reply.sessionId);
  await open(0);
  evidence.restartRestored = await located(entry, primary, 121, 'source_restart_wrong_line');
  await close();

  // The original inode remains occupied. The replacement has matching size
  // and line count, so matching by path and size alone would leak its text.
  const replacement = randomUUID();
  await rename(file, file + '.old');
  await writeFile(file, makeLines(160, replacement).join('\r\n'), { flag: 'wx' });
  await open(0);
  evidence.replacementBlocked = await wait(
    `(() => {
      const modal = document.querySelector('${dialog}');
      return !!modal?.querySelector('.source-error')?.textContent.trim() &&
        !modal.querySelector('code, .source-line, .source-quote:enabled') &&
        !document.body.textContent.includes(${literal(replacement)});
    })()`,
    'source_replacement_not_rejected'
  );
  await close();
  const rejected = await workbench.call('previewSource', {
    sessionId: reply.sessionId,
    messageId: reply.replyId,
    referenceId,
    line: 121
  });
  evidence.replacementBlocked =
    evidence.replacementBlocked && rejected?.ok === false && !JSON.stringify(rejected).includes(replacement);
  evidence.quoteNotSent = evidence.quoteNotSent && (await unchanged());
  const after = fixture.counts();
  evidence.fixtureOnly =
    !reply.bundled &&
    reply.calls.length === 2 &&
    reply.calls.every((call) => call.name === 'read_file' && call.status === 'done') &&
    after.apiRequests === before.apiRequests + 3 &&
    after.apiFailures === before.apiFailures &&
    after.liveRequests === before.liveRequests;
  return { status: 'source_references_verified', evidence };
}

module.exports = { verifySourceReferences };
