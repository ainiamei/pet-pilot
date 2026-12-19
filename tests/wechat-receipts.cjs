const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, describe, it } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-wechat-receipts-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

// Only load the dispatch logic. No Electron instance, real clipboard or messaging client.
const outfile = path.join(scratch, 'wechat.cjs');
buildSync({
  stdin: {
    contents: [
      "export { sendWeChatMessage, sendWeChatFileMac } from './src/main/agent/weChatMessage';",
      "export { countOutgoing, exactDraft, exactFileDraft } from './src/main/agent/imEvidence';"
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '..')
  },
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs'
});
const { countOutgoing, exactDraft, exactFileDraft, sendWeChatMessage, sendWeChatFileMac } = require(outfile);

// Exercise the real driver orchestration with an isolated pasteboard on any host.
const fakeElectron = path.join(scratch, 'electron.cjs');
fs.writeFileSync(fakeElectron, 'module.exports = {};');
const driverFile = path.join(scratch, 'driver.cjs');
buildSync({
  entryPoints: [path.resolve(__dirname, '../src/main/drivers/osDriver.ts')],
  outfile: driverFile,
  bundle: true,
  platform: 'node',
  define: { 'process.platform': '"darwin"' },
  alias: { electron: fakeElectron },
  external: ['tesseract.js'],
  logLevel: 'silent'
});
const { OSDriver } = require(driverFile);

const recipient = '测试会话';
const text = '请核对今晚八点的发布清单和最终报价，合同金额为 123.45 元。';
const name = '最终清单.pdf';
const block = (label, x, y) => ({ text: label, x, y, w: 82, h: 14, confidence: 0.98 });

function fixture({ button = false, immediate = false } = {}) {
  const filePath = path.join(fs.mkdtempSync(path.join(scratch, 'file-')), name);
  fs.writeFileSync(filePath, 'original');
  const signal = new AbortController().signal;
  const state = {
    heading: recipient,
    windowId: 42,
    draft: [],
    history: [],
    events: [],
    checkpoints: [],
    inputs: [],
    committed: [],
    afterClick: undefined,
    afterPaste: undefined,
    refusePaste: false,
    pasteChecks: [],
    onAction: undefined
  };
  function commit(value) {
    state.committed.push(value);
    if (state.onAction) return state.onAction(value);
    state.history.push(block(value, 790, 322 + state.history.length * 42));
    state.draft = [];
    return true;
  }
  const verified = async (_bundle, windowId, anchors, evidence) => {
    state.events.push('verified');
    state.inputs.push({ windowId, anchors: anchors.map((item) => item.text), evidence });
    return commit(state.draft.map((item) => item.text).join(''));
  };
  const driver = {
    focusMacBundle: async () => {},
    readWindowText: async () => ({
      windowId: state.windowId,
      primaryWindowId: state.windowId,
      x: 0,
      y: 0,
      width: 900,
      height: 700,
      searchFocused: false,
      blocks: [
        block(state.heading, 345, 38),
        ...state.history,
        ...state.draft,
        ...(button ? [block('发送', 820, 675)] : [])
      ]
    }),
    keyInWindow: async (_bundle, _windowId, key) => {
      state.events.push(key);
      return key === 'cmd+v';
    },
    pasteVerifiedWindow: async (_bundle, windowId, heading, evidence, payload) => {
      state.pasteChecks.push({ windowId, heading: heading.text, evidence, payload });
      if (state.refusePaste) return false;
      state.events.push('cmd+v');
      return true;
    },
    clickWindowText: async () => {
      state.events.push('focus');
      state.afterClick?.();
      return true;
    },
    pasteTextNonDestructive: async (value, _signal, _check, paste) => {
      await paste();
      state.draft = [block(value, 460, 615)];
      state.afterPaste?.(value);
    },
    pasteFilesNonDestructive: async (files, _signal, paste) => {
      await paste();
      const basename = path.basename(files[0]);
      if (immediate) commit(basename);
      else state.draft = [block(basename, 430, 610)];
      state.afterPaste?.(basename);
    },
    pressVerifiedWindowEnter: button ? undefined : verified,
    clickVerifiedWindowText: button ? verified : undefined
  };
  const save = (proof) => {
    state.events.push('checkpoint');
    state.checkpoints.push(proof);
  };
  const send = (approve, prior) =>
    sendWeChatMessage({ recipient, text }, driver, signal, {
      approve,
      prior,
      beforeDispatch: save
    });
  const file = (caption, approve, prior) =>
    sendWeChatFileMac({ recipient, filePath, caption }, driver, signal, approve, save, prior);
  return { state, filePath, send, file };
}

