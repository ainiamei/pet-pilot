const { poll } = require('./packaged-workbench.cjs');

async function verifyChatFind(workbench, message) {
  const shortcut = process.platform === 'darwin' ? 4 : 2;
  const key = async (key, code, windowsVirtualKeyCode, modifiers = 0) => {
    for (const type of ['rawKeyDown', 'keyUp']) {
      await workbench.input('dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode, modifiers });
    }
  };
  const wait = (expression, reason) => poll(() => workbench.evaluate(expression), 5000, reason);
  const match = (selector, text) => `(() => {
    const range = CSS.highlights.get('chat-find-active')?.values().next().value;
    if (!range || range.toString() !== ${JSON.stringify(text)} ||
      !range.startContainer.parentElement?.closest('${selector}')) return false;
    const rect = range.getBoundingClientRect();
    const view = document.querySelector('.chat-scroll').getBoundingClientRect();
    return rect.width > 0 && rect.top >= view.top - 1 && rect.bottom <= view.bottom + 1;
  })()`;

  // Leave the answer first. Opening a search result must navigate without creating a new turn.
  await workbench.evaluate("document.querySelector('.sidebar-new-chat[aria-label=新聊天]').click()");
  await wait(
    "!document.querySelector('.chat-scroll .msg-block') && document.activeElement.matches('.composer-textarea')",
    'search_new_chat_unavailable'
  );
  await key('F', 'KeyF', 70, shortcut | 8);
  await wait(
    "document.activeElement.matches('dialog[open][aria-label=搜索历史会话] input')",
    'history_shortcut_missing'
  );
  await workbench.input('insertText', { text: message });
  await wait(
    "document.querySelector('.command-palette [aria-selected=true]')?.dataset.paletteId?.startsWith('fts:')",
    'no_history_result'
  );
  await key('Enter', 'Enter', 13);
  const historyLocated = await wait(match('.md-content', message), 'history_hit_not_visible');

  await key('f', 'KeyF', 70, shortcut);
  await wait(
    "document.activeElement.matches('.chat-find input') && document.activeElement.selectionEnd - document.activeElement.selectionStart === " +
      message.length,
    'chat_find_not_focused'
  );
  await workbench.input('insertText', { text: '测试' });
  await wait(match('.msg-user', '测试'), 'question_not_visible');
  await key('Enter', 'Enter', 13);
  const findNavigated = await wait(match('.md-content', '测试'), 'reply_not_visible');
  await key('Escape', 'Escape', 27);
  const findClosed = await wait(
    "!document.querySelector('.chat-find') && !CSS.highlights.has('chat-find-active') && document.activeElement.matches('.composer-textarea')",
    'chat_find_not_closed'
  );
  return { historyLocated, findNavigated, findClosed };
}

module.exports = { verifyChatFind };
