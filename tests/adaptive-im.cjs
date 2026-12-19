// All windows, paste operations and keystrokes are in-memory fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-adaptive-im-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const bundle = path.join(scratch, 'im.cjs');
buildSync({
  entryPoints: [path.resolve(__dirname, '../src/main/agent/nativeDesktopSkills.ts')],
  outfile: bundle,
  bundle: true,
  platform: 'node'
});
const { executeAdaptiveMacImAction } = require(bundle);
const recipient = '测试联系人A';
const text = '明天 9:30 见。';
const block = (content, x, y) => ({ text: content, x, y, w: 100, h: 16, confidence: 0.99 });
const outgoing = (content, y) => block(content, 850, y);

function simulate(app = 'wecom') {
  const state = {
    recipient,
    windowId: 25,
    draft: '',
    history: [],
    input: [],
    dispatches: [],
    anchors: [],
    search: false
  };
  const paste = async (value, dispatch) => {
    await dispatch();
    state.input.push(value);
    state.draft = value;
    state.afterPaste?.();
  };
  const driver = {
    focusMacBundle: async () => {},
    readWindowText: async () => ({
      windowId: state.windowId,
      primaryWindowId: state.windowId,
      x: 0,
      y: 0,
      width: 1000,
      height: 700,
      searchFocused: state.search,
      blocks: [
        block(state.recipient, 420, 40),
        ...state.history,
        ...(state.draft ? [block(state.draft, 500, 640)] : []),
        block('发送', 940, 670)
      ]
    }),
    clickWindowText: async () => {
      state.input.push('click');
      state.afterClick?.();
      return true;
    },
    keyInWindow: async (_bundle, _id, key) => {
      state.input.push(key);
      return false;
    },
    pasteVerifiedWindow: async (_bundle, id, heading, editor, payload) => {
      state.input.push('verified-paste');
      state.pasteEvidence = { id, heading, editor, payload };
      return true;
    },
    pasteTextNonDestructive: (value, _signal, _verify, dispatch) => paste(value, dispatch),
    pasteFilesNonDestructive: ([file], _signal, dispatch) => paste(path.basename(file), dispatch),
    pressVerifiedWindowEnter: async (bundleId, windowId, anchors, editor) => {
      state.input.push('verified-enter');
      state.anchors.push({ bundleId, windowId, texts: anchors.map((a) => a.text), editor });
      if (state.dispatches.length !== state.anchors.length) throw new Error('Missing checkpoint');
      if (state.onEnter) return state.onEnter();
      state.history.push(outgoing(state.draft, 280 + 70 * state.history.length));
      state.draft = '';
      return true;
    }
  };
  const run = (extra = {}) =>
    executeAdaptiveMacImAction(
      {
        app,
        action: 'send_text',
        recipient,
        text,
        beforeDispatch: (proof) => state.dispatches.push(proof),
        ...extra
      },
      driver,
      new AbortController().signal
    );
  return { state, driver, run };
}

for (const app of ['wecom', 'lark', 'dingtalk']) {
  test(app + ' verifies the approved draft and a new matching outgoing record', async () => {
    const { run, state } = simulate(app);
    state.history.push(outgoing(text, 205));
    const result = await run({ approveSend: async () => true });
    assert.equal(result.ok, true, result.text);
    assert.deepEqual(state.input, ['click', 'verified-paste', text, 'verified-enter']);
    assert.deepEqual(state.pasteEvidence.payload, { text });
    assert.equal(state.pasteEvidence.heading.text, recipient);
    assert.deepEqual(state.pasteEvidence.editor.texts, ['发送']);
    assert.equal(state.dispatches.length, 1);
    assert.equal(state.dispatches[0].previousCount, 1);
    assert.equal(state.anchors[0].windowId, 25);
    assert.deepEqual(state.anchors[0].texts, [recipient, text]);
    assert.deepEqual(state.anchors[0].editor.texts, [text, '发送']);
  });
}

test('a preexisting draft, failed focus or unsupported verified key prevents pasting', async () => {
  for (const alter of [
    ({ state }) => {
      state.draft = '旧草稿';
    },
    ({ driver }) => {
      driver.pressVerifiedWindowEnter = undefined;
    },
    ({ driver }) => {
      driver.clickWindowText = async () => false;
    }
  ]) {
    const fixture = simulate();
    alter(fixture);
    assert.equal((await fixture.run()).ok, false);
    assert.deepEqual(fixture.state.input, []);
    assert.deepEqual(fixture.state.dispatches, []);
  }
});

