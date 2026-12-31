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
    if (process.env.INTOVO_PPT_OUTPUT)
      fs.copyFileSync(file, process.env.INTOVO_PPT_OUTPUT, fs.constants.COPYFILE_EXCL);
  } finally {
    stopOfflineModels();
  }
};