describe('WeChat evidence and recovery', { concurrency: true }, () => {
  it('leaves a concurrent text copy alone, and aborts when it precedes the paste', async () => {
    const driver = new OSDriver();
    let clipboard = 'original';
    let pasted = 0;
    driver.captureClipboardSnapshot = () => clipboard;
    driver.restoreClipboardSnapshot = (snapshot) => {
      clipboard = snapshot;
    };
    driver.readClipboard = () => clipboard;
    driver.writeClipboard = (value) => {
      clipboard = value;
    };
    const paste = async () => {
      pasted++;
    };
    const changed = async () => {
      clipboard = 'concurrent';
      return true;
    };
    await assert.rejects(driver.pasteTextNonDestructive(text, undefined, changed, paste), /剪贴板已变化/);
    assert.equal(pasted, 0);
    assert.equal(clipboard, 'concurrent');
    await driver.pasteTextNonDestructive(text, undefined, undefined, async () => {
      clipboard = 'new copy';
    });
    assert.equal(clipboard, 'new copy');
    await driver.pasteTextNonDestructive(text, undefined, undefined, paste);
    assert.equal(pasted, 1);
    assert.equal(clipboard, 'new copy');
  });

  it('restores the original file clipboard only while its version still matches', async () => {
    const driver = new OSDriver();
    let version = 100;
    let clipboard = 'original';
    driver.captureClipboardSnapshot = () => clipboard;
    driver.restoreClipboardSnapshot = (snapshot) => {
      clipboard = snapshot;
    };
    driver.runNative = async ([command, _files, expected]) => {
      if (command === 'clipboard-version') return JSON.stringify({ version });
      assert.equal(command, 'clipboard-write-files');
      assert.equal(expected, String(version));
      clipboard = 'temporary';
      return JSON.stringify({ ok: true, version: ++version });
    };
    await driver.pasteFilesNonDestructive([outfile], undefined, async () => {});
    assert.equal(clipboard, 'original');
    await driver.pasteFilesNonDestructive([outfile], undefined, async () => {
      clipboard = 'new copy';
      version++;
    });
    assert.equal(clipboard, 'new copy');
  });

  it('requires all lines and preserves punctuation, case, plus/minus signs and word boundaries', () => {
    const line = (value) => block(value, 421, 620);
    assert.equal(exactDraft([line('A -23.50')], 'A 23.50'), false);
    assert.equal(exactDraft([line('A -23.50')], 'A -2350'), false);
    assert.equal(exactDraft([line('a B')], 'A B'), false);
    assert.equal(exactDraft([line('ab')], 'a b'), false);
    assert.equal(exactDraft([{ ...line(text), confidence: 0.61 }], text), false);
    assert.equal(exactFileDraft([line(name), block('2.6 MB', 420, 645)], name), true);
    assert.equal(exactFileDraft([line(name), block('其他.pdf', 420, 645)], name), false);
    const frame = { x: 0, y: 0, width: 900, blocks: [block(name, 760, 365), block('2 KB', 760, 382)] };
    assert.equal(countOutgoing(frame, 590, name, true), 1);
    assert.equal(countOutgoing(frame, 590, name), 0);
  });

  it('uses the full wrapped draft and rechecks every line at the native dispatch boundary', async () => {
    const { state, send } = fixture({ button: true });
    const lines = [text.slice(0, 9), text.slice(9, 20), text.slice(20)];
    state.afterPaste = () => {
      state.draft = lines.map((line, i) => block(line, 430, 594 + i * 18));
    };
    state.onAction = (value) => {
      state.history = lines.map((line, i) => block(line, 770, 368 + i * 18));
      state.draft = [];
      return value === text;
    };
    const result = await send();
    assert.equal(result.status, 'sent', result.detail);
    assert.deepEqual(state.inputs[0].anchors, [recipient, ...lines, '发送']);
    assert.deepEqual(state.inputs[0].evidence.texts, lines);
    assert.deepEqual(state.committed, [text]);
  });

  it('blocks changed tails after approval even if the first 20 characters still match', async () => {
    const { state, send } = fixture();
    const result = await send(async () => {
      state.draft[0].text = text.replace('123.45', '12345');
      return true;
    });
    assert.equal(result.status, 'blocked');
    assert.deepEqual(state.checkpoints, []);
    assert.deepEqual(state.committed, []);
  });

  it('will not paste after the user changes conversations while the editor is focused', async () => {
    const { state, send } = fixture();
    state.afterClick = () => {
      state.heading = '另一个会话';
    };
    assert.equal((await send()).status, 'blocked');
    assert.deepEqual(state.events, ['focus']);
  });

  it('does not fall back to raw Cmd+V when native clipboard evidence is rejected', async () => {
    const { state, file, filePath } = fixture({ immediate: true });
    state.refusePaste = true;
    const result = await file();
    assert.equal(result.status, 'uncertain');
    assert.deepEqual(state.pasteChecks[0].payload, { filePath });
    assert.equal(state.pasteChecks[0].heading, recipient);
    assert.equal(state.pasteChecks[0].windowId, 42);
    assert.deepEqual(state.pasteChecks[0].evidence.texts, []);
    assert.deepEqual(state.events, ['focus', 'checkpoint']);
    assert.deepEqual(state.committed, []);
  });

  it('does not send a second copy when the user already sent during approval', async () => {
    const { state, send } = fixture();
    const result = await send(async () => {
      state.history.push(block(text, 780, 420));
      return true;
    });
    assert.equal(result.status, 'blocked');
    assert.deepEqual(state.committed, []);
  });

  it('ignores incoming, failed, changed-tail, editor and old bubbles', async () => {
    const frame = {
      x: 0,
      y: 0,
      width: 900,
      blocks: [
        block(text, 470, 240),
        block(text, 788, 385),
        block('发送失败', 690, 385),
        block(text.replace('123.45', '12345'), 740, 453),
        block(text, 750, 618)
      ]
    };
    assert.equal(countOutgoing(frame, 590, text), 0);
    const { state, send } = fixture();
    state.history = [block(text, 780, 451)];
    state.onAction = () => {
      state.draft = [];
      return true;
    };
    assert.equal((await send()).status, 'uncertain');
    assert.equal(state.checkpoints[0].previousCount, 1);
    assert.deepEqual(state.committed, [text]);
  });

  it('refuses file paste when cancelled, when a different contact is open or when the file changed', async () => {
    for (const change of ['cancel', 'recipient', 'window', 'file', 'draft']) {
      const { state, file, filePath } = fixture({ immediate: true });
      const result = await file(undefined, async () => {
        if (change === 'recipient') state.heading = '另一位联系人';
        if (change === 'window') state.windowId++;
        if (change === 'file') fs.writeFileSync(filePath, 'replacement');
        if (change === 'draft') state.draft.push(block('我的草稿', 430, 640));
        return change !== 'cancel';
      });
      assert.equal(result.status, 'blocked', change);
      assert.deepEqual(state.events, []);
      assert.deepEqual(state.committed, []);
    }
  });

  it('verifies the attachment name and a new outgoing bubble before writing the caption', async () => {
    const { state, file } = fixture();
    state.history.push(block(name, 772, 251));
    const result = await file(text);
    assert.equal(result.status, 'sent', result.detail);
    assert.equal(result.fileVerified, true);
    assert.deepEqual(state.committed, [name, text]);
    assert.equal(state.checkpoints[0].previousCount, 1);
    assert.equal(state.checkpoints[1].captionDispatch.text, text);
    assert.deepEqual(
      state.inputs.map((input) => input.anchors),
      [
        [recipient, name],
        [recipient, text]
      ]
    );
  });

  it('journals before paste and never triggers Enter when the client posts immediately', async () => {
    const { state, file } = fixture({ immediate: true });
    const result = await file(undefined, async () => {
      state.events.push('approve');
      return true;
    });
    assert.equal(result.status, 'sent', result.detail);
    assert.deepEqual(state.events, ['approve', 'focus', 'checkpoint', 'cmd+v']);
    assert.deepEqual(state.committed, [name]);
  });

  it('never confirms a stale attachment or sends its caption', async () => {
    const { state, file } = fixture({ immediate: true });
    state.history.push(block(name, 781, 400));
    state.onAction = () => true;
    assert.equal((await file(text)).status, 'uncertain');
    assert.deepEqual(state.inputs, []);
    assert.deepEqual(state.committed, [name]);
  });

  it('never presses Enter on the wrong attachment', async () => {
    const { state, file } = fixture();
    state.afterPaste = () => {
      state.draft[0].text = '另一份文件.pdf';
    };
    assert.equal((await file(text)).status, 'uncertain');
    assert.deepEqual(state.committed, []);
    assert.deepEqual(state.inputs, []);
  });

  it('returns partial delivery and rechecks both receipts read-only after a caption disconnect', async () => {
    const { state, file, filePath } = fixture({ immediate: true });
    state.onAction = (value) => {
      state.history.push(block(value, 778, 272 + state.history.length * 48));
      state.draft = [];
      if (value === text) throw new Error('disconnected');
      return true;
    };
    const result = await file(text);
    assert.equal(result.status, 'uncertain');
    assert.equal(result.fileVerified, true);
    assert.match(result.detail, /附言尚未核实/);
    assert.deepEqual(state.committed, [name, text]);
    fs.unlinkSync(filePath);
    const events = [...state.events];
    const resumed = await file(text, undefined, state.checkpoints.at(-1));
    assert.equal(resumed.status, 'sent', resumed.detail);
    assert.deepEqual(state.events, events);
    assert.deepEqual(state.committed, [name, text]);
  });

  it('does not send an unattempted caption when recovering after paste', async () => {
    const { state, file } = fixture({ immediate: true });
    state.afterPaste = () => {
      throw new Error('lost connection');
    };
    const first = await file(text);
    assert.equal(first.status, 'uncertain');
    assert.deepEqual(state.committed, [name]);
    const recovered = await file(text, undefined, state.checkpoints[0]);
    assert.equal(recovered.status, 'uncertain');
    assert.equal(recovered.fileVerified, true);
    assert.match(recovered.detail, /请勿重复发送文件/);
    assert.deepEqual(state.committed, [name]);
  });
});
