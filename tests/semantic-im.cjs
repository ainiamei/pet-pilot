const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-im-semantic-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const bundle = path.join(scratch, 'semantic.cjs');
buildSync({
  entryPoints: [path.join(root, 'src/main/agent/semanticIm.ts')],
  bundle: true,
  platform: 'node',
  outfile: bundle,
  logLevel: 'silent'
});
const { executeSemanticIm } = require(bundle);

const recipient = '虚拟联系人';
const text = '测试金额 -123.45 元';
const args = { app: 'wecom', action: 'send_text', recipient, text };
const attachment = path.join(scratch, '测试清单.txt');
fs.writeFileSync(attachment, 'fixture');
const file = { ...args, action: 'send_file', filePath: attachment };
function fixture() {
  const app = 'WXWork';
  const state = {
    trusted: true,
    isSelf: false,
    appName: app,
    windowId: '77',
    windowTitle: '企业微信',
    focusedId: 'editor'
  };
  const node = (id, role, label, x, y, w = 100, h = 24) => ({
    app,
    runtimeId: id,
    role,
    label,
    value: '',
    x,
    y,
    w,
    h
  });
  const heading = node('title', 'Header', recipient, 480, 35);
  const history = node('history', 'List', '消息列表', 590, 250, 700, 380);
  const editor = { ...node('editor', 'Edit', '消息输入框', 590, 540, 700, 120), valueReadable: true };
  const button = node('send', 'Button', '发送', 850, 620);
  const sidebar = node('preview', 'ListItem', '其他会话预览', 130, 200);
  const messages = [
    node('msg1', 'ListItem', '本会话文字', 350, 110),
    node('msg2', 'ListItem', text, 810, 165)
  ];
  const attachments = [];
  const actions = [];
  const dispatches = [];
  const result = { state, heading, editor, button, messages, actions, dispatches, attachments, sidebar };
  let sendCount = 0;
  const osDriver = {
    observeDesktopContext: async () => ({ ...state }),
    listRunningApps: async () => [],
    inspectAppSemanticTree: async () => {
      if (sendCount && result.delayedFailure && result.receiptSeen) {
        result.delayedFailure = false;
        messages.push(node('fail', 'Button', '重发', 780, 320));
      }
      if (sendCount) result.receiptSeen = true;
      return {
        trusted: true,
        elements: [heading, history, sidebar, ...messages, editor, button, ...attachments].map((n, i) => ({
          ...n,
          ref: 'u' + (i + 1)
        }))
      };
    },
    pasteFilesNonDestructive: async (_paths, _signal, paste) => paste(),
    performVerifiedImAction: async (target, action, value) => {
      actions.push(action);
      if (
        state.windowId !== target.windowId ||
        heading.runtimeId !== target.heading?.runtimeId ||
        button.runtimeId !== target.button?.runtimeId ||
        editor.runtimeId !== target.editor.runtimeId ||
        editor.value !== target.editor.value
      )
        return false;
      if (action === 'fill') {
        editor.value = result.draftOverride ?? value;
      }
      if (action === 'paste_file') {
        attachments.push(
          node('attachment', 'ListItem', result.fileOverride || path.basename(value), 600, 510)
        );
        if (!result.autoSend) return true;
      }
      if (action === 'send' || (action === 'paste_file' && result.autoSend)) {
        sendCount++;
        if (attachments.length > 0) messages.push(node('file', 'ListItem', attachments[0].label, 840, 260));
        if (editor.value && !result.noText)
          messages.push(node('reply', 'ListItem', editor.value, result.incoming ? 350 : 840, 320));
        if (result.failed) messages.push(node('fail', 'Text', '发送失败', 780, 320));
        editor.value = '';
        attachments.length = 0;
        if (result.disconnect) throw new Error('fixture interruption after send');
      }
      return true;
    }
  };
  const deps = {
    osDriver,
    signal: new AbortController().signal,
    beforeDispatch: (proof) => {
      actions.push('checkpoint');
      dispatches.push(JSON.parse(JSON.stringify(proof)));
    }
  };
  return {
    ...result,
    run: (input = args, options = {}) => executeSemanticIm(input, { ...deps, ...options }),
    count: () => sendCount,
    options: result
  };
}

test('Windows native source and packaged driver match and parse on Windows', () => {
  const source = path.join(root, 'drivers-native/win/win-driver.ps1');
  assert.deepEqual(fs.readFileSync(source), fs.readFileSync(path.join(root, 'resources/bin/win-driver.ps1')));
  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$errors=$null; [void][System.Management.Automation.Language.Parser]::ParseFile($env:PILOT_SCRIPT,[ref]$null,[ref]$errors); if ($errors) { $errors; exit 1 }'
      ],
      { env: { ...process.env, PILOT_SCRIPT: source } }
    );
  }
});

