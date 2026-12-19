const { randomUUID } = require('node:crypto');
const { sendFromComposer } = require('./packaged-first-turn.cjs');
const { poll } = require('./packaged-workbench.cjs');

async function verifyArchive({ workbench, fixture, restart, begin }) {
  const marker = randomUUID().slice(0, 12);
  const title = '色卡记录 ' + marker;
  const question = '色卡 ' + marker + ' 的主色是什么？';
  const answer = '松石青 ' + marker;
  const followUp = '请再说一下色卡 ' + marker + ' 的配色。';
  const nextAnswer = '主色为松石青，配以浅灰。';
  await begin([{ text: answer }, { text: nextAnswer }]);
  const before = fixture.counts();
  const first = await sendFromComposer(workbench, question);
  if (first.status !== 'answered' || !first.content.includes(answer))
    throw new Error('archive_first_reply_missing');

  // Locate only the test conversation. No other title, message or setting leaves the renderer.
  const { sessionId } = first;
  const id = JSON.stringify(sessionId);
  const row = `document.querySelector('.thread-item[data-session-id="' + CSS.escape(${id}) + '"]')`;
  const wait = (script, code) => poll(() => workbench.evaluate(script), 10000, code);
  const key = async (key, code, windowsVirtualKeyCode, modifiers = 0) => {
    for (const type of ['rawKeyDown', 'keyUp']) {
      await workbench.input('dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode, modifiers });
    }
  };
  const reload = async () => {
    workbench = await restart();
    await workbench.call('openWorkbench', 'tasks');
    await wait(
      "!!document.querySelector('.composer-textarea') && !!document.querySelector('.thread-list')",
      'archive_sidebar_missing'
    );
  };
  const click = (target, code) =>
    wait(
      `(() => {
    const button = ${target};
    if (!button || button.disabled || button.ariaDisabled === 'true' || !button.getClientRects().length) return false;
    button.click();
    return true;
  })()`,
      code
    );
  const menu = async (action) => {
    await click(`${row}?.querySelector('.thread-more')`, 'archive_actions_missing');
    await click(
      `${row}?.querySelector('.thread-menu:popover-open [data-thread-action="${action}"]')`,
      'archive_action_' + action
    );
  };
  const dialog = "document.querySelector('dialog.thread-dialog[open]')";
  const named = `${row}?.querySelector('.thread-title')?.textContent.includes(${JSON.stringify(title)})`;
  const pinned = `${row}?.classList.contains('is-pinned')`;
  const current = `${row}?.classList.contains('active')`;
  const renamed = `window.pilotAPI.getInitState().then(({sessions}) =>
    sessions.some(chat => chat.id === ${id} && chat.title === ${JSON.stringify(title)}))`;

  await menu('rename');
  await wait(
    `(() => {
    const input = ${dialog}?.querySelector('input[aria-label="会话名称"]');
    if (!input) return false;
    input.focus();
    input.select();
    return document.activeElement === input;
  })()`,
    'archive_name_input_missing'
  );
  await workbench.input('insertText', { text: title });
  await wait(`document.activeElement.value === ${JSON.stringify(title)}`, 'archive_name_input_failed');
  await click(`${dialog}?.querySelector('button[type=submit]')`, 'archive_rename_submit_missing');
  const evidence = {
    renamed: await wait(`!${dialog} && ${named} && ${renamed}`, 'archive_rename_failed')
  };
  await menu('pin');
  await wait(pinned, 'archive_pin_failed');
  await reload();
  evidence.pinRetained = await wait(
    `${named} && ${pinned} &&
    window.pilotAPI.getInitState().then(({sessions}) => sessions.some(chat => chat.id === ${id} && chat.pinned === true))`,
    'archive_pin_lost'
  );
  await click(`${row}?.querySelector('.thread-title')`, 'archive_select_failed');
  await wait(current, 'archive_select_failed');
  await menu('unpin');
  evidence.unpinned = await wait(
    `${named} && !${pinned} && window.pilotAPI.getInitState().then(({sessions}) =>
    sessions.some(chat => chat.id === ${id} && !chat.pinned))`,
    'archive_unpin_failed'
  );

  const hidden = `!${row} && window.pilotAPI.getInitState().then(({sessions}) => !sessions.some(chat => chat.id === ${id}))`;
  await menu('archive');
  await wait(hidden, 'archive_still_active');
  await reload();
  evidence.archived = await wait(hidden, 'archive_returned_at_startup');

  // Only the assistant said this phrase. A title match or opening the last thread cannot pass.
  await key('F', 'KeyF', 70, (process.platform === 'darwin' ? 4 : 2) | 8);
  await wait(
    "document.activeElement.matches('dialog[open][aria-label=搜索历史会话] input')",
    'archive_search_missing'
  );
  await workbench.input('insertText', { text: answer });
  await wait(
    `document.querySelector('.command-palette [aria-selected=true]')?.dataset.paletteId === 'archive:' + ${id}`,
    'archive_hit_missing'
  );
  await key('Enter', 'Enter', 13);
  evidence.historyLocated = await wait(
    `(() => {
    if (!${named} || !${current} || ${pinned} || document.querySelector('dialog[open]')) return false;
    const range = CSS.highlights.get('chat-find-active')?.values().next().value;
    if (range?.toString() !== ${JSON.stringify(answer)}) return false;
    const body = range.startContainer.parentElement?.closest('.md-content');
    if (body?.closest('[data-message-id]')?.dataset.messageId !== ${JSON.stringify(first.replyId)}) return false;
    const hit = range.getBoundingClientRect();
    const view = document.querySelector('.chat-scroll').getBoundingClientRect();
    return hit.width > 0 && hit.top >= view.top - 1 && hit.bottom <= view.bottom + 1;
  })()`,
    'archive_jump_incorrect'
  );
  await key('Escape', 'Escape', 27);
  await wait("!document.querySelector('.chat-find')", 'archive_search_close_failed');

  await menu('delete');
  await wait(
    `${dialog}?.querySelector('button[type=submit]:enabled')?.textContent === '确认删除' &&
      ${dialog}.textContent.includes(${JSON.stringify(title)}) &&
      ${dialog}.querySelector('button[type=button]')?.textContent === '取消'`,
    'archive_delete_unconfirmed'
  );
  await click(`${dialog}?.querySelector('button[type=button]')`, 'archive_cancel_missing');
  evidence.cancelKeptChat = await wait(
    `!${dialog} && ${current} && ${named} && ${renamed}`,
    'archive_cancel_lost_chat'
  );
  if (fixture.counts().apiRequests !== before.apiRequests + 1) throw new Error('archive_unexpected_request');

  // Submit into the restored composer, without routing a prompt to a session ID via IPC.
  await wait(
    `(() => {
    const editor = document.querySelector('.composer-textarea');
    const select = document.querySelector('select[aria-label="回复模式"]');
    if (!editor || editor.value || !select || !${current}) return false;
    select.value = 'chat';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    editor.focus();
    return document.activeElement === editor;
  })()`,
    'archive_composer_missing'
  );
  await workbench.input('insertText', { text: followUp });
  await wait(`document.activeElement.value === ${JSON.stringify(followUp)}`, 'archive_followup_input_failed');
  await key('Enter', 'Enter', 13);
  const second = await workbench.awaitTurn(sessionId, { after: first.replyId, timeoutMs: 30000 });
  evidence.continued =
    second.status === 'answered' &&
    second.content.includes(nextAnswer) &&
    (await wait(
      `${current} && ${named} && [...document.querySelectorAll('.md-content')]
      .some(node => node.textContent.includes(${JSON.stringify(nextAnswer)}))`,
      'archive_followup_missing'
    ));
  evidence.sentOnce = await wait(
    `(async () => {
    const api = window.pilotAPI;
    const [{sessions}, tasks] = await Promise.all([api.getInitState(), api.backgroundTasks()]);
    const chats = sessions.filter(s => s.id === ${id} || s.messages.some(m =>
      m.role === 'user' && [${JSON.stringify(question)}, ${JSON.stringify(followUp)}].includes(m.content)));
    if (chats.length !== 1 || chats[0].id !== ${id} || chats[0].messages.length !== 4) return false;
    const [user, reply, again, result] = chats[0].messages;
    const jobs = tasks.filter(t => t.sessionId === ${id});
    const matched = (prompt, answer, expected, replyId) =>
      prompt.role === 'user' && prompt.content === expected && answer.role === 'assistant' &&
      answer.id === replyId && answer.executionId === prompt.executionId &&
      jobs.some(t => t.id === prompt.executionId && t.source === 'chat' && t.status === 'completed');
    return jobs.length === 2 && user.executionId !== again.executionId &&
      matched(user, reply, ${JSON.stringify(question)}, ${JSON.stringify(first.replyId)}) &&
      matched(again, result, ${JSON.stringify(followUp)}, ${JSON.stringify(second.replyId)});
  })()`,
    'archive_wrong_submission_count'
  );
  const after = fixture.counts();
  evidence.fixtureOnly =
    !first.bundled &&
    !second.bundled &&
    after.apiRequests === before.apiRequests + 2 &&
    after.liveRequests === before.liveRequests &&
    after.apiFailures === before.apiFailures;
  return { status: 'archive_verified', evidence };
}

module.exports = { verifyArchive };
