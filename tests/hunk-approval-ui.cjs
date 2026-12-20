// Isolated Electron window and actual preload from spotlight-dispatch.
// Delay replies deliberately while keeping the real patch parser and a private workspace.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { ipcMain } = require('electron');
const { buildSync } = require('esbuild');

module.exports = async function checkHunkApproval(win, root, scratch, copied) {
  const workspaceDir = fs.mkdtempSync(path.join(scratch, 'hunks-'));
  const engine = path.join(scratch, 'hunk-engine.cjs');
  buildSync({
    entryPoints: [path.join(root, 'src/main/agent/hunkApprovalEngine.ts')],
    platform: 'node',
    bundle: true,
    outfile: engine,
    external: ['electron']
  });
  const { preparePatchHunkReview, applySelectiveHunkDecisions } = require(engine);
  buildSync({
    stdin: {
      contents: `
        import { createRoot } from 'react-dom/client';
        import './src/renderer/workbench/workbench.css';
        import { HunkApprovalModal } from './src/renderer/workbench/components/HunkApprovalModal';
        const root = createRoot(document.querySelector('main'));
        window.applied = [];
        window.showReview = props => root.render(
          <HunkApprovalModal {...props} open={Boolean(props)}
            onClose={() => window.showReview(null)}
            onApplied={result => window.applied.push(result)}
            onResolveDecisions={props?.approvalId ? decisions =>
              window.pilotAPI.resolveApproval(props.approvalId, true, {hunkDecisions:decisions}) : undefined}
          />
        );
        window.findButton = text => Array.from(document.querySelectorAll('dialog button')).find(
          item => item.textContent === text || item.getAttribute('aria-label') === text
        );
        document.querySelector('#trigger').focus();
      `,
      loader: 'tsx',
      resolveDir: root
    },
    bundle: true,
    platform: 'browser',
    jsx: 'automatic',
    outfile: path.join(scratch, 'hunk.js')
  });
  const page = path.join(scratch, 'hunk.html');
  fs.writeFileSync(
    page,
    '<!doctype html><html lang="zh-CN" data-theme="light"><meta charset="utf-8"><link rel="stylesheet" href="hunk.css"><body><button id="trigger">审阅</button><main class="wb-shell"></main><script src="hunk.js"></script></body></html>'
  );
  const wc = win.webContents;
  const js = (code) => wc.executeJavaScript(code);
  const until = async (check) => {
    for (let i = 0; i < 100; i++) {
      if (await (typeof check === 'string' ? js(check) : check())) return;
      await delay(15);
    }
    assert.fail('Missing hunk review state: ' + check + '\n' + (await js('document.body.innerText')));
  };
  const key = async (name, code) => {
    for (const type of ['keyDown', 'keyUp']) {
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type,
        key: name,
        code: name,
        windowsVirtualKeyCode: code,
        text: type === 'keyDown' && name === 'Enter' ? '\r' : ''
      });
    }
  };
  const enter = async (button) => {
    await js(button + '.focus()');
    await key('Enter', 13);
  };
  const confirm = "document.querySelector('footer .btn-primary')";
  const raw = '+原文  & <保留>\n+\n+下一行';
  const patchText = [
    '*** Begin Patch',
    '*** Add File: A.txt',
    raw,
    '*** Add File: B.txt',
    '+B',
    '*** End Patch'
  ].join('\n');
  const loads = [];
  const approvals = [];
  const writes = [];
  ipcMain.handle(
    'pilot:hunk-review-prepare',
    (_event, data) =>
      new Promise((resolve, reject) => {
        loads.push({ resolve, reject, plan: preparePatchHunkReview(data.patchText, data.permissionMode) });
      })
  );
  ipcMain.handle(
    'pilot:resolve-approval',
    (_event, data) =>
      new Promise((resolve) => {
        approvals.push({ resolve, data });
      })
  );
  ipcMain.handle('pilot:hunk-review-apply', (_event, data) => {
    writes.push(data);
    assert.equal(data.cwd, workspaceDir);
    return applySelectiveHunkDecisions(data.patchText, workspaceDir, data.decisions, { dryRun: data.dryRun });
  });
  const open = async (props) => {
    await js(`showReview(${JSON.stringify({ patchText, workspaceDir, ...props })})`);
    await until(() => loads.length);
    assert.ok(
      await js(
        `${confirm}.disabled && findButton('预演校验').disabled && !document.querySelector('section, input')`
      )
    );
    return loads.shift();
  };
  const ready = async (props) => {
    const load = await open(props);
    load.resolve(load.plan);
    await until(`!${confirm}.disabled`);
    assert.equal(await js("document.querySelectorAll('[aria-pressed=true]').length"), 2);
    assert.ok(await js("!document.querySelector('input') && !document.body.innerText.includes('预演通过')"));
  };
  wc.debugger.attach();
  try {
    win.setContentSize(1024, 768);
    await win.loadFile(page);
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await ready({ approvalId: 'first' });
    await key('Tab', 9);
    assert.ok(
      await js(
        "document.activeElement.closest('dialog')?.open && getComputedStyle(document.activeElement).outlineStyle!=='none'"
      )
    );
    // Selection must preserve blank lines, indentation and punctuation.
    const drag = await js(`(() => {
      const pre = document.querySelector('pre');
      const first = pre.firstElementChild.getBoundingClientRect();
      const last = Array.from(pre.lastElementChild.getClientRects()).at(-1);
      return { start: {x:first.left + 1, y:first.top + first.height/2}, end:{x:last.right - 1, y:last.top + last.height/2} };
    })()`);
    for (const type of ['mousePressed', 'mouseMoved', 'mouseReleased']) {
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
        type,
        button: 'left',
        buttons: type === 'mouseReleased' ? 0 : 1,
        clickCount: 1,
        ...(type === 'mousePressed' ? drag.start : drag.end)
      });
    }
    assert.equal(await js('String(getSelection())'), raw);
    const start = copied.length;
    await enter("findButton('复制第 1 处差异')");
    await enter("findButton('复制完整补丁')");
    await until(() => copied.length === start + 2);
    assert.deepEqual(copied.slice(start), [raw, patchText]);
    await enter("findButton('批注打回')");
    await js('document.querySelector("input").focus()');
    await wc.debugger.sendCommand('Input.insertText', { text: '保留原文' });
    await enter("findButton('预演校验')");
    await until("document.body.innerText.includes('预演通过')");
    assert.equal(writes.length, 1);
    assert.equal(writes[0].approvalId, 'first');
    assert.equal(writes[0].dryRun, true);
    assert.deepEqual(writes[0].decisions, {
      'hunk-1': { action: 'comment', comment: '保留原文' },
      'hunk-2': { action: 'accept' }
    });
    assert.deepEqual(fs.readdirSync(workspaceDir), []);

    // Same patch, different approval. A failed load must not expose the preceding choices.
    const failed = await open({ approvalId: 'second' });
    console.log('Checking expected hunk preparation failure');
    failed.reject(new Error('fixture unavailable'));
    await until("!!document.querySelector('dialog [role=alert]')");
    await js(`${confirm}.click(); findButton('预演校验').click()`);
    assert.ok(await js(`${confirm}.disabled && findButton('预演校验').disabled`));
    for (const action of ['blocked', 'duplicate']) {
      const invalid = await open({ approvalId: action });
      if (action === 'blocked') invalid.plan.action = 'blocked';
      else invalid.plan.hunks[1].id = 'hunk-1';
      invalid.resolve(invalid.plan);
      await until("!!document.querySelector('dialog [role=alert]')");
      assert.ok(await js(`${confirm}.disabled && !document.querySelector('pre')`));
    }
    assert.equal(writes.length, 1);
    assert.equal(approvals.length, 0);

    const stale = await open({ approvalId: 'old', patchText: patchText.replace('A.txt', 'old.txt') });
    await ready({ approvalId: 'current' });
    stale.resolve(stale.plan);
    await enter("findButton('拒绝')");
    await enter(confirm);
    await until(() => approvals.length === 1);
    assert.ok(await js("!document.body.innerText.includes('old.txt')"));
    assert.equal(approvals[0].data.id, 'current');
    assert.deepEqual(approvals[0].data.hunkDecisions, {
      'hunk-1': { action: 'reject' },
      'hunk-2': { action: 'accept' }
    });
    await key('Escape', 27);
    assert.ok(await js(`document.querySelector('dialog')?.open && ${confirm}.disabled`));
    approvals[0].resolve(false);
    await until(`!${confirm}.disabled`);
    assert.ok(await js("document.querySelector('dialog [role=alert]')?.textContent.includes('未确认提交')"));
    assert.equal(await js("document.querySelector('[aria-pressed=true]').textContent"), '拒绝');
    await key('Escape', 27);
    await until("!document.querySelector('dialog') && document.activeElement.id==='trigger'");
    await ready({ approvalId: 'current' });
    await enter(confirm);
    await until(() => approvals.length === 2);
    await ready({ approvalId: 'next' });
    approvals[1].resolve(true);
    await enter("findButton('全部拒绝')");
    await enter(confirm);
    await until(() => approvals.length === 3);
    assert.equal(approvals[2].data.id, 'next');
    assert.deepEqual(approvals[2].data.hunkDecisions, {
      'hunk-1': { action: 'reject' },
      'hunk-2': { action: 'reject' }
    });
    approvals[2].resolve(true);
    await until("!document.querySelector('dialog')");

    // Historical patches with identical text are still scoped to an individual message.
    win.setContentSize(390, 710);
    await js("document.documentElement.dataset.theme='dark'");
    await ready({ origin: { sessionId: 'chat', messageId: 'one' } });
    await enter("findButton('全部拒绝')");
    await ready({ origin: { sessionId: 'chat', messageId: 'two' } });
    assert.ok(
      await js(`Array.from(document.querySelectorAll('dialog, dialog button')).every(node=>{
      const rect=node.getBoundingClientRect();return rect.left>=0 && rect.right<=innerWidth;
    })`)
    );
    await enter("findButton('拒绝')");
    await enter(confirm);
    await until("applied.length===1 && !document.querySelector('dialog')");
    assert.equal(writes.length, 2);
    assert.equal(writes[1].messageId, 'two');
    assert.equal(writes[1].dryRun, false);
    assert.deepEqual(fs.readdirSync(workspaceDir), ['B.txt']);
    assert.equal(fs.readFileSync(path.join(workspaceDir, 'B.txt'), 'utf8').trim(), 'B');
    console.log(
      'PASS Hunk approvals isolate targets, drop stale loads and replies, block invalid plans, preserve keyboard and copy, and apply only accepted files'
    );
  } finally {
    wc.debugger.detach();
    for (const channel of ['pilot:hunk-review-prepare', 'pilot:hunk-review-apply', 'pilot:resolve-approval'])
      ipcMain.removeHandler(channel);
  }
};
