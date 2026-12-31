const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async function checkLivePresentation({
  root,
  scratch,
  browser,
  orchestrate,
  offlineModelStatus,
  stopOfflineModels,
  inspectOfficeFile
}) {
  process.env.PETPILOT_WORKSPACE_ROOT = root;
  const model = offlineModelStatus();
  assert(model.textReady, '先准备内置推理模型。');
  const workspace = fs.mkdtempSync(path.join(scratch, 'presentation-'));
  const task = orchestrate(browser, null, {
    workspace,
    ai: { provider: 'openai', modelMode: 'bundled', mainModel: model.textModel, apiKey: '' }
  });
  try {
    const prompt =
      process.env.INTOVO_PPT_PROMPT ||
      '为新员工制作一份 6 页的仓库盘点培训 PPT，说明盘点前准备、异常处理和复核。';
    const reply = (await task.run('auto', prompt)).messages.at(-1);
    console.log(
      reply.runStatus,
      reply.content.slice(-350),
      reply.durationMs,
      reply.usage?.totalTokens,
      reply.toolCalls?.map((c) => c.name)
    );
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.equal(reply.artifacts?.length, 1);
    const [file] = reply.artifacts;
    const read = await inspectOfficeFile(file);
    if (!process.env.INTOVO_PPT_PROMPT) {
      assert.equal(reply.toolCalls.filter((c) => c.name === 'export_office_document').length, 1);
      assert.equal(read.slideCount, 6);
    }
    assert(read.slideCount >= 2);
    for (let i = 1; i <= read.slideCount; i++) {
      const slide = await inspectOfficeFile(file, { slide: i });
      assert(slide.paragraphs.length >= (i === 1 ? 1 : 3));
      console.log(i, slide.paragraphs[0].text.slice(0, 80));
    }
    if (!process.env.INTOVO_PPT_PROMPT || process.env.INTOVO_PPT_REVISE) {
      const bytes = fs.readFileSync(file);
      const edit = (await task.run('auto', '把第2页的标题改成「盘点前的三项准备」，保留原稿。')).messages.at(
        -1
      );
      console.log(
        'Edit',
        edit.runStatus,
        edit.durationMs,
        edit.usage?.totalTokens,
        edit.toolCalls?.map((c) => [c.name, c.status]),
        edit.content.slice(0, 160)
      );
      assert.equal(edit.runStatus, 'completed');
      const [copy] = edit.artifacts;
      assert.notEqual(copy, file);
      assert(fs.readFileSync(file).equals(bytes));
      assert.equal((await inspectOfficeFile(copy, { slide: 2 })).paragraphs[0].text, '盘点前的三项准备');
      assert.equal((await inspectOfficeFile(copy)).slideCount, read.slideCount);
      const preview = (await task.run('auto', '预览刚才的 PPT 第2页')).messages.at(-1);
      assert.deepEqual(preview.artifacts, [copy]);
      assert.equal(preview.presentationFiles[0].slide, 2);
      assert.equal(preview.toolCalls?.length ?? 0, 0);
      console.log('Preview', preview.runStatus, preview.durationMs);
    }
    if (!process.env.INTOVO_PPT_PROMPT) {
      // Keep the source content fixed so the live rewrite is scored against known facts.
      const lines = [
        '发现差异立即记录并上报主管确认原因。',
        '未完成复核之前，严禁调整原始凭证。',
        '预算上限为 1.5 万元，必须由王芳负责审核。',
        '在工作正式开始之前，请提前将工作所需的全部资料准备齐全。'
      ];
      const fixture = ['# 内部核对流程', '## 异常处置', ...lines.map((s) => '- ' + s)].join('\n');
      const seed = orchestrate(browser, [fixture], { workspace });
      const session = await seed.run('auto', '做一份 2 页的内部核对流程 PPT，预算上限 1.5 万元。');
      const first = session.messages.at(-1);
      assert.equal(first.runStatus, 'completed', first.content);
      const bytes = fs.readFileSync(first.artifacts[0]);
      const local = orchestrate(browser, null, {
        session,
        workspace,
        ai: { provider: 'openai', modelMode: 'bundled', mainModel: model.textModel, apiKey: '' }
      });
      const revised = (
        await local.run('auto', '把第2页正文写得更简洁，保留「原始凭证」和「王芳」')
      ).messages.at(-1);
      assert.equal(revised.runStatus, 'completed', revised.content);
      assert.equal(revised.bundledInference, true);
      assert.equal(
        revised.toolCalls.filter((c) => c.name === 'office_file' && c.args.action === 'patch').length,
        1
      );
      const checked = await inspectOfficeFile(revised.artifacts[0], { slide: 2 });
      const after = checked.paragraphs.slice(1, 5).map((p) => p.text);
      assert.match(after[0], /记录.*上报主管/);
      assert.match(after[1], /未完成.*严禁.*原始凭证/);
      assert.match(after[2], /上限.*1\.5\s*万元.*王芳/);
      assert(after.join('').length < lines.join('').length);
      assert(fs.readFileSync(first.artifacts[0]).equals(bytes));
      console.log('Controlled rewrite with bundled inference', revised.durationMs, JSON.stringify(after));
    }
    if (process.env.INTOVO_PPT_OUTPUT)
      fs.copyFileSync(file, process.env.INTOVO_PPT_OUTPUT, fs.constants.COPYFILE_EXCL);
  } finally {
    stopOfflineModels();
  }
};
