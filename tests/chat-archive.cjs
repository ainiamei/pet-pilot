// In the real workbench, navigate between archive pages, distinguish
// identically named chats, and restore the actual matching Markdown text.
const assert = require('node:assert/strict');

module.exports = (workspaceDir) => {
  const history = ['one', 'two', 'three'].map((id, index) => ({
    id,
    title: '同名讨论',
    createdAt: index,
    updatedAt: index,
    workspaceDir,
    screenActions: [],
    fileDiffs: [],
    messages: [
      {
        id: 'reply-' + id,
        role: 'assistant',
        createdAt: index,
        runStatus: 'answered',
        content: index === 2 ? '采用 **蓝绿色** 配色' : '记录 ' + id
      }
    ]
  }));
  const actions = [];
  let reads = 0;
  const handlers = {
    'pilot:archived-sessions': (_e, cursor) => {
      reads++;
      return { sessions: history.slice(cursor ? 1 : 0, cursor ? 3 : 1), next: cursor ? undefined : 'older' };
    },
    'pilot:manage-session': (_e, change) => {
      actions.push(change);
      const item = history.find((s) => s.id === change.id);
      assert.ok(item);
      history.splice(history.indexOf(item), 1);
      return change.action === 'restore' ? { ok: true, session: item } : { ok: true };
    }
  };
  const check = async ({ js, until, key, enter, type, highlight, shortcut }) => {
    const archive = "document.querySelector('dialog[open][aria-label=归档会话]')";
    const deleting = "document.querySelector('dialog[open][aria-label=删除归档会话]')";
    const entry = (id) => 'document.querySelector(\'[data-palette-id="archive:' + id + '"]\')';
    const more = "document.querySelector('[data-palette-id=archive-more]')";
    const initial = reads;
    await js("document.querySelector('.thread-search [aria-label=归档会话]').click()");
    await until(archive + ' && ' + more);
    assert.equal(reads, initial + 1);
    assert.equal(await js('!!' + entry('two')), false);
    await key('ArrowDown', 'ArrowDown', 40);
    await until(more + ".getAttribute('aria-selected')==='true'");
    await enter();
    await until('!!' + entry('two') + ' && !!' + entry('three'));
    const remove = 'document.querySelector(\'button[aria-label="删除归档会话 同名讨论"]\')';
    await js(remove + '.click()');
    await until('!!' + deleting);
    await key('Escape', 'Escape', 27);
    await until('!' + deleting + ' && !!' + entry('two'));
    assert.deepEqual(actions, []);
    await js(remove + '.click()');
    await until('!!' + deleting);
    await js(deleting + ".querySelector('button:last-child').click()");
    await until('!' + deleting + ' && !' + entry('two') + ' && !!' + entry('three'));
    assert.deepEqual(actions, [{ action: 'deleteArchived', id: 'two' }]);
    await key('Escape', 'Escape', 27);
    await until('!' + archive);
    await key('F', 'KeyF', 70, shortcut | 8);
    await until("document.activeElement.matches('dialog[aria-label=搜索历史会话] input')");
    await type('蓝绿色 配色');
    await until(entry('three') + "?.getAttribute('aria-selected')==='true'");
    await enter();
    await highlight('[data-message-id="reply-three"] .md-content', '蓝绿色 配色', '1 / 1');
    assert.deepEqual(actions.at(-1), { action: 'restore', id: 'three' });
    assert.equal(actions.length, 2);
    assert.equal(await js("document.querySelector('.thread-item.active')?.dataset.sessionId"), 'three');
    await key('Escape', 'Escape', 27);
    console.log(
      'PASS Archive paging, cancel and delete by ID, cross-page search and exact restored highlight in a narrow workbench'
    );
  };
  return { handlers, check };
};
