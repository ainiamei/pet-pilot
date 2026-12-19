const assert = require('node:assert/strict');
const path = require('node:path');
const { buildSync } = require('esbuild');
const { ipcMain } = require('electron');

// Exercise the real renderer and preload against a long, partially virtualized chat.
module.exports = async function checkBranch({ wc, root, scratch, js, until, type, messages }) {
  const outfile = path.join(scratch, 'branch-fixture.cjs');
  buildSync({
    entryPoints: [path.join(root, 'src/main/store/sessionForkAndHealth.ts')],
    bundle: true,
    platform: 'node',
    outfile
  });
  const { forkAgentSession } = require(outfile);
  const id = 'long-chat';
  const source = {
    id,
    title: '仓库备忘',
    createdAt: 1,
    updatedAt: Date.now(),
    messages: structuredClone(messages),
    screenActions: [],
    fileDiffs: [],
    workspaceDir: scratch
  };
  const originalPrompt = '查一下 @仓库.txt';
  Object.assign(source.messages[0], {
    content: '<referenced_context>文件全文</referenced_context> ' + originalPrompt,
    originalPrompt,
    inputContext: { mode: 'plan' },
    attachments: ['仓库.txt']
  });
  const forks = [];
  let release;
  const paused = new Promise((resolve) => {
    release = resolve;
  });
  ipcMain.handle('pilot:fork-session', async (_event, request) => {
    assert.equal(request.sessionId, id);
    assert.equal(request.saveGitCheckpoint, undefined);
    const branch = forkAgentSession(source, request);
    forks.push(branch);
    if (forks.length === 3) await paused;
    return branch;
  });
  const editor = "document.querySelector('.composer-textarea')";
  const row = (index) => "document.querySelector('[data-message-id=m" + index + "]')";
  const select = (id) =>
    'document.querySelector(\'.thread-item[data-session-id="' + id + '"] .thread-title\')';
  const origin = "document.querySelector('[aria-label=返回原会话]')";
  const edit = ".querySelector('button[aria-label=编辑提问并新建分支]')";
  const branch = ".querySelector('button[aria-label=从此回复新建分支]')";
  const blocks = "document.querySelectorAll('.msg-block').length";
  const focusRow = async (index, action) => {
    await js(row(index) + ".scrollIntoView({block:'center'})");
    await until('!!' + row(index) + action);
    return row(index) + action;
  };
  try {
    wc.send('pilot:session-updated', source);
    await until('!!' + select(id));
    await js(select(id) + '.click()');
    await until(blocks + ' === 128');
    await js(editor + '.focus()');
    await type('原会话草稿');
    await until(editor + ".value === '原会话草稿'");
    const reply = await focusRow(31, branch);
    await js(reply + '.click();' + reply + '.click()');
    await until('!!' + origin + ' && ' + blocks + ' === 32');
    assert.equal(forks.length, 1);
    assert.equal(await js(editor + '.value'), '');
    assert.equal(forks[0].messages.at(-1).content, messages[31].content);
    assert.equal(await js("document.querySelector('.reply-menu').textContent.includes('回溯')"), false);
    await js(origin + '.click()');
    await until('document.activeElement === ' + row(31) + ' && ' + editor + ".value === '原会话草稿'");
    await until(
      "(() => {const v=document.querySelector('.chat-scroll').getBoundingClientRect();const r=" +
        row(31) +
        '.getBoundingClientRect(); return r.top >= v.top-1 && r.bottom <= v.bottom+1;})()'
    );
    const first = await focusRow(0, edit);
    await js(first + '.click()');
    await until('!!' + origin + ' && ' + blocks + ' === 0 && document.activeElement === ' + editor);
    assert.equal(await js(editor + '.value'), originalPrompt);
    assert.equal(await js("document.querySelector('select[aria-label=回复模式]').value"), 'plan');
    assert.equal(await js("document.body.innerText.includes('文件全文')"), false);
    assert.equal(await js("document.body.innerText.includes('仓库.txt')"), true);
    await js(origin + '.click()');
    await until('!!' + row(0) + "?.querySelector('[aria-label=查看分支]')");
    await js(row(0) + ".querySelector('[aria-label=查看分支]').click()");
    const target =
      'document.querySelector(\'.branch-chooser:popover-open [data-branch-id="' + forks[1].id + '"]\')';
    await until('!!' + target);
    await js(target + '.click()');
    await until('!!' + origin + ' && ' + editor + '.value === ' + JSON.stringify(originalPrompt));
    await js(origin + '.click()');
    await until(blocks + ' === 128');
    const third = await focusRow(62, edit);
    await js(third + '.click();' + select('A') + '.click()');
    await until(editor + ".value === '保留这个草稿'");
    release();
    await until(
      "!!document.querySelector('.thread-item[data-session-id=long-chat]') && " +
        "document.querySelectorAll('.thread-item[data-session-id^=sess_]').length === 3"
    );
    assert.equal(forks.length, 3);
    await until('!!' + select(forks[2].id));
    assert.equal(await js(editor + '.value'), '保留这个草稿');
    await js(select(forks[2].id) + '.click()');
    await until(editor + '.value === ' + JSON.stringify(messages[62].content));
    console.log(
      'PASS Branch once from a reply, edit first prompt, navigate a virtual row and preserve newer navigation and drafts'
    );
  } finally {
    release();
    ipcMain.removeHandler('pilot:fork-session');
  }
};
