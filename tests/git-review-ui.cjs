// Reuse the real workbench page built by chat-find and the isolated Electron
// profile from spotlight-dispatch. Drive the production Git IPC against a local repo.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { ipcMain } = require('electron');
const { buildSync } = require('esbuild');

function isolateGit(scratch) {
  const previous = Object.entries(process.env).filter(([key]) => /^(?:GIT_|XDG_CONFIG_HOME$)/i.test(key));
  for (const [key] of previous) delete process.env[key];
  const config = path.join(scratch, 'empty.gitconfig');
  fs.writeFileSync(config, '', { flag: 'wx' });
  const overrides = {
    XDG_CONFIG_HOME: scratch,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: config,
    GIT_ATTR_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: fs.realpathSync(scratch)
  };
  Object.assign(process.env, overrides);
  return () => {
    for (const key of Object.keys(overrides)) delete process.env[key];
    Object.assign(process.env, Object.fromEntries(previous));
  };
}

module.exports = async function checkGitReview(win, root, scratch) {
  const wc = win.webContents;
  const workspaceDir = fs.mkdtempSync(path.join(scratch, 'review-'));
  const session = {
    id: 'review',
    title: '审阅本次改动',
    workspaceDir,
    messages: [],
    fileDiffs: [],
    screenActions: []
  };
  // Deliberately use a non-repository fallback to detect a dropped sessionId.
  const settings = {
    ai: { modelMode: 'auto' },
    pet: {},
    automations: [],
    eventRules: [],
    customSkills: [],
    workspaceDir: scratch,
    workbenchTheme: 'light'
  };
  const handlers = {
    'pilot:license-status': () => ({ activated: true }),
    'pilot:get-init-state': () => ({
      sessions: [session],
      settings,
      permissions: { platform: process.platform, accessibility: true, screenRecording: true }
    }),
    'pilot:background-tasks': () => [],
    'pilot:claude-commands-list': () => [],
    'pilot:mention-files': () => [],
    'pilot:skills-discover': () => [],
    'pilot:get-queued-turns': () => ({ ok: true, turns: [] }),
    'pilot:get-live-command': () => null
  };
  const bundle = path.join(scratch, 'git-review-ipc.cjs');
  buildSync({
    entryPoints: [path.join(root, 'src/main/ipc/gitReviewIpc.ts')],
    outfile: bundle,
    platform: 'node',
    bundle: true,
    external: ['electron']
  });
  const { registerGitReviewIpc } = require(bundle);
  registerGitReviewIpc({
    store: { getSession: (id) => (id === session.id ? session : undefined), getSettings: () => settings },
    canManageSessions: (event) => event.sender === wc && event.senderFrame === wc.mainFrame
  });
  for (const [channel, handler] of Object.entries(handlers)) ipcMain.handle(channel, handler);
  const restoreEnv = isolateGit(scratch);
  try {
    const git = (...args) =>
      execFileSync('git', args, { cwd: workspaceDir, encoding: 'utf8', windowsHide: true });
    const name = '项目 说明.txt';
    const file = path.join(workspaceDir, name);
    const write = (text) => fs.writeFileSync(file, text);
    const base = '初版\n';
    const index = '已审阅版本\n';
    const pending = '本地草稿\n';
    const changed = '确认期间用户修改的内容\n';
    const checkContents = (working, staged) => {
      assert.equal(fs.readFileSync(file, 'utf8'), working);
      assert.equal(git('show', ':' + name), staged);
      assert.equal(git('show', 'HEAD:' + name), base);
    };
    git('init', '-q', '--template=');
    git('config', 'core.autocrlf', 'false');
    write(base);
    git('add', '--', name);
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base');
    write(index);
    git('add', '--', name);
    write(pending);

    const js = (expression) => wc.executeJavaScript(expression);
    const wait = async (expression) => {
      for (let i = 0; i < 160; i++) {
        if (await js(expression)) return;
        await delay(20);
      }
      assert.fail(
        'Missing Git review state: ' + expression + '\n' + (await js('document.body.innerText.slice(-650)'))
      );
    };
    const button = (label) => `[...document.querySelectorAll('button')].find(b =>
       b.checkVisibility() && (b.getAttribute('aria-label') || b.textContent.trim()) === ${JSON.stringify(label)})`;
    const click = async (label) => {
      const target = button(label);
      await wait(`Boolean(${target} && !${target}.disabled)`);
      await js(`${target}.click()`);
    };
    const panel = `document.querySelector('section[aria-label="Git 变更审查"]')`;
    const scope = async (value) => {
      await js(`(() => {
        const select = ${panel}.querySelector('select[aria-label="变更范围"]');
        select.value = '${value}';
        select.dispatchEvent(new Event('change', {bubbles: true}));
      })()`);
    };
    const status = (text) =>
      wait(`${panel}.querySelector('[role=status]')?.textContent.includes(${JSON.stringify(text)})`);
    const preview = '查看变更 ' + name;
    const restore = '还原未暂存改动';
    const confirmation = `${panel}.querySelector('[role=group][aria-label="确认还原"]')`;
    const readOnly = async () => {
      for (const label of [restore, '暂存文件', '取消暂存']) {
        assert.ok(await js(`!${button(label)} || ${button(label)}.disabled`), label);
      }
    };
    win.setContentSize(1070, 790);
    await win.loadFile(path.join(scratch, 'find.html'));
    await click('展开检视器');
    await click('Git 审查');
    await wait(`!!${button(preview)}`);
    await readOnly();
    const input = { sessionId: session.id, scope: 'unstaged', file: name };
    const call = (method, payload) => js(`window.pilotAPI.${method}(${JSON.stringify(payload)})`);
    console.log(
      'Checking three expected Git IPC rejections for missing preview, custom cwd and unknown session'
    );
    await assert.rejects(call('revertWorkspaceFile', input), /请先查看/);
    await assert.rejects(call('listWorkspaceGitChanges', { ...input, cwd: workspaceDir }), /请从工作台/);
    await assert.rejects(call('listWorkspaceGitChanges', { ...input, sessionId: 'missing' }), /会话已变化/);
    assert.equal(
      (await call('stageWorkspaceFile', { ...input, revision: 'unreviewed', unstage: false })).ok,
      false
    );
    checkContents(pending, index);

    wc.debugger.attach();
    try {
      await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      await js(`${button(preview)}.focus()`);
      assert.ok(await js(`document.activeElement === ${button(preview)}`));
      for (const type of ['keyDown', 'keyUp']) {
        await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
          type,
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          text: type === 'keyDown' ? '\r' : ''
        });
      }
    } finally {
      wc.debugger.detach();
    }
    await wait(`${panel}.innerText.includes('同时有暂存和未暂存')`);
    await readOnly();
    await scope('unstaged');
    await click(preview);
    await wait(`${panel}.innerText.includes('本地草稿') && ${panel}.innerText.includes('已审阅版本')`);
    await click(restore);
    await wait(`${confirmation}?.textContent.includes(${JSON.stringify(name)})`);
    checkContents(pending, index);
    await click('取消');
    await wait(`!${confirmation}`);
    checkContents(pending, index);

    // An edit after preview and before confirmation must invalidate the operation.
    await click(restore);
    await wait(`!!${confirmation}`);
    write(changed);
    await click('确认还原');
    await wait(`${panel}.querySelector('[role=alert]')?.textContent.includes('已变化')`);
    checkContents(changed, index);
    const backups = path.join(scratch, 'git-backups');
    assert.equal(fs.existsSync(backups), false);

    await click('刷新变更');
    await click(preview);
    await wait(`${panel}.innerText.includes('确认期间用户修改的内容')`);
    await click(restore);
    await click('确认还原');
    await status('备份');
    checkContents(index, index);
    const dirs = fs.readdirSync(backups);
    assert.equal(dirs.length, 1);
    const backup = path.join(backups, dirs[0], name);
    assert.equal(fs.readFileSync(backup, 'utf8'), changed);
    await status(fs.realpathSync.native(backup));

    await scope('staged');
    await click(preview);
    await wait(`${panel}.innerText.includes('初版') && ${panel}.innerText.includes('已审阅版本')`);
    await click('取消暂存');
    await status('已取消暂存');
    checkContents(index, base);
    await scope('unstaged');
    await click(preview);
    await click('暂存文件');
    await status('已暂存');
    checkContents(index, index);
    assert.equal(git('diff', '--name-only'), '');
    console.log(
      'PASS Git review rejects stale previews, preserves the index and backs up the exact worktree file'
    );
  } finally {
    restoreEnv();
    for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel);
    for (const action of ['list', 'file', 'stage', 'revert'])
      ipcMain.removeHandler('pilot:git-diff-' + action);
  }
};