test('changing conversation after focusing the editor stops before the paste', async () => {
  const { run, state } = simulate();
  state.afterClick = () => {
    state.recipient = '测试联系人B';
  };
  assert.equal((await run()).ok, false);
  assert.deepEqual(state.input, ['click']);
});

test('approval refusal or drift blocks dispatch before the native key', async () => {
  for (const alter of [
    () => false,
    (s) => {
      s.windowId++;
    },
    (s) => {
      s.recipient = '测试联系人B';
    },
    (s) => {
      s.search = true;
    },
    (s) => {
      s.draft += '额外内容';
    },
    (s) => {
      s.draft = text.slice(0, -1);
    },
    (s) => {
      s.history.push(outgoing(text, 220));
    },
    (s) => {
      s.history.push(block(recipient, 540, 45));
    }
  ]) {
    const { run, state } = simulate();
    const result = await run({ approveSend: async () => alter(state) !== false });
    assert.equal(result.ok, false, result.text);
    assert.deepEqual(state.input, ['click', 'verified-paste', text]);
    assert.deepEqual(state.dispatches, []);
  }
});

test('a blocked verified Enter never falls back to a plain keystroke', async () => {
  const { run, state } = simulate();
  state.onEnter = () => false;
  const result = await run();
  assert.equal(result.ok, false);
  assert.deepEqual(state.input, ['click', 'verified-paste', text, 'verified-enter']);
  assert.equal(state.dispatches.length, 1);
});

test('a successful keystroke alone, inbound copy, stale record or failed bubble is insufficient', async () => {
  await Promise.all(
    [
      [],
      [block(text, 430, 380)],
      [outgoing(text, 350), outgoing('发送失败', 370)],
      [outgoing(text, 350), outgoing(text, 430)]
    ].map(async (rows) => {
      const { run, state } = simulate();
      state.history.push(outgoing(text, 200));
      state.onEnter = () => {
        state.draft = '';
        state.history.push(...rows);
        return true;
      };
      const result = await run();
      assert.equal(result.ok, false, result.text);
      assert.equal(state.anchors.length, 1);
    })
  );
});

test('a lost response resumes by observing the original window only', async () => {
  const { run, state } = simulate('dingtalk');
  state.onEnter = () => {
    state.history.push(outgoing(text, 240));
    state.draft = '';
    throw new Error('Disconnected after sending');
  };
  assert.equal((await run()).ok, false);
  const prior = state.dispatches[0];
  state.input.length = 0;
  assert.equal((await run({ prior })).ok, true);
  state.windowId++;
  assert.equal((await run({ prior })).ok, false);
  state.windowId--;
  state.recipient = '测试联系人B';
  assert.equal((await run({ prior })).ok, false);
  assert.deepEqual(state.input, []);
  assert.equal(state.dispatches.length, 1);
});

function fileRequest(name) {
  const filePath = path.join(scratch, name);
  fs.writeFileSync(filePath, 'test');
  return { action: 'send_file', filePath, text };
}

test('file and caption each require a checkpoint and a separate outbound record', async () => {
  const { run, state } = simulate('lark');
  const request = fileRequest('资料.txt');
  const prompts = [];
  const result = await run({
    ...request,
    approveSend: async (details) => {
      prompts.push(details);
      return true;
    }
  });
  assert.equal(result.ok, true, result.text);
  assert.equal(result.fileVerified, true);
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].includes(request.filePath) && prompts[0].includes(text));
  assert.deepEqual(
    state.anchors.map((entry) => entry.texts),
    [
      [recipient, '资料.txt'],
      [recipient, text]
    ]
  );
  assert.equal(state.dispatches.length, 2);
  assert.equal(state.dispatches[0].captionPreviousCount, undefined);
  assert.equal(state.dispatches[1].captionPreviousCount, 0);
  state.input.length = 0;
  fs.unlinkSync(request.filePath);
  const resumed = await run({ ...request, prior: state.dispatches[1] });
  assert.equal(resumed.ok, true, resumed.text);
  assert.deepEqual(state.input, []);
});