test('conversation read excludes unrelated chats and avoids global screen capture', async () => {
  const f = fixture();
  const res = await f.run({ ...args, action: 'read_recent' });
  assert.equal(res.ok, true);
  assert.match(res.text, /本会话文字/);
  assert.doesNotMatch(res.text, /其他会话预览/);
  assert.equal((await f.run({ ...args, action: 'open_chat' })).ok, true);
  f.editor.valueReadable = false;
  assert.equal((await f.run({ ...args, action: 'read_recent' })).ok, true);
  assert.equal((await f.run()).ok, false);
  f.state.trusted = false;
  assert.equal((await f.run({ ...args, action: 'open_chat' })).ok, false);
  assert.equal((await f.run({ ...args, action: 'read_recent' })).ok, false);
  assert.deepEqual(f.actions, []);
});

test('record the actual dispatch once and check only the new receipt after reconnect', async () => {
  const f = fixture();
  f.options.disconnect = true;
  assert.equal((await f.run()).ok, false);
  const [prior] = f.dispatches;
  assert.deepEqual(prior.priorIds, ['text:msg2']);
  assert.equal((await f.run(args, { prior })).ok, true);
  assert.equal((await f.run({ ...args, recipient: '另一个联系人' }, { prior })).ok, false);
  f.state.windowId = '78';
  assert.equal((await f.run(args, { prior })).ok, false);
  assert.equal(f.count(), 1);
  assert.deepEqual(f.actions, ['fill', 'checkpoint', 'send']);
});

test('cancel, draft, account, window and same-name replacement all stop before writing', async () => {
  for (const change of [
    () => false,
    (f) => {
      f.editor.value = '私人草稿';
    },
    (f) => {
      f.attachments.push({ ...f.sidebar, role: 'Image', label: '截图', x: 500, y: 540 });
    },
    (f) => {
      f.state.windowTitle = '另一个账号';
    },
    (f) => {
      f.state.windowId = '78';
    },
    (f) => {
      f.heading.label = '其他联系人';
    },
    (f) => {
      f.heading.runtimeId = 'other-title';
    },
    (f) => {
      f.editor.runtimeId = 'other-editor';
    },
    (f) => {
      f.button.runtimeId = 'other-send';
    },
    (f) => {
      f.state.focusedSensitive = true;
    },
    (f) => {
      f.state.modalRole = 'Dialog';
    }
  ]) {
    const f = fixture();
    const res = await f.run(args, { approveSend: async () => change(f) !== false });
    assert.equal(res.ok, false);
    assert.deepEqual(f.actions, []);
    assert.equal(f.count(), 0);
  }
});

test('the whole draft must match including signs, and a failed journal blocks send', async () => {
  const f = fixture();
  f.options.draftOverride = text.replace('-', '');
  assert.equal((await f.run()).ok, false);
  assert.deepEqual(f.actions, ['fill']);
  const g = fixture();
  assert.equal(
    (
      await g.run(args, {
        beforeDispatch: () => {
          throw new Error('disk full');
        }
      })
    ).ok,
    false
  );
  assert.deepEqual(g.actions, ['fill']);
  assert.equal(g.count(), 0);
  const h = fixture();
  const stale = await h.run(args, {
    beforeDispatch: () => {
      h.button.runtimeId = 'swapped-after-checkpoint';
    }
  });
  assert.equal(stale.ok, false);
  assert.equal(h.count(), 0);
});

test('a stale, incoming or failed message is not an outgoing receipt, file alone does not satisfy caption', async () => {
  await Promise.all(
    ['noText', 'incoming', 'failed', 'delayedFailure', 'missingCaption'].map(async (mode) => {
      const f = fixture();
      f.options[mode === 'missingCaption' ? 'noText' : mode] = true;
      const res = await f.run(mode === 'missingCaption' ? file : args);
      assert.equal(res.ok, false, mode);
      assert.equal(f.count(), 1);
      if (mode === 'missingCaption') assert.equal(res.fileVerified, true);
    })
  );
});

test('verify both file and caption and never dispatch twice on automatic file send', async () => {
  for (const autoSend of [false, true]) {
    const f = fixture();
    f.options.autoSend = autoSend;
    const res = await f.run(file);
    assert.equal(res.ok, true, res.text);
    const [prior] = f.dispatches;
    assert.equal((await f.run(file, { prior })).ok, true);
    assert.equal(f.count(), 1);
    assert.deepEqual(f.actions, ['fill', 'focus', 'checkpoint', 'paste_file', ...(autoSend ? [] : ['send'])]);
  }
});

test('file mismatch, changed file and clipboard focus loss all block dispatch', async () => {
  const f = fixture();
  f.options.fileOverride = '另一个文件.txt';
  assert.equal((await f.run(file)).ok, false);
  assert.equal(f.count(), 0);
  const g = fixture();
  g.state.focusedId = 'search';
  assert.equal((await g.run(file)).ok, false);
  assert.deepEqual(g.actions, ['fill', 'focus']);
  const h = fixture();
  assert.equal(
    (
      await h.run(file, {
        approveSend: async () => {
          fs.appendFileSync(attachment, 'changed');
          return true;
        }
      })
    ).ok,
    false
  );
  assert.deepEqual(h.actions, []);
});
