const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const JSZip = require('jszip');
const Presentation = require('pptxgenjs');
const { vendorDeck } = require('./vendor-charts.cjs');
const { DOMParser } = require('@xmldom/xmldom');

const { formulaWorkbook, formulaPrompt } = require('./formula-workbook.cjs');
const content = async (zip, name) =>
  new DOMParser().parseFromString(await zip.file(name).async('string'), 'application/xml');
const get = (node, tag) => Array.from(node.getElementsByTagNameNS('*', tag));
const texts = (node, tag) => get(node, tag).map((t) => t.textContent);
const rows = [
  ['月份', '营收（万元）', '完成率'],
  ['1月', '0', '0%'],
  ['2月', '1,257.5', '83.5%'],
  ['3月', '-30', '105%'],
  ['4月', '976', '96%']
];

module.exports = ({
  test,
  scratch,
  orchestrate,
  ActionObservations,
  verifyPresentationPages,
  readPresentation,
  buildWorkbook,
  chartFollowUp,
  presentationRequest
}) => {
  const folder = () => fs.mkdtempSync(path.join(scratch, 'charts-'));
  const pdfBytes = (file, pages) => {
    assert.match(file, /\.pdf$/i);
    const bytes = fs.readFileSync(file);
    const data = bytes.toString('latin1');
    assert.match(data, /^%PDF-/);
    assert.equal(data.match(/\/Type\s*\/Page\b/g)?.length, pages);
    assert.equal(
      data.match(/\/MediaBox\s*\[0\s+0\s+960\s+540\]/g)?.length,
      pages,
      JSON.stringify(data.match(/\/MediaBox.{0,40}/g))
    );
    return bytes;
  };
  test('6. slide PDF accompanies a chart presentation and stays linked to the right version', async ({
    browser
  }) => {
    const task = orchestrate(browser, [], { workspace: folder() });
    const run = async (prompt) => (await task.run('auto', prompt)).messages.at(-1);
    const pair = await run(figuresRequest.replace('行动建议。', '行动建议，同时导出一份 PDF。每页配讲稿。'));
    assert.equal(pair.runStatus, 'completed', pair.content + JSON.stringify(pair.toolCalls));
    assert.equal(pair.artifacts.length, 2, pair.content);
    const [ppt, pdf] = pair.artifacts;
    const original = fs.readFileSync(ppt);
    const printed = pdfBytes(pdf, 4);
    const copy = await run('把刚才那份 PPT 也导出成 PDF。');
    assert.equal(copy.runStatus, 'completed', copy.content);
    assert.equal(copy.artifacts.length, 1);
    assert.notEqual(copy.artifacts[0], pdf);
    pdfBytes(copy.artifacts[0], 4);
    assert.deepEqual(fs.readFileSync(pdf), printed);
    assert.deepEqual(fs.readFileSync(ppt), original);
    await inspectCharts(await run('把华南的销售额改为 105 万元。'));
  });
  test('6. multi-turn deck applies requested PDF to the revised page and data, preserving edit history', async ({
    browser
  }) => {
    const task = orchestrate(browser, [], { workspace: folder() });
    const run = async (p) => (await task.run('auto', p)).messages.at(-1);
    const initial = await run(figuresRequest);
    await inspectCharts(initial);
    const saved = fs.readFileSync(initial.artifacts[0]);
    for (const command of [
      '把华南的销售额从85万元改成105万元，同时导出一份 PDF。',
      '把第 2 页标题改为「各区域表现」，再导出 PDF。'
    ]) {
      const revised = await run(command);
      assert.equal(revised.runStatus, 'completed', revised.content);
      assert.equal(revised.artifacts.length, 2, revised.content);
      assert.equal(revised.slidePdf.sourceId, revised.id);
      const [file, pdf] = revised.artifacts;
      pdfBytes(pdf, 4);
      const result = await readPresentation(file, fs.readFileSync(file));
      assert.deepEqual(result.slides[2].chart.values, [120, 105, 95]);
      if (command.includes('标题')) assert(result.slides[1].paragraphs.includes('各区域表现'));
      assert.deepEqual(fs.readFileSync(initial.artifacts[0]), saved);
    }
    const next = await inspectCharts(await run('把华北的销售额从95万元改成92万元。'));
    assert.deepEqual(next.slides[2].chart.values, [120, 105, 92]);
    assert(next.slides[1].paragraphs.includes('各区域表现'));
  });
  test('6. multi-turn deck stops a stale numerical headline or ranking before either file is written', async ({
    browser
  }) => {
    for (const title of ['销售额合计 900万元', '华东最高的业绩表现', '华东排名第一的销售分析']) {
      const workspace = folder();
      const task = orchestrate(browser, [], { workspace });
      const run = async (p) => (await task.run('auto', p)).messages.at(-1);
      await inspectCharts(await run(figuresRequest));
      await inspectCharts(await run('把第2页标题改为「' + title + '」。'));
      const before = fs.readdirSync(workspace);
      const conflict = await run('把华南的销售额从85万元改成230万元，同时导出一份 PDF。');
      assert.equal(conflict.runStatus, 'answered', conflict.content);
      assert.match(conflict.content, /冲突/);
      assert(!conflict.artifacts?.length);
      assert.deepEqual(fs.readdirSync(workspace), before);
    }
  });
  const ask = async (task, file, prompt) =>
    (
      await task.orchestrator.sendMessage({
        sessionId: task.session.id,
        attachments: [file],
        prompt,
        mode: 'auto'
      })
    ).messages.at(-1);
  const query = '把附件 Excel 做成 4 页可编辑的 PPT，标题为「经营指标」，用折线图展示趋势，不联网。';
  const workbook = () => buildWorkbook([{ name: '月度数据', rows }]);

  const operatingReview =
    '根据下表做一份 7 页的经营复盘 PPT，标题为「经营复盘」，用可编辑柱状图分别展示各项指标，汇总销售额、成本和利润，列出整体利润率，给出行动建议。利润=销售额-成本，利润率=利润÷销售额。\n| 月份 | 销售额（万元） | 成本（万元） |\n| --- | --- | --- |\n| 1月 | 120 | 60 |\n| 2月 | 80 | 88 |\n| 3月 | 200 | 140 |';
  const correction = '把2月的成本从88万元改为68万元，重新计算利润和利润率。';
  const inspectCharts = async (message) => {
    assert.equal(message.runStatus, 'completed', message.content);
    assert.equal(message.artifacts.length, 1);
    const file = message.artifacts[0];
    assert.match(file, /\.pptx$/iu);
    const bytes = fs.readFileSync(file);
    const { slides } = await readPresentation(file, bytes);
    return { file, bytes, slides, charts: slides.flatMap((s) => (s.chart ? [s.chart] : [])) };
  };
  const addScripts = '给刚才的 PPT 每页补一段讲稿。';
  const handNote = '请区域负责人用 2 分钟分享一个客户案例。';
  const memo = (n, text = handNote) => '给第' + n + '页加一句备注「' + text + '」';
  const salesChange = '把华南的销售额从85万元改成105万元。';
  const latest = '我更新了原表，请按最新数据刷新刚才的 PPT，保留标题和备注，同时导出一份 PDF。';
  const updatedRows = [rows[0], rows[1], ['2月', '1350', '89%'], ...rows.slice(3), ['5月', '1010', '97%']];
  test('6. relink workbook never interprets a question, new source, unrelated turn or send instruction as approval', async ({
    browser
  }) => {
    const task = orchestrate(browser, [], { workspace: folder() });
    const file = path.join(folder(), '指标.xlsx');
    fs.writeFileSync(file, await workbook());
    await inspectCharts(await ask(task, file, query));
    for (const prompt of [
      '能否按最新原表刷新 PPT？',
      '不要按最新原表刷新 PPT',
      '按最新原表刷新 PPT 并发送给客户',
      '按最新数据刷新 PPT，覆盖原稿',
      '把另一个工作簿同步到 PPT',
      '根据 /tmp/指标.xlsx 刷新 PPT',
      '如果我更新了原表，帮我刷新 PPT',
      '帮我刷新 PPT',
      '修改原表，刷新 PPT'
    ])
      assert.equal(chartFollowUp(task.session, prompt), undefined, prompt);
    const refresh = '根据更新后的 Excel 刷新刚才的 PPT。';
    assert.equal(typeof chartFollowUp(task.session, refresh), 'function');
    task.session.messages.push({
      id: 'unrelated',
      role: 'assistant',
      content: '其他问题',
      runStatus: 'answered'
    });
    assert.equal(chartFollowUp(task.session, refresh), undefined);
  });
  test('6. relink workbook recalculates stale formula caches and keeps a selected range, columns and window', async ({
    browser
  }) => {
    const task = orchestrate(browser, [], { workspace: folder() });
    const file = path.join(folder(), '范围核验.xlsx');
    fs.writeFileSync(file, await formulaWorkbook());
    const run = async (prompt) => (await task.run('auto', prompt)).messages.at(-1);
    await inspectCharts(
      await ask(
        task,
        file,
        '把「经营概览」工作表的 A1:C4 做成 PPT，以“月份”为横轴，只展示“完成率”，用折线图，不联网。'
      )
    );
    await inspectCharts(await run('改成只看最后两个月。'));
    const before = await inspectCharts(await run('换成“净收入（万元）”，改用柱状图。'));
    assert.deepEqual(before.charts[0].values, [100, -30]);
    fs.writeFileSync(file, await formulaWorkbook({ februarySales: 154 }));
    const fresh = await run('根据更新后的 Excel 刷新刚才的 PPT。');
    const after = await inspectCharts(fresh);
    assert.deepEqual(after.charts[0].values, [200, -30]);
    assert.deepEqual(after.charts[0].labels, ['2月', '3月']);
    assert.match(fresh.content, /更新 1 个数值/u);
    assert.deepEqual(
      fresh.toolCalls.map((c) => c.name),
      ['read_file', 'export_office_document']
    );
    assert.deepEqual(fs.readFileSync(before.file), before.bytes);
  });
  test('6. relink workbook after saving Excel keeps hand edits and pins the new version across reload', async ({
    browser
  }) => {
    const workspace = folder();
    const file = path.join(folder(), '指标.xlsx');
    fs.writeFileSync(file, await workbook());
    const task = orchestrate(browser, [], { workspace });
    const initial = await inspectCharts(await ask(task, file, query));
    const run = async (prompt) => (await task.run('auto', prompt)).messages.at(-1);
    const page = initial.slides.findIndex((s) => s.chart?.name === '营收（万元）') + 1;
    assert(page > 1);
    await inspectCharts(await run('把第' + page + '页的标题改为「收入趋势」'));
    const note = '请区域负责人分享一个客户案例。';
    const prior = await inspectCharts(await run(memo(page, note)));
    const bytes = await buildWorkbook([{ name: '月度数据', rows: updatedRows }]);
    fs.writeFileSync(file + '.tmp', bytes);
    fs.renameSync(file + '.tmp', file);
    const resumed = reload(browser, workspace, task.session);
    const refreshed = (await resumed.run('auto', latest)).messages.at(-1);
    assert.equal(refreshed.runStatus, 'completed', refreshed.content);
    assert.equal(refreshed.artifacts?.length, 2);
    assert.equal(refreshed.usage?.totalTokens ?? 0, 0);
    assert.match(refreshed.content, /刷新.*更新 2 个数值，新增 2 个数据点/u);
    pdfBytes(refreshed.artifacts[1], 4);
    const updated = await inspectCharts({ ...refreshed, artifacts: [refreshed.artifacts[0]] });
    assert.equal(updated.slides[page - 1].paragraphs[0], '收入趋势');
    assert(updated.slides[page - 1].notes.includes(note));
    assert.deepEqual(updated.charts[0].values, [0, 1350, -30, 976, 1010]);
    assert.deepEqual(updated.charts[1].values, [0, 0.89, 1.05, 0.96, 0.97]);
    const again = reload(browser, workspace, resumed.session);
    const next = await inspectCharts((await again.run('auto', '换成柱状图')).messages.at(-1));
    assert.deepEqual(next.charts[0].values, updated.charts[0].values);
    assert.equal(next.charts[0].kind, 'column');
    assert.equal(next.slides[page - 1].paragraphs[0], '收入趋势');
    assert.deepEqual(fs.readFileSync(prior.file), prior.bytes);
    assert.deepEqual(fs.readFileSync(initial.file), initial.bytes);
    assert.deepEqual(fs.readFileSync(file), bytes);
  });
  test('6. relink workbook only on request, refuse conflicting corrections and keep the chosen data on retry', async ({
    browser
  }) => {
    const workspace = folder();
    const file = path.join(folder(), '收入.csv');
    const input = '月份,收入\n1月,80\n2月,70\n3月,60';
    fs.writeFileSync(file, input);
    const task = orchestrate(browser, [], { workspace });
    await inspectCharts(await ask(task, file, '把附件做成 PPT，画折线图。'));
    const run = async (prompt) => (await task.run('auto', prompt)).messages.at(-1);
    fs.writeFileSync(file, input.replace('70', '75'));
    const stale = await run('换成柱状图');
    assert.equal(stale.runStatus, 'answered', stale.content);
    assert.match(stale.content, /原表已变更.*刷新/u);
    assert(!stale.artifacts?.length);
    const fresh = await inspectCharts(await run('按最新原表刷新 PPT'));
    assert.deepEqual(fresh.charts[0].values, [80, 75, 60]);
    assert.equal(fresh.charts[0].kind, 'line');
    const corrected = await inspectCharts(await run('把2月的收入改成65。'));
    assert.deepEqual(corrected.charts[0].values, [80, 65, 60]);
    fs.writeFileSync(file, input.replace('70', '90'));
    const conflict = await run('我更新了原表，帮我刷新一下 PPT');
    assert.equal(conflict.runStatus, 'answered', conflict.content);
    assert.match(conflict.content, /更正.*以原表为准/u);
    assert(!conflict.artifacts?.length);
    const approved = await inspectCharts(await run('以原表为准，按最新原表刷新 PPT'));
    assert.deepEqual(approved.charts[0].values, [80, 90, 60]);
    const revised = await inspectCharts(await run('只看最后两个月'));
    assert.deepEqual(revised.charts[0].values, [90, 60]);
    fs.appendFileSync(file, '\n4月,56');
    const latestPair = await run('根据更新后的表格重新生成一版 PPT');
    const trailing = await inspectCharts(latestPair);
    assert.deepEqual(trailing.charts[0].values, [60, 56]);
    assert.match(latestPair.content, /新增 1 个数据点，1 个数据点移出展示范围/u);
    const same = await run('按最新数据刷新 PPT');
    assert.match(same.content, /展示范围内的数值没有变化/u);
    assert.deepEqual(fs.readFileSync(corrected.file), corrected.bytes);
  });
  test('6. relink workbook rejects a different projection, units, reordered keys and edits during read or export', async ({
    browser
  }) => {
    const input = '月份,收入\n1月,80\n2月,70\n3月,60';
    for (const mutation of ['header', 'unit', 'keys', 'shorter', 'during-read', 'during-export']) {
      const workspace = folder();
      const file = path.join(workspace, '业绩.csv');
      fs.writeFileSync(file, input);
      const task = orchestrate(browser, [], { workspace });
      const original = await inspectCharts(await ask(task, file, '把附件做成 PPT，画折线图。'));
      const changes = {
        header: input.replace('收入', '成本'),
        unit: input.replace(/\d0/gu, '10%'),
        keys: input.replace('1月', '4月'),
        shorter: input.split('\n').slice(0, 3).join('\n')
      };
      fs.writeFileSync(file, changes[mutation] ?? input.replace('70', '77'));
      let raced = false;
      const runner = orchestrate(browser, [], {
        workspace,
        session: task.session,
        onPresenceChange: ({ statusText }) => {
          if (
            !raced &&
            mutation.startsWith('during') &&
            statusText?.includes(mutation === 'during-read' ? '正在读取' : '正在写入图表')
          ) {
            raced = true;
            fs.writeFileSync(file, input.replace('70', '78'));
          }
        }
      });
      const result = (await runner.run('auto', '把最新表格同步到刚才的 PPT。')).messages.at(-1);
      if (mutation.startsWith('during')) assert(raced, mutation);
      else {
        assert.equal(result.runStatus, 'answered', result.content);
        assert.match(result.content, /字段、单位或原有分类/u);
      }
      assert.notEqual(result.runStatus, 'completed', mutation);
      assert(!result.artifacts?.length);
      assert.deepEqual(
        fs.readdirSync(workspace).filter((n) => n.endsWith('.pptx')),
        [path.basename(original.file)]
      );
      assert.deepEqual(fs.readFileSync(original.file), original.bytes);
    }
  });
  test('6. chart narration requested with a new deck is delivered, verified and retained locally on the first turn', async ({
    browser
  }) => {
    for (const prompt of [
      figuresRequest.replace('行动建议。', '行动建议。每页都配一段能直接读的讲稿，封面也要有开场白。'),
      figuresRequest + '请给每一页写一段演讲稿。',
      writtenReview.replace('利润。1月', '利润，附逐字稿。1月')
    ]) {
      const workspace = folder();
      const task = orchestrate(browser, [], { workspace });
      const result = (await task.run('auto', prompt)).messages.at(-1);
      const draft = await inspectCharts(result);
      assert.equal(result.usage?.totalTokens ?? 0, 0);
      assert.equal(result.toolCalls.length, 1);
      assert.equal(result.toolCalls[0].name, 'export_office_document');
      const scripts = draft.slides.map((s) => s.notes.split('\n')[0]);
      assert(
        scripts.every((line) => line.length >= 28),
        JSON.stringify(scripts)
      );
      assert.equal(new Set(scripts).size, scripts.length);
      assert.match(scripts[0], /大家好/);
      const again = reload(browser, workspace, task.session);
      const second = await inspectCharts((await again.run('auto', '换成柱状图。')).messages.at(-1));
      assert.deepEqual(
        second.slides.map((s) => s.notes.split('\n')[0]),
        scripts
      );
      assert.equal(draft.charts.length, prompt.includes('季度经营') ? 3 : 1);
    }
  });
  const actionSpeech =
    '请大家对照华东与华南的订单明细，核对退单和跨期入账。再拆分订单量与平均订单金额，判断哪项对差额影响更大。';
  const reload = (browser, workspace, session) =>
    orchestrate(browser, [], { workspace, session: JSON.parse(JSON.stringify(session)) });

  test('6. chart narration on an attached workbook survives splitting and merging while source changes stop further delivery', async ({
    browser
  }) => {
    const workspace = folder();
    const job = orchestrate(browser, [], { workspace });
    const file = path.join(folder(), '台账.xlsx');
    const original = await workbook();
    fs.writeFileSync(file, original);
    const create = await ask(job, file, query + '给每页写一段上台能直接读的讲稿。');
    const first = await inspectCharts(create);
    assert.deepEqual(
      create.toolCalls.map((c) => c.name),
      ['read_file', 'export_office_document']
    );
    assert.equal(create.usage?.totalTokens ?? 0, 0);
    const run = async (prompt) => (await job.run('auto', prompt)).messages.at(-1);
    const checkNotes = (deck, n) => {
      assert.equal(deck.slides.length, n);
      const speech = deck.slides.map((s) => s.notes.split('\n')[0]);
      assert(speech.every((s) => s.length >= 28));
      assert.equal(new Set(speech).size, n);
      assert.match(speech[0], /大家好/);
      for (const page of deck.slides.filter((s) => s.chart)) {
        const script = page.notes.split('\n')[0];
        for (const label of page.chart.labels) assert(script.includes(label), script);
      }
    };
    checkNotes(first, 4);
    await inspectCharts(await run(memo(1)));
    const split = await inspectCharts(await run('调整为5页'));
    assert.equal(split.slides[0].notes.split('\n')[0], handNote);
    const merged = await inspectCharts(await run('改成4页'));
    for (const [deck, n] of [
      [split, 5],
      [merged, 4]
    ]) {
      assert.equal(deck.slides[0].notes.split('\n')[0], handNote);
      const copy = JSON.parse(JSON.stringify(deck.slides));
      copy[0].notes = copy[0].notes.slice(handNote.length + 1);
      checkNotes({ slides: copy }, n);
    }
    assert.deepEqual(fs.readFileSync(file), original);
    fs.appendFileSync(file, 'changed');
    const final = await run('换成柱状图');
    assert.notEqual(final.runStatus, 'completed');
    assert(!final.artifacts?.length);
    assert.deepEqual(fs.readFileSync(merged.file), merged.bytes);
  });

  test('6. chart narration keeps table cells as evidence and rejects a separate output request', async ({
    browser
  }) => {
    const workspace = folder();
    const job = orchestrate(browser, [], { workspace });
    const input =
      '把下面表格做成3页柱状图PPT。\n| 地区 | 销售额 |\n| --- | --- |\n| 每页配讲稿 | 42 |\n| 东区 | 56 |';
    const first = await inspectCharts((await job.run('auto', input)).messages.at(-1));
    assert.equal(first.slides[0].notes, '');
    assert.deepEqual(first.charts[0].labels, ['每页配讲稿', '东区']);
    const planned = figuresRequest + '每页配讲稿，再把原始数据导出为 Excel。';
    assert.equal(
      presentationRequest(planned, { effects: [], outputs: [], preserve: [], minimumOutputs: 0 }),
      undefined
    );
  });

  test('6. chart narration survives a reload and a pie chart then refreshes totals, ranking and linked actions', async ({
    browser
  }) => {
    const workspace = folder();
    const job = orchestrate(browser, ['第 4 页：' + actionSpeech], { workspace });
    const run = async (prompt) => (await job.run('auto', prompt)).messages.at(-1);
    await inspectCharts(await run(figuresRequest));
    await inspectCharts(await run(addScripts));
    const previous = await inspectCharts(await run(memo(3)));
    for (const legacy of [false, true]) {
      const session = JSON.parse(JSON.stringify(job.session));
      if (legacy)
        for (const message of session.messages)
          for (const item of message.presentationFiles ?? [])
            if (item.chartSource) delete item.chartSource.noteEdits;
      const again = reload(browser, workspace, session);
      const result = (await again.run('auto', '把图表改成饼图。')).messages.at(-1);
      const copy = await inspectCharts(result);
      assert.equal(copy.charts[0].kind, 'pie');
      assert.deepEqual(
        copy.slides.map((s) => s.notes),
        previous.slides.map((s) => s.notes)
      );
      assert(!JSON.stringify(result.toolCalls).includes(handNote));
      assert(!JSON.stringify(result.presentationFiles).includes(handNote));
      assert.equal(result.presentationFiles[0].chartSource.noteEdits.length, 5);
      const changed = (await again.run('auto', salesChange)).messages.at(-1);
      const updated = await inspectCharts(changed);
      assert.equal(changed.usage?.totalTokens ?? 0, 0);
      assert.deepEqual(updated.charts[0].values, [120, 105, 95]);
      assert.match(updated.slides[0].notes, /华东与华北相差 25万元/);
      assert.match(updated.slides[1].notes, /^从整体来看，销售额合计 320万元.*华北 95万元.*37\.5%/);
      assert(updated.slides[2].notes.startsWith(handNote + '\n'));
      assert.match(updated.slides[2].notes.split('\n')[1], /华南为 105万元.*华北为 95万元/);
      assert.match(updated.slides[2].notes, /华南.*B3 105（按对话更正）/);
      assert.match(updated.slides[3].notes.split('\n')[0], /华东与华北/);
      for (const slide of updated.slides) assert.doesNotMatch(slide.notes, /85万元|300万元|35万元|40%/);
      assert.deepEqual(fs.readFileSync(copy.file), copy.bytes);
      assert.deepEqual(fs.readFileSync(previous.file), previous.bytes);
    }
  });

  test('6. chart narration follows reordered formulas, titles and a cover across several local corrections', async ({
    browser
  }) => {
    const workspace = folder();
    let job = orchestrate(browser, [], { workspace });
    const run = async (prompt) => (await job.run('auto', prompt)).messages.at(-1);
    const make = async (prompt) => inspectCharts(await run(prompt));
    await make(writtenReview);
    await make(addScripts);
    await make(memo(5));
    await make('把第3页的标题改为「月度营收」。');
    await make('把第5页移到第2页，其他页面顺序不变，保留原稿。');
    const before = await make('把封面放到最后一页。');
    job = reload(browser, workspace, job.session);
    const revised = await make('把2月的成本从95万元改为85万元，重新计算利润。');
    assert.deepEqual(
      revised.slides.map((s) => s.paragraphs[0]),
      ['利润（万元）', '指标概览', '月度营收', '成本（万元）', '季度经营复盘']
    );
    assert(revised.slides[0].notes.startsWith(handNote + '\n'));
    assert.match(revised.slides[0].notes.split('\n')[1], /2月为 60万元/);
    assert.match(revised.slides[1].notes, /利润合计 170万元/);
    assert.equal(revised.slides[2].notes.split('\n')[0], before.slides[2].notes.split('\n')[0]);
    assert.match(revised.slides[4].notes, /大家好.*170万元/);
    const next = await make('把2月的成本从85万元改为80万元。');
    assert.match(next.slides[0].notes.split('\n')[1], /2月为 65万元/);
    assert.equal(next.slides[0].notes.split(handNote).length, 2);
    assert.match(next.slides[4].notes, /175万元/);
    assert.deepEqual(fs.readFileSync(before.file), before.bytes);
    assert.deepEqual(fs.readFileSync(revised.file), revised.bytes);
  });

  test('6. chart narration refuses stale literal claims until explicitly released and retains unrelated notes', async ({
    browser
  }) => {
    const workspace = folder();
    const job = orchestrate(browser, [], { workspace });
    const run = async (prompt) => (await job.run('auto', prompt)).messages.at(-1);
    await inspectCharts(await run(figuresRequest));
    await inspectCharts(await run(memo(1)));
    const claim = '本期华南销售额为 85 万元。';
    const before = await inspectCharts(await run(memo(1, claim)));
    const files = fs.readdirSync(workspace).sort();
    {
      const stopped = await run(salesChange);
      assert.equal(stopped.runStatus, 'answered', stopped.content);
      assert.match(stopped.content, /第 1 页.*冲突.*移除冲突备注/);
      assert(!stopped.artifacts?.length);
      assert.deepEqual(fs.readdirSync(workspace).sort(), files);
    }
    const accepted = await run('移除冲突备注，' + salesChange);
    const output = await inspectCharts(accepted);
    assert.equal(output.slides[0].notes, handNote);
    assert.match(accepted.content, /移除 1 条/);
    assert.deepEqual(output.charts[0].values, [120, 105, 95]);
    const replay = await inspectCharts(await run('改成饼图'));
    assert.equal(replay.slides[0].notes, handNote);
    assert.deepEqual(replay.charts[0].values, [120, 105, 95]);
    assert.deepEqual(fs.readFileSync(before.file), before.bytes);
  });

  test('6. chart narration does not copy a corrupted note binding to a different slide', async ({
    browser
  }) => {
    const workspace = folder();
    const job = orchestrate(browser, [], { workspace });
    await inspectCharts((await job.run('auto', writtenReview)).messages.at(-1));
    const saved = await inspectCharts((await job.run('auto', memo(3))).messages.at(-1));
    const files = fs.readdirSync(workspace).sort();
    for (const change of [{ slide: 4 }, { kind: 'unknown' }, { kind: 'script' }, { digest: 'wrong' }]) {
      const session = JSON.parse(JSON.stringify(job.session));
      Object.assign(session.messages.at(-1).presentationFiles[0].chartSource.noteEdits[0], change);
      const bad = reload(browser, workspace, session);
      const failed = (await bad.run('auto', '改成柱状图。')).messages.at(-1);
      assert.notEqual(failed.runStatus, 'completed');
      assert.match(failed.content, /备注.*不符/);
      assert.deepEqual(fs.readdirSync(workspace).sort(), files);
    }
    assert.deepEqual(fs.readFileSync(saved.file), saved.bytes);
  });
  test('6. chart reflow preserves a moved cover, hand-edited titles and actual page references on reload', async ({
    browser
  }) => {
    const workspace = folder();
    let job = orchestrate(browser, [], { workspace });
    const run = async (prompt) => (await job.run('auto', prompt)).messages.at(-1);
    const make = async (prompt) => inspectCharts(await run(prompt));
    await make(writtenReview);
    await make('把第3页的标题改为「月度营收」。');
    const prior = await make('把封面放到最后一页。');
    job = orchestrate(browser, [], { workspace, session: JSON.parse(JSON.stringify(job.session)) });
    const fixed = await make('把2月的成本从95万元改为85万元，重新计算利润。');
    const headings = ['指标概览', '月度营收', '成本（万元）', '利润（万元）', '季度经营复盘'];
    assert.deepEqual(
      fixed.slides.map((s) => s.paragraphs[0]),
      headings
    );
    assert.deepEqual(
      fixed.slides.slice(0, 4).map((s) => s.paragraphs.at(-1)),
      ['01', '02', '03', '04']
    );
    assert.deepEqual(fixed.slides[4].paragraphs, [headings[4], '利润合计 170万元']);
    assert.deepEqual(fixed.slides[3].chart.values, [40, 60, 70]);
    assert.match(fixed.slides[3].notes, /B3、C3 60/u);
    const proof = await run('2月利润是多少？');
    assert.match(proof.content, /60万元/u);
    assert(proof.chartEvidence.pages.includes(4));
    const styled = await make('把整份 PPT 改为暖色调，图表和数据保持不变。');
    assert.deepEqual(
      styled.slides.map((s) => s.paragraphs[0]),
      headings
    );
    assert.notEqual(styled.slides[4].background, fixed.slides[4].background);
    await make('把第5页的标题改成「季度经营摘要」。');
    const columns = await make('改成柱状图。');
    assert.deepEqual(
      columns.slides.map((s) => s.paragraphs[0]),
      [...headings.slice(0, 4), '季度经营摘要']
    );
    assert(columns.charts.every((c) => c.kind === 'column'));
    assert.equal(columns.slides[4].background, styled.slides[4].background);
    const middle = await make('把封面移回第2页。');
    assert.equal(middle.slides[1].paragraphs[0], '季度经营摘要');
    const again = await make('把2月成本从85万元改为80万元。');
    assert.deepEqual(again.slides[1].paragraphs, ['季度经营摘要', '利润合计 175万元']);
    const restored = await make('把封面移回首页。');
    assert.equal(restored.slides[0].paragraphs[0], '季度经营摘要');
    assert.equal(restored.slides[2].paragraphs[0], '月度营收');
    assert.equal(job.session.messages.at(-1).presentationFiles[0].chartSource.pageOrder, undefined);
    assert.deepEqual(fs.readFileSync(prior.file), prior.bytes);
  });
  test('6. chart reflow rejects invalid permutations, mismatched covers and impossible counts before export', async ({
    browser
  }) => {
    const workspace = folder();
    const job = orchestrate(browser, [], { workspace });
    const run = async (prompt) => (await job.run('auto', prompt)).messages.at(-1);
    await inspectCharts(await run(writtenReview));
    const last = await inspectCharts(await run('把封面移到最后一页'));
    const originals = fs.readdirSync(workspace).sort();
    for (const order of [
      [2, 2, 4, 5, 1],
      [2, 3, 4, 1],
      [2, 3, 4, 6, 1],
      [1, 2, 3, 4, 5]
    ]) {
      const session = JSON.parse(JSON.stringify(job.session));
      session.messages.at(-1).presentationFiles[0].chartSource.pageOrder = order;
      const copy = orchestrate(browser, [], { workspace, session });
      const result = (await copy.run('auto', '改为折线图')).messages.at(-1);
      assert.notEqual(result.runStatus, 'completed', result.content);
      assert.match(result.content, /页序|封面位置/u);
      assert(!result.artifacts?.length);
    }
    for (const prompt of ['调整为1页', '这份PPT改成3页', '改成32页']) {
      const issue = await run(prompt);
      assert.equal(issue.runStatus, 'answered', issue.content);
      assert.match(issue.content, /未生成新稿/u);
      assert(!issue.artifacts?.length);
    }
    assert.deepEqual(fs.readdirSync(workspace).sort(), originals);
    const fixed = await inspectCharts(await run('改成5页，改为柱状图'));
    assert.deepEqual(fixed.slides.at(-1).paragraphs, last.slides.at(-1).paragraphs);
    assert(fixed.charts.every((c) => c.kind === 'column'));
    assert.deepEqual(fs.readFileSync(last.file), last.bytes);
  });
  test('6. chart reflow remaps a retained metric as the visible selection shrinks and grows', async ({
    browser
  }) => {
    const workspace = folder();
    const job = orchestrate(browser, [], { workspace });
    const file = path.join(folder(), '完成情况.xlsx');
    fs.writeFileSync(file, await formulaWorkbook());
    const first = await inspectCharts(
      await ask(job, file, '把附件的「经营概览」工作表做成 PPT，只展示“净收入（万元）”和“完成率”，用折线图。')
    );
    const completion = first.slides.findIndex((s) => s.chart?.name === '完成率') + 1;
    assert(completion > 1);
    const run = async (prompt) => (await job.run('auto', prompt)).messages.at(-1);
    const change = async (prompt) => inspectCharts(await run(prompt));
    await change('把第' + completion + '页的标题改为「目标达成情况」');
    await change('把封面移到最后一页');
    const filtered = await change('只看“完成率”');
    assert.equal(filtered.slides.length, 2);
    assert.equal(filtered.slides[0].paragraphs[0], '目标达成情况');
    assert.equal(filtered.slides[0].chart.name, '完成率');
    assert.deepEqual(job.session.messages.at(-1).presentationFiles[0].chartSource.pageOrder, [2, 1]);
    const both = await change('指标改为“净收入（万元）”和“完成率”');
    assert.deepEqual(
      both.charts.map((c) => c.name),
      first.charts.map((c) => c.name)
    );
    assert.equal(both.slides.at(-2).paragraphs[0], '目标达成情况');
    assert.equal(both.slides.at(-1).paragraphs[0], first.slides[0].paragraphs[0]);
    const count = fs.readdirSync(workspace).length;
    const conflict = await run('只看“净收入（万元）”');
    assert.equal(conflict.runStatus, 'answered', conflict.content);
    assert.match(conflict.content, /冲突/u);
    assert.equal(fs.readdirSync(workspace).length, count);
    const reset = await change('恢复自动文案，只看“净收入（万元）”');
    assert.equal(reset.slides[0].chart.name, '净收入（万元）');
    assert.equal(reset.slides.length, 2);
    assert.deepEqual(fs.readFileSync(filtered.file), filtered.bytes);
  });
  test('6. chart reflow splits and merges parts on explicit page counts without losing a data point', async ({
    browser
  }) => {
    const workspace = folder();
    const job = orchestrate(browser, [], { workspace });
    const file = path.join(folder(), '生产.xlsx');
    const lines = Array.from({ length: 16 }, (_, i) => ['线' + (i + 1), String((i + 1) / 10)]);
    fs.writeFileSync(
      file,
      await buildWorkbook([{ name: '记录', rows: [['流水线', '产量（吨）'], ...lines] }])
    );
    const first = await inspectCharts(await ask(job, file, '把附件做成 PPT，画柱状图。'));
    assert.equal(first.slides.length, 3);
    const change = async (prompt) => inspectCharts((await job.run('auto', prompt)).messages.at(-1));
    await change('把封面移到最后一页');
    const expanded = await change('把这份PPT调整为五页，改为折线图。');
    assert.equal(expanded.slides.length, 5);
    assert.equal(expanded.charts.length, 3);
    const corrected = await change('把线16的产量从1.6吨改为1.8吨');
    assert.equal(corrected.slides.length, 5);
    assert.deepEqual(corrected.slides[0].paragraphs.slice(1, 4), [
      '产量（吨） · 16 个数据点',
      '最高 · 线16 为 1.8',
      '最低 · 线1 为 0.1'
    ]);
    assert.match(corrected.slides[0].paragraphs.at(-2), /图表页备注/u);
    const reduced = await change('改成3页。');
    assert.equal(reduced.slides.length, 3);
    for (const item of [expanded, corrected, reduced]) {
      assert.equal(item.slides.at(-1).paragraphs[0], first.slides[0].paragraphs[0]);
      assert(item.charts.every((c) => c.kind === 'line'));
      assert.deepEqual(
        item.charts.flatMap((c) => c.labels),
        lines.map((l) => l[0])
      );
      const values = lines.map((l) => Number(l[1]));
      if (item !== expanded) values[15] = 1.8;
      assert.deepEqual(
        item.charts.flatMap((c) => c.values),
        values
      );
    }
    assert.deepEqual(fs.readFileSync(expanded.file), expanded.bytes);
  });
  test('6. chart reflow separates each endpoint of one time series and updates its percentages', async ({
    browser
  }) => {
    const job = orchestrate(browser, [], { workspace: folder() });
    const file = path.join(folder(), '进度.xlsx');
    const data = [
      ['月份', '完成率'],
      ['1月', '75%'],
      ['2月', '90%'],
      ['3月', '80%']
    ];
    fs.writeFileSync(file, await buildWorkbook([{ name: '记录', rows: data }]));
    const first = await inspectCharts(await ask(job, file, '把附件做成 3 页 PPT，用折线图。'));
    assert.deepEqual(first.slides[1].paragraphs.slice(0, 4), [
      '期初与期末对比',
      '完成率 · 3 个数据点',
      '期初 · 1月 为 75%',
      '期末 · 3月 为 80%'
    ]);
    const run = async (prompt) => inspectCharts((await job.run('auto', prompt)).messages.at(-1));
    await run('把第2页移到最后一页');
    const next = await run('只看最后两个月');
    assert.deepEqual(next.slides[1].chart.values, [0.9, 0.8]);
    assert.deepEqual(next.slides[2].paragraphs.slice(1, 4), [
      '完成率 · 2 个数据点',
      '期初 · 2月 为 90%',
      '期末 · 3月 为 80%'
    ]);
  });
  test('6. slide order follows titles through several moves and keeps manual text edits on their charts', async ({
    browser
  }) => {
    const workspace = folder();
    const task = orchestrate(browser, [], { workspace });
    const change = async (prompt) => inspectCharts((await task.run('auto', prompt)).messages.at(-1));
    await change(writtenReview);
    await change('把第3页的标题改为「月度营收」。');
    const swapped = await change('请交换这份PPT的「利润」页和「月度营收」页。');
    assert.deepEqual(
      swapped.slides.map((s) => s.paragraphs[0]),
      ['季度经营复盘', '指标概览', '利润（万元）', '成本（万元）', '月度营收']
    );
    const moved = await change('把最后一页放到封面后面。');
    assert.equal(moved.slides[1].paragraphs[0], '月度营收');
    const next = await change('把第二页移到第四页之后。');
    assert.equal(next.slides[3].paragraphs[0], '月度营收');
    const current = await change('按 1、2、5、4、3 的顺序重新排列。');
    assert.deepEqual(
      current.slides.map((s) => s.paragraphs[0]),
      ['季度经营复盘', '指标概览', '成本（万元）', '月度营收', '利润（万元）']
    );
    const corrected = await change('把2月的成本从95万元改为85万元，重新计算利润。');
    assert.equal(corrected.slides[3].paragraphs[0], '月度营收');
    assert.deepEqual(
      corrected.charts.map((c) => c.values),
      [
        [80, 85, 110],
        [120, 145, 180],
        [40, 60, 70]
      ]
    );
    const reset = await change('Swap slides 3 and 4.');
    assert.deepEqual(
      reset.charts.map((c) => c.values),
      [
        [120, 145, 180],
        [80, 85, 110],
        [40, 60, 70]
      ]
    );
    assert.equal(task.session.messages.at(-1).presentationFiles[0].chartSource.pageOrder, undefined);
  });
  test('6. slide order refuses incomplete lists, duplicate targets, nonexistent positions and stale originals', async ({
    browser
  }) => {
    const workspace = folder();
    const initial = orchestrate(browser, [], { workspace });
    const first = await inspectCharts((await initial.run('auto', writtenReview)).messages.at(-1));
    const fail = async (prompt, reason) => {
      const job = orchestrate(browser, [], {
        workspace,
        session: JSON.parse(JSON.stringify(initial.session))
      });
      const message = (await job.run('auto', prompt)).messages.at(-1);
      assert.notEqual(message.runStatus, 'completed', message.content);
      assert.match(message.content, reason);
      assert(!message.toolCalls?.some((c) => c.args.action === 'patch'));
      assert.deepEqual(fs.readdirSync(workspace), [path.basename(first.file)]);
    };
    for (const cmd of ['顺序改为1、2、3', '顺序改成1,2,3,4,4', '按1、2、3、4、6排序'])
      await fail(cmd, /每个页码/);
    await fail('把第6页移动到第3页', /共 5 页/);
    await fail('把第四页挪到第5页前', /已经符合/);
    await fail('将「不存在」这页移到第2页', /找不到标题/);
    assert.deepEqual(fs.readFileSync(first.file), first.bytes);
    fs.appendFileSync(first.file, 'changed');
    await fail('把第5页移到第2页', /变化|变更|改动|已修改|核对|重新添加|版本/);
  });
  test('6. slide order resolves duplicate titles in an attachment without replacing slide parts or reading ordinary numbers as folios', async ({
    browser
  }) => {
    const input = path.join(folder(), '外部交流稿.pptx');
    const doc = new Presentation();
    for (const [i, title] of ['沟通计划', '进展', '风险', '进展'].entries()) {
      const sheet = doc.addSlide();
      sheet.addText(title, { objectName: 'Title 1', x: 1, y: 1, w: 4, h: 0.5 });
      sheet.addText('0' + (i + 1), { x: 4, y: 3, w: 1, h: 1 });
      sheet.addNotes('原稿材料 ' + (i + 1));
    }
    const bytes = await doc.write({ outputType: 'nodebuffer' });
    fs.writeFileSync(input, bytes);
    const workspace = folder();
    const job = orchestrate(browser, [], { workspace });
    const message = await ask(job, input, '把附件PPT的「进展」页移到「风险」前面，保留原稿。');
    assert.deepEqual(message.presentationQuestion?.choices, ['第 2 页', '第 4 页'], message.content);
    assert.deepEqual(fs.readdirSync(workspace), []);
    const selected = await inspectCharts((await job.run('auto', '第四页')).messages.at(-1));
    assert.equal(path.dirname(selected.file), workspace);
    assert.deepEqual(fs.readFileSync(input), bytes);
    const original = await JSZip.loadAsync(bytes);
    const revised = await JSZip.loadAsync(selected.bytes);
    for (let i = 1; i <= 4; i++) {
      const file = 'ppt/slides/slide' + i + '.xml';
      assert.equal(await revised.file(file).async('string'), await original.file(file).async('string'));
    }
    assert.deepEqual(
      selected.slides.map((s) => s.paragraphs.at(-1)),
      ['01', '02', '04', '03']
    );
    assert.deepEqual(
      selected.slides.map((s) => s.notes),
      [1, 2, 4, 3].map((i) => '原稿材料 ' + i)
    );
  });
  test('6. slide order changes only the cached slide number inside a mixed data paragraph', async ({
    browser
  }) => {
    const file = path.join(folder(), '外部数字.pptx');
    const doc = new Presentation();
    for (let i = 1; i <= 3; i++) {
      const slide = doc.addSlide();
      slide.addText('交付量 ' + i, { objectName: 'Title 1', x: 1, y: 1, w: 6, h: 1 });
      slide.addText('内容', { x: 1, y: 4, w: 6, h: 1 });
    }
    const zip = await JSZip.loadAsync(await doc.write({ outputType: 'nodebuffer' }));
    for (let i = 1; i <= 3; i++) {
      const part = 'ppt/slides/slide' + i + '.xml';
      const data = await zip.file(part).async('string');
      zip.file(
        part,
        data.replace(
          /<a:r>(?:(?!<\/a:r>)[\s\S])*?<a:t>内容<\/a:t><\/a:r>/u,
          '<a:r><a:t>交付 ' +
            i +
            ' 件 · 第</a:t></a:r><a:fld id="{B9A663A4-1887-46EB-A8BA-061F4FC93C9F}" type="slidenum"><a:t>' +
            i +
            '</a:t></a:fld><a:r><a:t>页</a:t></a:r>'
        )
      );
    }
    fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }));
    const job = orchestrate(browser, [], { workspace: folder() });
    const copy = await inspectCharts(await ask(job, file, '交换附件第2页和第3页'));
    assert.deepEqual(
      copy.slides.map((s) => s.paragraphs.at(-1)),
      ['交付 1 件 · 第1页', '交付 3 件 · 第2页', '交付 2 件 · 第3页']
    );
  });
  test('6. slide order moves only original pages, updates folios and retains linked workbooks across a correction', async ({
    browser
  }) => {
    const workspace = folder();
    const task = orchestrate(browser, [], { workspace });
    const ask = async (prompt) => (await task.run('auto', prompt)).messages.at(-1);
    const first = await inspectCharts(await ask(writtenReview));
    const move = await ask('把第5页移到第2页，其他页面顺序不变，保留原稿。');
    const second = await inspectCharts(move);
    assert.deepEqual(
      move.toolCalls.map((c) => [c.name, c.args.action]),
      [
        ['office_file', 'inspect'],
        ['office_file', 'patch']
      ]
    );
    assert.equal(move.usage?.totalTokens ?? 0, 0);
    const order = [1, 5, 2, 3, 4];
    const item = move.presentationFiles[0];
    assert.equal(item.slide, 2);
    assert.deepEqual(item.revisedFrom.pageOrder, order);
    assert.deepEqual(item.chartSource.pageOrder, order);
    assert.match(move.content, /第 5 页移到第 2 页/u);
    assert.notEqual(first.file, second.file);
    assert.deepEqual(fs.readFileSync(first.file), first.bytes);
    const before = await JSZip.loadAsync(first.bytes);
    const after = await JSZip.loadAsync(second.bytes, { checkCRC32: true });
    const ids = async (zip) =>
      get(await content(zip, 'ppt/presentation.xml'), 'sldId').map((n) => [
        n.getAttribute('id'),
        n.getAttribute('r:id')
      ]);
    const original = await ids(before);
    assert.deepEqual(
      await ids(after),
      order.map((n) => original[n - 1])
    );
    for (const name of Object.keys(before.files)) {
      if (
        before.files[name].dir ||
        name === 'ppt/presentation.xml' ||
        /^ppt\/(?:slides\/slide|notesSlides\/notesSlide)[2-5]\.xml$/u.test(name)
      )
        continue;
      assert(
        (await after.file(name).async('nodebuffer')).equals(await before.file(name).async('nodebuffer')),
        name
      );
    }
    for (const [index, n] of order.entries()) {
      const was = first.slides[n - 1],
        now = second.slides[index];
      const expected = [...was.paragraphs];
      if (index) expected[expected.length - 1] = String(index + 1).padStart(2, '0');
      assert.deepEqual(now.paragraphs, expected);
      assert.equal(now.notes, was.notes);
      assert.deepEqual(now.chart, was.chart);
      const notes = await content(after, 'ppt/notesSlides/notesSlide' + n + '.xml');
      const field = get(notes, 'fld').find((node) => node.getAttribute('type') === 'slidenum');
      if (field) assert.equal(field.textContent, String(index + 1));
    }
    const reopened = orchestrate(browser, [], {
      workspace,
      session: JSON.parse(JSON.stringify(task.session))
    });
    const corrected = await inspectCharts(
      (await reopened.run('auto', '把2月的成本从95万元改为85万元，重新计算利润。')).messages.at(-1)
    );
    assert.deepEqual(corrected.slides[1].chart.values, [40, 60, 70]);
    assert.match(corrected.slides[2].paragraphs.join(''), /利润合计\s*170万元/u);
    assert.deepEqual(corrected.slides[4].chart.values, [80, 85, 110]);
    assert.deepEqual(fs.readFileSync(second.file), second.bytes);
    const recolor = orchestrate(browser, [], {
      workspace,
      session: JSON.parse(JSON.stringify(task.session))
    });
    const styled = await inspectCharts(
      (await recolor.run('auto', '把整份 PPT 改为暖色调，图表和数据保持不变。')).messages.at(-1)
    );
    assert.deepEqual(
      styled.slides.map((s) => s.paragraphs[0]),
      second.slides.map((s) => s.paragraphs[0])
    );
  });
  test('6. a chosen palette survives chart correction and reopening even when the default is different', async ({
    browser
  }) => {
    const workspace = folder();
    const job = orchestrate(browser, [], { workspace });
    const prompt = operatingReview.replace('根据下表', '采用暖色调，根据下表');
    const initial = (await job.run('auto', prompt)).messages.at(-1);
    const first = await inspectCharts(initial);
    assert.equal(first.slides[0].background, '#FFF9EC');
    assert.equal(first.charts.length, 4);
    assert(first.charts.every((chart) => chart.primary === '#AC3B1C'));
    const restored = orchestrate(browser, [], {
      workspace,
      session: JSON.parse(JSON.stringify(job.session))
    });
    const revised = await inspectCharts((await restored.run('auto', correction)).messages.at(-1));
    assert.equal(revised.slides[0].background, first.slides[0].background);
    assert.deepEqual(
      revised.charts.map((chart) => chart.primary),
      first.charts.map((chart) => chart.primary)
    );
    assert.deepEqual(revised.charts[1].values, [60, 68, 140]);
    assert.deepEqual(revised.charts[2].values, [60, 12, 60]);
    assert(fs.readFileSync(first.file).equals(first.bytes));
  });
  const importedQuestion = '这份 PPT 里，华东的实际交付量是多少？';
  test('6. restyle preserves linked chart workbooks byte for byte and subsequent corrections use the new design', async ({
    browser
  }) => {
    const workspace = folder();
    const job = orchestrate(browser, [], { workspace });
    const run = async (prompt) => (await job.run('auto', prompt)).messages.at(-1);
    const first = await inspectCharts(await run(operatingReview));
    const styled = await inspectCharts(await run('把整份 PPT 改为暖色调，图表和数据保持不变。'));
    assert.equal(styled.slides[0].background, '#FFF9EC');
    assert.equal(styled.charts.length, 4);
    assert(styled.charts.every((c) => c.primary === '#AC3B1C'));
    const original = await JSZip.loadAsync(first.bytes);
    const copy = await JSZip.loadAsync(styled.bytes);
    const books = Object.keys(original.files).filter((key) => key.endsWith('.xlsx'));
    assert.equal(books.length, 4);
    for (const key of Object.keys(original.files)) {
      if (original.files[key].dir || /^ppt\/(?:charts\/chart|slides\/slide)\d+\.xml$/u.test(key)) continue;
      assert.deepEqual(
        await copy.file(key).async('nodebuffer'),
        await original.file(key).async('nodebuffer'),
        key
      );
    }
    assert(fs.readFileSync(first.file).equals(first.bytes));
    const reopened = orchestrate(browser, [], {
      workspace,
      session: JSON.parse(JSON.stringify(job.session))
    });
    const revised = await inspectCharts((await reopened.run('auto', correction)).messages.at(-1));
    assert.deepEqual(revised.charts[1].values, [60, 68, 140]);
    assert(revised.charts.every((c) => c.primary === '#AC3B1C'));
    assert(fs.readFileSync(styled.file).equals(styled.bytes));
  });
  test('6. an attached multi-series deck answers from its embedded sheet without a model, screen or side effects', async ({
    browser
  }) => {
    const workspace = folder();
    const file = path.join(folder(), '区域交付复核.pptx');
    const bytes = await vendorDeck();
    fs.writeFileSync(file, bytes);
    const first = orchestrate(browser, [], { workspace });
    const answer = await ask(first, file, importedQuestion);
    assert.equal(answer.runStatus, 'answered', answer.content);
    assert.match(answer.content, /华东.*实际交付量.*117台/);
    assert.doesNotMatch(answer.content, /125台/);
    assert.equal(answer.chartEvidence.messageId, first.session.messages[0].id);
    assert.deepEqual(answer.chartEvidence.pages, [2]);
    const task = orchestrate(browser, [], { workspace, session: JSON.parse(JSON.stringify(first.session)) });
    const run = async (prompt) => (await task.run('chat', prompt)).messages.at(-1);
    const next = await run('那华北呢？');
    assert.match(next.content, /华北.*实际交付量.*112台/);
    const plan = await run('那计划交付量呢？');
    assert.match(plan.content, /华北.*计划交付量.*170台/);
    const sum = await run('实际交付量合计是多少？');
    assert.match(sum.content, /373台/);
    const pct = await run('西南的验收通过率是多少？');
    assert.match(pct.content, /96\.1%/);
    assert.deepEqual(pct.chartEvidence.pages, [3]);
    for (const reply of [answer, next, plan, sum, pct]) {
      assert.equal(reply.runStatus, 'answered', reply.content);
      assert(!reply.bundledInference);
      assert(!reply.artifacts?.length);
      assert(!reply.toolCalls?.length);
    }
    assert.equal(fs.readdirSync(workspace).length, 0);
    assert(fs.readFileSync(file).equals(bytes));
    fs.appendFileSync(file, 'new version');
    const stale = await run('那华东呢？');
    assert.equal(stale.runStatus, 'needs_verification', stale.content);
    assert.match(stale.content, /发生变化/);
    assert(!stale.chartEvidence);
  });

  test('6. identical metrics on different imported pages require a page choice, never a combined total', async ({
    browser
  }) => {
    const workspace = folder();
    const file = path.join(folder(), '复核.pptx');
    fs.writeFileSync(file, await vendorDeck({ duplicate: true }));
    const task = orchestrate(browser, [], { workspace });
    const first = await ask(task, file, '附件里实际交付量合计是多少？');
    assert.equal(first.runStatus, 'answered', first.content);
    assert.match(first.content, /第 2、4 页.*页码/);
    assert.doesNotMatch(first.content, /576台/);
    const next = (await task.run('auto', '第4页')).messages.at(-1);
    assert.match(next.content, /203台/);
    assert.deepEqual(next.chartEvidence.pages, [4]);
    const second = (await task.run('auto', '第2页华东的实际交付量是多少？')).messages.at(-1);
    assert.match(second.content, /117台/);
    assert.deepEqual(second.chartEvidence.pages, [2]);
    assert(!second.toolCalls?.length);
  });

  test('6. an imported chart requires exact workbook references, safe formulas and matching visible cells', async ({
    browser
  }) => {
    const workspace = folder();
    const file = path.join(folder(), '核实.pptx');
    for (const fault of ['cache', 'address', 'hidden', 'external', 'staleFormula', 'formula']) {
      const bytes = await vendorDeck({ fault });
      fs.writeFileSync(file, bytes);
      const reply = await ask(orchestrate(browser, [], { workspace }), file, importedQuestion);
      if (fault === 'formula') {
        assert.equal(reply.runStatus, 'answered', reply.content);
        assert.match(reply.content, /117台/);
      } else {
        assert.equal(reply.runStatus, 'needs_verification', fault + reply.content);
        assert.match(reply.content, /第 2 页.*核对|第 2 页.*核验/);
        assert.doesNotMatch(reply.content, /117台|171台|example\.invalid/);
        assert(!reply.chartEvidence);
      }
      assert(!reply.artifacts?.length);
      assert(!reply.toolCalls?.length);
      assert(fs.readFileSync(file).equals(bytes));
    }
    assert.equal(fs.readdirSync(workspace).length, 0);
  });

  test('6. imported data cannot cross an interruption, fork or replacement attachment', async ({
    browser
  }) => {
    const file = path.join(folder(), '复核.pptx');
    fs.writeFileSync(file, await vendorDeck());
    const workspace = folder();
    const task = orchestrate(browser, [], { workspace });
    const answer = await ask(task, file, importedQuestion);
    assert.deepEqual(answer.chartEvidence.attachment.match, { chart: 0, series: 1, rows: [0] });
    for (const alter of [
      (s) => {
        s.messages[0].inherited = true;
      },
      (s) => {
        s.messages.at(-1).chartEvidence.digest = 'stale';
      },
      (s) => {
        s.messages.push({ id: 'other', role: 'assistant', runStatus: 'answered', content: '新话题' });
      }
    ]) {
      const session = JSON.parse(JSON.stringify(task.session));
      alter(session);
      const runner = orchestrate(browser, ['请补充上下文。'], { workspace, session });
      const reply = (await runner.run('chat', '那华北呢？')).messages.at(-1);
      assert(!reply.chartEvidence);
      assert.doesNotMatch(reply.content, /112台/);
    }
    const other = path.join(folder(), '复核.pptx');
    fs.writeFileSync(other, await vendorDeck({ duplicate: true }));
    const switched = await ask(task, other, '第4页华东的实际交付量是多少？');
    assert.match(switched.content, /69台/);
    assert.notEqual(switched.chartEvidence.messageId, answer.chartEvidence.messageId);
    assert.match((await task.run('chat', '那华北呢？')).messages.at(-1).content, /78台/);
  });

  test('6. an imported total row is checked once and excluded from category rankings', async ({
    browser
  }) => {
    for (const subtotal of [229, 299]) {
      const file = path.join(folder(), '合计.pptx');
      fs.writeFileSync(file, await vendorDeck({ subtotal }));
      const task = orchestrate(browser, [], { workspace: folder() });
      const answer = await ask(task, file, '这份 PPT 实际交付量合计是多少？');
      assert.equal(answer.runStatus, 'answered', answer.content);
      assert(!answer.toolCalls?.length);
      if (subtotal === 229) {
        assert.match(answer.content, /229台/);
        const high = (await task.run('chat', '实际交付量最高的是哪个地区？')).messages.at(-1);
        assert.match(high.content, /华东.*117台/);
      } else assert.match(answer.content, /合计.*不一致/);
      assert.doesNotMatch(answer.content, /458台|528台/);
    }
  });

  const rateQuestion = '这份 PPT 里，2 月的利润率是多少？是怎么算的？';
  test('6. grounded chart answers cite actual slides, preserve the pinned deck and allow a correction after relaunch', async ({
    browser
  }) => {
    const workspace = folder();
    let task = orchestrate(browser, [], { workspace });
    const run = async (prompt, mode = 'auto') => (await task.run(mode, prompt)).messages.at(-1);
    const first = await run(operatingReview);
    const original = await inspectCharts(first);
    const answer = await run(rateQuestion);
    assert.equal(answer.runStatus, 'answered', answer.content);
    assert.match(answer.content, /2月.*利润率.*-10\.00%/);
    assert.match(answer.content, /80万元.*88万元.*-8万元/);
    assert.match(answer.content, /-8万元.*80万元.*-10\.00%/);
    assert.equal(answer.chartEvidence.messageId, first.id);
    assert.equal(answer.chartEvidence.pages[0], 6);
    assert.deepEqual(new Set(answer.chartEvidence.pages), new Set([3, 4, 5, 6]));
    assert.match(answer.content, /第 6/);
    assert(!answer.artifacts?.length);
    assert(!answer.toolCalls?.length);
    assert(!task.session.checkpoint);
    const cost = await run('那成本呢？');
    assert.match(cost.content, /2月的成本.*88万元/);
    assert.deepEqual(cost.chartEvidence.pages, [4]);
    const rateAgain = await run('利润率呢？');
    assert.match(rateAgain.content, /2月的利润率.*-10\.00%/);
    const march = await run('那3月呢？', 'chat');
    assert.match(march.content, /3月.*利润率.*30\.00%/);
    const whole = await run('那整体呢？');
    assert.match(whole.content, /整体利润率.*28\.00%/);
    assert.match(whole.content, /112万元.*400万元.*28\.00%/);
    assert.equal(fs.readdirSync(workspace).length, 1);
    task = orchestrate(browser, [], { workspace, session: JSON.parse(JSON.stringify(task.session)) });
    const changed = await run(correction);
    const revised = await inspectCharts(changed);
    assert.deepEqual(revised.charts[2].values, [60, 12, 60]);
    assert.equal(fs.readdirSync(workspace).length, 2);
    assert(fs.readFileSync(original.file).equals(original.bytes));
    const newer = await run('2月的利润率是多少？');
    assert.match(newer.content, /2月.*利润率.*15\.00%/);
    assert.equal(newer.chartEvidence.messageId, changed.id);
    const latest = await inspectCharts(await run('只看最后两个月，改成折线图'));
    assert.deepEqual(latest.charts[1].labels, ['2月', '3月']);
    const rate = await run('这份PPT的整体利润率是多少？');
    assert.match(rate.content, /整体利润率.*25\.71%/);
    assert.match(rate.content, /72万元.*280万元/);
    const missing = await run('1月利润率是多少？');
    assert.match(missing.content, /当前.*范围|没有找到/);
    assert(!missing.artifacts?.length);
    const restored = await inspectCharts(await run('恢复全部月份'));
    assert.deepEqual(restored.charts[2].values, [60, 12, 60]);
  });

  test('6. chart questions distinguish ties, percentage points, amounts and non-additive metrics without assuming a mean', async ({
    browser
  }) => {
    const workspace = folder();
    const task = orchestrate(browser, [], { workspace });
    const run = async (prompt) => (await task.run('auto', prompt)).messages.at(-1);
    await inspectCharts(await run(operatingReview));
    assert.match((await run('哪个月的利润最高？')).content, /1月.*3月.*60万元/);
    assert.match((await run('利润率最低的是哪个月？')).content, /2月.*-10\.00%/);
    assert.match((await run('3月的利润率比2月高多少？')).content, /40\.00 个百分点/);
    assert.match((await run('2月的成本比1月多多少？')).content, /28万元/);
    assert.match((await run('销售额合计是多少？')).content, /400万元/);
    assert.match((await run('利润率合计是多少？')).content, /不能直接相加|不能相加/);
    assert.equal(fs.readdirSync(workspace).length, 1);
  });

  test('6. chart provenance works for non-financial workbooks, split series and decimal quantities', async ({
    browser
  }) => {
    const workspace = folder();
    const task = orchestrate(browser, [], { workspace });
    const file = path.join(folder(), '生产记录.xlsx');
    const rows = Array.from({ length: 16 }, (_, i) => ['线' + (i + 1), String((i + 1) / 10)]);
    const bytes = await buildWorkbook([{ name: '记录', rows: [['流水线', '产量（吨）'], ...rows] }]);
    fs.writeFileSync(file, bytes);
    const first = await ask(task, file, '把附件做成 PPT，画柱状图。');
    const report = await inspectCharts(first);
    assert(report.charts.length > 1);
    const run = async (prompt) => (await task.run('auto', prompt)).messages.at(-1);
    const last = await run('线16的产量是多少？');
    assert.match(last.content, /1\.6吨/);
    assert.deepEqual(last.chartEvidence.pages, [report.slides.length]);
    const sum = await run('总产量是多少？');
    assert.match(sum.content, /13\.6吨/);
    assert.equal(sum.chartEvidence.pages.length, report.charts.length);
    assert(!sum.artifacts?.length);
    assert(fs.readFileSync(file).equals(bytes));
    const changed = await inspectCharts(await run('把线16的产量从1.6吨改为1.8吨'));
    assert.equal(changed.charts.at(-1).values.at(-1), 1.8);
    assert.match((await run('那产量合计是多少？')).content, /13\.8吨/);
  });

  test('6. a stale or unrelated chart answer cannot authorize a write or leak the previous deck', async ({
    browser
  }) => {
    const workspace = folder();
    const task = orchestrate(browser, [], { workspace });
    const deck = await inspectCharts((await task.run('auto', operatingReview)).messages.at(-1));
    const answer = (await task.run('auto', rateQuestion)).messages.at(-1);
    assert(answer.chartEvidence, answer.content);
    for (const unrelated of [
      '现在北京气温是多少？',
      '利润率是什么？',
      '2月的成本是多少？发给经理',
      '如果把2月成本改为68万元，利润率是多少？'
    ]) {
      const runner = orchestrate(browser, ['普通问答。'], {
        workspace,
        session: JSON.parse(JSON.stringify(task.session))
      });
      const reply = (await runner.run('auto', unrelated)).messages.at(-1);
      assert(!reply.chartEvidence, unrelated);
      assert(!reply.artifacts?.length, unrelated);
    }
    for (const alter of [
      (s) => {
        s.messages.at(-1).inherited = true;
      },
      (s) => {
        s.messages.at(-1).chartEvidence.digest = 'different';
      },
      (s) => {
        s.messages.splice(-2, 0, {
          id: 'other',
          role: 'assistant',
          content: '新话题',
          runStatus: 'answered'
        });
      },
      (s) => {
        s.messages.splice(0, 2);
      }
    ]) {
      const session = JSON.parse(JSON.stringify(task.session));
      alter(session);
      const next = orchestrate(browser, ['无法确认。'], { workspace, session });
      const reply = (await next.run('auto', '改成折线图')).messages.at(-1);
      assert(!reply.artifacts?.length);
      assert(!reply.toolCalls?.some((t) => t.name === 'export_office_document'));
    }
    fs.appendFileSync(deck.file, 'changed');
    const stale = (await task.run('auto', '那3月呢？')).messages.at(-1);
    assert.equal(stale.runStatus, 'needs_verification', stale.content);
    assert.match(stale.content, /发生变化/);
    assert(!stale.chartEvidence);
    assert(!stale.artifacts?.length);
    assert.equal(fs.readdirSync(workspace).length, 1);
  });

  const renameReview =
    '把第1页的标题改为「季度经营会」，第4页的标题改为「各月直接成本」，第7页的标题改为「下周跟进事项」。';
  const assertHeadings = ({ slides }) =>
    assert.deepEqual(
      [0, 3, 6].map((i) => slides[i].paragraphs[0]),
      ['季度经营会', '各月直接成本', '下周跟进事项']
    );

  test('6. a title batch and revised wording survive recalculation, relaunch and a smaller chart window', async ({
    browser
  }) => {
    const workspace = folder();
    let task = orchestrate(browser, [], { workspace });
    const run = async (prompt) => (await task.run('auto', prompt)).messages.at(-1);
    const first = await inspectCharts(await run(operatingReview));
    const renamed = await inspectCharts(await run(renameReview));
    assertHeadings(renamed);
    await inspectCharts(await run('把第2页的「成本合计」替换为「全部支出」'));
    const modified = await inspectCharts(await run('把第2页的「全部支出」替换为「直接支出」'));
    task = orchestrate(browser, [], { workspace, session: JSON.parse(JSON.stringify(task.session)) });
    const msg = await run(correction);
    const corrected = await inspectCharts(msg);
    assertHeadings(corrected);
    assert.deepEqual(
      msg.toolCalls.map((t) => t.name),
      ['export_office_document']
    );
    assert.doesNotMatch(
      JSON.stringify(msg.presentationFiles[0].chartSource),
      /季度经营会|直接支出|成本合计|288万元/
    );
    assert.match(corrected.slides[1].paragraphs.join(' '), /直接支出 268万元.*利润合计 132万元.*33\.00%/);
    const next = await inspectCharts(await run('只看最后两个月，改成折线图'));
    assertHeadings(next);
    assert.match(next.slides[1].paragraphs.join(' '), /直接支出 208万元.*25\.71%/);
    assert.deepEqual(next.charts[2].values, [12, 60]);
    assert(next.charts.every((c) => c.kind === 'line'));
    await inspectCharts(await run('把第4页的标题改成「支出明细」'));
    const changed = await inspectCharts(await run('把2月成本从68万元改为70万元'));
    assert.equal(changed.slides[3].paragraphs[0], '支出明细');
    assert.match(changed.slides[1].paragraphs.join(' '), /直接支出 210万元/);
    assert.deepEqual(changed.charts[2].values, [10, 60]);
    for (const { file, bytes } of [first, renamed, modified, corrected, next])
      assert(fs.readFileSync(file).equals(bytes));
  });

  test('6. reflow refuses to overwrite conflicting totals and retry can use an explicit reset', async ({
    browser
  }) => {
    const workspace = folder();
    const task = orchestrate(browser, [], { workspace });
    const run = async (prompt) => (await task.run('auto', prompt)).messages.at(-1);
    await inspectCharts(await run(operatingReview));
    const changed = await inspectCharts(await run('把第2页的「288万元」替换为「300万元」'));
    const refused = await run(correction);
    assert.equal(refused.runStatus, 'answered', refused.content);
    assert.match(refused.content, /第 2 页.*冲突.*恢复自动文案/);
    assert(!refused.artifacts?.length);
    assert.equal(fs.readdirSync(workspace).length, 2);
    const confirmed = await inspectCharts(await run('恢复自动文案，' + correction));
    assert.match(confirmed.slides[1].paragraphs.join(' '), /成本合计 268万元/);
    assert(fs.readFileSync(changed.file).equals(changed.bytes));
    assert.deepEqual((await inspectCharts(await run('改成折线图'))).charts[1].values, [60, 68, 140]);
  });

  test('6. a changed unit cannot be silently carried into a chart, undo restores the normal calculation', async ({
    browser
  }) => {
    const workspace = folder();
    const task = orchestrate(browser, [], { workspace });
    const run = async (prompt) => (await task.run('auto', prompt)).messages.at(-1);
    await inspectCharts(await run(operatingReview));
    const manual = await inspectCharts(await run('把第2页的「288万元」替换为「288元」'));
    for (const command of [correction, '换成折线图']) {
      const refused = await run(command);
      assert.equal(refused.runStatus, 'answered', refused.content);
      assert.match(refused.content, /第 2 页.*冲突/);
      assert(!refused.artifacts?.length);
      assert.equal(fs.readdirSync(workspace).length, 2);
    }
    const undo = await run('把第2页的「288元」替换为「288万元」');
    await inspectCharts(undo);
    assert(!undo.presentationFiles[0].chartSource.textEdits?.length);
    const refreshed = await inspectCharts(await run(correction));
    assert.match(refreshed.slides[1].paragraphs.join(' '), /成本合计 268万元/);
    assert(fs.readFileSync(manual.file).equals(manual.bytes));
  });

  test('6. changing an action verb and a cover caption preserves units and updates linked positive and negative numbers', async ({
    browser
  }) => {
    const workspace = folder();
    const task = orchestrate(browser, [], { workspace });
    const run = async (prompt) => (await task.run('auto', prompt)).messages.at(-1);
    await inspectCharts(await run(operatingReview));
    await inspectCharts(
      await run(
        '把第1页的「整体利润率」改为「综合利润率」，第7页的「在本次比较中最低」改为「本期最低」，第7页的「核对」改为「复查」'
      )
    );
    const updated = await inspectCharts(await run(correction));
    assert.equal(updated.slides[0].paragraphs[1], '综合利润率 33.00%');
    assert.match(
      updated.slides[6].paragraphs.join(' '),
      /2月的利润为 12万元，本期最低。.*复查2月的销售额 80万元和成本 68万元/
    );
    const reversed = await inspectCharts(await run('把2月成本从68万元改为98万元'));
    assert.equal(reversed.slides[0].paragraphs[1], '综合利润率 25.50%');
    assert.match(
      reversed.slides[6].paragraphs.join(' '),
      /2月的利润为 -18万元，本期最低。.*复查2月的销售额 80万元和成本 98万元/
    );
  });

  test('6. edited Excel chart titles follow their metric, never the neighboring page', async ({
    browser
  }) => {
    const workspace = folder();
    const task = orchestrate(browser, [], { workspace });
    const file = path.join(folder(), '概览.xlsx');
    fs.writeFileSync(file, await formulaWorkbook());
    const initial = await inspectCharts(
      await ask(
        task,
        file,
        '把附件的「经营概览」工作表做成 PPT，只展示“净收入（万元）”和“完成率”，用折线图。'
      )
    );
    const page = initial.slides.findIndex((s) => s.chart?.name === '完成率') + 1;
    assert(page > 1);
    const run = async (prompt) => (await task.run('auto', prompt)).messages.at(-1);
    await inspectCharts(await run('把第' + page + '页的标题改为「目标达成情况」'));
    const single = await inspectCharts(await run('只看“完成率”'));
    assert.deepEqual(
      single.charts.map((c) => c.name),
      ['完成率']
    );
    assert.equal(single.slides.find((s) => s.chart).paragraphs[0], '目标达成情况');
    const refused = await run('换成“净收入（万元）”');
    assert.equal(refused.runStatus, 'answered', refused.content);
    assert.match(refused.content, /冲突/);
    assert(!refused.artifacts?.length);
    fs.appendFileSync(single.file, 'changed');
    const stale = await run('换成柱状图');
    assert.match(stale.content, /发生变化/);
    assert(!stale.artifacts?.length);
  });

  test('6. a spoken correction rebuilds the original deck, totals, dependent charts and advice without a model', async ({
    browser
  }) => {
    const workspace = folder();
    const task = orchestrate(browser, [], { workspace });
    const first = await inspectCharts((await task.run('auto', operatingReview)).messages.at(-1));
    const msg = (await task.run('auto', correction)).messages.at(-1);
    const changed = await inspectCharts(msg);
    assert.equal(msg.usage?.totalTokens ?? 0, 0);
    assert.deepEqual(
      msg.toolCalls.map((t) => t.name),
      ['export_office_document']
    );
    assert.match(msg.content, /C3.*88.*68/);
    assert.equal(changed.slides.length, 7);
    assert.match(changed.slides[0].paragraphs.join(' '), /33\.00%/);
    assert.match(changed.slides[1].paragraphs.join(' '), /成本合计\s*268.*利润合计\s*132/);
    assert.deepEqual(
      changed.charts.map((c) => c.values),
      [
        [120, 80, 200],
        [60, 68, 140],
        [60, 12, 60],
        [0.5, 0.15, 0.3]
      ]
    );
    assert.match(changed.slides[3].notes, /C3.*68.*更正/);
    assert.match(changed.slides.at(-1).paragraphs.join(' '), /2月.*12\s*万元/);
    assert.doesNotMatch(JSON.stringify(changed.slides), /28\.00%|88万元|-8万元/);
    assert(fs.readFileSync(first.file).equals(first.bytes));
    assert.equal(fs.readdirSync(workspace).length, 2);
    assert.doesNotMatch(JSON.stringify(msg.presentationFiles[0].chartSource), /88万元|68万元/);
    const resumed = orchestrate(browser, [], {
      workspace,
      session: JSON.parse(JSON.stringify(task.session))
    });
    const windowed = await inspectCharts(
      (await resumed.run('auto', '只看最后两个月，改成折线图')).messages.at(-1)
    );
    assert.deepEqual(windowed.charts[2].values, [12, 60]);
    assert.match(windowed.slides[1].paragraphs.join(' '), /25\.71%/);
    assert.doesNotMatch(JSON.stringify(windowed.slides), /1月/);
    const again = await inspectCharts(
      (await resumed.run('auto', '把2月的成本从68万元改为70万元')).messages.at(-1)
    );
    assert.deepEqual(again.charts[2].values, [10, 60]);
    const all = await inspectCharts((await resumed.run('auto', '恢复全部月份')).messages.at(-1));
    assert.deepEqual(all.charts[2].values, [60, 10, 60]);
    assert.match(all.slides[1].paragraphs.join(' '), /32\.50%/);
    assert(fs.readFileSync(changed.file).equals(changed.bytes));
  });

  test('6. source coordinates and Excel formulas survive a batch correction without overwriting the workbook', async ({
    browser
  }) => {
    const workspace = folder();
    const task = orchestrate(browser, [], { workspace });
    const file = path.join(folder(), '原始记录.xlsx');
    const before = await formulaWorkbook();
    fs.writeFileSync(file, before);
    const report = await inspectCharts(
      await ask(task, file, '把附件 Excel 的「业务 明细」工作表做成 PPT，画柱状图。')
    );
    assert.deepEqual(report.charts.at(-1).values, [200, 130, 0, 430]);
    const changed = (await task.run('auto', '将1月的渠道一从80改为95，2月的渠道二改成86。')).messages.at(-1);
    const deck = await inspectCharts(changed);
    assert.deepEqual(
      changed.toolCalls.map((t) => t.name),
      ['read_file', 'export_office_document']
    );
    assert.deepEqual(deck.charts[0].values, [95, 54, 0, 195]);
    assert.deepEqual(deck.charts[1].values, [120, 86, 0, 235]);
    assert.deepEqual(deck.charts.at(-1).values, [215, 140, 0, 430]);
    assert.match(changed.content, /B2.*C3/);
    assert(fs.readFileSync(file).equals(before));
    assert(fs.readFileSync(report.file).equals(report.bytes));
    const refused = (await task.run('auto', '把2月收入改为200')).messages.at(-1);
    assert.match(refused.content, /公式/);
    assert.equal(fs.readdirSync(workspace).length, 2);
  });

  test('6. chart correction conflicts ask again without writing and a fresh exact edit can continue the same chat', async ({
    browser
  }) => {
    const workspace = folder();
    const task = orchestrate(browser, [], { workspace });
    await inspectCharts((await task.run('auto', operatingReview)).messages.at(-1));
    for (const [prompt, issue] of [
      ['把2月的成本从90万元改为68万元', /原值|当前|不符/],
      ['把2月的成本改成680元', /单位/],
      ['把2月的利润改为60万元', /公式|计算/],
      ['把2月的成本改成68万元，再把4月的成本改成88万元', /4月|范围|找不到/],
      ['把2月的成本改成68万元，把2月成本改为67万元', /重复/],
      ['把2月成本改为68万元，重算运费', /运费/],
      ['把2月成本改为88万元', /相同|没有变化/],
      ['把2月销售额改为0万元', /2月.*零/]
    ]) {
      const result = (await task.run('auto', prompt)).messages.at(-1);
      assert.equal(result.runStatus, 'answered', result.content);
      assert.match(result.content, issue);
      assert(!result.artifacts?.length);
      assert(!result.toolCalls?.length);
      assert(!task.session.checkpoint);
      assert.equal(fs.readdirSync(workspace).length, 1);
    }
    const corrected = await inspectCharts((await task.run('auto', '2月成本应该是68万元')).messages.at(-1));
    assert.deepEqual(corrected.charts[1].values, [60, 68, 140]);
  });

  test('6. a correction remains bound to its user message across narrower windows and relaunches', async ({
    browser
  }) => {
    const workspace = folder();
    const task = orchestrate(browser, [], { workspace });
    await task.run('auto', operatingReview);
    const first = await inspectCharts((await task.run('auto', '1月成本改为40万元')).messages.at(-1));
    assert.deepEqual(first.charts[2].values, [80, -8, 60]);
    const selected = await inspectCharts((await task.run('auto', '只看最后两个月')).messages.at(-1));
    assert.doesNotMatch(JSON.stringify(selected.slides), /1月|40万元|B2[:、]|C2[:、]/);
    const conflict = (await task.run('auto', '1月成本改为33万元')).messages.at(-1);
    assert.match(conflict.content, /范围|找不到/);
    const restored = await inspectCharts((await task.run('auto', '恢复全部月份')).messages.at(-1));
    assert.deepEqual(restored.charts[1].values, [40, 88, 140]);
    const session = JSON.parse(JSON.stringify(task.session));
    session.messages.find((m) => m.content === '1月成本改为40万元').content = '1月成本改为20万元';
    const next = orchestrate(browser, [], { workspace, session });
    const stale = (await next.run('auto', '改成折线图')).messages.at(-1);
    assert.match(stale.content, /更正.*变更|原始.*变更/);
    assert(!stale.artifacts?.length);
  });

  test('6. single-series corrections use complete labels and preserve percentages, signed values and units', async ({
    browser
  }) => {
    for (const [source, edit, values] of [
      ['通过率：第一组75%、第二组80%', '把第二组通过率从80%改成82.5%', [0.75, 0.825]],
      ['结余：1月-0.5元、11月0.85元', '1月的结余改成-0.3元', [-0.3, 0.85]],
      ['出货量：华东30吨、华南25吨', '请把华南改成22.5吨', [30, 22.5]]
    ]) {
      const task = orchestrate(browser, [], { workspace: folder() });
      const original = '做一个三页 PPT，画柱状图。' + source + '。';
      await inspectCharts((await task.run('auto', original)).messages.at(-1));
      const changed = await inspectCharts((await task.run('auto', edit)).messages.at(-1));
      assert.deepEqual(changed.charts[0].values, values);
    }
  });

  test('6. multi-metric slides recalculate the overall rate and row differences on a resumed edit', async ({
    browser
  }) => {
    const workspace = folder();
    const task = orchestrate(browser, [], { workspace });
    const result = (await task.run('auto', operatingReview)).messages.at(-1);
    const check = async (message, shortened) => {
      assert.equal(message.runStatus, 'completed', message.content);
      assert.equal(message.usage?.totalTokens ?? 0, 0);
      assert.deepEqual(
        message.toolCalls.map((c) => c.name),
        ['export_office_document']
      );
      const file = message.artifacts[0];
      const bytes = fs.readFileSync(file);
      const { slides } = await readPresentation(file, bytes);
      assert.equal(slides.length, 7);
      const overview = slides[1].paragraphs.join(' ');
      assert.match(overview, shortened ? /销售额合计\s*280\s*万元/ : /销售额合计\s*400\s*万元/);
      assert.match(overview, shortened ? /成本合计\s*228\s*万元/ : /成本合计\s*288\s*万元/);
      assert.match(overview, shortened ? /利润合计\s*52\s*万元/ : /利润合计\s*112\s*万元/);
      assert.match(overview, shortened ? /整体利润率\s*18\.57%/ : /整体利润率\s*28\.00%/);
      const metrics = slides.filter((s) => s.chart);
      assert.deepEqual(
        metrics.map((s) => s.chart.name),
        ['销售额（万元）', '成本（万元）', '利润（万元）', '利润率']
      );
      assert.deepEqual(
        metrics.map((s) => s.chart.values),
        [
          [120, 80, 200],
          [60, 88, 140],
          [60, -8, 60],
          [0.5, -0.1, 0.3]
        ].map((row) => row.slice(shortened ? 1 : 0))
      );
      assert.equal(metrics[3].chart.format, '0.00%');
      assert.match(metrics[2].notes, /利润\s*=\s*销售额\s*[-−]\s*成本/);
      assert.match(metrics[2].notes, /B3.*C3/);
      assert.match(metrics[3].notes, /利润率\s*=\s*利润\s*÷\s*销售额/);
      assert.doesNotMatch(metrics[3].notes, /D[2-4]|E[2-4]/);
      assert.match(slides[6].paragraphs.join(' '), /2月.*-8\s*万元/);
      if (shortened) assert.doesNotMatch(JSON.stringify(slides), /1月|28\.00%|112万元/);
      return bytes;
    };
    const bytes = await check(result, false);
    const resumed = orchestrate(browser, [], {
      workspace,
      session: JSON.parse(JSON.stringify(task.session))
    });
    await check((await resumed.run('auto', '只看最后两个月，改成折线图')).messages.at(-1), true);
    assert(fs.readFileSync(result.artifacts[0]).equals(bytes));
    const stale = JSON.parse(JSON.stringify(resumed.session));
    stale.messages[0].content = stale.messages[0].content.replace('销售额-成本', '销售额+成本');
    const stop = await orchestrate(browser, [], { workspace, session: stale }).run('auto', '恢复全部月份');
    assert.match(stop.messages.at(-1).content, /原始制图要求已变更/);
    assert(!stop.messages.at(-1).artifacts?.length);
  });

  test('6. plain language formulas resolve out of order with row provenance, ignoring data outside the requested range', async ({
    browser
  }) => {
    const file = path.join(folder(), '合格明细.csv');
    fs.writeFileSync(
      file,
      '内部编号,产线,送检（件）,返工（件）,内部备注\n09,甲组,36,6,不公开\n02,乙组,4,2,不公开\n01,合计,40,8,不公开'
    );
    const reply = await ask(
      orchestrate(browser, [], { workspace: folder() }),
      file,
      '把附件 B1:D3 做成 6 页 PPT，用柱状图，分别汇总送检、返工和合格，列出整体合格率。用合格除以送检得到合格率，合格等于送检减去返工。'
    );
    assert.equal(reply.runStatus, 'completed', reply.content);
    const deck = reply.artifacts[0];
    const { slides } = await readPresentation(deck, fs.readFileSync(deck));
    assert.match(slides[1].paragraphs.join(' '), /整体合格率\s*80\.00%/);
    assert.deepEqual(slides[4].chart.values, [30 / 36, 0.5]);
    assert.deepEqual(slides[5].chart.values, [30, 2]);
    assert.match(slides[4].notes, /C3.*D3/);
    assert.doesNotMatch(JSON.stringify(slides), /内部编号|不公开|A2:A3|E2:E3/);
  });

  test('6. spreadsheet and clipboard calculations are generic, unit-aware and exact on decimals', async ({
    browser
  }) => {
    const rows = [
      ['班次', '入库（吨）', '退回（吨）', '补录（吨）'],
      ['甲', '0.3', '0.2', '1'],
      ['乙', '1.1', '0.05', '0.5']
    ];
    const command =
      '做一份 7 页可编辑的 PPT，使用柱状图，分别汇总各项指标。净入库=入库-退回，实际入库=净入库+补录。';
    for (const attached of [true, false]) {
      const task = orchestrate(browser, [], { workspace: folder() });
      const file = path.join(folder(), '验收.xlsx');
      fs.writeFileSync(file, await buildWorkbook([{ name: '数据', rows }]));
      const response = attached
        ? await ask(task, file, '根据附件' + command)
        : (await task.run('auto', command + '\n' + rows.map((r) => r.join('\t')).join('\n'))).messages.at(-1);
      assert.equal(response.runStatus, 'completed', response.content);
      const deck = response.artifacts[0];
      const { slides } = await readPresentation(deck, fs.readFileSync(deck));
      assert.equal(slides.length, 7);
      assert.deepEqual(slides[5].chart.values, [0.1, 1.05]);
      assert.deepEqual(slides[6].chart.values, [1.1, 1.55]);
      assert.match(slides[1].paragraphs.join(' '), /实际入库合计\s*2\.65\s*吨/);
      assert.doesNotMatch(JSON.stringify(slides), /0\.099999/);
    }
  });

  test('6. the ratio of sums rounds only at the end and a compact deck preserves every chart', async ({
    browser
  }) => {
    for (const count of [4, 5]) {
      const task = orchestrate(browser, [], { workspace: folder() });
      const command =
        '用下面的表做一份 ' +
        count +
        ' 页 PPT，画折线图' +
        (count === 5 ? '，给出整体转化率' : '') +
        '。转化率=成交/线索。\n渠道\t成交\t线索\n"渠道甲"\t100\t10000\n"渠道乙"\t101\t10000';
      const result = (await task.run('auto', command)).messages.at(-1);
      assert.equal(result.runStatus, 'completed', result.content);
      const file = result.artifacts[0];
      const { slides } = await readPresentation(file, fs.readFileSync(file));
      assert.equal(slides.length, count);
      assert.deepEqual(slides.at(-1).chart.values, [0.01, 0.0101]);
      assert.deepEqual(slides.at(-1).chart.labels, ['渠道甲', '渠道乙']);
      assert.match(slides[0].paragraphs.join(' '), /整体转化率\s*1\.01%/);
    }
  });

  test('6. independent totals do not mix quantities, money and rates across columns', async ({ browser }) => {
    const task = orchestrate(browser, [], { workspace: folder() });
    const input =
      '做一份 5 页 PPT，使用可编辑柱状图，分别汇总人数和收入。\n| 组别 | 人数（人） | 收入（元） | 通过率 |\n| --- | --- | --- | --- |\n| A | 10 | 400 | 81% |\n| B | 20 | 800 | 95% |';
    const reply = (await task.run('auto', input)).messages.at(-1);
    assert.equal(reply.runStatus, 'completed', reply.content);
    const deck = reply.artifacts[0];
    const { slides } = await readPresentation(deck, fs.readFileSync(deck));
    const summary = slides[1].paragraphs.join(' ');
    assert.match(summary, /人数合计\s*30\s*人/);
    assert.match(summary, /收入合计\s*1200\s*元/);
    assert.doesNotMatch(JSON.stringify(slides), /1230|176%|88%/);
  });

  test('6. unresolved metric references and unsafe or inconsistent calculations cannot reach the writer', async ({
    browser
  }) => {
    for (const [from, to, issue] of [
      ['成本（万元）', '成本（元）', /单位/],
      ['利润=销售额-成本', '利润=销售额-运费', /运费/],
      ['利润=销售额-成本', '利润=利润率-成本', /循环|引用/],
      ['利润=销售额-成本', '销售额=销售额-成本', /重复|已有|冲突/],
      ['80 | 88', '0 | 88', /2月.*零|2月.*0/],
      ['利润率=利润÷销售额', '利润率=利润÷利润', /相同|重复/],
      ['汇总销售额、成本和利润', '汇总销售额、运费和利润', /运费/],
      ['利润率=利润÷销售额', '利润率=利润÷销售额+成本', /公式|运算/],
      ['7 页', '5 页', /页/],
      ['销售额（万元）', '销售额（%）', /单位|百分比/]
    ]) {
      const workspace = folder();
      const task = orchestrate(browser, [], { workspace });
      const reply = (await task.run('auto', operatingReview.replace(from, to))).messages.at(-1);
      assert.notEqual(reply.runStatus, 'completed', to);
      assert.match(reply.content, issue, to + reply.content);
      assert(!reply.toolCalls?.length);
      assert.deepEqual(fs.readdirSync(workspace), []);
    }
    const req = { outputs: [], effects: [], preserve: [], minimumOutputs: 0 };
    for (const extra of ['并发给主管', '不要生成文件', '再上传到网盘', '另存为PDF', '并预测明年的销售额']) {
      assert.equal(
        presentationRequest(operatingReview.replace('利润=销售额-成本', '利润=销售额-成本，' + extra), req),
        undefined,
        extra
      );
    }
  });

  test('6. matching subject and unit statements become a local editable comparison without a model', async ({
    browser
  }) => {
    for (const [input, labels, values, difference, count] of [
      [
        '帮我制作一份 4 页的区域预算汇报 PPT，附演讲者备注。华东预算为120万元，华北预算为80万元。',
        ['华东', '华北'],
        [120, 80],
        /40\s*万元/,
        4
      ],
      [
        '做一份三页的工厂产量对比演示文稿。甲厂产量为350件，乙厂产量为100件，丙厂产量为520件。',
        ['甲厂', '乙厂', '丙厂'],
        [350, 100, 520],
        /420\s*件/,
        3
      ],
      [
        '制作一份 4 页的渠道复盘 PPT，附演讲者备注。线上成交额同比增长12%，线下成交额同比下降6%。',
        ['线上', '线下'],
        [0.12, -0.06],
        /线上成交额同比增长\s*12%.*线下成交额同比下降\s*6%.*18\s*个百分点/,
        4
      ],
      [
        '做3页的区域产量对比PPT。东区产量环比降低2.5%，西区产量环比增加1.5%。',
        ['东区', '西区'],
        [-0.025, 0.015],
        /东区产量环比下降\s*2\.5%.*西区产量环比增长\s*1\.5%.*4\.0\s*个百分点/,
        3
      ],
      [
        '做3页的商品转化率汇报PPT。甲组转化率3.2%，乙组转化率5%。',
        ['甲组', '乙组'],
        [0.032, 0.05],
        /1\.8\s*个百分点/,
        3
      ]
    ]) {
      const task = orchestrate(browser, [], { workspace: folder() });
      const result = (await task.run('auto', input)).messages.at(-1);
      assert.equal(result.runStatus, 'completed', result.content);
      assert.equal(result.usage?.totalTokens ?? 0, 0);
      assert.equal(result.toolCalls.length, 1);
      const [file] = result.artifacts;
      const { slides } = await readPresentation(file, fs.readFileSync(file));
      assert.equal(slides.length, count);
      const series = slides.find((p) => p.chart)?.chart;
      assert.deepEqual(series.labels, labels);
      assert.deepEqual(series.values, values);
      assert.match(slides[1].paragraphs.join(' '), difference);
      assert(slides.slice(1).every((s) => s.notes));
      assert.match(slides.find((s) => s.chart).notes, /请对照图中/);
      if (input.includes('预算')) assert.match(slides[3].notes, /无法判断是否超支/);
      if (input.includes('同比')) assert.match(slides[3].paragraphs.join(' '), /去年同期/);
      assert.doesNotMatch(JSON.stringify(slides), /实际支出|进度符合预期|修正|检查发现问题/);
    }
  });
  test('6. comparison inference must not discard conditions, actions, unit changes or a second metric', () => {
    const req = { outputs: [], effects: [], preserve: [], minimumOutputs: 0 };
    for (const conditions of [
      '甲组预算同比下降2%，乙组预算环比增长3%',
      '甲组预算同比下降-2%，乙组预算同比增长3%',
      '甲组预算同比下降2%，乙组预算同比增长3万元',
      '甲组预算同比下降2%，乙组预算3%',
      '甲组预算20万元，乙组预算为40元',
      '甲组预算20万元，乙组收入40万元',
      '甲组预算20万元，乙组预算上限40万元',
      '甲组预算20万元，乙组预算40万元。解释差异原因',
      '甲组预算20万元，乙组预算40万元，另存一份报告',
      '甲组预算20万元，乙组计划预算40万元',
      '甲组预算20万元，甲组预算40万元'
    ]) {
      assert(
        !presentationRequest('制作一份4页的预算汇报PPT。' + conditions, req)?.sources?.chart,
        conditions
      );
    }
  });

  const figuresRequest =
    '给管理层做一份 4 页的区域销售复盘 PPT，包含可编辑柱状图、总销售额和行动建议。各区销售额：华东 120 万元，华南 85 万元，华北 95 万元。';
  const writtenReview =
    '请做一份 5 页的季度经营复盘 PPT，用折线图，利润=收入-成本，汇总收入、成本和利润。1月收入120万元，成本80万元；2月收入145万元，成本95万元；3月收入180万元，成本110万元。';
  test('6. follow-up narration keeps workbook labels, formulas, units and signed percentages together', async ({
    browser
  }) => {
    for (const [prompt, facts] of [
      [
        writtenReview,
        [
          /利润合计 160万元/,
          /收入合计 445万元.*成本合计 285万元.*利润合计 160万元/,
          /1月为 120万元.*3月为 180万元/,
          /2月为 95万元/,
          /利润逐步上升.*1月为 40万元.*2月为 50万元.*3月为 70万元/
        ]
      ],
      [
        '做3页的区域产量对比PPT。东区产量环比降低2.5%，西区产量环比增加1.5%。',
        [/4\.0 个百分点/, /下降 2\.5%.*增长 1\.5%/, /东区为 -2\.5%.*西区为 1\.5%/]
      ],
      [
        figuresRequest,
        [
          /相差 35万元/,
          /合计 300万元.*华东 120万元.*华南 85万元.*40%/,
          /华东为 120万元.*华南为 85万元.*华北为 95万元/,
          /跨期入账/
        ]
      ]
    ]) {
      const workspace = folder();
      const initial = orchestrate(browser, [], { workspace });
      const original = await inspectCharts((await initial.run('auto', prompt)).messages.at(-1));
      const replies =
        prompt === figuresRequest
          ? [
              (messages) => {
                const request = messages.at(-1).content;
                assert.match(request, /第 4 页「下一步行动建议」/);
                assert.doesNotMatch(request, /第 [123] 页|120万元|300万元/);
                return '第 4 页：我们先对照华东与华南的订单明细，核对退单和跨期入账。再拆分订单量与平均订单金额，看看哪项更能解释差额。';
              }
            ]
          : [];
      const task = orchestrate(browser, replies, {
        workspace,
        session: JSON.parse(JSON.stringify(initial.session))
      });
      const message = (await task.run('auto', '给刚才的PPT每页加一段讲稿。')).messages.at(-1);
      const revised = await inspectCharts(message);
      assert.deepEqual(revised.charts, original.charts);
      assert.equal(revised.slides.length, facts.length);
      if (prompt !== figuresRequest) assert.equal(message.usage?.totalTokens ?? 0, 0);
      for (const [index, slide] of revised.slides.entries()) {
        const old = original.slides[index];
        assert.deepEqual(slide.paragraphs, old.paragraphs);
        assert(slide.notes.endsWith(old.notes));
        assert.match(slide.notes.split('\n')[0], facts[index]);
      }
      assert.deepEqual(fs.readFileSync(original.file), original.bytes);
    }
  });
  test('6. spoken data rows create real series and formulas, survive a reload and recalculate only the revised copy', async ({
    browser
  }) => {
    const workspace = folder();
    const task = orchestrate(browser, [], { workspace });
    const reply = (await task.run('auto', writtenReview)).messages.at(-1);
    const deck = await inspectCharts(reply);
    assert.deepEqual(
      reply.toolCalls.map((call) => call.name),
      ['export_office_document']
    );
    assert.equal(reply.usage?.totalTokens ?? 0, 0);
    assert.equal(deck.slides.length, 5);
    assert.equal(deck.slides[0].paragraphs[0], '季度经营复盘');
    assert.match(
      deck.slides[1].paragraphs.join(' '),
      /收入合计\s*445万元.*成本合计\s*285万元.*利润合计\s*160万元/
    );
    assert.deepEqual(
      deck.charts.map((c) => c.values),
      [
        [120, 145, 180],
        [80, 95, 110],
        [40, 50, 70]
      ]
    );
    for (const chart of deck.charts) {
      assert.equal(chart.kind, 'line');
      assert.deepEqual(chart.labels, ['1月', '2月', '3月']);
    }
    assert.match(deck.slides[4].notes, /2月.*50/);
    const zip = await JSZip.loadAsync(deck.bytes);
    assert.equal(Object.keys(zip.files).filter((name) => name.endsWith('.xlsx')).length, 3);
    const session = JSON.parse(JSON.stringify(task.session));
    const reopened = orchestrate(browser, [], { workspace, session });
    const corrected = await inspectCharts(
      (await reopened.run('auto', '把2月的成本从95万元改为85万元，重新计算利润。')).messages.at(-1)
    );
    assert.deepEqual(
      corrected.charts.map((c) => c.values),
      [
        [120, 145, 180],
        [80, 85, 110],
        [40, 60, 70]
      ]
    );
    assert.match(corrected.slides[1].paragraphs.join(' '), /成本合计\s*275万元.*利润合计\s*170万元/);
    assert(fs.readFileSync(deck.file).equals(deck.bytes));
    const stale = JSON.parse(JSON.stringify(task.session));
    stale.messages[0].content = stale.messages[0].content.replace('145', '150');
    const rejected = await orchestrate(browser, [], { workspace, session: stale }).run('auto', '换成柱状图');
    assert(!rejected.messages.at(-1).artifacts?.length);
  });
  test('6. spoken data rows align by field name, retain units and do not average rates', async ({
    browser
  }) => {
    for (const [prompt, expected, overview] of [
      [
        '做一份 4 页的项目进度 PPT，用柱状图。设计组：已完成12项，待处理3项；研发组：待处理6项，已完成9项；测试组：已完成8项，待处理0项。',
        [
          [12, 9, 8],
          [3, 6, 0]
        ],
        /已完成.*12项/
      ],
      [
        '帮我做一份 5 页的渠道转化 PPT，用柱状图，转化率=成交数/咨询数，给出整体转化率。线上：咨询数200人，成交数50人；门店：咨询数80人，成交数40人。',
        [
          [200, 80],
          [50, 40],
          [0.25, 0.5]
        ],
        /整体转化率\s*32\.14%/
      ],
      [
        '华东：时长 1.5 小时，完成率 80%；华南：时长 2 小时，完成率 95%。把这些数据做成4页的服务质量PPT，画柱状图。',
        [
          [1.5, 2],
          [0.8, 0.95]
        ],
        /时长.*小时/
      ],
      [
        '做一份4页的经营对比PPT，柱状图。华东收入1,200万元、利润-20.5万元；华南收入980万元、利润0万元。',
        [
          [1200, 980],
          [-20.5, 0]
        ],
        /收入.*万元/
      ]
    ]) {
      const result = (
        await orchestrate(browser, [], { workspace: folder() }).run('auto', prompt)
      ).messages.at(-1);
      const deck = await inspectCharts(result);
      assert.deepEqual(
        deck.charts.map((c) => c.values),
        expected
      );
      assert(deck.charts.every((c) => c.kind === 'column'));
      assert.match(deck.slides[1].paragraphs.join(' '), overview);
    }
  });
  test('6. spoken data rows can surround a brief or precede calculations without needing a table or chart keyword', async ({
    browser
  }) => {
    for (const brief of [
      '帮我做一个5页的产能汇报PPT。1月产量40件，返工量5件，2月产量60件，返工量3件。合格量=产量-返工量，汇总合格量。',
      '帮我做一个5页的产能汇报PPT，用折线图。产量：1月40件，2月60件；返工量：2月3件，1月5件。合格量=产量-返工量，汇总合格量。',
      '离线做一份 5 页的产能汇报 PPT，合格量=产量-返工量，汇总合格量，数据如下：\n1月：产量40件，返工量5件\n2月：返工量3件，产量60件',
      '1月：产量40件、返工量5件；2月：产量60件、返工量3件。帮我做一个5页的产能汇报PPT，画折线图，合格量=产量-返工量，汇总合格量。'
    ]) {
      const job = orchestrate(browser, [], { workspace: folder() });
      const message = (await job.run('auto', brief)).messages.at(-1);
      const deck = await inspectCharts(message);
      assert.equal(deck.slides[0].paragraphs[0], '产能汇报');
      assert(deck.charts.every((chart) => chart.kind === 'line'));
      assert.deepEqual(
        deck.charts.map((chart) => chart.values),
        [
          [40, 60],
          [5, 3],
          [35, 57]
        ]
      );
      assert.match(deck.slides[1].paragraphs.join(' '), /合格量合计\s*92件/);
    }
  });
  test('6. spoken data rows keep a category on either side of a comma-delimited instruction', async ({
    browser
  }) => {
    for (const prompt of [
      '做一份4页的交付PPT，画柱状图，甲组：已完成12项，未完成2项；乙组：已完成6项，未完成5项；丙组：已完成9项，未完成8项。',
      '甲组：已完成12项，未完成2项；乙组：已完成6项，未完成5项；丙组：已完成9项，未完成8项，做成4页的交付PPT，画柱状图。',
      '做一份四页的交付PPT，甲组：已完成12项，未完成2项；乙组：已完成6项，未完成5项；丙组：已完成9项，未完成8项，画柱状图。'
    ]) {
      const result = (
        await orchestrate(browser, [], { workspace: folder() }).run('auto', prompt)
      ).messages.at(-1);
      const deck = await inspectCharts(result);
      assert.deepEqual(
        deck.charts.map((chart) => chart.values),
        [
          [12, 6, 9],
          [2, 5, 8]
        ],
        prompt
      );
    }
  });
  test('6. spoken data rows never drop ambiguous or partial input and never absorb another action', async ({
    browser
  }) => {
    for (const [rows, problem] of [
      ['1月收入10元；2月收入20元，支出5元；3月收入20元，支出15元', /首组|缺少/],
      ['1月收入12元，支出6元；2月收入9元', /缺少.*支出/],
      ['1月收入12元，支出6元；2月收入9元，收入8元', /重复/],
      ['1月收入12元，支出6元；1月收入9元，支出8元', /重复/],
      ['1月收入12元，支出6元；2月收入9万元，支出5元', /单位/],
      ['1月收入12元，支出6元；2月收入约9元，支出5元', /明确/],
      ['1月收入12元，支出6元；2月收入待核对，支出5元', /明确/],
      ['华东收入10元，成本5元；华南收入10元，成本7元；华中收入待定，成本未知', /华中.*明确/],
      ['收入：1月12元、2月13元；支出：1月8元、3月7元', /缺少|不一致/],
      ['收入：1月12元、2月13元；支出：1月8元、1月7元', /重复/],
      ['收入：1月12元、2月13元；3月：收入8元、支出7元', /混用|不一致/],
      ['甲：人数10人、工时5小时；合计：人数10人、工时5小时', /汇总/]
    ]) {
      const workspace = folder();
      const prompt = '做一份4页汇报PPT，使用柱状图。' + rows + '。';
      const result = (await orchestrate(browser, [], { workspace }).run('auto', prompt)).messages.at(-1);
      assert.notEqual(result.runStatus, 'completed', prompt);
      assert.match(result.content, problem, prompt);
      assert.deepEqual(fs.readdirSync(workspace), []);
    }
    const req = { outputs: [], minimumOutputs: 0, effects: [], preserve: [] };
    for (const extra of [
      '再发给同事',
      '生成另一个Excel',
      '另存为 PDF',
      '只写大纲',
      '按利润排序',
      '预测下月收入',
      '打开刚才的文件',
      '不要做图表'
    ]) {
      assert.equal(presentationRequest(writtenReview + extra, req), undefined, extra);
    }
  });
  test('6. spoken category figures become an editable presentation with a checked sum and scoped recommendations', async ({
    browser
  }) => {
    const workspace = folder();
    const task = orchestrate(browser, [], { workspace });
    const result = (await task.run('auto', figuresRequest)).messages.at(-1);
    assert.equal(result.runStatus, 'completed', result.content);
    assert.deepEqual(
      result.toolCalls.map((c) => c.name),
      ['export_office_document']
    );
    assert.equal(result.usage?.totalTokens ?? 0, 0);
    const file = result.artifacts[0];
    const bytes = fs.readFileSync(file);
    const { slides } = await readPresentation(file, bytes);
    assert.equal(slides.length, 4);
    assert.match(slides[0].paragraphs[0], /区域销售复盘/);
    assert.match(slides[1].paragraphs.join(' '), /销售额.*300\s*万元/);
    assert.match(slides[1].paragraphs.join(' '), /35\s*万元/);
    assert.match(slides[1].paragraphs.join(' '), /华东.*40%/);
    assert.deepEqual(slides[2].chart.labels, ['华东', '华南', '华北']);
    assert.deepEqual(slides[2].chart.values, [120, 85, 95]);
    assert.equal(slides[2].chart.kind, 'column');
    assert.match(slides[2].chart.name, /销售额.*万元/);
    assert.match(slides[2].notes, /华南.*85/);
    assert.match(slides[3].paragraphs[0], /建议/);
    assert.match(slides[3].paragraphs.join(' '), /华南/);
    const again = orchestrate(browser, [], { workspace, session: JSON.parse(JSON.stringify(task.session)) });
    const revised = (await again.run('auto', '把图表改成饼图')).messages.at(-1);
    assert.equal(revised.runStatus, 'completed', revised.content);
    assert(fs.readFileSync(file).equals(bytes));
    const updated = await readPresentation(revised.artifacts[0], fs.readFileSync(revised.artifacts[0]));
    assert.equal(updated.slides[2].chart.kind, 'pie');
    assert.deepEqual(updated.slides[2].chart.values, [120, 85, 95]);
    assert.match(updated.slides[1].paragraphs.join(' '), /300\s*万元/);
    const session = JSON.parse(JSON.stringify(task.session));
    session.messages[0].content = figuresRequest.replace('120', '180');
    const stale = (
      await orchestrate(browser, [], { workspace, session }).run('auto', '改成折线图')
    ).messages.at(-1);
    assert.match(stale.content, /原表/);
    assert(!stale.artifacts?.length);
  });
  test('6. inline data supports decimals, shared units, signed quantities, chronology and percentage points', async ({
    browser
  }) => {
    for (const [request, labels, values, kind, expected] of [
      [
        '做一份3页的出货复盘PPT，画折线图并计算合计。月度出货量（吨）：1月 0.1，2月 0.2，3月 0.3。',
        ['1月', '2月', '3月'],
        [0.1, 0.2, 0.3],
        'line',
        /0\.6\s*吨/
      ],
      [
        '制作 3 页的测试汇报 PPT，用柱形图。通过率：组甲 85.5%，组乙 90.1%，组丙 75.3%。',
        ['组甲', '组乙', '组丙'],
        [0.855, 0.901, 0.753],
        'column',
        /14\.8\s*个百分点/
      ],
      [
        '给团队做一份 3 页的成本分析 PPT，用柱状图，列出合计。结余：甲组-14.2元，乙组12.1元，丙组6.1元。',
        ['甲组', '乙组', '丙组'],
        [-14.2, 12.1, 6.1],
        'column',
        /4(?:\.0)?\s*元/
      ],
      [
        '做成两页活动报告 PPT，使用饼图。报名人数：线上36人、现场24人。',
        ['线上', '现场'],
        [36, 24],
        'pie',
        /报名人数/
      ]
    ]) {
      const task = orchestrate(browser, [], { workspace: folder() });
      const result = (await task.run('auto', request)).messages.at(-1);
      assert.equal(result.runStatus, 'completed', request + result.content);
      const file = result.artifacts[0];
      const { slides } = await readPresentation(file, fs.readFileSync(file));
      const series = slides.find((s) => s.chart)?.chart;
      assert.equal(series.kind, kind);
      assert.deepEqual(series.labels, labels);
      assert.deepEqual(series.values, values);
      assert.match(slides.flatMap((s) => s.paragraphs).join(' '), expected);
    }
  });
  test('6. incomplete, conflicting and non-additive values are not silently charted or sent to a writer', async ({
    browser
  }) => {
    for (const [data, issue] of [
      ['销售额：华东120万元，华南80元', /单位/],
      ['销售额：华东120，华南80万元', /单位/],
      ['销售额：华东120万元，华南待确认', /数值/],
      ['销售额：甲 01元，乙 20元', /数值/],
      ['销售额：甲 1e3元，乙 20元', /数值/],
      ['销售额：甲 12345678901234元，乙 1元', /数值/],
      ['销售额：华东120，华南80，合计200', /汇总/],
      ['销售额：华东120，华东80', /重复|唯一/],
      ['转化率：华东80%，华南70%', /相加|求和|合计/],
      ['库存余额：1月38件，2月29件', /相加|求和|合计/]
    ]) {
      const workspace = folder();
      const task = orchestrate(browser, [], { workspace });
      const result = (await task.run('auto', '做一个三页PPT，包含柱状图和合计。' + data + '。')).messages.at(
        -1
      );
      assert.notEqual(result.runStatus, 'completed', data);
      assert.match(result.content, issue, data + result.content);
      assert(!result.toolCalls?.length);
      assert.deepEqual(fs.readdirSync(workspace), []);
    }
    const wrongMetric = orchestrate(browser, [], { workspace: folder() });
    const conflict = (
      await wrongMetric.run('auto', figuresRequest.replace('各区销售额', '各区成本'))
    ).messages.at(-1);
    assert.match(conflict.content, /核对指标/);
    assert(!conflict.artifacts?.length);
    const req = { outputs: [], effects: [], preserve: [], minimumOutputs: 0 };
    for (const other of [
      '另存为PDF',
      '并发给主管',
      '同时生成Excel',
      '预测下个月销售额',
      '把表格上传',
      '不要制作文件',
      '只写大纲'
    ]) {
      const prompt = figuresRequest.replace('行动建议', '行动建议，' + other);
      assert.equal(presentationRequest(prompt, req), undefined, prompt);
    }
    assert.equal(presentationRequest(figuresRequest + '再发给主管。', req), undefined);
  });
  test('6. inline values may precede an offline request without dropping signs or merging identifiers and numbers', async ({
    browser
  }) => {
    for (const [prompt, labels, values, pattern] of [
      [
        '给团队做一份3页的采购分析PPT，画柱形图。采购量：华为 60 台、联想 20 台。',
        ['华为', '联想'],
        [60, 20],
        /40\s*台/
      ],
      [
        '报名人数：北站 1,530 人、南站 1,120 人。离线制作 3 页的报名复盘 PPT，用柱状图，列出总人数。',
        ['北站', '南站'],
        [1530, 1120],
        /2650\s*人/
      ],
      [
        '请做一个三页PPT，画折线图，不要联网。营收分别为1月12.30万、2月8.05万、3月11万。',
        ['1月', '2月', '3月'],
        [12.3, 8.05, 11],
        /4\.25\s*万/
      ],
      [
        '做一份 3 页的成本分析 PPT，用柱状图，计算总成本。成本（元）：A1:12.30，A2:-1.05，B2:0.10。',
        ['A1', 'A2', 'B2'],
        [12.3, -1.05, 0.1],
        /11\.35\s*元/
      ]
    ]) {
      const task = orchestrate(browser, [], { workspace: folder() });
      const reply = (await task.run('auto', prompt)).messages.at(-1);
      assert.equal(reply.runStatus, 'completed', prompt + reply.content);
      const file = reply.artifacts[0];
      const { slides } = await readPresentation(file, fs.readFileSync(file));
      const series = slides.find((s) => s.chart)?.chart;
      assert.equal(slides.length, 3);
      assert(!/^[三3]页/u.test(slides[0].paragraphs[0]));
      assert.deepEqual(series.labels, labels);
      assert.deepEqual(series.values, values);
      assert.match(slides.flatMap((s) => s.paragraphs).join(' '), pattern);
    }
  });
  test('6. imported and pasted tables share the same checked totals and recompute after a window edit', async ({
    browser
  }) => {
    for (const attached of [true, false]) {
      const workspace = folder();
      const task = orchestrate(browser, [], { workspace });
      const file = path.join(folder(), '出货.xlsx');
      const rows = [
        ['月份', '出货量（箱）'],
        ['1月', '10'],
        ['2月', '45'],
        ['3月', '25']
      ];
      fs.writeFileSync(file, await buildWorkbook([{ name: '出货', rows }]));
      const command = '做一份 4 页的出货复盘 PPT，画折线图，计算合计，并给出行动建议。';
      const first = attached
        ? await ask(task, file, '根据附件' + command)
        : (
            await task.run('auto', command + '\n|月份|出货量（箱）|\n|---|---|\n|1月|10|\n|2月|45|\n|3月|25|')
          ).messages.at(-1);
      assert.equal(first.runStatus, 'completed', first.content);
      const verify = async (msg, values, sum) => {
        const file = msg.artifacts[0];
        const { slides } = await readPresentation(file, fs.readFileSync(file));
        assert.equal(slides.length, 4);
        assert.match(slides[1].paragraphs.join(' '), sum);
        assert.deepEqual(slides[2].chart.values, values);
        assert.match(slides[3].paragraphs[0], /建议/);
      };
      await verify(first, [10, 45, 25], /80\s*箱/);
      const next = orchestrate(browser, [], { workspace, session: JSON.parse(JSON.stringify(task.session)) });
      const again = (await next.run('auto', '只看最后两个月')).messages.at(-1);
      assert.equal(again.runStatus, 'completed', again.content);
      await verify(again, [45, 25], /70\s*箱/);
    }
  });
  test('6. chart revisions stop before publication if the source or the earlier deck changes', async ({
    browser
  }) => {
    for (const mutation of [
      'replaced',
      'changed',
      'deleted',
      'deck',
      'during-read',
      'during-export',
      'message'
    ]) {
      const workspace = folder();
      const file = path.join(workspace, '业绩.csv');
      const input = '月份,收入\n1月,80\n2月,70\n3月,60';
      fs.writeFileSync(file, input);
      const task = orchestrate(browser, [], { workspace });
      const first = await ask(task, file, '把附件做成 PPT，画折线图。');
      assert.equal(first.runStatus, 'completed', first.content);
      const [deck] = first.artifacts;
      const change = () => fs.writeFileSync(file, input.replace('70', '75'));
      if (mutation === 'replaced') {
        fs.renameSync(file, file + '.old');
        fs.writeFileSync(file, input);
      }
      if (mutation === 'deleted') fs.unlinkSync(file);
      if (mutation === 'changed') change();
      if (mutation === 'deck') fs.appendFileSync(deck, '!');
      if (mutation === 'message') task.session.messages.find((m) => m.role === 'user').attachments = [];
      let raced = false;
      const runner = orchestrate(browser, [], {
        workspace,
        session: task.session,
        onPresenceChange: ({ statusText }) => {
          if (raced) return;
          if (mutation === 'during-read' && statusText?.includes('正在读取')) {
            raced = true;
            change();
          }
          if (mutation === 'during-export' && statusText?.includes('正在写入图表')) {
            raced = true;
            fs.appendFileSync(deck, '!');
          }
        }
      });
      const result = (await runner.run('auto', '只看最后两个月')).messages.at(-1);
      if (mutation.startsWith('during')) assert.ok(raced, mutation);
      assert.notEqual(result.runStatus, 'completed', mutation);
      assert.match(
        result.content,
        /原表|已变更|发生变化|重新添加|未能完整读取|未能交付|导出文档失败/,
        mutation + ' ' + result.content
      );
      assert(!result.artifacts?.length);
      assert.deepEqual(
        fs.readdirSync(workspace).filter((n) => n.endsWith('.pptx')),
        [path.basename(deck)]
      );
    }
  });
  test('6. first and last month filters stay inside a chosen rectangle and keep the original category column', async ({
    browser
  }) => {
    const workspace = folder();
    const file = path.join(workspace, '业绩.tsv');
    fs.writeFileSync(
      file,
      '说明\n备注\t支出\t月份\t利润\n错\t2\t2025-11\t-1\n错\t3\t2025-12\t5\n错\t4\t2026-01\t6\n错\t8\t2026-02\t10\n错\t88\t2026-03\t12'
    );
    const task = orchestrate(browser, [], { workspace });
    const first = await ask(
      task,
      file,
      '把附件的 B2:D6 做成 PPT，以“月份”为横轴，只展示“支出”，只看前三个月，用折线图，标题为《经营明细》。'
    );
    assert.equal(first.runStatus, 'completed', first.content);
    const open = async (reply) => readPresentation(reply.artifacts[0], fs.readFileSync(reply.artifacts[0]));
    assert.deepEqual((await open(first)).slides[1].chart.values, [2, 3, 4]);
    const answer = (await task.run('auto', '只看最近2个月，指标改为利润')).messages.at(-1);
    assert.equal(answer.runStatus, 'completed', answer.content);
    const { slides } = await open(answer);
    assert(slides[0].paragraphs.includes('经营明细'));
    assert.deepEqual(slides[1].chart.labels, ['2026-01', '2026-02']);
    assert.deepEqual(slides[1].chart.values, [6, 10]);
    assert.match(slides[1].notes, /C5:C6 \/ D5:D6/);
    const all = (await task.run('auto', '恢复全部月份')).messages.at(-1);
    assert.deepEqual((await open(all)).slides[1].chart.values, [-1, 5, 6, 10]);
  });
  test('6. a time request never treats unverified, unordered or missing months as consecutive data', async ({
    browser
  }) => {
    for (const [labels, command] of [
      [['甲', '乙', '丙'], '只看前两个月'],
      [['1月', '3月', '2月'], '只保留最后两个月'],
      [['一月', '二月', '四月'], '只看最近两个月'],
      [['1月', '2月', '3月'], '只看前四个月'],
      [['1月', '2月', '3月'], '改成只看最后一行'],
      [['1月', '2月', '3月'], '换成「利润」']
    ]) {
      const workspace = folder();
      const file = path.join(workspace, '趋势.csv');
      fs.writeFileSync(file, ['月份,收入', ...labels.map((s, i) => s + ',' + i)].join('\n'));
      const task = orchestrate(browser, [], { workspace });
      const first = await ask(task, file, '把附件做成 PPT，画折线图。');
      assert.equal(first.runStatus, 'completed', first.content);
      const result = (await task.run('auto', command)).messages.at(-1);
      assert.notEqual(result.runStatus, 'completed', result.content);
      assert.match(result.content, /月份|区间|制图字段|唯一匹配/);
      assert(!result.artifacts?.length);
    }
  });

  test('6. chart corrections keep explicit page counts and leave unrelated requests alone', async ({
    browser
  }) => {
    const workspace = folder();
    const file = path.join(workspace, '业绩.csv');
    fs.writeFileSync(file, '月份,收入\n1月,80\n2月,70\n3月,60\n4月,50');
    const task = orchestrate(browser, [], { workspace });
    const first = await ask(task, file, '把附件做成 3 页 PPT，画折线图。');
    assert.equal(first.runStatus, 'completed', first.content);
    const preview = (await task.run('auto', '预览第 2 页')).messages.at(-1);
    assert.equal(preview.runStatus, 'completed', preview.content);
    const change = (await task.run('auto', '换成柱状图')).messages.at(-1);
    assert.equal(change.runStatus, 'completed', change.content);
    const [copy] = change.artifacts;
    const { slides } = await readPresentation(copy, fs.readFileSync(copy));
    assert.equal(slides.length, 3);
    assert.equal(slides[2].chart.kind, 'column');
    for (const command of [
      '把电脑的音量改成60%',
      '把屏幕亮度调到70%',
      '把1月收入从80改成85，发给主管',
      '把2月的收入改成65，同时更新原表',
      '如果把1月收入改为99会怎么样？',
      '不要换成折线图。',
      '怎么换成折线图？',
      '改成只看前三个月，然后发给老板。',
      '改成只看前三个月，改用柱状图，换成折线图。',
      '换成中文',
      '换成折线图，另存为 PDF',
      '换成折线图，删除旧版'
    ]) {
      const runner = orchestrate(browser, ['已收到。'], {
        workspace,
        session: JSON.parse(JSON.stringify(task.session))
      });
      const result = (await runner.run('auto', command)).messages.at(-1);
      assert(!result.artifacts?.length, command);
      assert(
        !result.toolCalls?.some((c) => ['read_file', 'export_office_document'].includes(c.name)),
        command
      );
    }
    const next = orchestrate(browser, ['已收到。'], {
      workspace,
      session: JSON.parse(JSON.stringify(task.session))
    });
    next.session.messages.push({
      role: 'assistant',
      runStatus: 'answered',
      id: 'newer',
      content: '最新话题'
    });
    const result = (await next.run('auto', '换成折线图')).messages.at(-1);
    assert(!result.artifacts?.length);
    assert(!result.toolCalls?.length);
  });

  const scopePrompt = '把附件的「经营概览」工作表做成可编辑 PPT，只展示“完成率”，按月份画折线图，不联网。';

  test('6. successive chart corrections rebind to the exact workbook and keep earlier copies after reload', async ({
    browser
  }) => {
    const workspace = folder();
    const file = path.join(workspace, '指标.xlsx');
    const bytes = await formulaWorkbook();
    fs.writeFileSync(file, bytes);
    let runner = orchestrate(browser, [], { workspace });
    const first = await ask(runner, file, scopePrompt);
    assert.equal(first.runStatus, 'completed', first.content);
    const saved = new Map([
      [file, bytes],
      [first.artifacts[0], fs.readFileSync(first.artifacts[0])]
    ]);
    for (const [command, name, kind, labels, values, ref] of [
      ['改成只看前三个月。', '完成率', 'line', ['1月', '2月', '3月'], [0.75, 100 / 150, 0], /A2:A4 \/ C2:C4/],
      [
        '换成“净收入（万元）”，改用柱状图。',
        '净收入（万元）',
        'column',
        ['1月', '2月', '3月'],
        [180, 100, -30],
        /A2:A4 \/ B2:B4/
      ],
      ['只保留最后两个月', '净收入（万元）', 'column', ['3月', '4月'], [-30, 420], /A4:A5 \/ B4:B5/],
      ['换成折线图', '净收入（万元）', 'line', ['3月', '4月'], [-30, 420], /A4:A5 \/ B4:B5/],
      [
        '恢复全部月份',
        '净收入（万元）',
        'line',
        ['1月', '2月', '3月', '4月'],
        [180, 100, -30, 420],
        /A2:A5 \/ B2:B5/
      ]
    ]) {
      const session = JSON.parse(JSON.stringify(runner.session));
      runner = orchestrate(browser, [], { session, workspace });
      const answer = (await runner.run('auto', command)).messages.at(-1);
      assert.equal(answer.runStatus, 'completed', command + ' ' + answer.content);
      assert.equal(answer.usage?.totalTokens ?? 0, 0);
      assert.deepEqual(
        answer.toolCalls.map((c) => c.name),
        ['read_file', 'export_office_document']
      );
      assert.equal(answer.toolCalls[0].args.path, file);
      const [out] = answer.artifacts;
      assert(!saved.has(out));
      for (const [previous, data] of saved) assert(fs.readFileSync(previous).equals(data));
      saved.set(out, fs.readFileSync(out));
      const { slides } = await readPresentation(out, saved.get(out));
      assert.equal(slides.length, 2);
      assert.deepEqual(slides[1].chart.labels, labels);
      assert.equal(slides[1].chart.name, name);
      assert.equal(slides[1].chart.kind, kind);
      assert.deepEqual(slides[1].chart.values, values);
      assert.match(slides[1].notes, ref);
      assert(!slides[1].notes.includes('99999'));
    }
  });

  test('6. a requested metric is a real output boundary even when it depends on omitted formula columns', async ({
    browser
  }) => {
    const workspace = folder();
    const file = path.join(workspace, '数据.xlsx');
    const source = await formulaWorkbook();
    fs.writeFileSync(file, source);
    const reply = await ask(
      orchestrate(browser, [], { workspace }),
      file,
      '把附件的「经营概览」工作表做成可编辑 PPT，只展示“完成率”，按月份画折线图，不联网。'
    );
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.deepEqual(
      reply.toolCalls.map((c) => c.name),
      ['read_file', 'export_office_document']
    );
    assert.equal(reply.usage?.totalTokens ?? 0, 0);
    const [out] = reply.artifacts;
    const bytes = fs.readFileSync(out);
    const { slides } = await readPresentation(out, bytes);
    assert.equal(slides.length, 2, 'Only the selected metric may be published.');
    const page = slides[1];
    assert.equal(page.chart.name, '完成率');
    assert.deepEqual(page.chart.values, [0.75, 100 / 150, 0, 1.05]);
    assert.match(page.notes, /A2:A5 \/ C2:C5/);
    assert.match(page.notes, /C3 66\.67%（本机重算）/);
    assert.match(reply.content, /重算 4 个/);
    assert.match(reply.content, /A2:A5.*C2:C5/);
    assert.doesNotMatch(JSON.stringify(slides), /净收入|99999/);
    const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
    const books = Object.keys(zip.files).filter((n) => /^ppt\/embeddings\/.*\.xlsx$/.test(n));
    assert.equal(books.length, 1);
    const book = await JSZip.loadAsync(await zip.file(books[0]).async('nodebuffer'));
    const cells = get(await content(book, 'xl/worksheets/sheet1.xml'), 'c');
    assert.deepEqual(
      cells.filter((c) => c.getAttribute('t') === 'n').map((c) => Number(c.textContent)),
      page.chart.values
    );
    assert(!cells.some((c) => c.textContent.includes('净收入')));
    assert(fs.readFileSync(file).equals(source));
  });

  test('6. an offset Excel range binds a non-first category, metric order and original cell coordinates', async ({
    browser
  }) => {
    const workspace = folder();
    const file = path.join(workspace, '门店.xlsx');
    const zip = await JSZip.loadAsync(
      await buildWorkbook([
        {
          name: '门店',
          rows: [
            ['说明', '不导出', '产品', '数据', '摘要', '备注'],
            ['内部', '保密', '保密', '保密', '保密', '保密'],
            ['记录', '负责人', '退货率', '月份', '净收入（万元）', '批注'],
            ['01', '内部甲', '5%', '一月', '0', '不公开'],
            ['02', '内部乙', '0%', '二月', '6', '不公开'],
            ['03', '内部丙', '20%', '三月', '-3', '不公开'],
            ['04', '内部合计', '25%', '合计', '3', '不公开']
          ]
        }
      ])
    );
    const sheet = 'xl/worksheets/sheet1.xml';
    const xml = await zip.file(sheet).async('string');
    zip.file(
      sheet,
      xml
        .replace(/<c r="B4"[^>]*>.*?<\/c>/u, '<c r="B4"><f>UNSUPPORTED(99)</f><v>1000</v></c>')
        .replace(/<c r="E5"[^>]*>.*?<\/c>/u, '<c r="E5"><f>9+E6</f><v>99999</v></c>')
    );
    const source = await zip.generateAsync({ type: 'nodebuffer' });
    fs.writeFileSync(file, source);
    const result = await ask(
      orchestrate(browser, [], { workspace }),
      file,
      '把 Excel 中的 B3:E6 做成 4 页 PPT，以“月份”为横轴，只展示“净收入（万元）”和“退货率”，用折线图。'
    );
    assert.equal(result.runStatus, 'completed', result.content);
    const [out] = result.artifacts;
    const deck = await readPresentation(out, fs.readFileSync(out));
    assert.equal(deck.slides.length, 4);
    const [income, rate] = deck.slides.slice(2);
    assert.equal(income.chart.name, '净收入（万元）');
    assert.deepEqual(income.chart.labels, ['一月', '二月', '三月']);
    assert.deepEqual(income.chart.values, [0, 6, -3]);
    assert.deepEqual(rate.chart.values, [0.05, 0, 0.2]);
    assert.match(income.notes, /D4:D6 \/ E4:E6/);
    assert.match(income.notes, /D5 二月 · E5 6（本机重算）/);
    assert.match(rate.notes, /D4:D6 \/ C4:C6/);
    assert.doesNotMatch(JSON.stringify(deck.slides), /负责人|内部甲|合计|不公开|99999/);
    assert(fs.readFileSync(file).equals(source));
  });

  test('6. formulas with missing or stale cached values are recalculated, including cross-sheet references', async ({
    browser
  }) => {
    for (const cached of [true, false]) {
      const workspace = folder();
      const file = path.join(workspace, '经营数据.xlsx');
      const original = await formulaWorkbook({ cached });
      fs.writeFileSync(file, original);
      const reply = await ask(orchestrate(browser, [], { workspace }), file, formulaPrompt);
      assert.equal(reply.runStatus, 'completed', reply.content);
      assert.equal(reply.usage?.totalTokens ?? 0, 0);
      assert.match(reply.content, /重算.*8/);
      assert.deepEqual(
        reply.toolCalls.map((c) => c.name),
        ['read_file', 'export_office_document']
      );
      const [out] = reply.artifacts;
      const view = await readPresentation(out, fs.readFileSync(out));
      assert.equal(view.slides.length, 4);
      const [, , income, ratio] = view.slides;
      assert.deepEqual(income.chart.values, [180, 100, -30, 420]);
      assert.equal(ratio.chart.format, '0.00%');
      assert.deepEqual(ratio.chart.values, [0.75, 100 / 150, 0, 1.05]);
      const deck = await JSZip.loadAsync(fs.readFileSync(out));
      const chart = await content(
        deck,
        Object.keys(deck.files)
          .filter((n) => /^ppt\/charts\/chart\d+\.xml$/u.test(n))
          .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))[1]
      );
      const axis = get(chart, 'valAx')[0];
      const limit = Number(get(axis, 'min')[0].getAttribute('val'));
      const step = Number(get(axis, 'majorUnit')[0].getAttribute('val'));
      assert(step > 0 && limit <= -step, 'zero at a valley needs space between its value and category label');
      assert.match(ratio.notes, /C3 66.67%/);
      assert.match(income.notes, /经营概览.*B2:B5/);
      assert.match(income.notes, /重算/);
      assert(fs.readFileSync(file).equals(original));
    }
  });

  test('6. line chart endpoint labels face away from the line with room above the category axis', async ({
    browser
  }) => {
    const workspace = folder();
    const file = path.join(workspace, '折线端点.csv');
    fs.writeFileSync(
      file,
      [
        '月份,下行,上行,持平,回升,回落,负数',
        '一月,75%,0%,0,0,8,-30',
        '二月,66.67%,66.67%,0,0,0,-10',
        '三月,0%,75%,0,8,0,-25'
      ].join('\n')
    );
    const done = await ask(orchestrate(browser, [], { workspace }), file, '把附件做成 PPT，用折线图。');
    assert.equal(done.runStatus, 'completed', done.content);
    const [out] = done.artifacts;
    const deck = await JSZip.loadAsync(fs.readFileSync(out));
    const charts = Object.keys(deck.files)
      .filter((n) => /^ppt\/charts\/chart\d+\.xml$/u.test(n))
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    assert.equal(charts.length, 6);
    const expected = [[2], [0], [], [1], [1], [0, 2]];
    for (const [idx, name] of charts.entries()) {
      const chart = await content(deck, name);
      const below = get(chart, 'dLbl')
        .filter((label) => get(label, 'dLblPos')[0]?.getAttribute('val') === 'b')
        .map((label) => Number(get(label, 'idx')[0].getAttribute('val')));
      assert.deepEqual(below, expected[idx], name);
      const axis = get(chart, 'valAx')[0];
      const minimum = Number(get(axis, 'min')[0].getAttribute('val'));
      const maximum = Number(get(axis, 'max')[0].getAttribute('val'));
      const values = texts(get(chart, 'val')[0], 'v').map(Number);
      for (const i of below) assert(values[i] - minimum >= (maximum - minimum) * 0.1, name);
    }
  });

  test('6. a valid formula is used instead of the wrong cached zero even without a sheet selector', async ({
    browser
  }) => {
    const workspace = folder();
    const file = path.join(workspace, '月度数据.xlsx');
    const zip = await JSZip.loadAsync(await workbook());
    const sheet = 'xl/worksheets/sheet1.xml';
    zip.file(sheet, (await zip.file(sheet).async('string')).replace('<v>0</v>', '<f>9+2</f><v>0</v>'));
    fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }));
    const reply = await ask(orchestrate(browser, [], { workspace }), file, query);
    assert.equal(reply.runStatus, 'completed', reply.content);
    const [out] = reply.artifacts;
    const view = await readPresentation(out, fs.readFileSync(out));
    assert.equal(view.slides[2].chart.values[0], 11);
  });
  test('6. shared formula references shift on both axes but fixed rows and columns stay put', async ({
    browser
  }) => {
    const workspace = folder();
    const file = path.join(workspace, '共享.xlsx');
    const zip = await JSZip.loadAsync(await formulaWorkbook());
    const part = 'xl/worksheets/sheet2.xml';
    const doc = await content(zip, part);
    for (const c of get(doc, 'c')) {
      const f = get(c, 'f')[0];
      if (!f) continue;
      f.setAttribute('t', 'shared');
      f.setAttribute('si', '0');
      f.textContent = '';
      if (c.getAttribute('r') === 'B2') {
        f.setAttribute('ref', 'B2:C5');
        f.textContent = "('业务 明细'!B2+'业务 明细'!$D2)/'业务 明细'!$E$2";
      }
    }
    zip.file(part, doc.toString());
    fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }));
    const reply = await ask(
      orchestrate(browser, [], { workspace }),
      file,
      formulaPrompt.replace('「经营概览」工作表', '工作表“经营概览”')
    );
    assert.equal(reply.runStatus, 'completed', reply.content);
    const [out] = reply.artifacts;
    const view = await readPresentation(out, fs.readFileSync(out));
    assert.deepEqual(
      view.slides[2].chart.values,
      [100, 84, 30, 205].map((v) => v / 240)
    );
    assert.deepEqual(
      view.slides[3].chart.values,
      [140, 106, 30, 245].map((v) => v / 240)
    );
  });
  test('6. numeric functions respect grouping, cross-sheet ranges, percent literals and conditional branches', async ({
    browser
  }) => {
    const workspace = folder();
    const file = path.join(workspace, '函数.xlsx');
    const zip = await JSZip.loadAsync(await formulaWorkbook());
    const part = 'xl/worksheets/sheet2.xml';
    const doc = await content(zip, part);
    const formulas = [
      'ROUND(-1.005,2)+ABS(-3)*50%',
      "AVERAGE('业务 明细'!$B$2:$C$3)",
      "IF(1+2*3>=7,MIN(5,2)+MAX(3,7)+COUNT('业务 明细'!B2:C3),2/0)",
      'SUM(10,1.2e2,(-5-5)/2)'
    ];
    for (const c of get(doc, 'c')) {
      const key = c.getAttribute('r');
      if (/^B[2-5]$/u.test(key)) get(c, 'f')[0].textContent = formulas[Number(key[1]) - 2];
    }
    zip.file(part, doc.toString());
    fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }));
    const reply = await ask(orchestrate(browser, [], { workspace }), file, formulaPrompt);
    assert.equal(reply.runStatus, 'completed', reply.content);
    const [out] = reply.artifacts;
    const view = await readPresentation(out, fs.readFileSync(out));
    assert.deepEqual(view.slides[2].chart.values, [0.49, 82.5, 13, 125]);
  });
  test('6. unsafe, unsupported, unresolved and excessively nested formulas never publish data or use a cached value', async ({
    browser
  }) => {
    for (const [firstFormula, reason] of [
      ['1/0', /B2.*除数为零/],
      ['C2+1', /B2.*循环引用/],
      ["'业务 明细'!Z9", /B2.*Z9.*缺失/],
      ["'[other.xlsx]Sheet1'!B2", /B2.*公式/],
      ['INDIRECT("B3")', /B2.*不支持/],
      ['WEBSERVICE("https://example.invalid/")', /B2.*不支持/],
      ['1e200', /B2.*范围/],
      ['('.repeat(80) + '1' + ')'.repeat(80), /B2.*公式/],
      ['1 2', /B2.*公式/],
      ['4+1', /找不到唯一的工作表/]
    ]) {
      const workspace = folder();
      const file = path.join(workspace, '问题.xlsx');
      const bytes = await formulaWorkbook({ firstFormula });
      fs.writeFileSync(file, bytes);
      const prompt = firstFormula === '4+1' ? formulaPrompt.replace('经营概览', '营销概览') : formulaPrompt;
      const reply = await ask(orchestrate(browser, [], { workspace }), file, prompt);
      assert.notEqual(reply.runStatus, 'completed');
      assert.match(reply.content, reason, reply.content);
      assert.deepEqual(
        reply.toolCalls.map((c) => c.name),
        ['read_file']
      );
      assert(!fs.readdirSync(workspace).some((n) => n.endsWith('.pptx')));
      assert(fs.readFileSync(file).equals(bytes));
    }
  });
  test('6. a verified delivery never blocks a second PPT with the same title and an updated source', async ({
    browser
  }) => {
    const workspace = folder();
    const first = path.join(workspace, '原始.xlsx');
    const second = path.join(workspace, '修订.xlsx');
    fs.writeFileSync(first, await formulaWorkbook());
    fs.writeFileSync(second, await formulaWorkbook({ cached: false, firstFormula: '96+24' }));
    const task = orchestrate(browser, [], {
      workspace,
      dependencies: { harnessReplay: { check: () => 'passed' } }
    });
    const initial = await ask(task, first, formulaPrompt);
    assert.equal(initial.runStatus, 'completed', initial.content);
    const [original] = initial.artifacts;
    const bytes = fs.readFileSync(original);
    const update = await ask(task, second, formulaPrompt);
    assert.equal(update.runStatus, 'completed', update.content + ' ' + update.toolCalls.at(-1).result);
    assert.equal(update.artifacts.length, 1);
    const [out] = update.artifacts;
    assert.equal(path.basename(out), '经营数据回顾-2.pptx');
    assert(fs.readFileSync(original).equals(bytes));
    const revised = await readPresentation(out, fs.readFileSync(out));
    assert.deepEqual(revised.slides[2].chart.values, [120, 100, -30, 420]);
    assert.equal(update.toolCalls.filter((c) => c.name === 'export_office_document').length, 1);
  });
  test('6. automatic presentation names are bound only to the original empty destination and its directory', async ({
    browser
  }) => {
    const context = (resume = false) =>
      new ActionObservations(browser, {}, {}, {}, resume, new Set(), new Set(['file']));
    const root = folder();
    const dest = path.join(root, 'slides');
    fs.mkdirSync(dest);
    const file = path.join(dest, '经营-2.pptx');
    const bind = (guard, target = file) =>
      guard.observeNewOutputs(
        root,
        [{ type: 'file_output', path: target, baseline: null }],
        'export_office_document'
      );
    const verify = (guard, target = file) =>
      guard.verify('export_office_document', { outputPath: target, format: 'pptx' }, root);
    const guard = context();
    bind(guard);
    await verify(guard);
    assert.equal(guard.creationGuard('write_file', file), undefined);
    await assert.rejects(verify(guard, path.join(dest, 'other.pptx')), /观察/);
    const outside = path.join(folder(), 'outside.pptx');
    bind(guard, outside);
    await assert.rejects(verify(guard, outside), /观察/);
    const resumed = context(true);
    bind(resumed);
    await assert.rejects(verify(resumed), /观察/);
    const publish = guard.creationGuard('export_office_document', file);
    fs.writeFileSync(file, 'already here');
    assert.throws(() => publish(file), /变化/);
    const occupied = context();
    bind(occupied);
    await assert.rejects(verify(occupied), /观察/);
    fs.renameSync(dest, path.join(root, 'previous'));
    fs.mkdirSync(dest);
    await assert.rejects(verify(guard), /变化/);
    assert.throws(() => publish(file), /变化/);
    assert.equal(fs.readFileSync(path.join(root, 'previous', '经营-2.pptx'), 'utf8'), 'already here');
    assert(!fs.existsSync(file));
  });
  test('6. attached spreadsheet charts retain every source number, editable workbooks, units, and slide bindings', async ({
    browser
  }) => {
    const workspace = folder();
    const file = path.join(folder(), '经营月报.xlsx');
    const original = await workbook();
    fs.writeFileSync(file, original);
    const task = orchestrate(browser, [], { workspace });
    const reply = await ask(task, file, query);
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.deepEqual(
      reply.toolCalls.map((c) => c.name),
      ['read_file', 'export_office_document']
    );
    assert.equal(reply.usage?.totalTokens ?? 0, 0);
    assert.equal(reply.artifacts.length, 1);
    const [output] = reply.artifacts;
    assert(fs.readFileSync(file).equals(original));
    const bytes = fs.readFileSync(output);
    const view = await readPresentation(output, bytes);
    assert.equal(view.slides.length, 4);
    assert.equal(view.slides[0].paragraphs[0], '经营指标');
    const deck = await JSZip.loadAsync(bytes, { checkCRC32: true });
    const entries = Object.keys(deck.files)
      .filter((f) => f.endsWith('.xlsx'))
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    const chartPaths = Object.keys(deck.files)
      .filter((n) => /^ppt\/charts\/chart\d+\.xml$/.test(n))
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    assert.equal(entries.length, 2);
    for (const [index, values] of [
      [0, [0, 1257.5, -30, 976]],
      [1, [0, 0.835, 1.05, 0.96]]
    ]) {
      const page = view.slides[index + 2];
      assert.equal(page.textOnly, false);
      assert.equal(page.chart.kind, 'line');
      assert.deepEqual(page.chart.labels, ['1月', '2月', '3月', '4月']);
      assert.deepEqual(page.chart.values, values);
      assert.equal(page.chart.name, rows[0][index + 1]);
      assert(
        page.notes.includes('月度数据') &&
          page.notes.includes('经营月报.xlsx') &&
          !page.notes.includes(workspace)
      );
      assert(page.notes.includes(index ? 'C3' : 'B3'));
      const xml = await content(deck, chartPaths[index]);
      assert.equal(get(xml, 'lineChart').length, 1);
      if (index === 0) {
        const valley = get(xml, 'dLbl').find((n) => get(n, 'idx')[0].getAttribute('val') === '2');
        assert.equal(get(valley, 'dLblPos')[0].getAttribute('val'), 'b');
        for (const name of ['showLegendKey', 'showSerName', 'showCatName'])
          assert.equal(get(valley, name)[0].getAttribute('val'), '0');
      }
      assert.deepEqual(texts(get(xml, 'val')[0], 'v').map(Number), values);
      const book = await JSZip.loadAsync(await deck.file(entries[index]).async('nodebuffer'), {
        checkCRC32: true
      });
      const sheet = await content(book, 'xl/worksheets/sheet1.xml');
      assert.equal(get(sheet, 'f').length, 0);
      assert.deepEqual(
        get(sheet, 'c')
          .filter((cell) => /^B[2-5]$/.test(cell.getAttribute('r')))
          .map((cell) => texts(cell, 'v')[0]),
        values.map(String)
      );
    }
    const expected = view.slides.map((page) => ({
      text: page.paragraphs,
      notes: page.notes,
      chart: page.chart
    }));
    await verifyPresentationPages(output, expected);
    for (const tamper of ['cache', 'sheet', 'external']) {
      const doc = await JSZip.loadAsync(bytes);
      if (tamper === 'cache') {
        const name = chartPaths[0];
        doc.file(
          name,
          (await doc.file(name).async('string')).replace('<c:v>1257.5</c:v>', '<c:v>12575</c:v>')
        );
      } else if (tamper === 'sheet') {
        const data = await JSZip.loadAsync(await doc.file(entries[0]).async('nodebuffer'));
        const part = 'xl/worksheets/sheet1.xml';
        data.file(part, (await data.file(part).async('string')).replace('<v>0</v>', '<v></v>'));
        doc.file(entries[0], await data.generateAsync({ type: 'nodebuffer' }));
      } else {
        const rel = chartPaths[0].replace('/charts/', '/charts/_rels/') + '.rels';
        doc.file(
          rel,
          (await doc.file(rel).async('string')).replace('Target="', 'TargetMode="External" Target="')
        );
      }
      const bad = path.join(workspace, tamper + '.pptx');
      fs.writeFileSync(bad, await doc.generateAsync({ type: 'nodebuffer' }));
      await assert.rejects(verifyPresentationPages(bad, expected), /图表|工作表|包外/);
    }
    const result = (await task.run('auto', '把第 3 页的标题改成「收入走势」')).messages.at(-1);
    assert.equal(result.runStatus, 'completed', result.content);
    const revised = await readPresentation(result.artifacts[0], fs.readFileSync(result.artifacts[0]));
    assert.equal(revised.slides[2].paragraphs[0], '收入走势');
    assert.deepEqual(
      revised.slides.map((s) => s.chart),
      view.slides.map((s) => s.chart)
    );
    assert(fs.readFileSync(output).equals(bytes));
  });
  test('6. quoted CSV category labels and zero stay intact in an editable column chart', async ({
    browser
  }) => {
    const workspace = folder();
    const file = path.join(workspace, '门店.csv');
    fs.writeFileSync(file, '\ufeff门店,数量\r\n"北,区",0\r\n"南""区","1,200"\r\nA&B,560\r\n');
    const task = orchestrate(browser, [], { workspace });
    const reply = await ask(task, file, '将这份 CSV 表格转成两页 PPT，画柱状图。');
    assert.equal(reply.runStatus, 'completed', reply.content);
    const [output] = reply.artifacts;
    const deck = await readPresentation(output, fs.readFileSync(output));
    assert.equal(deck.slides.length, 2);
    assert.equal(deck.slides[1].chart.kind, 'column');
    assert.deepEqual(deck.slides[1].chart.labels, ['北,区', '南"区', 'A&B']);
    assert.deepEqual(deck.slides[1].chart.values, [0, 1200, 560]);
  });

  test('6. long TSV is paged without dropping category IDs or numeric zeroes', async ({ browser }) => {
    const workspace = folder();
    const file = path.join(workspace, '明细.tsv');
    const data = Array.from({ length: 23 }, (_, i) => [String(i).padStart(3, '0'), i - 4]);
    fs.writeFileSync(file, [['编号', '件数'], ...data].map((row) => row.join('\t')).join('\n'));
    const reply = await ask(orchestrate(browser, [], { workspace }), file, '根据表格做一份 PPT');
    assert.equal(reply.runStatus, 'completed', reply.content);
    const [out] = reply.artifacts;
    const view = await readPresentation(out, fs.readFileSync(out));
    assert.equal(view.slides.length, 3);
    const points = view.slides
      .slice(1)
      .flatMap(({ chart }) => chart.labels.map((label, i) => [label, chart.values[i]]));
    assert.deepEqual(points, data);
    assert.match(view.slides[2].notes, /B24 18/);
  });
  const markdown = ['| 区域 | 件数 |', '|---|---:|', '|华南|32|', '|华北|0|', '|华东|68|'].join('\n');
  test('6. a pasted table or the last verified chat table produces a local chart without inferring new values', async ({
    browser
  }) => {
    for (const inline of [true, false]) {
      const task = orchestrate(browser, [], { workspace: folder() });
      if (!inline)
        task.session.messages.push({
          role: 'assistant',
          id: 'answer',
          runStatus: 'answered',
          content: markdown
        });
      const prompt = inline
        ? '把以下表格做成 2 页 PPT，用饼图。\n' + markdown
        : '把刚才的表格做成 2 页 PPT，使用饼图。';
      const reply = (await task.run('auto', prompt)).messages.at(-1);
      assert.equal(reply.runStatus, 'completed', reply.content);
      assert.deepEqual(
        reply.toolCalls.map((c) => c.name),
        ['export_office_document']
      );
      const [file] = reply.artifacts;
      const view = await readPresentation(file, fs.readFileSync(file));
      assert.equal(view.slides[1].chart.kind, 'pie');
      assert.deepEqual(view.slides[1].chart.values, [32, 0, 68]);
      assert(view.slides[1].notes.includes(inline ? '本条消息' : '上一条回复'));
      const change = (await task.run('auto', '只看最后两行，改用柱状图。')).messages.at(-1);
      assert.equal(change.runStatus, 'completed', change.content);
      const edited = await readPresentation(change.artifacts[0], fs.readFileSync(change.artifacts[0]));
      assert.deepEqual(edited.slides[1].chart.values, [0, 68]);
      assert.equal(edited.slides[1].chart.kind, 'column');
      assert.match(edited.slides[1].notes, /A3:A4 \/ B3:B4/);
      task.session.messages[0].content = task.session.messages[0].content.replace('68', '78');
      const invalid = (await task.run('auto', '换成折线图')).messages.at(-1);
      assert.match(invalid.content, /原表已变更/);
      assert(!invalid.artifacts?.length);
    }
    const task = orchestrate(browser, [], { workspace: folder() });
    task.session.messages.push(
      { role: 'assistant', id: 'answer', runStatus: 'answered', content: markdown },
      { role: 'assistant', id: 'later', runStatus: 'partial', content: markdown }
    );
    const reply = (await task.run('auto', '把刚才的表格做成 2 页 PPT，使用饼图。')).messages.at(-1);
    assert.notEqual(reply.runStatus, 'completed');
    assert(!reply.artifacts?.length);
  });
  test('6. a requested breakdown spreads a single series across pages without dropping cells or confusing currency', async ({
    browser
  }) => {
    const workspace = folder();
    const file = path.join(workspace, '营业额.csv');
    fs.writeFileSync(file, '月份,营收\n1月,¥248\n2月,¥0\n3月,¥104\n4月,¥110');
    const reply = await ask(orchestrate(browser, [], { workspace }), file, '把附件做成 4 页 PPT，不联网。');
    assert.equal(reply.runStatus, 'completed', reply.content);
    const [out] = reply.artifacts;
    const view = await readPresentation(out, fs.readFileSync(out));
    assert.equal(view.slides.length, 4);
    assert.deepEqual(
      view.slides.slice(2).flatMap((s) => s.chart.values),
      [248, 0, 104, 110]
    );
    assert(view.slides[2].chart.format.includes('¥'));
    assert.match(view.slides[2].notes, /¥0/);
  });

  test('6. selected CSV fields keep original positions through chart pagination and never publish excluded cells', async ({
    browser
  }) => {
    const workspace = folder();
    const file = path.join(workspace, '经营.csv');
    const body = Array.from({ length: 23 }, (_, i) => ['内部' + i, i + 1 + '日', String(i - 2), '不展示']);
    fs.writeFileSync(
      file,
      [['姓名', '日期', '件数', '备注'], ...body].map((row) => row.join(',')).join('\n')
    );
    const result = await ask(
      orchestrate(browser, [], { workspace }),
      file,
      '把附件做成 PPT，以日期为横轴，只展示件数，不联网。'
    );
    assert.equal(result.runStatus, 'completed', result.content);
    const [output] = result.artifacts;
    const deck = await readPresentation(output, fs.readFileSync(output));
    assert.deepEqual(
      deck.slides.slice(1).flatMap((s) => s.chart.values),
      body.map((row) => Number(row[2]))
    );
    assert.deepEqual(
      deck.slides.slice(1).flatMap((s) => s.chart.labels),
      body.map((row) => row[1])
    );
    assert(deck.slides.slice(1).every((s) => s.chart.kind === 'line'));
    assert.match(deck.slides.at(-1).notes, /B24 23日 · C24 20/);
    assert.doesNotMatch(JSON.stringify(deck.slides), /内部|姓名|不展示/);
  });

  test('6. qualified Excel addresses limit rows even with absolute references and a separate calculation sheet', async ({
    browser
  }) => {
    const workspace = folder();
    const file = path.join(workspace, '数据.xlsx');
    fs.writeFileSync(file, await formulaWorkbook());
    const result = await ask(
      orchestrate(browser, [], { workspace }),
      file,
      "把 Excel 的 '经营概览'!$A$1:$C$4 制作成 PPT，横轴为月份，指标为完成率。"
    );
    assert.equal(result.runStatus, 'completed', result.content);
    const [out] = result.artifacts;
    const deck = await readPresentation(out, fs.readFileSync(out));
    assert.equal(deck.slides.length, 2);
    assert.deepEqual(deck.slides[1].chart.labels, ['1月', '2月', '3月']);
    assert.deepEqual(deck.slides[1].chart.values, [0.75, 100 / 150, 0]);
    assert.match(result.content, /A2:A4.*C2:C4/);
    assert.doesNotMatch(JSON.stringify(deck.slides), /4月|净收入/);
  });

  test('6. absolute bounds on pasted tables exclude total rows and retain source coordinates', async ({
    browser
  }) => {
    const text = [
      '把下面表格做成 PPT，用柱状图，范围 $B$1:$C$3。',
      '|备注|省份|票数|',
      '|---|---|---:|',
      '|内部|江苏|13|',
      '|外部|浙江|0|',
      '|不用|总计|13|'
    ].join('\n');
    const run = orchestrate(browser, [], { workspace: folder() });
    const done = (await run.run('auto', text)).messages.at(-1);
    assert.equal(done.runStatus, 'completed', done.content);
    assert.deepEqual(
      done.toolCalls.map((c) => c.name),
      ['export_office_document']
    );
    const [output] = done.artifacts;
    const deck = await readPresentation(output, fs.readFileSync(output));
    assert.equal(deck.slides.length, 2);
    const page = deck.slides[1];
    assert.deepEqual(page.chart.labels, ['江苏', '浙江']);
    assert.deepEqual(page.chart.values, [13, 0]);
    assert.match(page.notes, /B2:B3 \/ C2:C3/);
  });

  test('6. missing, ambiguous and out-of-bounds selections never fall back to all fields or cached data', async ({
    browser
  }) => {
    const csv = '月份,销量,收入\n一月,4,5\n二月,3,4';
    for (const [body, filter, reason] of [
      [csv, '只展示“利润”', /利润.*表头/],
      [csv, '只展示“销量”和“销量”', /重复/],
      [csv, '以“销量”为横轴，只展示“销量”', /分类列/],
      [csv, '范围 B1:C3，只展示“月份”', /月份.*表头/],
      [csv, '数据区域 A1:C4', /制图范围/],
      [csv, '范围 B3:A1', /制图范围/],
      [csv, '范围 A1:AA3', /制图范围/],
      [csv, '范围 A1:B2', /制图范围/],
      [csv.replace('3,4', ',4'), '只展示“销量”', /B3/],
      [csv.replace('销量,收入', '净额（元）,净额(元)'), '只展示“净额（元）”', /唯一匹配/],
      [null, '只展示“完成率”', /工作表/],
      [null, '指定「经营概览」工作表，只展示“完成率”', /公式/]
    ]) {
      const workspace = folder();
      const file = path.join(workspace, body ? '数据.csv' : '数据.xlsx');
      const source = body ? Buffer.from(body) : await formulaWorkbook({ firstFormula: 'B2+1' });
      fs.writeFileSync(file, source);
      const result = await ask(
        orchestrate(browser, [], { workspace }),
        file,
        '把附件做成 PPT，' + filter + '，不联网。'
      );
      assert.notEqual(result.runStatus, 'completed', filter);
      assert.match(result.content, reason, filter + ' ' + result.content);
      assert.deepEqual(
        result.toolCalls.map((c) => c.name),
        ['read_file']
      );
      assert.deepEqual(fs.readdirSync(workspace), [path.basename(file)]);
      assert(fs.readFileSync(file).equals(source));
    }
  });

  test('6. chart preparation rejects missing cells, invented pagination, invalid pie values, mixed units and cyclic formulas', async ({
    browser
  }) => {
    for (const [body, prompt] of [
      ['地区,数量\n南区,5\n北区,', '把附件生成 2 页 PPT'],
      ['地区,数量\n南区,5\n北区,10', '把附件生成 6 页 PPT'],
      ['地区,数量\n南区,5\n南区,10', '把附件生成 2 页 PPT'],
      ['地区,数量\n南区,-5\n北区,10', '把附件生成 2 页 PPT，用饼图'],
      ['地区,占比\n南区,8%\n北区,10', '把附件生成 2 页 PPT'],
      ['地区,数量\n南区,=A2\n北区,10', '把附件生成 2 页 PPT'],
      ['地区,数量\n南区,5\n北区,10', '把附件生成 2 页 PPT，保留“东区”'],
      [null, '把附件生成 3 页 PPT']
    ]) {
      const workspace = folder();
      const file = path.join(workspace, body ? '来源.csv' : '来源.xlsx');
      if (body) fs.writeFileSync(file, body);
      else {
        const zip = await JSZip.loadAsync(await workbook());
        const sheet = 'xl/worksheets/sheet1.xml';
        zip.file(sheet, (await zip.file(sheet).async('string')).replace('<v>0</v>', '<f>B2+2</f><v>0</v>'));
        fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }));
      }
      const task = orchestrate(browser, [], { workspace });
      const reply = await ask(task, file, prompt);
      assert.notEqual(reply.runStatus, 'completed');
      assert.equal(reply.toolCalls?.[0]?.name, 'read_file', reply.content);
      if (!body) assert.match(reply.content, /B2.*公式/, reply.content);
      assert(!fs.readdirSync(workspace).some((n) => n.endsWith('.pptx')));
    }
  });
  test('6. spreadsheet shortcuts never swallow a request for another output or an unsupported analysis', () => {
    const files = [path.resolve('工作簿.xlsx')];
    const req = { outputs: [], effects: [], preserve: [], minimumOutputs: 0 };
    for (const prompt of ['只用附件里的“汇报”工作表做成 PPT', '把工作表「汇报」做成 PPT']) {
      assert.equal(presentationRequest(prompt, req, files)?.sources?.sheet, '汇报', prompt);
    }
    for (const prompt of [
      '把「汇报」工作表和「明细」工作表制成 PPT',
      '将第一张表做成 PPT',
      '根据附件生成 PPT 和 Excel',
      '生成 PPT 并发给同事',
      '把附件做成 PPT，预测下月营收',
      '读取附件做一份 PPT，只看第三列',
      '制作 PPT，使用堆叠柱状图',
      '做 PPT 再导出为 PDF',
      '把附件做成 PPT，只展示“营收”，把结果发给团队',
      '把附件做成 PPT，以“日期”为横轴，按“区域”筛选',
      '把附件做成 PPT，范围 A1:B2 和 D5:G8',
      '把附件做成 PPT，只展示“利润”和“营收”，再生成 Excel',
      '把附件制作成 PPT，不要图表'
    ]) {
      assert.equal(presentationRequest(prompt, req, files), undefined, prompt);
    }
  });
};
