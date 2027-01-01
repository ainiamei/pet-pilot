const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Replay a draft from a real bundled-model failure. Only the first answer is
// fixed. The correction must come from the local model and survive OOXML readback.
async function verifyTutorialRepair(trial, readPresentation) {
  const original = [
    '# 手机摄影入门',
    '## 构图',
    '- 三分法构图把主体放在交叉点，画面更平衡自然。',
    '- 引导线利用街道或栏杆，把视线引向拍摄对象。',
    '> 先找交叉点，再观察有没有引导线。',
    '## 用光',
    '- 逆光拍摄突出轮廓，适合表现剪影。',
    '- 侧光拍摄纹理明显，适合展示物体细节。',
    '## 对焦',
    '- 点击屏幕主体，手机自动对焦并锁定。',
    '- 长按屏幕主体，手机自动调整曝光和清晰度。',
    '- 对焦失败时画面模糊，需重新选择清晰区域。',
    '> 拍远处物体时，手指轻点屏幕确认焦点位置。',
    '## 成片检查',
    '- 放大查看细节，确认对焦是否准确清晰。',
    '- 检查光线是否均匀，避免过曝或欠曝问题。'
  ].join('\n');
  const router = trial.orchestrator.modelRouter;
  const infer = router.streamChatWithTools.bind(router);
  let attempts = 0;
  router.streamChatWithTools = async (...args) => {
    if (++attempts === 1)
      return {
        content: original,
        toolCalls: [],
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
      };
    assert.deepEqual(args[2], []);
    const request = args[1].at(-1).content;
    assert.match(request, /只重写第 4 页「对焦」/);
    assert.doesNotMatch(request, /自动对焦并锁定|长按屏幕|三分法|重新输出完整/);
    return infer(...args);
  };
  const result = (
    await trial.run('auto', '给初学者做一份 5 页的手机摄影入门 PPT，讲清构图、用光、对焦和成片检查。')
  ).messages.at(-1);
  assert.equal(result.runStatus, 'completed', result.content);
  assert.equal(result.bundledInference, true);
  assert(attempts >= 2 && attempts <= 3);
  assert.deepEqual(
    result.toolCalls.map((c) => c.name),
    ['export_office_document']
  );
  const [file] = result.artifacts;
  const { slides } = await readPresentation(file, fs.readFileSync(file));
  assert.equal(slides.length, 5);
  for (const [index, block] of original.split('\n## ').entries()) {
    const line = slides[index].paragraphs.join('');
    if (index === 3) {
      const text = line + (slides[index].notes ?? '');
      assert.match(line.slice(2), /主体|边缘|焦点|清晰|模糊|细节|轮廓/);
      assert.doesNotMatch(text, /长按|半按|自动对焦并锁定|自动调整曝光|轻点屏幕/);
      continue;
    }
    for (const item of block.split('\n')) {
      const expected = item.replace(/^[#>-] /u, '');
      if (item.startsWith('>')) assert.equal(slides[index].notes, expected);
      else assert(line.includes(expected), expected);
    }
  }
  console.log('Bundled tutorial repair', attempts - 1, 'calls', result.durationMs, 'ms');
}

module.exports = async function checkLivePresentation({
  root,
  scratch,
  browser,
  orchestrate,
  offlineModelStatus,
  stopOfflineModels,
  inspectOfficeFile,
  readPresentation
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

    if (!process.env.INTOVO_PPT_PROMPT) {
      // Start with known gaps. All subsequent requests use the real bundled model.
      const pages = [
        ['分组依据', '区分首次体验和回访的用户。', '根据使用场景比较相似的用户。'],
        ['观察指标', '记录用户是否独立完成首次操作。', '核对统计中有没有重复的访问。'],
        ['异常排查', '检查版本之间的记录格式差异。', '回看中断前的操作记录。']
      ];
      const preserved = '请听众举一个不宜直接比较的用户群体。';
      const markdown = [
        '# 新手引导分析',
        ...pages.flatMap(([title, ...points], i) => [
          '## ' + title,
          ...points.map((point) => '- ' + point),
          i === 0 ? '> ' + preserved : i === 1 ? '> 已有 97% 的用户完成。' : ''
        ])
      ].join('\n');
      const trial = orchestrate(browser, null, {
        workspace,
        ai: { provider: 'openai', modelMode: 'bundled', mainModel: model.textModel, apiKey: '' }
      });
      const router = trial.orchestrator.modelRouter;
      const infer = router.streamChatWithTools.bind(router);
      let tries = 0;
      router.streamChatWithTools = async (...args) => {
        tries++;
        if (tries === 1)
          return {
            content: markdown,
            toolCalls: [],
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
          };
        const request = args[1].at(-1).content;
        assert.doesNotMatch(request, /97%|分组依据|重新输出完整/u);
        assert.match(request, /第 [34] 页/u);
        assert.equal(args[2].length, 0);
        return infer(...args);
      };
      const repaired = (
        await trial.run('auto', '为产品团队做一份 4 页新手引导分析 PPT，包含演讲者备注。')
      ).messages.at(-1);
      assert.equal(repaired.runStatus, 'completed', repaired.content);
      assert.equal(repaired.bundledInference, true);
      assert(tries >= 2 && tries <= 3);
      assert.deepEqual(
        repaired.toolCalls.map((c) => c.name),
        ['export_office_document']
      );
      const [output] = repaired.artifacts;
      const deck = await readPresentation(output, fs.readFileSync(output));
      assert.equal(deck.slides.length, 4);
      for (const [index, expected] of pages.entries()) {
        const slide = deck.slides[index + 1];
        assert.deepEqual(slide.paragraphs.slice(0, -1), expected);
        assert(slide.notes?.trim() && !slide.notes.includes('97%'));
      }
      assert.equal(deck.slides[1].notes, preserved);
      console.log(
        'Controlled note repair with bundled inference',
        tries - 1,
        'calls',
        repaired.durationMs,
        'ms'
      );
      await verifyTutorialRepair(
        orchestrate(browser, null, {
          workspace,
          ai: { provider: 'openai', modelMode: 'bundled', mainModel: model.textModel, apiKey: '' }
        }),
        readPresentation
      );
    }
    if (process.env.INTOVO_PPT_OUTPUT)
      fs.copyFileSync(file, process.env.INTOVO_PPT_OUTPUT, fs.constants.COPYFILE_EXCL);
  } finally {
    stopOfflineModels();
  }
};
