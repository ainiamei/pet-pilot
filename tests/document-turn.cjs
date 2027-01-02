const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const JSZip = require('jszip');

module.exports = ({
  test,
  scratch,
  orchestrate,
  documentTurn,
  readOfficeBody,
  readPdfBody,
  exportMarkdownDocument,
  prepareFileOutput,
  verifyTaskChecks,
  executeBuiltinTool,
  verifyDraft
}) => {
  const prompt =
    '请写一份《样品交付会议纪要》并保存为 Word 文件 会议纪要.docx。会议决定先做20套样品，林岚负责在4月10日前完成打样，周宁负责在4月12日前验收。分成会议决定和行动项两节，不要编造其他信息。';
  const body =
    '# 样品交付会议纪要\n## 会议决定\n先做20套样品。\n## 行动项\n|负责人|日期|任务|\n|---|---|---|\n|林岚|4月10日前|打样|\n|周宁|4月12日前|验收|';
  const notice =
    '帮我写一份简短的仓库盘点通知，保存为 盘点通知.pdf。必须写清4月18日14点在南仓集合，携带盘点表，联系人周宁。';
  const content = '# 仓库盘点通知\n\n请于4月18日14点在南仓集合，携带盘点表。\n\n联系人：周宁。';
  const contract = { outputs: [], minimumOutputs: 0, effects: [], preserve: [] };
  const dir = () => fs.mkdtempSync(path.join(scratch, 'paper-'));
  const diagnose = (reply) =>
    JSON.stringify([
      reply.content,
      reply.toolCalls?.map((t) => [t.name, t.status, String(t.result).slice(0, 143)])
    ]);
  test('6. document delivery retries missing names and dates before publishing an editable Word table', async ({
    browser
  }) => {
    const workspace = dir();
    const trial = orchestrate(
      browser,
      [
        (_messages, tools) => {
          assert.deepEqual(tools, []);
          return body.replace('周宁', '张三').replace('4月12日', '4月13日');
        },
        (messages, tools) => {
          assert.deepEqual(tools, []);
          assert.match(messages.at(-1).content, /请在正文逐字保留.*4月12日.*周宁/u);
          assert.equal(fs.readdirSync(workspace).length, 0);
          return body;
        }
      ],
      { workspace }
    );
    const reply = (await trial.run('auto', prompt.replace('分成会议决定和行动项两节，', ''))).messages.at(-1);
    assert.equal(reply.runStatus, 'completed', diagnose(reply));
    const file = path.join(workspace, '会议纪要.docx');
    assert.deepEqual(reply.artifacts, [file]);
    assert.deepEqual(
      reply.toolCalls.map((t) => t.name),
      ['export_office_document']
    );
    const zip = await JSZip.loadAsync(fs.readFileSync(file), { checkCRC32: true });
    const xml = await zip.file('word/document.xml').async('string');
    assert.equal(xml.match(/<w:tr>/gu)?.length, 3);
    const text = await readOfficeBody(file, 4096);
    assert.match(text, /20套.*林岚.*4月10日.*打样.*周宁.*4月12日.*验收/su);
    assert.doesNotMatch(text, /张三|4月13日|\|/u);
    await assert.rejects(
      verifyDraft(fs.readFileSync(file), 'docx', '样品交付会议纪要', ['林岚', '林岚']),
      /缺少正文/u
    );
  });
  test('6. document delivery accepts only section assignments and preserves the exact owner, task and date', async ({
    browser
  }) => {
    const workspace = dir();
    const trial = orchestrate(
      browser,
      [
        'S1|1\nS2|2\nS2|2',
        'S1|1\nS2|2\nS3|2\n签署确认',
        (messages, tools) => {
          assert.deepEqual(tools, []);
          assert.match(messages.at(-1).content, /S3.*周宁负责在4月12日前验收/u);
          assert.deepEqual(fs.readdirSync(workspace), []);
          return 'S1|1\nS2|2\nS3|2';
        }
      ],
      { workspace }
    );
    const reply = (await trial.run('auto', prompt)).messages.at(-1);
    assert.equal(reply.runStatus, 'completed', diagnose(reply));
    const actual = await readOfficeBody(reply.artifacts[0], 4096);
    assert.deepEqual(actual.trim().split('\n'), [
      '样品交付会议纪要',
      '会议决定',
      '会议决定先做20套样品。',
      '行动项',
      '• 林岚负责在4月10日前完成打样。',
      '• 周宁负责在4月12日前验收。'
    ]);
  });
  test('6. document delivery opens a real standalone PDF and rejects truncation, renamed text and fabricated page markers', async ({
    browser
  }) => {
    const workspace = dir();
    const trial = orchestrate(browser, [content], { workspace });
    const reply = (await trial.run('auto', notice)).messages.at(-1);
    assert.equal(reply.runStatus, 'completed', diagnose(reply));
    const file = path.join(workspace, '盘点通知.pdf');
    assert.deepEqual(reply.artifacts, [file]);
    assert.match((await readPdfBody(file)).replace(/\s/gu, ''), /4月18日14点.*南仓.*盘点表.*周宁/u);
    const bytes = fs.readFileSync(file);
    await assert.rejects(verifyDraft(bytes, 'pdf', '仓库盘点通知', ['不存在的段落']), /缺少正文/u);
    const other = path.join(workspace, 'bad.PDF');
    const check = await prepareFileOutput(other);
    for (const invalid of [
      content,
      bytes.subarray(0, bytes.length - 21),
      '%PDF-1.7\n/Type /Page\nstartxref\n123\n%%EOF\n'
    ]) {
      fs.writeFileSync(other, invalid);
      assert.deepEqual(await verifyTaskChecks([check], browser), [false]);
    }
  });
  test('6. document delivery renders one draft into both formats and keeps existing documents intact', async ({
    browser
  }) => {
    const workspace = dir();
    fs.writeFileSync(path.join(workspace, '仓库盘点通知.docx'), 'original');
    const trial = orchestrate(browser, [content], { workspace });
    const reply = (
      await trial.run(
        'auto',
        '请写一份仓库盘点通知，同时生成 Word 和 PDF。4月18日14点在南仓集合，携带盘点表，联系人周宁。'
      )
    ).messages.at(-1);
    assert.equal(reply.runStatus, 'completed', diagnose(reply));
    assert.equal(reply.artifacts.length, 2);
    assert.equal(fs.readFileSync(path.join(workspace, '仓库盘点通知.docx'), 'utf8'), 'original');
    const word = await readOfficeBody(path.join(workspace, '仓库盘点通知-2.docx'), 4096);
    const pdf = await readPdfBody(path.join(workspace, '仓库盘点通知.pdf'));
    for (const text of [word, pdf])
      assert.match(text.replace(/\s/gu, ''), /4月18日14点.*南仓.*盘点表.*周宁/u);
    assert.deepEqual(
      reply.toolCalls.map((t) => t.name),
      ['export_office_document', 'export_office_document']
    );
  });
  test('6. document delivery never dispatches writer tool calls or accepts a title instead of body text', async ({
    browser
  }) => {
    const workspace = dir();
    const bad = [['write_file', { path: 'outside.txt', content: 'forbidden' }]];
    const trial = orchestrate(browser, [bad, '# 仓库盘点通知\n## 进度', '仅供参考，未提供数据。'], {
      workspace
    });
    const reply = (await trial.run('auto', notice)).messages.at(-1);
    assert.notEqual(reply.runStatus, 'completed', diagnose(reply));
    assert.deepEqual(fs.readdirSync(workspace), []);
    for (const format of ['docx', 'pdf']) {
      for (const markdown of ['', '# 纪要\n## 工作安排', '纪要']) {
        const outputPath = path.join(workspace, 'empty.' + format);
        const result = await exportMarkdownDocument({ format, title: '纪要', markdown, outputPath });
        assert.equal(result.ok, false);
        assert.equal(fs.existsSync(outputPath), false);
      }
    }
    for (const name of ['write_file', 'edit_file']) {
      const result = await executeBuiltinTool(
        name,
        { path: 'trap.Pdf', content: 'body' },
        { signal: new AbortController().signal, currentCwd: workspace }
      );
      assert.equal(result.outcome, 'blocked');
    }
    assert.deepEqual(fs.readdirSync(workspace), []);
  });
  test('6. document delivery checks the last page of a long PDF and rejects a different valid replacement', async ({
    browser
  }) => {
    const workspace = dir();
    const outputPath = path.join(workspace, 'long.pdf');
    const check = await prepareFileOutput(outputPath);
    const paragraphs = Array.from(
      { length: 94 },
      (_, i) => '项目 ' + (i + 1) + ' 的负责人须在北门检查出入登记并核对车辆信息。'
    );
    const result = await exportMarkdownDocument({
      format: 'pdf',
      title: '交接事项',
      markdown: paragraphs.join('\n\n'),
      outputPath,
      exclusive: true
    });
    assert.equal(result.ok, true, result.error);
    assert.ok(result.proof);
    const proof = { ...check, content: result.proof };
    assert.deepEqual(await verifyTaskChecks([proof], browser), [true]);
    const actual = (await readPdfBody(outputPath)).replace(/\s+/gu, '');
    assert.ok(actual.endsWith(paragraphs.at(-1).replace(/\s+/gu, '')), actual.slice(-80));
    const original = fs.readFileSync(outputPath);
    const changed = await exportMarkdownDocument({
      format: 'pdf',
      title: '交接事项',
      markdown: paragraphs.slice(0, -1).join('\n\n'),
      outputPath
    });
    assert.equal(changed.ok, true, changed.error);
    assert.notDeepEqual(fs.readFileSync(outputPath), original);
    assert.deepEqual(await verifyTaskChecks([check, proof], browser), [true, false]);
  });
  test('6. document delivery rejects a legacy title and timestamp as well as real DOCX containers without text', async ({
    browser
  }) => {
    const workspace = dir();
    const outputPath = path.join(workspace, 'legacy.docx');
    const check = await prepareFileOutput(outputPath);
    const response = await exportMarkdownDocument({
      format: 'docx',
      title: '交接事项',
      markdown: '周五请到北门领取样品',
      outputPath
    });
    assert.equal(response.ok, true, response.error);
    const zip = await JSZip.loadAsync(fs.readFileSync(outputPath));
    for (const paragraphs of [[], ['交接事项', '由 Intovo 生成 · 1/2/2027, 2:17:14 PM']]) {
      zip.file(
        'word/document.xml',
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
          paragraphs.map((p) => '<w:p><w:r><w:t>' + p + '</w:t></w:r></w:p>').join('') +
          '</w:body></w:document>'
      );
      fs.writeFileSync(outputPath, await zip.generateAsync({ type: 'nodebuffer' }));
      assert.deepEqual(await verifyTaskChecks([check], browser), [false]);
    }
  });
  test('6. document delivery protects a concurrently created file and cancels publication after rendering', async () => {
    const workspace = dir();
    for (const format of ['docx', 'pdf']) {
      const outputPath = path.join(workspace, 'race.' + format);
      const opts = {
        format,
        title: '交接事项',
        markdown: '周五请到北门领取样品',
        outputPath,
        exclusive: true
      };
      const result = await exportMarkdownDocument({
        ...opts,
        verifySources: () => fs.writeFileSync(outputPath, 'other', { flag: 'wx' })
      });
      assert.equal(result.ok, false);
      assert.equal(fs.readFileSync(outputPath, 'utf8'), 'other');
      fs.unlinkSync(outputPath);
      const stop = new AbortController();
      stop.abort();
      assert.equal((await exportMarkdownDocument({ ...opts, signal: stop.signal })).ok, false);
      assert.deepEqual(fs.readdirSync(workspace), []);
    }
  });
  test('6. document delivery defers edits, other tasks, sources and path choices to the full agent', async () => {
    for (const request of [
      '如何写一份 PDF 文件？',
      '请生成一份 Word 并发给小林',
      '请读取合同，修改 Word 文档',
      '根据附件制作 Word',
      '不要生成 PDF，只介绍格式',
      '请写一个 PDF 或者 Word',
      '用脚本写入 Word 文件',
      '请把刚才的回答整理成 PDF',
      '请制作财务 PPT 并导出为 PDF',
      '帮我写一份报告，保存到桌面为 Word',
      '请写一个 PDF 存为 ~/report.pdf',
      '请生成两个独立的 Word 文件',
      '怎样写 PDF？',
      '写一个密码管理器 Password',
      '实现 Word 导出工具'
    ])
      assert.equal(documentTurn(request, contract, scratch), undefined, request);
  });
};
