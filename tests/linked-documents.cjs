const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createServer } = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { once } = require('node:events');
const JSZip = require('jszip');
const PptxGenJS = require('pptxgenjs');

module.exports = function register({
  test,
  scratch,
  orchestrate,
  readOfficeBody,
  offlineModelStatus,
  stopOfflineModels
}) {
  async function createTemplate() {
    const workspace = fs.mkdtempSync(path.join(scratch, 'template-'));
    const source = path.join(workspace, '演示模版.pptx');
    const ppt = new PptxGenJS();
    for (let slide = 1; slide <= 4; slide++) {
      const page = ppt.addSlide();
      page.background = { color: '224488' };
      page.addText('Intovo 试点小组', { x: 0.4, y: 0.2, w: 6, h: 0.4 });
      page.addText('{{第' + slide + '页标题}}', { x: 0.4, y: 1, w: 6, h: 1, bold: true });
      page.addText('{{段落}}', { x: 0.4, y: 2, w: 8, h: 2 });
    }
    await ppt.writeFile({ fileName: source });
    return { workspace, source, original: fs.readFileSync(source) };
  }
  const prompt = '按照模版写一个大模型试点建议 PPT，共4页';
  if (process.argv.includes('--live-template'))
    test('live-template. bundled model writes editable content inside the supplied deck', async ({
      browser
    }) => {
      const { workspace, source, original } = await createTemplate();
      process.env.PETPILOT_WORKSPACE_ROOT = path.resolve(__dirname, '..');
      const ai = {
        provider: 'openai',
        modelMode: 'bundled',
        apiKey: '',
        mainModel: offlineModelStatus().textModel
      };
      const { orchestrator, session } = orchestrate(browser, null, { workspace, ai });
      try {
        const reply = (
          await orchestrator.sendMessage({
            sessionId: session.id,
            prompt,
            attachments: [source],
            mode: 'auto'
          })
        ).messages.at(-1);
        assert.equal(reply.runStatus, 'completed', reply.content);
        assert.equal(reply.bundledInference, true);
        const content = await readOfficeBody(reply.artifacts[0], 10000);
        assert.doesNotMatch(content, /\{\{/);
        assert.match(content, /模型/);
        assert.equal(content.split('Intovo 试点小组').length, 5);
        assert.deepEqual(fs.readFileSync(source), original);
        console.log('Readback', content.slice(0, 600));
      } finally {
        await stopOfflineModels();
      }
    });
  const fill = (slots) =>
    JSON.stringify(slots.map((slot) => '试点' + slot.slide + (slot.text.includes('标题') ? '标题' : '方案')));
  test('18. template PPTX splits after HTTP 400 and verifies every page without replaying writes', async ({
    browser
  }) => {
    const { workspace, source, original } = await createTemplate();
    const bodies = [];
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      bodies.push(body);
      const { slots } = JSON.parse(body.messages.at(-1).content);
      if (slots.length > 4) {
        res
          .writeHead(400, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: { message: 'context window is 4096 tokens' } }));
        return;
      }
      const reply = JSON.stringify({ choices: [{ delta: { content: fill(slots) }, finish_reason: 'stop' }] });
      res
        .writeHead(200, { 'content-type': 'text/event-stream' })
        .end('data: ' + reply + '\n\ndata: [DONE]\n\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const ai = {
        provider: 'openai',
        modelMode: 'configured',
        mainModel: 'fixture',
        apiKey: 'fixture',
        baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
        requireApprovalForSensitive: false
      };
      const { orchestrator, session } = orchestrate(browser, null, { workspace, ai });
      session.messages.push({
        id: 'old',
        role: 'assistant',
        content: '上轮大段内容'.repeat(20000),
        createdAt: 1,
        runStatus: 'answered'
      });
      const result = await orchestrator.sendMessage({
        sessionId: session.id,
        prompt,
        attachments: [source],
        mode: 'auto'
      });
      const last = result.messages.at(-1);
      assert.equal(last.runStatus, 'completed', last.content);
      assert.ok(bodies.length >= 3 && bodies.length <= 5);
      assert.equal(JSON.parse(bodies[0].messages.at(-1).content).slots.length, 8);
      for (const body of bodies) {
        assert.equal(body.tools, undefined);
        assert.equal(body.messages.length, 2);
        assert.doesNotMatch(JSON.stringify(body), /上轮大段内容/);
        const input = JSON.parse(body.messages.at(-1).content);
        assert.equal(input.prompt, prompt);
      }
      assert.equal(last.artifacts.length, 1);
      assert.equal(last.presentationFiles.length, 1);
      const [output] = last.artifacts;
      const content = await readOfficeBody(output, 10000);
      for (let i = 1; i <= 4; i++) {
        assert.ok(content.includes('试点' + i + '标题'));
        assert.ok(content.includes('试点' + i + '方案'));
      }
      assert.equal(content.split('Intovo 试点小组').length, 5);
      assert.doesNotMatch(content, /\{\{/);
      const zip = await JSZip.loadAsync(fs.readFileSync(output));
      assert.match(await zip.file('ppt/slides/slide4.xml').async('string'), /224488/);
      assert.deepEqual(fs.readFileSync(source), original);
      assert.equal(fs.readdirSync(workspace).filter((file) => file.endsWith('.pptx')).length, 2);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
  test('18. template approval rejects a replaced source and leaves no partial copy', async ({ browser }) => {
    const { workspace, source } = await createTemplate();
    const { orchestrator, session } = orchestrate(
      browser,
      [(messages) => fill(JSON.parse(messages.at(-1).content).slots)],
      { workspace }
    );
    let asked = false;
    orchestrator.authorize = async () => {
      asked = true;
      fs.writeFileSync(source, 'new');
    };
    const last = (
      await orchestrator.sendMessage({ sessionId: session.id, prompt, attachments: [source], mode: 'auto' })
    ).messages.at(-1);
    assert.ok(asked, last.content);
    assert.equal(last.runStatus, 'needs_verification');
    assert.deepEqual(fs.readdirSync(workspace), [path.basename(source)]);
  });
  test('18. file URI goes through an isolated read with no tools or history, unsupported and internal links never dispatch actions', async ({
    browser
  }) => {
    const workspace = fs.mkdtempSync(path.join(scratch, 'linked-'));
    const file = path.join(workspace, '现场 记录.md');
    fs.writeFileSync(file, 'A12 工站已更换轴承。');
    const { orchestrator, session, run } = orchestrate(browser, [], { workspace });
    let calls = 0;
    orchestrator.modelRouter.streamChatWithTools = async (config, messages, tools, delta) => {
      calls++;
      assert.equal(config.modelMode, 'bundled');
      assert.equal(messages.length, 2);
      assert.deepEqual(tools, []);
      const data = JSON.parse(messages.at(-1).content);
      assert.equal(data.excerpt, 'A12 工站已更换轴承。');
      delta('已更换轴承');
      return {
        content: '已更换轴承',
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        bundled: true
      };
    };
    await run('auto', pathToFileURL(file).href);
    const reply = session.messages.at(-1);
    assert.equal(reply.runStatus, 'answered', reply.content);
    assert.match(reply.content, /已更换轴承/);
    for (const url of [
      'https://127.0.0.1/',
      'file:///etc/hosts',
      'custom-app://document/123',
      'https://user:password@example.test/'
    ]) {
      await run('auto', url);
      assert.match(session.messages.at(-1).content, /未能读取|无法直接读取|暂不直接打开/, url);
    }
    assert.equal(calls, 1);
  });
};
