const { randomUUID } = require('node:crypto');
const { mkdir, rename, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { sendFromComposer } = require('./packaged-first-turn.cjs');
const { poll } = require('./packaged-workbench.cjs');

const literal = JSON.stringify;
const editor = "document.querySelector('.composer-textarea')";
const dialog = 'dialog.source-preview[open]';
const chips = "document.querySelectorAll('.composer-source-quote')";

// A unique marker in each excluded line and column catches whole-line and
// whole-file expansion, including leaks in messages outside the quote block.
function excerptFixture(lines, path) {
  const excluded = Array.from({ length: 4 }, () => randomUUID());
  const prefix = '// 未选 🌙 ' + excluded[1] + ' ';
  const start = '选中「' + randomUUID() + '」';
  const end = '    末尾 ' + randomUUID();
  lines[68] = excluded[0];
  lines[69] = prefix + start;
  lines[70] = '';
  lines[71] = end + ' ' + excluded[2];
  lines[72] = excluded[3];
  const range = { path, line: 70, endLine: 72, startColumn: prefix.length + 1, endColumn: end.length + 1 };
  const text = start + '\n\n' + end;
  const matches = (messages, question) => {
    const payload = literal(messages);
    if (
      excluded.some((token) => payload.includes(token)) ||
      payload.split(start).length !== 2 ||
      payload.split(end).length !== 2 ||
      !payload.includes(question)
    )
      return false;
    const message = messages.find(
      (m) =>
        m.role === 'user' &&
        typeof m.content === 'string' &&
        m.content.includes('已引用的代码片段') &&
        m.content.includes(start)
    );
    const data = message?.content.match(/\[\s*\{[^{}]*\}\s*\]/)?.[0];
    if (!data) return false;
    try {
      const [item] = JSON.parse(data);
      return item.text === text && Object.entries(range).every(([key, value]) => item[key] === value);
    } catch {
      return false;
    }
  };
  return { range, text, matches };
}

async function verifyNamedSources({ workbench, begin, step, fixture }) {
  const dir = 'paired-' + randomUUID().slice(0, 8);
  const left = dir + '/east/status.txt';
  const right = dir + '/west/status.txt';
  for (const [file, value] of [
    [left, '0029'],
    [right, '5923']
  ]) {
    const target = path.join(workbench.workspace, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, '工单\n物料编码 ' + value + '\n', { flag: 'wx' });
  }
  await begin([]);
  const before = fixture.counts();
  const answer = await sendFromComposer(
    workbench,
    '请查看 ' + left + ' 和 ' + right + '，比较物料编码。',
    'auto'
  );
  const after = fixture.counts();
  if (
    answer.status !== 'answered' ||
    !answer.content.includes('文本值不同') ||
    answer.calls.length !== 2 ||
    !answer.calls.every((call) => call.name === 'read_file' && call.status === 'done') ||
    after.apiRequests !== before.apiRequests ||
    after.liveRequests !== before.liveRequests
  ) {
    throw Error('local_comparison_failed');
  }
  const selector = '.chat-scroll [data-message-id="' + answer.replyId + '"] .md-content button.source-link';
  for (const [index, file, value] of [
    [0, left, '0029'],
    [1, right, '5923']
  ]) {
    await poll(
      () =>
        workbench.evaluate(`(() => {
      const links = document.querySelectorAll(${literal(selector)});
      if (links.length !== 2 || !links[${index}].closest('li')?.textContent.includes(${literal(value)})) return false;
      links[${index}].click();
      return true;
    })()`),
      6000,
      'comparison_source_link_missing'
    );
    await poll(
      () =>
        workbench.evaluate(`(() => {
      const modal = document.querySelector('${dialog}');
      const row = modal?.querySelector('.source-lines .source-line[data-highlighted="true"]');
      if (!modal?.querySelector('.source-path')?.textContent.includes(${literal(file)}) ||
          row?.dataset.line !== '2' || row.querySelector('code')?.textContent !== ${literal('物料编码 ' + value)}) return false;
      modal.querySelector('.source-close').click();
      return true;
    })()`),
      6000,
      'comparison_source_binding_incorrect'
    );
    await poll(
      () => workbench.evaluate(`!document.querySelector('${dialog}')`),
      5000,
      'comparison_source_not_closed'
    );
  }
  const guess = '两份工单完全一致。';
  const final = '两份工单的编码分别是 0029 和 5923。';
  let receivedBoth = false;
  await begin([
    step('read_file', { path: left }),
    { text: guess },
    step('read_file', { path: right }),
    {
      text: final,
      inspectMessages(messages) {
        const reads = messages.filter((message) => message.role === 'tool');
        receivedBoth =
          reads.length === 2 && reads[0].content.includes('0029') && reads[1].content.includes('5923');
      }
    }
  ]);
  const repaired = await sendFromComposer(
    workbench,
    '请读取 ' + left + ' 和 ' + right + '，总结两份工单的差异。',
    'auto'
  );
  if (
    !receivedBoth ||
    repaired.status !== 'answered' ||
    repaired.content !== final ||
    repaired.calls.length !== 2
  ) {
    throw Error('incomplete_source_repair_failed');
  }
  return { localComparisonLinked: true, missingSourceRepaired: true };
}

async function verifySourceReferences({ workbench, begin, step, fixture, restart, timeoutMs }) {
  const named = await verifyNamedSources({ workbench, begin, step, fixture });
  const dir = 'src-' + randomUUID().slice(0, 8);
  const entry = dir + '/入口 定义.ts';
  const helper = dir + '/helper.ts';
  const unread = dir + '/private.ts';
  const file = path.join(workbench.workspace, entry);
  const makeLines = (count, token) =>
    Array.from({ length: count }, (_, i) => '// 第 ' + (i + 1) + ' 行 ' + token);
  const primary = makeLines(160, randomUUID());
  const secondary = makeLines(96, randomUUID());
  const excerpt = excerptFixture(secondary, helper);
  const privateToken = randomUUID();
  await mkdir(path.join(workbench.workspace, dir));
  await writeFile(file, primary.join('\r\n'), { flag: 'wx' });
  await writeFile(path.join(workbench.workspace, helper), secondary.join('\r\n'), { flag: 'wx' });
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
          !JSON.stringify(messages).includes(privateToken) &&
          !JSON.stringify(messages).includes(excerpt.text.split('\n')[0]);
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
  const goTo = async (number) => {
    await workbench.evaluate(`(() => {
      const field = document.querySelector('${dialog} .source-goto-input');
      field.focus();
      field.select();
    })()`);
    await workbench.input('insertText', { text: String(number) });
    await click(dialog + ' .source-goto', 'source_goto_missing');
  };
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
  const evidence = { readVerified, ...named };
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
  await goTo(115);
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
  // Use the real composer to replace the earlier location-only draft. Neither
  // the question nor the initial reads contain the selected text.
  await workbench.evaluate(`(() => {
    const mode=document.querySelector('select[aria-label="回复模式"]');
    mode.value='chat';
    mode.dispatchEvent(new Event('change',{bubbles:true}));
    ${editor}.focus();
    ${editor}.select();
  })()`);
  await workbench.input('insertText', { text: draft });
  const questionReady = `${editor}?.value===${literal(draft)} &&
    document.querySelector('select[aria-label="回复模式"]')?.value==='chat'`;
  await wait(questionReady, 'source_followup_unavailable');
  await open(1);
  await located(helper, secondary, 32, 'source_followup_wrong_file');
  await goTo(70);
  await located(helper, secondary, 70, 'source_followup_wrong_line');
  const { line, endLine, startColumn, endColumn } = excerpt.range;
  await workbench.evaluate(`(() => {
    const pane=document.querySelector('${dialog} .source-lines');
    const node = n=>pane.querySelector('.source-line[data-line="'+n+'"] code').firstChild;
    pane.focus();
    const range=document.createRange();
    range.setStart(node(${line}),${startColumn - 1});
    range.setEnd(node(${endLine}),${endColumn - 1});
    const selection=window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  })()`);
  await click(
    `${dialog} .source-attach[data-line="${line}"][data-end-line="${endLine}"]` +
      `[data-start-column="${startColumn}"][data-end-column="${endColumn}"]`,
    'source_selection_not_recognized'
  );

  const oneQuote = `(${questionReady} && !document.querySelector('${dialog}') &&
    ${chips}.length===1 && ${chips}[0].textContent.includes('helper.ts:70-72'))`;
  const bound = {
    ...excerpt.range,
    sessionId: reply.sessionId,
    messageId: reply.replyId,
    referenceId: references.find((r) => r.path === helper).id
  };
  const savedQuote = `window.pilotAPI.loadWorkbenchDrafts().then(({ok,persistent,archive})=>{
    const draft=archive?.drafts?.[${literal(reply.sessionId)}];
    const quote=draft?.sourceQuotes?.[0];
    return ok && persistent && archive.activeId===${literal(reply.sessionId)} &&
      draft?.prompt===${literal(draft)} && draft?.sourceQuotes?.length===1 && !draft.unconfirmed &&
      Object.entries(${literal(bound)}).every(([key,value])=>quote[key]===value) &&
      !JSON.stringify(draft).includes(${literal(excerpt.text.split('\n')[0])}) && quote.id;
  })`;
  evidence.quoteSelection = await wait(oneQuote, 'source_range_draft_missing');
  await click('.composer-source-quote .quote-label', 'source_check_selection_missing');
  evidence.quotePreview = await wait(
    `document.querySelector('.composer-source-quote .quote-preview code')?.textContent===${literal(excerpt.text)}`,
    'source_check_selection_wrong'
  );
  await click('.composer-source-quote .quote-label', 'source_check_selection_close');
  const quoteId = await wait(savedQuote, 'source_range_metadata_missing');
  workbench = await restart();
  await workbench.call('openWorkbench', 'tasks', reply.sessionId);
  evidence.quoteRestored =
    (await wait(oneQuote, 'source_range_draft_lost')) &&
    (await wait(savedQuote, 'source_range_metadata_lost')) === quoteId;
  await open(0);
  evidence.restartRestored = await located(entry, primary, 121, 'source_restart_wrong_line');
  await close();

  // Include a second, initially valid selection. Replacing just this file must
  // block the entire request and leave the first selection untouched.
  await open(0);
  await located(entry, primary, 121, 'source_second_quote_wrong_line');
  await click(dialog + ' .source-attach', 'source_highlight_attach_missing');
  const twoQuotes = `(${questionReady} && !document.querySelector('${dialog}') && ${chips}.length===2 &&
    [...${chips}].some(el=>el.textContent.includes('入口 定义.ts:121')) &&
    [...${chips}].some(el=>el.textContent.includes('helper.ts:70-72')))`;
  await wait(twoQuotes, 'source_second_quote_missing');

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
        !modal.querySelector('code, .source-line, .source-quote:enabled, .source-attach:enabled') &&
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

  const submit = () => click('.composer-bar button[aria-keyshortcuts="Enter"]', 'source_send_missing');
  await submit();
  await wait(
    `(() => {
    const error=document.querySelector('.composer-feedback[role="alert"]')?.textContent;
    return !!error && /引用|代码|文件/.test(error) && ${twoQuotes} && !document.querySelector('.check-submission');
  })()`,
    'source_stale_quote_accepted'
  );
  evidence.staleQuoteBlocked =
    (await unchanged()) &&
    fixture.counts().apiRequests === after.apiRequests &&
    (await workbench.evaluate(`window.pilotAPI.backgroundTasks().then(tasks=>
      tasks.filter(job=>job.sessionId===${literal(reply.sessionId)}).length===1)`)) &&
    !(await workbench.evaluate(`document.body.textContent.includes(${literal(replacement)})`));
  if (!evidence.staleQuoteBlocked) throw new Error('source_stale_quote_submitted');
  await wait(
    `(() => {
    const stale=[...${chips}].find(el=>el.textContent.includes('入口 定义.ts:121'));
    const remove=stale?.querySelector('.source-remove');
    if(!remove?.checkVisibility()||remove.disabled)return false;
    remove.click();
    return true;
  })()`,
    'source_remove_missing'
  );
  await wait(oneQuote, 'source_remove_lost_question');
  if ((await wait(savedQuote, 'source_remove_lost_quote')) !== quoteId)
    throw new Error('source_other_quote_replaced');
  const answer = '已收到所选代码。';
  let exact = false;
  fixture.script([
    {
      text: answer,
      inspectMessages(messages) {
        exact =
          excerpt.matches(messages, draft) &&
          !literal(messages).includes(replacement) &&
          !literal(messages).includes(privateToken);
      }
    }
  ]);
  await submit();
  const followup = await workbench.awaitTurn(reply.sessionId, { after: reply.replyId, timeoutMs: 30000 });
  evidence.quotePayload = exact;
  const transcript = await wait(
    `(async()=>{
    const api=window.pilotAPI;
    const [{sessions},tasks,{ok,archive}]=await Promise.all([api.getInitState(),api.backgroundTasks(),api.loadWorkbenchDrafts()]);
    const messages=sessions.find(s=>s.id===${literal(reply.sessionId)})?.messages;
    const jobs=tasks.filter(job=>job.sessionId===${literal(reply.sessionId)});
    const user=messages?.[2];
    const quote=user?.sourceQuotes?.[0];
    return messages?.length===4 && messages[3].id===${literal(followup.replyId)} &&
      ok && !archive?.drafts?.[${literal(reply.sessionId)}] &&
      jobs.length===2 && jobs.some(job=>job.id===user.executionId && job.status==='completed') &&
      user.executionId===messages[3].executionId &&
      user.role==='user' && user.content===${literal(draft)} && user.sourceQuotes?.length===1 &&
      quote.id===${literal(quoteId)} && Object.entries(${literal(bound)}).every(([key,value])=>quote[key]===value) &&
      !JSON.stringify(user).includes(${literal(excerpt.text.split('\n')[0])});
  })()`,
    'source_followup_transcript_changed'
  );
  const cleared = await wait(`${editor}?.value==='' && ${chips}.length===0`, 'source_quote_not_consumed');
  await click('.sent-source-quote .quote-label', 'source_sent_quote_missing');
  evidence.quoteHistory = await wait(
    `document.querySelector('.sent-source-quote .quote-preview code')?.textContent===${literal(excerpt.text)}`,
    'source_sent_quote_wrong'
  );
  await click('.sent-source-quote .quote-label', 'source_sent_quote_close');
  const final = fixture.counts();
  evidence.quoteSentOnce =
    transcript &&
    cleared &&
    !followup.bundled &&
    !followup.calls.length &&
    followup.status === 'answered' &&
    followup.content === answer &&
    final.apiRequests === after.apiRequests + 1 &&
    final.apiFailures === after.apiFailures &&
    final.liveRequests === after.liveRequests;
  return { status: 'source_references_verified', evidence };
}

module.exports = { verifySourceReferences, verifyNamedSources };