test('changed file contents invalidate approval even when the name did not change', async () => {
  const { run, state } = simulate();
  const request = fileRequest('改动.txt');
  const result = await run({
    ...request,
    approveSend: async () => {
      fs.appendFileSync(request.filePath, 'changed');
      return true;
    }
  });
  assert.equal(result.ok, false);
  assert.equal(state.dispatches.length, 0);
  assert.equal(state.anchors.length, 0);
});

test('an unverified attachment prevents the caption and all automatic replays', async () => {
  const { run, state } = simulate();
  const request = fileRequest('待核实.txt');
  state.onEnter = () => false;
  const result = await run(request);
  assert.equal(result.ok, false);
  assert.equal(state.anchors.length, 1);
  assert.ok(!state.input.includes(text));
  state.input.length = 0;
  state.draft = '';
  state.history.push(outgoing('待核实.txt', 280));
  const resumed = await run({ ...request, prior: state.dispatches[0] });
  assert.equal(resumed.ok, false);
  assert.equal(resumed.fileVerified, true);
  assert.deepEqual(state.input, []);
});

test('a changed caption leaves only the attachment verified', async () => {
  const { run, state } = simulate();
  state.afterPaste = () => {
    if (state.draft === text) state.draft += '误写';
  };
  const result = await run(fileRequest('仅文件.txt'));
  assert.equal(result.ok, false);
  assert.equal(result.fileVerified, true);
  assert.equal(state.anchors.length, 1);
  assert.equal(state.dispatches.length, 1);
});

test('instant file paste is approved and checkpointed before the paste, with no Enter', async () => {
  const { run, state } = simulate('dingtalk');
  const request = fileRequest('直接粘贴.txt');
  state.afterPaste = () => {
    state.history.push(outgoing(state.draft, 280), outgoing('2 KB', 300));
    state.draft = '';
  };
  const events = [];
  const result = await run({
    ...request,
    text: '',
    approveSend: async () => {
      events.push(['approval', ...state.input]);
      return true;
    },
    beforeDispatch: (proof) => {
      events.push(['checkpoint', ...state.input]);
      state.dispatches.push(proof);
    }
  });
  assert.equal(result.ok, true, result.text);
  assert.deepEqual(events, [['approval'], ['checkpoint', 'click']]);
  assert.deepEqual(state.input, ['click', 'verified-paste', '直接粘贴.txt']);
  assert.deepEqual(state.pasteEvidence.payload, { filePath: request.filePath });
  assert.equal(state.anchors.length, 0);
  assert.equal(state.dispatches.length, 1);
  state.input.length = 0;
  assert.equal((await run({ ...request, text: '', prior: state.dispatches[0] })).ok, true);
  assert.deepEqual(state.input, []);
});

test('file approval refusal or target change leaves the client untouched', async () => {
  const request = fileRequest('不可粘贴.txt');
  for (const alter of [
    () => false,
    (s) => {
      s.recipient = '测试联系人B';
    },
    (s) => {
      s.windowId++;
    },
    (s) => {
      s.draft = '旧草稿';
    }
  ]) {
    const { run, state } = simulate();
    const result = await run({ ...request, approveSend: async () => alter(state) !== false });
    assert.equal(result.ok, false, result.text);
    assert.deepEqual(state.input, []);
    assert.deepEqual(state.dispatches, []);
  }
});

test('a failed native paste check cannot fall back to the ordinary paste shortcut', async () => {
  for (const request of [{}, fileRequest('检查后停止.txt')]) {
    const { driver, run, state } = simulate();
    driver.pasteVerifiedWindow = async () => {
      state.input.push('verified-paste');
      return false;
    };
    const result = await run(request);
    assert.equal(result.ok, false);
    assert.deepEqual(state.input, ['click', 'verified-paste']);
    assert.equal(state.dispatches.length, request.filePath ? 1 : 0);
  }
});

test('a different conversation whose title adds a group count is not the requested recipient', async () => {
  const { run, state } = simulate();
  state.recipient = recipient + ' (3)';
  const result = await run();
  assert.equal(result.ok, false);
  assert.deepEqual(state.input, ['cmd+f']);
  assert.deepEqual(state.dispatches, []);
});
