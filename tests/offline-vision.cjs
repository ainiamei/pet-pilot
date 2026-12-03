const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir, totalmem } = require('node:os');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const keepTextLoaded = process.argv.includes('--with-text');
const signal = () => AbortSignal.timeout(165000);

async function caseImage(window, body) {
  const html = `<!doctype html><meta charset="utf-8"><style>body{background:#f3f4f6;margin:0;font:28px sans-serif}
    button{position:absolute;top:280px;width:140px;height:90px;background:#e32323;color:white;font:bold 25px sans-serif;border:0}
    h1{position:absolute;top:60px;left:122px;font-size:45px;color:#111;margin:0}</style>${body}`;
  await window.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  return (await window.webContents.capturePage()).toDataURL();
}

async function run() {
  const scratch = await mkdtemp(path.join(tmpdir(), 'petpilot-vision-test-'));
  const bundle = path.join(scratch, 'vision.cjs');
  app.getAppPath = () => root;
  buildSync({
    stdin: {
      contents: [
        "export { offlineVisionReady, stopBundledVision } from './src/main/models/offlineVision';",
        "export { stopOfflineModels } from './src/main/models/offlineModels';",
        "export { ModelRouter } from './src/main/agent/modelRouter';",
        "export { OSDriver } from './src/main/drivers/osDriver';",
        "export { handleVisualFallback } from './src/main/agent/tools/visualControl';"
      ].join('\n'), resolveDir: root, loader: 'ts'
    },
    outfile: bundle, bundle: true, platform: 'node', external: ['electron']
  });
  const { offlineVisionReady, stopBundledVision, stopOfflineModels, ModelRouter, OSDriver, handleVisualFallback } = require(bundle);
  const window = new BrowserWindow({
    width: 768, height: 512, useContentSize: true, show: false,
    webPreferences: { backgroundThrottling: false }
  });
  let remoteCalls = 0;
  const remote = createServer((_req, res) => {
    remoteCalls++;
    res.writeHead(500).end();
  });
  try {
    assert.equal(offlineVisionReady(), true, '先运行 npm run prepare:offline');
    await new Promise((resolve, reject) => {
      remote.once('error', reject);
      remote.listen(0, '127.0.0.1', resolve);
    });
    const config = {
      modelMode: 'bundled', provider: 'openai', apiKey: 'fixture', mainModel: 'fixture', visionModel: 'fixture',
      baseUrl: `http://127.0.0.1:${remote.address().port}/v1`,
      grounderProvider: 'openai', grounderModel: 'fixture', grounderApiKey: 'fixture',
      grounderBaseUrl: `http://127.0.0.1:${remote.address().port}/v1`
    };
    const router = new ModelRouter();
    if (process.platform === 'darwin') {
      await window.loadURL('data:text/html;charset=utf-8,<!doctype html>');
      const image = await window.webContents.executeJavaScript(`(() => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 512;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = 'white';
        ctx.fillRect(0, 0, 512, 512);
        ctx.fillStyle = 'black';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = 'bold 76px sans-serif';
        ctx.fillText('CODE 7249', 256, 256);
        return canvas.toDataURL().split(',')[1];
      })()`);
      const file = path.join(scratch, 'transcription.png');
      await writeFile(file, Buffer.from(image, 'base64'));
      const driver = new OSDriver();
      try {
        assert.match(await driver.recognizeImageText(file), /7249/);
        console.log('PASS Apple Vision OCR 读取截图数字');
      } finally {
        driver.destroy();
      }
    }
    if (keepTextLoaded) {
      const answer = await router.streamChatWithTools(config, [{ role: 'user', content: 'Reply with 4.' }], [], () => {}, signal());
      assert.equal(answer.bundled, true);
    }
    const single = await caseImage(window, '<h1>CODE 7249</h1><button style="left:465px">APPLY</button>');
    const location = await router.locateTargetOnScreen(config, single, 'the red APPLY button', signal(), true);
    assert.equal(location.found, true, JSON.stringify(location));
    assert.equal(location.needsZoom, true);
    assert.ok(location.u > 605 && location.u < 790 && location.v > 546 && location.v < 725, JSON.stringify(location));
    console.log('PASS 本机视觉定位到与样本图像一致的按钮范围');

    const description = await router.analyzeUserImages(config, [single], 'Read the four-digit code in the screenshot.', signal());
    assert.match(description.content, /7249/);
    assert.equal(remoteCalls, 0, '仅本机模式不应调用已配置的主模型或视觉 API');
    console.log('PASS 本机识读附件文字，已配置的远程模型未收到图像');

    const duplicate = await caseImage(window, '<button style="left:100px">APPLY</button><button style="left:465px">APPLY</button>');
    const displayBounds = { x: 0, y: 0, width: 768, height: 512 };
    let dispatched = 0;
    await assert.rejects(handleVisualFallback({ action: 'smart_click', target: 'a red APPLY button' }, {
      aiConfig: config, modelRouter: router, signal: signal(),
      getPetWindow: () => null, getWorkbenchWindow: () => null, onScreenAction: () => {},
      osDriver: {
        listDisplays: () => [{ index: 0, id: 1, bounds: displayBounds, isPrimary: true }],
        observeDesktopContext: async () => ({ trusted: true, appName: 'Vision Fixture', windowTitle: 'Duplicate Controls', windowId: 1 }),
        captureScreenClean: async () => ({ dataUrl: duplicate, displayId: 1, displayBounds }),
        inspectAppSemanticTree: async () => ({ elements: [] }),
        click: async () => { dispatched++; }
      },
      somAnnotator: { annotate: async () => ({ annotatedDataUrl: duplicate, marks: [], marksLegend: '' }) }
    }), (error) => error.gate?.kind === 'ambiguous_target');
    assert.equal(dispatched, 0);
    assert.equal(remoteCalls, 0);
    console.log('PASS 两个相同控件触发人工接管，鼠标未点击');
    await assert.rejects(() => router.analyzeUserImages(config, ['https://example.invalid/screenshot.png'], 'read', signal()), /内嵌图片/);
    if (keepTextLoaded && process.platform === 'darwin') {
      const childRss = execFileSync('ps', ['-axo', 'ppid,rss,comm'], { encoding: 'utf8' }).split('\n')
        .map((row) => row.trim().split(/\s+/)).filter(([parent, , name]) => Number(parent) === process.pid && /llama-server$/.test(name ?? ''))
        .map(([, rss]) => Math.round(Number(rss) / 1024));
      assert.equal(childRss.length, 2, '推理和视觉进程应同时存活');
      console.log(`两份本地进程在 ${Math.round(totalmem() / 2 ** 30)} GiB 主机上的 RSS 为 ${childRss.join('、')} MiB`);
    }
  } finally {
    stopBundledVision();
    stopOfflineModels();
    if (remote.listening) await new Promise((resolve) => remote.close(resolve));
    window.destroy();
    await rm(scratch, { recursive: true, force: true });
  }
}

app.whenReady().then(run).then(() => app.exit(0)).catch((error) => {
  console.error(error);
  app.exit(1);
});
