const assert = require('node:assert/strict');
const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const children = require('node:child_process');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { app, nativeImage, net } = require('electron');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const withWeb = process.argv.includes('--web');
const textOnly = process.argv.includes('--text-only');
const wait = (server) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});

async function run() {
  const scratch = await mkdtemp(path.join(tmpdir(), 'petpilot-offline-test-'));
  const profile = path.join(scratch, 'profile');
  await mkdir(profile);
  app.setPath('userData', profile);
  app.getAppPath = () => root;
  const bundle = path.join(scratch, 'offline.cjs');
  let engine;
  const nativeSpawn = children.spawn;
  children.spawn = function (binary, ...options) {
    const process = nativeSpawn.call(this, binary, ...options);
    if (/^llama-server(?:\.exe)?$/.test(path.basename(binary))) engine = process;
    return process;
  };
  buildSync({
    stdin: { contents: [
      "export { checkOfflineModelFile, offlineModelStatus, stopOfflineModels } from './src/main/models/offlineModels';",
      "export { ModelRouter } from './src/main/agent/modelRouter';",
      "export { AgentOrchestrator } from './src/main/agent/orchestrator';",
      "export { learnHarness } from './src/main/agent/harnessLearning';",
      "export { SemanticBrowserEngine } from './src/main/drivers/browserEngine';"
    ].join('\n'), resolveDir: root, loader: 'ts' },
    outfile: bundle, bundle: true, platform: 'node', external: ['electron']
  });
  const { checkOfflineModelFile, offlineModelStatus, stopOfflineModels, ModelRouter,
    AgentOrchestrator, learnHarness, SemanticBrowserEngine } = require(bundle);
  let cloudCalls = 0;
  let cloudStatus = 'quota';
  const fakeCloud = createServer((req, res) => {
    cloudCalls++;
    assert.equal(req.headers.authorization, 'Bearer fixture-placeholder');
    req.resume();
    if (cloudStatus === 'quota') {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'insufficient_quota' } }));
    } else if (cloudStatus === 'auth') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{}');
    } else if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'fixture' }] }));
    } else if (cloudStatus === 'multi-no-index') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [id, name, args] of [
        ['call-a', 'find_files', '{"pattern":"*.txt"}'],
        ['call-b', 'read_file', '{"path":"fixture.txt"}']
      ]) {
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ id, function: { name, arguments: args } }] } }] }) + '\n\n');
      }
      res.end('data: [DONE]\n\n');
    } else if (cloudStatus === 'partial') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"unfinished","function":{"name":"write_file","arguments":"{}"}}]}}]}\n\n');
    } else {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"CLOUD_OK"}}]}\n\ndata: [DONE]\n\n');
    }
  });

  try {
    const status = offlineModelStatus();
    assert.equal(status.textReady, true, '先运行 npm run prepare:offline');
    if (!textOnly) assert.equal(status.imageReady, true);
    await wait(fakeCloud);
    const baseUrl = `http://127.0.0.1:${fakeCloud.address().port}/v1`;
    const config = { provider: 'openai', baseUrl, apiKey: 'fixture-placeholder', mainModel: 'fixture' };
    const router = new ModelRouter();
    const ask = (settings, source = router) => source.streamChatWithTools(settings,
      [{ role: 'user', content: 'What is 2 + 2? Reply with the digit only.' }], [], () => {}, AbortSignal.timeout(80000));
    const noKey = await ask({ ...config, apiKey: '' });
    assert.equal(noKey.bundled, true);
    assert.match(noKey.content, /\b4\b/);
    assert.equal(cloudCalls, 0);

    let time = performance.now();
    const exhausted = await ask({ ...config });
    const quotaToLocalMs = Math.round(performance.now() - time);
    assert.equal(exhausted.bundled, true);
    assert.match(exhausted.content, /\b4\b/);
    assert.equal(cloudCalls, 1);
    time = performance.now();
    assert.equal((await ask({ ...config }, new ModelRouter())).bundled, true);
    const sharedFallbackMs = Math.round(performance.now() - time);
    assert.equal(cloudCalls, 1, '跨会话共享额度等待状态');
    await assert.rejects(ask({ ...config, modelMode: 'configured' }), /额度不足/);
    assert.equal(cloudCalls, 2);

    cloudStatus = 'auth';
    await assert.rejects(ask({ ...config, modelMode: 'configured' }), /认证失败/);
    assert.equal(cloudCalls, 3);
    cloudStatus = 'partial';
    await assert.rejects(ask({ ...config, modelMode: 'configured' }), /模型响应中断/);
    assert.equal(cloudCalls, 4);
    cloudStatus = 'ok';
    assert.deepEqual(await router.detectModels(config), ['fixture']);
    const remote = await ask({ ...config });
    assert.equal(remote.content, 'CLOUD_OK');
    assert.equal(remote.bundled, false);
    assert.equal(cloudCalls, 6);

    const wasOnline = net.isOnline;
    net.isOnline = () => false;
    try {
      const disconnected = await ask({ ...config });
      assert.equal(disconnected.bundled, true);
      assert.equal(cloudCalls, 6);
    } finally {
      net.isOnline = wasOnline;
    }
    assert.deepEqual(await router.detectModels({ ...config, apiKey: '' }), ['Qwen3.5-4B']);
    console.log('PASS 内置真实推理、共享额度故障、显式重连、未结束的工具流和断网切换');

    cloudStatus = 'multi-no-index';
    const multi = await router.streamChatWithTools({ ...config, modelMode: 'configured' },
      [{ role: 'user', content: 'Read the test files.' }], [], () => {}, AbortSignal.timeout(8000));
    assert.deepEqual(multi.toolCalls.map(({ id, name, argumentsJson }) => [id, name, JSON.parse(argumentsJson)]), [
      ['call-a', 'find_files', { pattern: '*.txt' }],
      ['call-b', 'read_file', { path: 'fixture.txt' }]
    ]);
    cloudStatus = 'ok';
    console.log('PASS 工具流缺少 index 时按不同请求编号分开还原');

    const currentEngine = engine;
    assert.ok(currentEngine?.pid, 'the test process started the bundled native engine');
    const crashed = new Promise((resolve) => currentEngine.once('exit', resolve));
    currentEngine.kill();
    await crashed;
    time = performance.now();
    const restarted = await ask({ ...config, apiKey: '' });
    assert.match(restarted.content, /\b4\b/);
    assert.notEqual(currentEngine, engine);
    console.log('PASS 本地原生引擎退出后重新加载并完成推理', JSON.stringify({
      quotaToLocalMs, sharedFallbackMs, engineRestartMs: Math.round(performance.now() - time)
    }));

    const models = path.join(root, 'offline-assets', `${process.platform}-${process.arch}`, 'models');
    const localTextModelPath = path.join(models, 'text.gguf');
    const localImageModelPath = path.join(models, 'image.safetensors');
    await checkOfflineModelFile(localTextModelPath, 'text');
    if (!textOnly) await checkOfflineModelFile(localImageModelPath, 'image');
    const invalid = path.join(scratch, 'invalid.gguf');
    await writeFile(invalid, 'This file does not contain GGUF data');
    await assert.rejects(checkOfflineModelFile(invalid, 'text'), /GGUF/);
    const selected = { ...config, modelMode: 'bundled', localTextModelPath };
    assert.deepEqual(await router.detectModels(selected), ['PetPilot-Local']);
    assert.match((await ask(selected)).content, /\b4\b/);
    assert.deepEqual(await router.detectModels({ ...selected, localTextModelPath: undefined }), ['Qwen3.5-4B']);
    console.log('PASS 替换本机模型后实际推理，恢复内置权重，可识别错误的文件格式');

    const previous = {
      workspaceDir: scratch,
      messages: [
        { id: 'previous', role: 'user', content: '在工作台表单填写姓名并提交审核' },
        { id: 'outcome', role: 'assistant', wrongAction: true, runStatus: 'completed',
          toolCalls: [{ name: 'browser_control', args: { action: 'click_ref', intent: 'submit' } }] }
      ]
    };
    const lesson = learnHarness([previous], scratch, '在工作台表单填写姓名并提交审核', 'new');
    assert.equal(lesson.observeFirst, true);
    assert.match(lesson.hints.join(' '), /重新核对/);
    assert.equal(learnHarness([previous], path.dirname(scratch), previous.messages[0].content, 'new').hints.length, 0);
    assert.equal(learnHarness([previous], scratch, '制作员工手册', 'new').hints.length, 0);
    previous.messages[1].wrongAction = false;
    assert.equal(learnHarness([previous], scratch, previous.messages[0].content, 'new').observeFirst, false);
    console.log('PASS Harness 只向相似任务应用核验规则，撤销反馈后规则撤销');

    const session = {
      id: 'offline', title: 'Offline', messages: [], fileDiffs: [], screenActions: [],
      workspaceDir: scratch, currentCwd: scratch
    };
    const noop = () => {};
    let searched = 0;
    const dependencies = {
      store: {
        getWorkflowFile: () => path.join(scratch, 'workflows.json'),
        getSettings: () => ({ ai: { ...config, modelMode: 'bundled', apiKey: '', localImageModelPath }, workspaceDir: scratch }),
        getSession: () => session, getSessions: () => [session], upsertSession: noop
      },
      osDriver: {}, somAnnotator: {},
      browserEngine: new SemanticBrowserEngine(),
      pluginManager: { getDynamicToolSpecs: () => [], isDynamicPluginTool: () => false },
      knowledgeBase: {
        getStatus: () => ({ totalChunks: 0 }),
        search: async (query) => {
          assert.match(query, /校验|演示|发布|验证码/);
          searched++;
          return [{ fileName: '发布值守手册.md', heading: '演示桌面', score: 0.98,
            matchMode: 'keyword', sourcePath: path.join(scratch, '发布值守手册.md'), snippet: '演示桌面的校验码为 847361。' }];
        }
      },
      getPetWindow: () => null, getWorkbenchWindow: () => null,
      onPresenceChange: noop, onSessionUpdate: noop, onSettingsChanged: noop, onPetSpeak: noop
    };
    const orchestrator = new AgentOrchestrator(dependencies);
    const send = async (prompt, mode = 'background') => (await orchestrator.sendMessage({
      sessionId: session.id, mode, prompt
    })).messages.at(-1);
    const chat = await send('2 加 2 等于几？直接回答。');
    assert.equal(chat.runStatus, 'answered', chat.content);
    assert.equal(chat.bundledInference, true);
    assert.match(chat.content, /4|四/);
    console.log('PASS 聊天正常入口完成真实内置推理');

    session.messages = [];
    const before = cloudCalls;
    const grounded = await send('请从本地知识库查找演示桌面的校验码。', 'auto');
    assert.equal(grounded.runStatus, 'answered', grounded.content);
    assert.equal(grounded.bundledInference, true);
    assert.ok(grounded.toolCalls.some(({ name, status }) => name === 'knowledge_base_search' && status === 'done'));
    assert.ok(searched >= 1);
    assert.match(grounded.content, /847361/);
    assert.equal(cloudCalls, before);
    session.messages = [];
    console.log('PASS 真实离线模型选择知识库工具、依据工具结果回答，全程未接触云端');
    if (process.argv.includes('--tool-latency')) {
      const baseline = new AgentOrchestrator({ ...dependencies, adaptiveToolWindow: false });
      const samples = ['从本地知识库检索演示桌面的校验码。', '请查找知识库中演示桌面的验证码。'];
      const timings = [];
      for (const [index, prompt] of samples.entries()) {
        const engines = index % 2 ? [orchestrator, baseline] : [baseline, orchestrator];
        for (const engine of engines) {
          session.messages = [];
          const answer = (await engine.sendMessage({ sessionId: session.id, mode: 'auto', prompt })).messages.at(-1);
          assert.equal(answer.runStatus, 'answered', answer.content);
          assert.equal(answer.bundledInference, true);
          assert.match(answer.content, /847361/);
          assert.ok(Number.isFinite(answer.latency.firstActionMs));
          timings.push({ profile: engine === baseline ? 'baseline' : 'candidate', sample: index,
            firstActionMs: answer.latency.firstActionMs, tokens: answer.usage?.totalTokens });
        }
      }
      const metrics = (profile) => {
        const results = timings.filter((row) => row.profile === profile);
        return { completed: results.length, p95Ms: Math.max(...results.map(({ firstActionMs }) => firstActionMs)),
          tokens: results.reduce((sum, row) => sum + row.tokens, 0) };
      };
      console.log('本机同任务对照', JSON.stringify({ baseline: metrics('baseline'), candidate: metrics('candidate'), timings }));
      session.messages = [];
    }

    if (process.argv.includes('--chat-latency')) {
      const runs = [];
      for (const [offset, left] of [17, 21, 26].entries()) {
        const prompt = left + ' 加 15 等于多少？';
        const modes = offset % 2 === 0 ? ['safe_code', 'auto'] : ['auto', 'safe_code'];
        for (const mode of modes) {
          session.messages = [];
          const reply = await send(prompt, mode);
          assert.equal(reply.runStatus, 'answered', reply.content);
          assert.equal(reply.bundledInference, true);
          assert.match(reply.content, new RegExp(String(left + 15)));
          assert.ok(reply.firstTokenMs >= 0);
          runs.push({ mode, firstTokenMs: reply.firstTokenMs, durationMs: reply.durationMs, promptTokens: reply.usage?.promptTokens });
        }
      }
      console.log('本机热模型聊天延迟', JSON.stringify(runs));
    }


    if (!textOnly) {
      const reply = await send('/image a paper boat on a small pond, watercolor illustration');
      assert.equal(reply.runStatus, 'completed', reply.content);
      assert.equal(reply.artifacts.length, 1);
      assert.deepEqual(nativeImage.createFromBuffer(await readFile(reply.artifacts[0])).getSize(), { width: 512, height: 512 });
      assert.equal(cloudCalls, before);
      console.log('PASS /image 通过真实引擎生成可读取的 512 × 512 PNG');
    }

    if (withWeb) {
      const result = await send('/search Qwen3.5-4B official Hugging Face');
      assert.equal(result.runStatus, 'answered', result.content);
      assert.match(result.content, /https?:\/\//);
      assert.equal(cloudCalls, before);
      console.log('PASS 无 Key 通过 /search 返回实际公开网页链接');
    }
  } finally {
    children.spawn = nativeSpawn;
    stopOfflineModels();
    fakeCloud.closeAllConnections();
    if (fakeCloud.listening) await new Promise((resolve) => fakeCloud.close(resolve));
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

app.whenReady().then(run).then(() => app.exit(0), (error) => {
  console.error(error);
  app.exit(1);
});
