const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, nativeImage } = require('electron');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-upgrades-test-'));
const root = path.resolve(__dirname, '..');
const bundle = path.join(scratch, 'upgrades.cjs');

buildSync({
  stdin: {
    contents: [
      "export { parseWeChatMessage, sendWeChatMessage, sendWeChatFileMac, readRecentWeChatMessagesMac } from './src/main/agent/weChatMessage';",
      "export { executeImMessengerTool } from './src/main/agent/imMessengerTool';",
      "export { executeSystemQuickTool } from './src/main/agent/tools/systemQuickTools';"
    ].join('\n'),
    resolveDir: root,
    loader: 'ts'
  },
  outfile: bundle,
  bundle: true,
  platform: 'node',
  external: ['electron'],
  logLevel: 'silent'
});

const {
  parseWeChatMessage,
  sendWeChatMessage,
  sendWeChatFileMac,
  readRecentWeChatMessagesMac,
  executeImMessengerTool,
  executeSystemQuickTool
} = require(bundle);

app.setPath('userData', path.join(scratch, 'userdata'));
app.on('window-all-closed', () => {});
process.once('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));

async function runAll() {
  // 1. Natural everyday Chinese WeChat phrasings + compound prompt exclusion
  assert.deepEqual(parseWeChatMessage('在微信app上给张三发句话说明天九点开会'), {
    recipient: '张三',
    text: '明天九点开会'
  });
  assert.deepEqual(parseWeChatMessage('打开微信给老王发个消息 晚上一起吃饭'), {
    recipient: '老王',
    text: '晚上一起吃饭'
  });
  assert.deepEqual(parseWeChatMessage('帮我给李四发条微信告诉他合同已经发你邮箱了'), {
    recipient: '李四',
    text: '合同已经发你邮箱了'
  });
  // Compound conditional tasks should NOT be hijacked by static regex (let LLM tool loop handle!)
  assert.equal(
    parseWeChatMessage('先帮我查一下今天杭州天气，如果下雨就在微信上给老婆发一句记得带伞'),
    undefined
  );
  console.log('PASS 1. parseWeChatMessage handles natural phrasings and yields compound prompts to LLM');

  // 2. WeChat 4.0 inline single-window search + buttonless Return-to-send + group count suffix "(28)"!
  let searchFocused = false;
  let searchValue = '';
  let activeHeader = '';
  let draftText = '';
  let sentMessages = [];
  const block = (text, x, y) => ({ text, x, y, w: 60, h: 16, confidence: 0.96 });

  const wechat4Driver = {
    focusMacBundle: async () => {},
    // WeChat 4.0: floating=true returns NO child popup window! Everything is rendered inside windowId=42!
    readWindowText: async (_b, floating) => {
      if (floating) return undefined;
      if (searchFocused) {
        return {
          windowId: 42,
          primaryWindowId: 42,
          x: 0,
          y: 0,
          width: 920,
          height: 680,
          searchFocused: true,
          searchValue,
          blocks: [
            block('群聊', 110, 96),
            block('产品研发群 (28)', 130, 132)
          ]
        };
      }
      return {
        windowId: 42,
        primaryWindowId: 42,
        x: 0,
        y: 0,
        width: 920,
        height: 680,
        searchFocused: false,
        // Notice: NO "发送" button in blocks! And header has "(28)" group member count!
        blocks: [
          ...(activeHeader ? [block(activeHeader, 380, 36)] : []),
          ...(draftText ? [block(draftText, 410, 610)] : []),
          ...sentMessages.map((m, idx) => block(m, 760, 480 + idx * 24))
        ]
      };
    },
    keyInWindow: async (_b, id, key) => {
      assert.equal(id, 42);
      if (key === 'cmd+f') searchFocused = true;
      if (key === 'enter' && draftText) {
        sentMessages.push(draftText);
        draftText = '';
      }
      return true;
    },
    pressVerifiedWindowEnter: async (_b, id, anchors) => {
      assert.equal(id, 42);
      assert.equal(anchors.length, 2);
      sentMessages.push(draftText);
      draftText = '';
      return true;
    },
    clickWindowText: async (_b, id, x, y) => {
      assert.equal(id, 42);
      if (searchFocused && x < 360 && y === 132) {
        searchFocused = false;
        activeHeader = '产品研发群 (28)';
      }
      return true;
    },
    clickVerifiedWindowText: async () => {
      throw new Error('Should not click missing send button on buttonless WeChat 4.0');
    },
    pasteTextNonDestructive: async (val, _sig, _v, dispatch) => {
      await dispatch();
      if (searchFocused) searchValue = val;
      else draftText = val;
    },
    pasteFilesNonDestructive: async (files, _sig, dispatch) => {
      await dispatch();
      sentMessages.push(`[FILE:${path.basename(files[0])}]`);
    }
  };

  const res4 = await sendWeChatMessage(
    { recipient: '产品研发群', text: '今晚八点准时发版！' },
    wechat4Driver,
    new AbortController().signal,
    { beforeDispatch: () => {} }
  );
  assert.equal(res4.status, 'sent', res4.detail);
  assert.deepEqual(sentMessages, ['今晚八点准时发版！']);
  console.log('PASS 2. sendWeChatMessage supports WeChat 4.0 inline search, group "(N)" header, and buttonless Return send');

  // 3. Candidate disambiguation suggestions when partial matches exist
  const candidateDriver = {
    ...wechat4Driver,
    readWindowText: async (_b, floating) =>
      floating
        ? undefined
        : {
            windowId: 42,
            primaryWindowId: 42,
            x: 0,
            y: 0,
            width: 920,
            height: 680,
            searchFocused: true,
            searchValue: '小李',
            blocks: [
              block('联系人', 110, 90),
              block('小李-前端', 130, 125),
              block('小李-设计', 130, 162)
            ]
          }
  };
  const candRes = await sendWeChatMessage(
    { recipient: '小李', text: '你好' },
    candidateDriver,
    new AbortController().signal,
    { beforeDispatch: () => {} }
  );
  assert.equal(candRes.status, 'blocked');
  assert.deepEqual(candRes.candidates, ['小李-前端', '小李-设计']);
  assert.match(candRes.detail, /小李-前端/);
  console.log('PASS 3. Partial contact search lists concrete candidate names instead of opaque timeout');

  // 4. Send local file + read recent messages via im_messenger tool
  const sampleDoc = path.join(scratch, '合同终版.pdf');
  fs.writeFileSync(sampleDoc, 'PDF_CONTENT');
  activeHeader = '产品研发群 (28)';
  searchFocused = false;
  const fileSendRes = await executeImMessengerTool(
    {
      action: 'send_file',
      app: 'wechat',
      recipient: '产品研发群',
      filePath: sampleDoc,
      text: '请查收最新合同'
    },
    { osDriver: wechat4Driver, workspaceDir: scratch, signal: new AbortController().signal }
  );
  if (process.platform === 'darwin') {
    assert.equal(fileSendRes.ok, true, fileSendRes.text);
    const readRes = await readRecentWeChatMessagesMac(
      '产品研发群',
      wechat4Driver,
      new AbortController().signal
    );
    assert.equal(readRes.ok, true);
    assert.match(readRes.text, /今晚八点准时发版/);
  }
  console.log('PASS 4. im_messenger sends local files with caption and reads recent chat messages');

  // 5. system_quick_tools: image compression + multi-file ZIP archive + system health
  const health = await executeSystemQuickTool({ action: 'system_health' }, scratch);
  assert.equal(health.ok, true);
  assert.match(health.text, /内存使用/);

  // Create a valid 200x200 noisy PNG and compress to JPG
  const width = 200;
  const height = 200;
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = (i * 17) & 255;
    rgba[i + 1] = (i * 31) & 255;
    rgba[i + 2] = (i * 47) & 255;
    rgba[i + 3] = 255;
  }
  const bigPng = nativeImage.createFromBitmap(rgba, { width, height }).toPNG();
  const srcImgPath = path.join(scratch, 'raw_capture.png');
  fs.writeFileSync(srcImgPath, bigPng);

  const imgOut = await executeSystemQuickTool(
    { action: 'compress_convert_image', inputPath: srcImgPath, maxSizeKb: 35, format: 'jpg' },
    scratch
  );
  assert.equal(imgOut.ok, true, imgOut.text);
  assert.ok(fs.existsSync(imgOut.outputPath));
  assert.ok(fs.statSync(imgOut.outputPath).size <= 35 * 1024);

  const zipOut = await executeSystemQuickTool(
    { action: 'zip_files', inputPaths: [sampleDoc, imgOut.outputPath], outputPath: 'bundle.zip' },
    scratch
  );
  assert.equal(zipOut.ok, true, zipOut.text);
  assert.ok(fs.existsSync(path.join(scratch, 'bundle.zip')));
  console.log('PASS 5. system_quick_tools executes health check, target-KB image compression, and ZIP packaging');

  // 6. WeChat 4.2.1 borderless search focus + natural "问一下" phrasing + TCC permission pre-flight diagnostic
  assert.deepEqual(parseWeChatMessage('在微信上帮我问一下 静静，今天几点下班'), {
    recipient: '静静',
    text: '今天几点下班？'
  });

  // 6a. Pre-flight checkPermissions blocks immediately with exact multi-copy TCC guidance when accessibility/screenRecording is false
  const deniedPermDriver = {
    ...wechat4Driver,
    checkPermissions: async () => ({
      platform: 'darwin',
      accessibility: false,
      screenRecording: false,
      inputMonitoring: false
    })
  };
  const deniedRes = await sendWeChatMessage(
    { recipient: '静静', text: '今天几点下班？' },
    deniedPermDriver,
    new AbortController().signal,
    { beforeDispatch: () => {} }
  );
  assert.equal(deniedRes.status, 'blocked');
  assert.match(deniedRes.detail, /辅助功能/);
  assert.match(deniedRes.detail, /屏幕录制/);
  assert.match(deniedRes.detail, /PetPilot\.app/);

  // 6b. WeChat 4.2.1 empty search box has NO green border on cmd+f until top-left search box is clicked & text pasted
  let w42SearchActive = false;
  let w42SearchPill = '';
  let w42Header = '';
  let w42Draft = '';
  const w42Sent = [];
  const wechat421Driver = {
    checkPermissions: async () => ({
      platform: 'darwin',
      accessibility: true,
      screenRecording: true,
      inputMonitoring: true
    }),
    focusMacBundle: async () => {},
    readWindowText: async (_b, floating) => {
      if (floating) return undefined;
      if (w42SearchActive && w42SearchPill) {
        return {
          windowId: 88,
          primaryWindowId: 88,
          x: 100,
          y: 50,
          width: 960,
          height: 700,
          searchFocused: true,
          // Simulate WeChat 4.2.1 search pill OCR noise ("静静 ×")
          searchValue: `${w42SearchPill} ×`,
          blocks: [
            block('取消', 310, 84),
            block('联系人', 190, 140),
            block('静静', 210, 178)
          ]
        };
      }
      return {
        windowId: 88,
        primaryWindowId: 88,
        x: 100,
        y: 50,
        width: 960,
        height: 700,
        // Notice: empty search box does NOT report searchFocused: true!
        searchFocused: false,
        blocks: [
          ...(w42Header ? [block(w42Header, 460, 86)] : []),
          ...(w42Draft ? [block(w42Draft, 490, 695)] : []),
          ...w42Sent.map((m, idx) => block(m, 860, 560 + idx * 24))
        ]
      };
    },
    keyInWindow: async (_b, id, key) => {
      assert.equal(id, 88);
      if (key === 'cmd+f') w42SearchActive = true;
      return true;
    },
    pressVerifiedWindowEnter: async (_b, id) => {
      assert.equal(id, 88);
      w42Sent.push(w42Draft);
      w42Draft = '';
      return true;
    },
    clickWindowText: async (_b, id, x, y) => {
      assert.equal(id, 88);
      if (x === 220 && y === 84) {
        w42SearchActive = true;
      } else if (w42SearchActive && y === 178) {
        w42SearchActive = false;
        w42Header = '静静';
      }
      return true;
    },
    clickVerifiedWindowText: async () => true,
    pasteTextNonDestructive: async (val, _sig, _v, dispatch) => {
      await dispatch();
      if (w42SearchActive) w42SearchPill = val;
      else w42Draft = val;
    }
  };
  const res421 = await sendWeChatMessage(
    { recipient: '静静', text: '今天几点下班？' },
    wechat421Driver,
    new AbortController().signal,
    { beforeDispatch: () => {} }
  );
  assert.equal(res421.status, 'sent', res421.detail);
  assert.deepEqual(w42Sent, ['今天几点下班？']);
  console.log('PASS 6. WeChat 4.2.1 borderless search focus, pill OCR tolerance, and multi-copy TCC diagnostic');
}

app.whenReady().then(async () => {
  try {
    await runAll();
    app.exit(0);
  } catch (err) {
    console.error(err);
    app.exit(1);
  }
});
