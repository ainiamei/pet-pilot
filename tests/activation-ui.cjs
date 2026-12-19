const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { buildSync } = require('esbuild');
const { ipcMain } = require('electron');

module.exports = async function checkActivation(win, root, scratch, copied) {
  const wc = win.webContents;
  const js = (source) => wc.executeJavaScript(source);
  const until = async (source) => {
    for (let count = 0; count < 100; count++) {
      if (await js(source)) return;
      await delay(12);
    }
    assert.fail('Activation window did not reach ' + source);
  };
  buildSync({
    stdin: {
      contents: `
        import { createRoot } from 'react-dom/client';
        import { ActivationGateModal } from './src/renderer/workbench/components/ActivationGateModal';
        import './src/renderer/workbench/workbench.css';
        window.opened=0;
        window.newChat=false;
        window.addEventListener('keydown',e=>{if (e.ctrlKey && e.key==='n') window.newChat=true;});
        const root = createRoot(document.querySelector('main'));
        const ready = () => { window.opened++; document.querySelector('#draft').focus(); };
        window.mount = (key)=>root.render(<ActivationGateModal key={key} onActivated={ready}/>);
        window.mount(1);
      `,
      resolveDir: root,
      loader: 'tsx'
    },
    bundle: true,
    jsx: 'automatic',
    platform: 'browser',
    outfile: path.join(scratch, 'activation.js')
  });
  fs.writeFileSync(
    path.join(scratch, 'activation.html'),
    '<!doctype html><html lang="zh-CN" data-theme="light"><meta charset="utf-8"><link rel="stylesheet" href="./activation.css"><body><div class="wb-shell"><textarea id="draft" aria-label="任务输入">请保留这条消息</textarea><main></main></div><script src="./activation.js"></script></body></html>'
  );
  const inactive = { activated: false, machineId: 'TEST-ONLY-0000-0000' };
  const stale = Promise.withResolvers();
  const reply = Promise.withResolvers();
  let reads = 0;
  const submits = [];
  ipcMain.handle('pilot:license-status', () => {
    reads++;
    if (reads === 1) return null;
    if (reads === 2) return { activated: 'true' };
    if (reads === 3) return inactive;
    return stale.promise;
  });
  ipcMain.handle('pilot:license-activate', (_event, code) => {
    submits.push(code);
    if (code === 'invalid') return { ok: false, error: '请检查激活码' };
    return reply.promise;
  });
  wc.debugger.attach();
  try {
    win.setSize(390, 510);
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await win.loadFile(path.join(scratch, 'activation.html'));
    const field = "document.querySelector('#offline-activation-code')";
    await until("!!document.querySelector('dialog:modal [role=alert]')");
    const retry = "document.querySelector('dialog:modal .btn-primary')";
    await js(retry + '.click()');
    await until(retry + '.disabled===false');
    assert.equal(reads, 2);
    await js(retry + '.click()');
    await until(field + ' && document.activeElement === ' + field);
    await js("document.querySelector('#draft').focus()");
    assert.ok(await js("document.activeElement.closest('dialog') !== null"));
    assert.equal(
      await js("document.querySelector('dialog').scrollWidth<=document.querySelector('dialog').clientWidth"),
      true
    );
    const size = copied.length;
    await js("document.querySelector('.activation-machine button').click()");
    await until("document.querySelector('.activation-help').textContent.includes('已复制')");
    assert.deepEqual(copied.slice(size), [inactive.machineId]);
    await js("document.documentElement.dataset.theme='dark'");
    await js(field + '.focus()');
    const key = (key, code, number) =>
      wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key,
        code,
        modifiers: 2,
        windowsVirtualKeyCode: number
      });
    await key('n', 'KeyN', 78);
    assert.equal(await js('window.newChat'), false);
    await wc.debugger.sendCommand('Input.insertText', { text: 'invalid' });
    await key('Enter', 'Enter', 13);
    await until("document.querySelector('form [role=alert]')?.textContent==='请检查激活码'");
    assert.equal(await js(field + '.value'), 'invalid');
    await js(field + '.select()');
    await wc.debugger.sendCommand('Input.insertText', { text: 'fixture-only' });
    await key('Enter', 'Enter', 13);
    await key('Enter', 'Enter', 13);
    await until("document.querySelector('form').getAttribute('aria-busy')==='true'");
    reply.resolve({ ok: true, status: { activated: true } });
    await until("window.opened===1 && document.activeElement.id==='draft'");
    assert.deepEqual(submits, ['invalid', 'fixture-only']);
    assert.equal(await js("document.querySelector('#draft').value"), '请保留这条消息');
    await js('window.mount(2)');
    for (let count = 0; count < 80 && reads < 4; count++) await delay(12);
    assert.equal(reads, 4);
    wc.send('pilot:license-updated', inactive);
    await until('!!' + field);
    stale.resolve({ activated: true });
    await delay(60);
    assert.ok(await js('!!' + field));
    wc.send('pilot:license-updated', { activated: true });
    await until('window.opened===2 && !document.querySelector("dialog")');
    console.log(
      'PASS Activation startup, focus, retries, stale reads and single submission preserve the composer draft'
    );
  } finally {
    stale.resolve(inactive);
    wc.debugger.detach();
    ipcMain.removeHandler('pilot:license-status');
    ipcMain.removeHandler('pilot:license-activate');
  }
};
