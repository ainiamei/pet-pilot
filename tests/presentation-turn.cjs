const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const JSZip = require('jszip');

const text = [
  '# 运营月报',
  '## 交付进度',
  '- 华东区域如期交付',
  '- 华北区域等待验收',
  '> 说明验收责任人',
  '## 交付风险',
  '- 第二批物料进度滞后',
  '- 仓库可优先调拨现货',
  '## 下月安排',
  '- 采购部核对发货日期',
  '- 运营跟进退换货情况'
].join('\n');

module.exports = ({
  test,
  scratch,
  orchestrate,
  inspectOfficeFile,
  patchOfficeFile,
  presentationRequest
}) => {
  const folder = () => fs.mkdtempSync(path.join(scratch, 'ppt-'));
  const prompt = '请帮我做一份 4 页的运营月报 PPT，给总经理汇报。';
  test('6. OpenAI-compatible SSE retries an incomplete tool frame and exports only the recovered body', async ({
    browser
  }) => {
    const requests = [];
    const server = require('node:http').createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push(JSON.parse(Buffer.concat(chunks)));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const frame = (delta, finish_reason) =>
        res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
      if (requests.length === 1) {
        frame(
          {
            tool_calls: [
              {
                index: 0,
                id: 'bad',
                function: { name: 'export_office_document', arguments: '{"title":"运营月报"' }
              }
            ]
          },
          null
        );
        res.end();
      } else {
        frame({ role: 'assistant', content: text.slice(0, 14) }, null);
        frame({ content: text.slice(14) }, 'stop');
        res.end('data: [DONE]\n\n');
      }
    });
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    try {
      const task = orchestrate(browser, null, {
        workspace: folder(),
        ai: {
          provider: 'openai',
          apiKey: 'local-test-only',
          modelMode: 'configured',
          mainModel: 'fixture-writer',
          baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1'
        }
      });
      const result = (await task.run('auto', prompt)).messages.at(-1);
      assert.equal(result.runStatus, 'completed', result.content);
      assert.equal(requests.length, 2);
      assert(
        requests.every(
          (body) =>
            body.stream &&
            !body.tools?.length &&
            body.messages.length === 2 &&
            body.model === 'fixture-writer'
        )
      );
      assert.equal(result.toolCalls.length, 1);
      assert.equal((await inspectOfficeFile(result.artifacts[0])).slideCount, 4);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
  test('6. partial tools and empty decks cannot escape into a presentation or trigger a second write', async ({
    browser
  }) => {
    const workspace = folder();
    const attempts = [];
    const task = orchestrate(
      browser,
      [
        (messages, tools) => {
          attempts.push({ messages, tools });
          return [['export_office_document', { title: '空白', outputPath: 'escape.pptx', format: 'pptx' }]];
        },
        (messages, tools) => {
          attempts.push({ messages, tools });
          return '</parameter>\n</function>\n</tool_call>';
        },
        (messages, tools) => {
          attempts.push({ messages, tools });
          return text;
        }
      ],
      { workspace }
    );
    const reply = (await task.run('auto', prompt)).messages.at(-1);
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.equal(attempts.length, 3);
    assert(
      attempts.every(
        ({ messages, tools }) =>
          !tools.length && messages.length === 2 && messages.at(-1).content.includes(prompt)
      )
    );
    assert.doesNotMatch(reply.content, /tool_call|parameter|function/);
    assert.deepEqual(
      reply.toolCalls.map((t) => [t.name, t.status]),
      [['export_office_document', 'done']]
    );
    assert.equal(reply.artifacts.length, 1);
    const [file] = reply.artifacts;
    assert.equal(file, path.join(workspace, '运营月报.pptx'));
    assert.deepEqual(
      fs.readdirSync(workspace).filter((s) => s.endsWith('.pptx')),
      ['运营月报.pptx']
    );
    const deck = await inspectOfficeFile(file);
    assert.equal(deck.slideCount, 4);
    const zip = await JSZip.loadAsync(fs.readFileSync(file));
    assert.match(await zip.file('ppt/notesSlides/notesSlide2.xml').async('string'), /说明验收责任人/);
    const page = await inspectOfficeFile(file, { slide: 2 });
    assert.equal(page.paragraphs[1].text, '华东区域如期交付');
    const copy = path.join(workspace, '修订版.pptx');
    await patchOfficeFile(file, copy, [
      { slide: 2, paragraph: 2, from: '华东区域如期交付', to: '华东区域已验收' }
    ]);
    assert.equal((await inspectOfficeFile(copy, { slide: 2 })).paragraphs[1].text, '华东区域已验收');
  });
  test('6. interrupted drafts retry as text and leave same-name presentations untouched', async ({
    browser
  }) => {
    const workspace = folder();
    const baseline = path.join(workspace, '运营月报.pptx');
    fs.writeFileSync(baseline, 'old');
    const task = orchestrate(
      browser,
      [
        () => {
          throw Object.assign(Error('truncated'), { streamInterrupted: true });
        },
        text
      ],
      { workspace }
    );
    const reply = (await task.run('auto', prompt)).messages.at(-1);
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.equal(fs.readFileSync(baseline, 'utf8'), 'old');
    assert.deepEqual(reply.artifacts, [path.join(workspace, '运营月报-2.pptx')]);
  });
  test('6. explicit names, page targets and approval still belong to the task executor', async ({
    browser
  }) => {
    const workspace = folder();
    const task = orchestrate(browser, [text.replace('## 下月安排', '# 下月安排'), text], { workspace });
    const reply = (await task.run('auto', prompt + ' 保存为 report.pptx')).messages.at(-1);
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.deepEqual(reply.artifacts, [path.join(workspace, 'report.pptx')]);
    const restricted = orchestrate(browser, [text], {
      workspace,
      ai: { sandboxMode: 'read-only', approvalPolicy: 'never' }
    });
    const result = (await restricted.run('auto', prompt)).messages.at(-1);
    assert.notEqual(result.runStatus, 'completed');
    assert(!fs.existsSync(path.join(workspace, '运营月报.pptx')));
  });
  test('6. unrelated requests and compound tasks are never captured by standalone PPT production', async () => {
    const requirements = { outputs: [], minimumOutputs: 0, effects: [], preserve: [] };
    for (const question of [
      '如何写一份 PPT？',
      '不要生成 PPT，只需要大纲。',
      '写一个生成 PPT 的脚本',
      '编辑已有的 PPT 并发给老板',
      '写一个演示文稿并导出 Excel',
      '基于附件制作 PPT',
      '帮我做 2 份 PPT',
      '生成 PPT 配上图表',
      '帮我写一份上面的材料的PPT'
    ])
      assert.equal(presentationRequest(question, requirements), undefined, question);
    assert.equal(
      presentationRequest('帮我写一个 关于 当前大模型最前沿技术的分享 ppt  我需要给老板汇报', requirements)
        ?.query,
      '大模型最前沿技术'
    );
    assert.equal(
      presentationRequest('帮我写一个关于公司内部近期项目进度的PPT', requirements)?.query,
      undefined
    );
  });
  test('6. dated research stays on the right slides and unsupported metrics are removed', async ({
    browser
  }) => {
    const workspace = folder();
    const realFetch = global.fetch;
    const urls = [];
    global.fetch = async (input) => {
      const url = new URL(input);
      urls.push(url.href);
      const item = (host, day, path) =>
        '<item><title>Introducing ' +
        (host === 'openai.com' ? 'Codex' : 'Gemini') +
        ' agents</title><description>Test model agents can help during supervised experiments and reach 87% of the estimated performance ceiling.</description><link>https://' +
        host +
        '/' +
        path +
        '</link><pubDate>' +
        day.toUTCString() +
        '</pubDate></item>';
      return new Response(
        '<rss><channel>' +
          item('invalid.example', new Date(), 'bad-origin') +
          item(url.host, new Date(0), 'old') +
          item(url.host, new Date(), 'report') +
          '</channel></rss>'
      );
    };
    try {
      const body = [
        '# 大模型前沿技术',
        '## 研究人员监督实验',
        '- Codex 支持需要人工审核的实验',
        '- 可以逐条核对实验中的决定',
        '- 实验耗时缩短 90%',
        '- 该方法显著提升工作效率',
        '> 出现分歧时由研究人员核对',
        '## 试用辅助研究工具',
        '- Gemini 可在人工监督下协助实验',
        '- 用相同的任务比较差错情况',
        '- 达到性能上限的 87%',
        '> 实测显示结果可信',
        '- 采用 GPT-99 进一步提高效率',
        '## 试点建议',
        '- 先选取公开的实验记录',
        '- 对照人工复核的结果'
      ].join('\n');
      const task = orchestrate(browser, [body.replace('Codex', 'Gemini'), body], { workspace });
      const response = (
        await task.run('auto', '帮我写一个 关于 当前大模型最前沿技术的分享 ppt  我需要给老板汇报')
      ).messages.at(-1);
      assert.equal(response.runStatus, 'completed', response.content);
      assert.deepEqual(
        response.toolCalls.map((c) => c.name),
        ['web_search_and_read', 'export_office_document']
      );
      assert.equal(urls.length, 2);
      assert(urls.every((url) => !new URL(url).search));
      const [file] = response.artifacts;
      const archive = await JSZip.loadAsync(fs.readFileSync(file));
      for (const [index, host] of [
        [2, 'openai.com'],
        [3, 'blog.google']
      ]) {
        const notes = await archive.file('ppt/notesSlides/notesSlide' + index + '.xml').async('string');
        const page = await archive.file('ppt/slides/slide' + index + '.xml').async('string');
        assert(page.includes(host));
        if (index === 3) assert.match(page, /预估性能上限的 87%/);
        assert(notes.includes('https://' + host + '/report'));
        assert.doesNotMatch(notes + page, /bad-origin|\/old|90%|GPT-99|显著提升|实测显示/);
      }
    } finally {
      global.fetch = realFetch;
    }
  });
  test('6. slide edits and previews follow actual chat deliveries without another model call', async ({
    browser
  }) => {
    const workspace = folder();
    const run = orchestrate(browser, [text], { workspace });
    const start = (await run.run('auto', prompt)).messages.at(-1);
    assert.equal(start.presentationFiles?.length, 1);
    const [src] = start.artifacts;
    const before = fs.readFileSync(src);
    const edited = (await run.run('auto', '把第2页的标题改成「本月交付情况」，保留原稿。')).messages.at(-1);
    assert.equal(edited.runStatus, 'completed', JSON.stringify([edited.content, edited.toolCalls]));
    const [copy] = edited.artifacts;
    assert.notEqual(src, copy);
    assert(before.equals(fs.readFileSync(src)));
    assert.deepEqual(
      edited.toolCalls.map((c) => [c.name, c.args.action, c.status]),
      [
        ['office_file', 'inspect', 'done'],
        ['office_file', 'patch', 'done']
      ]
    );
    assert.equal((await inspectOfficeFile(copy, { slide: 2 })).paragraphs[0].text, '本月交付情况');
    const preview = (await run.run('auto', '预览刚才的 PPT 第2页')).messages.at(-1);
    assert.equal(preview.runStatus, 'completed', preview.content);
    assert.deepEqual(preview.artifacts, [copy]);
    assert.equal(preview.presentationFiles[0].slide, 2);
    assert.equal(preview.toolCalls?.length ?? 0, 0);
  });
  test('6. a page selected in chat stays bound to that delivery across revisions and filename collisions', async ({
    browser
  }) => {
    const workspace = folder();
    const task = orchestrate(browser, [text], { workspace });
    const run = async (request) => (await task.run('auto', request)).messages.at(-1);
    const first = await run(prompt);
    const [src] = first.artifacts;
    const before = fs.readFileSync(src);
    const title = await run('修改《运营月报.pptx》第 2 页，标题改成「修订后的进度」');
    assert.equal(title.runStatus, 'completed', title.content);
    const changed = await run('修改《运营月报.pptx》第 2 页，把「华东区域如期交付」改成「东部已经验收」');
    assert.equal(changed.runStatus, 'completed', changed.content);
    assert.deepEqual(changed.artifacts, [path.join(workspace, '运营月报-修订-2.pptx')]);
    const page = async (file) => (await inspectOfficeFile(file, { slide: 2 })).paragraphs.map((p) => p.text);
    assert.deepEqual((await page(changed.artifacts[0])).slice(0, 3), [
      '交付进度',
      '东部已经验收',
      '华北区域等待验收'
    ]);
    assert.deepEqual((await page(title.artifacts[0])).slice(0, 2), ['修订后的进度', '华东区域如期交付']);
    assert(before.equals(fs.readFileSync(src)));
    const missing = await run('预览第8页');
    assert.notEqual(missing.runStatus, 'completed');
    assert.match(missing.content, /4 页/);
  });
  test('6. rewriting one slide exposes only its text and rejects unsupported metrics before retry', async ({
    browser
  }) => {
    const workspace = folder();
    let attempts = 0;
    const draft = (messages, tools) => {
      assert.deepEqual(tools, []);
      assert.match(messages.at(-1).content, /华东区域/);
      assert.doesNotMatch(messages.at(-1).content, /下月安排|说明验收责任人/);
      return ++attempts === 1 ? '华东完成90%\n华北待验收' : '华东如期交付\n华北待验收';
    };
    const task = orchestrate(browser, [text, draft, draft], { workspace });
    const [src] = (await task.run('auto', prompt)).messages.at(-1).artifacts;
    const before = fs.readFileSync(src);
    const result = (await task.run('auto', '把第2页改得更简洁')).messages.at(-1);
    assert.equal(result.runStatus, 'completed', result.content);
    assert.equal(attempts, 2);
    const [copy] = result.artifacts;
    const page = await inspectOfficeFile(copy, { slide: 2 });
    assert.deepEqual(
      page.paragraphs.slice(0, 3).map((p) => p.text),
      ['交付进度', '华东如期交付', '华北待验收']
    );
    const zip = await JSZip.loadAsync(fs.readFileSync(copy));
    assert.match(await zip.file('ppt/notesSlides/notesSlide2.xml').async('string'), /说明验收责任人/);
    assert(before.equals(fs.readFileSync(src)));
  });
  test('6. version changes, duplicate matches and occupied output paths never publish a revision', async ({
    browser
  }) => {
    for (const scenario of ['replaced', 'raced', 'occupied', 'ambiguous']) {
      const workspace = folder();
      const output = path.join(workspace, '运营月报-修订.pptx');
      const src = path.join(workspace, '运营月报.pptx');
      const replace = () => {
        fs.renameSync(src, src + '.bak');
        fs.copyFileSync(src + '.bak', src);
      };
      const task = orchestrate(browser, [text], {
        workspace,
        onPresenceChange: ({ statusText }) => {
          if (!statusText?.includes('正在核对修改内容')) return;
          if (scenario === 'occupied') fs.writeFileSync(output, 'occupied');
          if (scenario === 'raced') replace();
        }
      });
      const first = (await task.run('auto', prompt)).messages.at(-1);
      assert.equal(first.runStatus, 'completed');
      const before = fs.readFileSync(src);
      if (scenario === 'replaced') replace();
      const result = (
        await task.run(
          'auto',
          scenario === 'ambiguous' ? '把第2页的「区域」改成「区」' : '把第2页标题改成「新标题」'
        )
      ).messages.at(-1);
      assert.notEqual(result.runStatus, 'completed', scenario + result.content);
      assert(!result.artifacts?.length);
      assert(result.toolCalls?.every((c) => c.name === 'office_file'));
      assert(before.equals(fs.readFileSync(src)));
      if (scenario === 'occupied') assert.equal(fs.readFileSync(output, 'utf8'), 'occupied');
      else assert(!fs.existsSync(output));
      if (scenario === 'raced') assert(fs.existsSync(src + '.bak'));
    }
  });
  test('6. missing research is visible, no bogus search citations or empty success', async ({ browser }) => {
    const workspace = folder();
    const task = orchestrate(browser, [text], { workspace });
    const draft = (await task.run('auto', '帮我做一份公司内部最新的运营月报 PPT')).messages.at(-1);
    assert.equal(draft.runStatus, 'partially_completed', draft.content);
    assert.match(draft.content, /草稿/);
    assert.equal(draft.toolCalls.length, 1);
    const failed = orchestrate(browser, ['# 标题', '## 空页', '已完成，请查收'], { workspace: folder() });
    const bad = (await failed.run('auto', prompt)).messages.at(-1);
    assert.notEqual(bad.runStatus, 'completed');
    assert(!bad.artifacts?.length);
    assert(!bad.toolCalls?.some((c) => c.name === 'export_office_document'));
  });
};
