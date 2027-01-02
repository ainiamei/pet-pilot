const path = require('node:path');
const { writeFile } = require('node:fs/promises');
const JSZip = require('jszip');
const { DOMParser } = require('@xmldom/xmldom');
const { formulaWorkbook, formulaPrompt } = require('./formula-workbook.cjs');
const { poll } = require('./packaged-workbench.cjs');
const { sendFromComposer } = require('./packaged-first-turn.cjs');

// Check actual, editable OOXML independently of the assistant's success message and preview.
async function contents(bytes) {
  if (!bytes) throw Error('presentation_file_missing');
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const parse = async (file, tag) => {
    const doc = new DOMParser().parseFromString(await zip.file(file).async('string'), 'application/xml');
    return Array.from(doc.getElementsByTagNameNS('*', tag));
  };
  const refs = await parse('ppt/_rels/presentation.xml.rels', 'Relationship');
  const ids = await parse('ppt/presentation.xml', 'sldId');
  const parts = ids.map((id) => {
    const links = refs.filter(
      (r) =>
        r.getAttribute('Id') === id.getAttribute('r:id') &&
        r.getAttribute('Type').endsWith('/slide') &&
        !r.getAttribute('TargetMode')
    );
    if (links.length !== 1) throw Error('presentation_order_binding');
    const part = path.posix.resolve('/ppt', links[0].getAttribute('Target')).slice(1);
    if (!/^ppt\/slides\/slide\d+\.xml$/u.test(part) || !zip.file(part))
      throw Error('presentation_order_missing');
    return part;
  });
  if (
    new Set(parts).size !== parts.length ||
    parts.length !== zip.file(/^ppt\/slides\/slide\d+\.xml$/u).length
  )
    throw Error('presentation_order_incomplete');
  const pages = [];
  for (const part of parts) {
    const xml = await zip.file(part).async('string');
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    const paragraphs = Array.from(doc.getElementsByTagNameNS('*', 'p'))
      .map((p) =>
        Array.from(p.getElementsByTagNameNS('*', 't'))
          .map((t) => t.textContent)
          .join('')
      )
      .filter(Boolean);
    const rel = part.replace('/slides/', '/slides/_rels/') + '.rels';
    const notes = zip.file(rel)
      ? (await parse(rel, 'Relationship')).filter((r) => r.getAttribute('Type').endsWith('/notesSlide'))
      : [];
    if (notes.length > 1 || notes[0]?.getAttribute('TargetMode')) throw Error('presentation_notes_binding');
    const note = notes.length
      ? zip.file(path.posix.resolve('/ppt/slides', notes[0].getAttribute('Target')).slice(1))
      : undefined;
    if (notes.length && !note) throw Error('presentation_notes_missing');
    const shapes = Array.from(doc.getElementsByTagNameNS('*', 'sp'), (sp) => {
      const attr = (tag, key) => sp.getElementsByTagNameNS('*', tag).item(0)?.getAttribute(key);
      return {
        geometry: attr('prstGeom', 'prst'),
        x: Number(attr('off', 'x')),
        y: Number(attr('off', 'y')),
        w: Number(attr('ext', 'cx')),
        h: Number(attr('ext', 'cy')),
        text: Boolean(sp.getElementsByTagNameNS('*', 't').length)
      };
    });
    pages.push({ part, paragraphs, shapes, notes: note ? await note.async('string') : '' });
  }
  return pages;
}

// Compare the original lines with the saved shapes and the source positions
// in the same slide's notes, without relying on the writer's own counters.
async function verifyPastedNotes(workbench, read, timeoutMs) {
  const lines = [
    '请将下面的会议纪要整理成3页可编辑PPT，保留所有要点，不要联网。',
    '# 新馆开放计划',
    '## 入场准备',
    '两处入口均已完成人流测试。',
    '值班安排见 @roster.md 文件。',
    '',
    '## 展陈交接',
    '复核旧版9页PPT中的所有展柜编号。',
    '预算上限：27万元。'
  ];
  const result = await sendFromComposer(workbench, lines.join('\n'), 'auto');
  const pages = await contents(await read(result.artifacts[0]));
  const missing = await workbench.send(
    ['根据以下内容制作2页PPT，必须保留截止日期。', ...lines.slice(1)].join('\n'),
    'auto',
    timeoutMs
  );
  const refs = pages.slice(1).flatMap((page) =>
    Array.from(page.notes.matchAll(/本次消息 · 第 (\d+) 行/gu), (match) => {
      const line = Number(match[1]);
      return page.paragraphs.includes(lines[line - 1]) && page.notes.includes(lines[line - 1]) ? line : -1;
    })
  );
  return {
    pastedNotesExported:
      result.status === 'completed' &&
      result.artifacts.length === 1 &&
      result.calls.length === 1 &&
      result.calls[0].name === 'export_office_document' &&
      result.calls[0].status === 'done' &&
      !result.bundled &&
      pages.length === 3 &&
      pages[0].paragraphs.includes('新馆开放计划') &&
      !pages.some((page) => page.paragraphs.includes(lines[0])),
    pastedNotesLocated: JSON.stringify(refs) === JSON.stringify([4, 5, 8, 9]),
    pastedNotesMissingBlocked:
      missing.status === 'failed' &&
      !missing.artifacts.length &&
      !missing.calls.length &&
      !missing.bundled &&
      missing.content.includes('截止日期')
  };
}

async function verifyCoverage(workbench, read, timeoutMs) {
  const name = '交接记录.md';
  const input = path.join(workbench.workspace, name);
  const original = [
    '# 交接记录',
    '## 交接准备',
    '清点已经入库的配件。',
    '本月已归档12份报告。',
    '本期清点了8个库位。',
    '本批材料包含20件样品。',
    '交付前核对设备清单。',
    '由许宁负责出库。',
    '采购预算不得超过6万元。',
    '未完成现场复核前不得放行。',
    '## 交接记录',
    '清点已经入库的配件。',
    '双方确认交接清单。'
  ];
  const source = Buffer.from(original.join('\n'));
  await writeFile(input, source, { flag: 'wx' });
  const run = (prompt) => workbench.send(prompt, 'auto', timeoutMs, [input]);
  const full = await run('把附件整理成3页PPT，完整保留全部要点。');
  const pages = await contents(await read(full.artifacts[0]));
  const required = original.filter((s) => !s.startsWith('#'));
  const rows = pages.slice(1).flatMap((page) => page.paragraphs.filter((p) => required.includes(p)));
  const refs = pages.slice(1).flatMap((page) =>
    Array.from(page.notes.matchAll(/交接记录\.md · 第 (\d+) 行/gu), (m) => {
      const line = Number(m[1]);
      return page.paragraphs.includes(original[line - 1]) ? line : -1;
    })
  );
  const selected = await run('根据附件提炼成2页PPT，保留负责人、预算上限和验收条件。不要联网。');
  const brief = await contents(await read(selected.artifacts[0]));
  const short = await run('将附件制作为2页PPT，保留全部条目，不要联网。');
  const missing = await run('根据附件做2页PPT，必须保留截止日期，离线处理。');
  const once = (r) =>
    r.status === 'completed' &&
    !r.bundled &&
    r.artifacts.length === 1 &&
    r.calls.length === 2 &&
    r.calls[0].name === 'read_file' &&
    r.calls[1].name === 'export_office_document' &&
    r.calls.every((c) => c.status === 'done');
  const blocked = (r) =>
    r.status === 'failed' &&
    !r.artifacts.length &&
    !r.bundled &&
    r.calls.length === 1 &&
    r.calls[0].name === 'read_file';
  return {
    allExcerptsVerified:
      once(full) &&
      pages.length === 3 &&
      JSON.stringify(rows) === JSON.stringify(required) &&
      JSON.stringify(refs) === JSON.stringify(original.flatMap((s, i) => (s.startsWith('#') ? [] : [i + 1]))),
    requiredDecisionsVerified:
      once(selected) &&
      brief.length === 2 &&
      original
        .slice(7, 10)
        .every(
          (s, i) =>
            brief[1].paragraphs.includes('交接准备 · ' + s) &&
            brief[1].notes.includes('交接记录.md · 第 ' + (i + 8) + ' 行') &&
            brief[1].notes.includes(s)
        ),
    incompleteExcerptPrevented:
      blocked(short) &&
      /至少需要\s*3\s*页/u.test(short.content) &&
      blocked(missing) &&
      missing.content.includes('截止日期') &&
      source.equals(await read(input))
  };
}

async function verifyAttachment(workbench, read, timeoutMs) {
  const name = '放行核验.md';
  const input = path.join(workbench.workspace, name);
  const source = Buffer.from(
    [
      '# 现场放行流程',
      '## 物资清点',
      '项目组只更换一号泊位的旧设备。',
      '预算上限为 1.5 万元，由王芳审核。',
      '## 验收与交接',
      '未完成复核前禁止付款。',
      '李敏负责移交原始凭证。'
    ].join('\n')
  );
  await writeFile(input, source, { flag: 'wx' });
  const reply = await workbench.send(
    '把附件整理成 3 页 PPT，保留“王芳”和“原始凭证”，不要联网。',
    'auto',
    timeoutMs,
    [input]
  );
  const pages = await contents(await read(reply.artifacts[0]));
  const notes = pages.slice(1).map((p) => p.notes);
  return {
    attachmentReadOnce:
      reply.status === 'completed' &&
      reply.artifacts.length === 1 &&
      reply.calls.length === 2 &&
      reply.calls.every(
        (c, i) => c.status === 'done' && c.name === ['read_file', 'export_office_document'][i]
      ) &&
      source.equals(await read(input)),
    excerptsMatch:
      pages.length === 3 &&
      pages[1].shapes.some((s) => s.text && s.x > 914400 * 3 && s.y < 914400 * 6) &&
      pages[0].paragraphs[0] === '现场放行流程' &&
      ['项目组只更换一号泊位的旧设备。', '预算上限为 1.5 万元，由王芳审核。'].every((line) =>
        pages[1].paragraphs.includes(line)
      ) &&
      ['未完成复核前禁止付款。', '李敏负责移交原始凭证。'].every((line) =>
        pages[2].paragraphs.includes(line)
      ),
    locationsMatch:
      notes.length === 2 &&
      notes.every(
        (note, i) =>
          note.includes(name + ' · 第 ' + (3 + i * 3) + ' 行') &&
          note.includes(name + ' · 第 ' + (4 + i * 3) + ' 行') &&
          !note.includes(workbench.workspace)
      )
  };
}

async function verifyDataSlide(workbench, read, timeoutMs) {
  const file = path.join(workbench.workspace, '区域结余.csv');
  const source = Buffer.from('区域,结余（万元）\n华东,0\n华南,31.5\n华北,-12');
  await writeFile(file, source, { flag: 'wx' });
  const result = await workbench.send('把附件做成 2 页 PPT，画柱状图，不联网。', 'auto', timeoutMs, [file]);
  const bytes = await read(result.artifacts[0]);
  const slides = await contents(bytes);
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const chartFiles = Object.keys(zip.files).filter((n) => /^ppt\/charts\/chart\d+\.xml$/u.test(n));
  const sheets = Object.keys(zip.files).filter((n) => n.endsWith('.xlsx'));
  if (chartFiles.length !== 1 || sheets.length !== 1) throw Error('presentation_chart_members');
  const parse = async (pkg, name) =>
    new DOMParser().parseFromString(await pkg.file(name).async('string'), 'application/xml');
  const nodes = (p, t) => Array.from(p.getElementsByTagNameNS('*', t));
  const chart = await parse(zip, chartFiles[0]);
  const texts = (part) =>
    nodes(nodes(chart, part)[0], 'v')
      .map((n) => n.textContent)
      .join('|');
  const data = await JSZip.loadAsync(await zip.file(sheets[0]).async('nodebuffer'), { checkCRC32: true });
  const sheet = await parse(data, 'xl/worksheets/sheet1.xml');
  const numbers = nodes(sheet, 'c')
    .filter((c) => c.getAttribute('t') === 'n')
    .map((c) => c.textContent)
    .join('|');
  return {
    nativeDataChart:
      result.status === 'completed' &&
      result.artifacts.length === 1 &&
      slides.length === 2 &&
      nodes(chart, 'barDir')[0]?.getAttribute('val') === 'col' &&
      texts('cat') === '华东|华南|华北' &&
      texts('val') === '0|31.5|-12',
    editableChartData:
      numbers === '0|31.5|-12' &&
      !nodes(sheet, 'f').length &&
      source.equals(await read(file)) &&
      slides[1].notes.includes('区域结余.csv') &&
      slides[1].notes.includes('B4 -12')
  };
}

async function verifyFormulaSlide(workbench, read, timeoutMs, revised = false) {
  const file = path.join(workbench.workspace, revised ? '修订经营数据.xlsx' : '月度经营数据.xlsx');
  const source = await formulaWorkbook(revised ? { cached: false, firstFormula: '96+24' } : {});
  await writeFile(file, source, { flag: 'wx' });
  const reply = await workbench.send(formulaPrompt, 'auto', timeoutMs, [file]);
  const bytes = await read(reply.artifacts[0]);
  const slides = await contents(bytes);
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const byIndex = (a, b) => a.localeCompare(b, 'en', { numeric: true });
  const charts = Object.keys(zip.files)
    .filter((n) => /^ppt\/charts\/chart\d+\.xml$/u.test(n))
    .sort(byIndex);
  const books = Object.keys(zip.files)
    .filter((n) => n.endsWith('.xlsx'))
    .sort(byIndex);
  const expected = [
    [revised ? 120 : 180, 100, -30, 420],
    [revised ? 0.5 : 0.75, 100 / 150, 0, 1.05]
  ];
  if (charts.length !== 2 || books.length !== 2 || slides.length !== 4)
    throw Error('presentation_formula_parts');
  const parse = async (pkg, name) =>
    new DOMParser().parseFromString(await pkg.file(name).async('string'), 'application/xml');
  const nodes = (p, t) => Array.from(p.getElementsByTagNameNS('*', t));
  for (const [i, values] of expected.entries()) {
    const chart = await parse(zip, charts[i]);
    const points = nodes(nodes(chart, 'val')[0], 'v').map((n) => Number(n.textContent));
    const data = await JSZip.loadAsync(await zip.file(books[i]).async('nodebuffer'), { checkCRC32: true });
    const sheet = await parse(data, 'xl/worksheets/sheet1.xml');
    const numbers = nodes(sheet, 'c')
      .filter((c) => c.getAttribute('t') === 'n')
      .map((c) => Number(c.textContent));
    if (
      !nodes(chart, 'lineChart').length ||
      nodes(sheet, 'f').length ||
      points.length !== 4 ||
      numbers.length !== 4 ||
      !values.every((v, j) => v === points[j] && v === numbers[j])
    )
      throw Error('presentation_formula_numbers');
  }
  const verified =
    reply.status === 'completed' &&
    reply.artifacts.length === 1 &&
    reply.calls.map((c) => c.name).join('|') === 'read_file|export_office_document' &&
    source.equals(await read(file)) &&
    slides[2].notes.includes('经营概览') &&
    slides[2].notes.includes('B4 -30') &&
    slides[3].notes.includes('C3 66.67%') &&
    slides[3].notes.includes('本机重算');
  return { verified, file: reply.artifacts[0], bytes };
}

async function verifySelectedMetric(workbench, read, timeoutMs) {
  const file = path.join(workbench.workspace, '范围核验.xlsx');
  const source = await formulaWorkbook();
  await writeFile(file, source, { flag: 'wx' });
  const result = await workbench.send(
    '把「经营概览」工作表的 A1:C4 做成 PPT，以“月份”为横轴，只展示“完成率”，用折线图，不联网。',
    'auto',
    timeoutMs,
    [file]
  );
  if (result.status !== 'completed' || result.artifacts.length !== 1)
    throw Error('presentation_scope_delivery');
  const bytes = await read(result.artifacts[0]);
  const deck = await contents(bytes);
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const charts = Object.keys(zip.files).filter((n) => /^ppt\/charts\/chart\d+\.xml$/u.test(n));
  const books = Object.keys(zip.files).filter((n) => n.endsWith('.xlsx'));
  if (charts.length !== 1 || books.length !== 1 || deck.length !== 2) throw Error('presentation_scope_parts');
  const chart = await zip.file(charts[0]).async('string');
  const data = await JSZip.loadAsync(await zip.file(books[0]).async('nodebuffer'), { checkCRC32: true });
  const sheets = Object.keys(data.files).filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/u.test(n));
  if (sheets.length !== 1) throw Error('presentation_scope_sheets');
  const sheet = await data.file(sheets[0]).async('string');
  const parse = (xml) => new DOMParser().parseFromString(xml, 'application/xml');
  const nodes = (doc, name) => Array.from(doc.getElementsByTagNameNS('*', name));
  const cache = (name) => nodes(nodes(parse(chart), name)[0], 'v').map((c) => c.textContent);
  const cells = nodes(parse(sheet), 'c');
  const numbers = cells.filter((c) => c.getAttribute('t') === 'n').map((c) => Number(c.textContent));
  const labels = cells.filter((c) => /^A[2-4]$/u.test(c.getAttribute('r'))).map((c) => c.textContent);
  const expected = [0.75, 100 / 150, 0];
  const values = cache('val').map(Number);

  const ask = async (previous, prompt) => {
    const receipt = await workbench.call('sendAgentPrompt', {
      sessionId: result.sessionId,
      mode: 'auto',
      prompt
    });
    if (!receipt.ok || receipt.sessionId !== result.sessionId) throw Error('presentation_revision_session');
    const reply = await workbench.awaitTurn(result.sessionId, {
      after: previous.replyId,
      executionId: receipt.executionId,
      timeoutMs
    });
    if (
      reply.status !== 'completed' ||
      reply.artifacts.length !== 1 ||
      reply.calls.map((c) => c.name).join('|') !== 'read_file|export_office_document'
    )
      throw Error('presentation_revision_delivery');
    return reply;
  };
  const shortened = await ask(result, '改成只看最后两个月。');
  const firstCopy = await read(shortened.artifacts[0]);
  const firstPages = await contents(firstCopy);
  const revised = await ask(shortened, '换成“净收入（万元）”，改用柱状图。');
  const copy = await read(revised.artifacts[0]);
  const pages = await contents(copy);
  const archive = await JSZip.loadAsync(copy, { checkCRC32: true });
  const only = async (zip, pattern, type) => {
    const parts = zip.file(pattern);
    if (parts.length !== 1) throw Error('presentation_revision_parts');
    return parts[0].async(type);
  };
  const plot = parse(await only(archive, /^ppt\/charts\/chart\d+\.xml$/u, 'string'));
  const excel = await JSZip.loadAsync(await only(archive, /\.xlsx$/u, 'nodebuffer'), { checkCRC32: true });
  const revisedSheet = parse(await only(excel, /^xl\/worksheets\/sheet\d+\.xml$/u, 'string'));
  const sourceCells = nodes(revisedSheet, 'c');
  const chartRevisionVerified =
    new Set([result, shortened, revised].map((reply) => reply.artifacts[0])).size === 3 &&
    bytes.equals(await read(result.artifacts[0])) &&
    firstCopy.equals(await read(shortened.artifacts[0])) &&
    firstPages.length === 2 &&
    firstPages[1].notes.includes('A3:A4 / C3:C4') &&
    firstPages[1].notes.includes('C3 66.67%') &&
    pages.length === 2 &&
    pages[1].notes.includes('A3:A4 / B3:B4') &&
    nodes(plot, 'barDir')[0]?.getAttribute('val') === 'col' &&
    nodes(nodes(plot, 'cat')[0], 'v')
      .map((n) => n.textContent)
      .join('|') === '2月|3月' &&
    nodes(nodes(plot, 'val')[0], 'v')
      .map((n) => Number(n.textContent))
      .join('|') === '100|-30' &&
    sourceCells.length === 6 &&
    !nodes(revisedSheet, 'f').length &&
    sourceCells
      .filter((c) => c.getAttribute('t') === 'n')
      .map((c) => Number(c.textContent))
      .join('|') === '100|-30' &&
    sourceCells
      .filter((c) => /^A[23]$/u.test(c.getAttribute('r')))
      .map((c) => c.textContent)
      .join('|') === '2月|3月' &&
    JSON.stringify(pages).includes('净收入') &&
    !/完成率|1月|4月|99999/u.test(JSON.stringify(pages));
  const originalPreserved = source.equals(await read(file));
  const updated = await formulaWorkbook({ februarySales: 154 });
  await writeFile(file, updated);
  const refreshed = await ask(revised, '根据更新后的 Excel 刷新刚才的 PPT。');
  const latest = await JSZip.loadAsync(await read(refreshed.artifacts[0]), { checkCRC32: true });
  const plotAfter = parse(await only(latest, /^ppt\/charts\/chart\d+\.xml$/u, 'string'));
  const bookAfter = await JSZip.loadAsync(await only(latest, /\.xlsx$/u, 'nodebuffer'), { checkCRC32: true });
  const sheetAfter = parse(await only(bookAfter, /^xl\/worksheets\/sheet\d+\.xml$/u, 'string'));
  const valuesAfter = (tag) =>
    nodes(nodes(plotAfter, tag)[0], 'v')
      .map((node) => node.textContent)
      .join('|');
  return {
    chartRevisionVerified,
    refreshedChartScope:
      valuesAfter('cat') === '2月|3月' &&
      valuesAfter('val') === '200|-30' &&
      nodes(plotAfter, 'barDir')[0]?.getAttribute('val') === 'col' &&
      refreshed.content.includes('更新 1 个数值'),
    refreshedChartWorkbook:
      !nodes(sheetAfter, 'f').length &&
      nodes(sheetAfter, 'c')
        .filter((c) => c.getAttribute('t') === 'n')
        .map((c) => Number(c.textContent))
        .join('|') === '200|-30' &&
      copy.equals(await read(revised.artifacts[0])) &&
      updated.equals(await read(file)),
    endpointLabelClear:
      nodes(parse(chart), 'dLbl').some(
        (label) =>
          nodes(label, 'idx')[0]?.getAttribute('val') === '2' &&
          nodes(label, 'dLblPos')[0]?.getAttribute('val') === 'b'
      ) && Number(nodes(parse(chart), 'min')[0]?.getAttribute('val')) < 0,
    selectedChartScope:
      originalPreserved &&
      result.calls.map((c) => c.name).join('|') === 'read_file|export_office_document' &&
      cache('cat').join('|') === '1月|2月|3月' &&
      labels.join('|') === '1月|2月|3月' &&
      values.length === 3 &&
      numbers.length === 3 &&
      expected.every((n, i) => values[i] === n && numbers[i] === n) &&
      deck[1].notes.includes('A2:A4 / C2:C4') &&
      deck[1].notes.includes('C3 66.67%') &&
      deck[1].notes.includes('本机重算'),
    unselectedDataExcluded:
      cells.length === 8 &&
      !nodes(parse(sheet), 'f').length &&
      chart.includes('完成率') &&
      !/净收入|4月|99999/u.test(sheet + chart + JSON.stringify(deck))
  };
}

async function verifyImportedSlides(workbench, read, timeoutMs) {
  const { authoredDeck, checkRevision } = require('./attached-presentation.cjs');
  const original = await authoredDeck();
  const input = path.join(workbench.workspace, '项目交付复核.pptx');
  await writeFile(input, original, { flag: 'wx' });
  const reply = await workbench.send(
    '修改附件第1页标题为「交付背景」，第2页把「试运行」改成「已验收」，第3页标题改成「验收安排」。',
    'auto',
    timeoutMs,
    [input]
  );
  if (reply.status !== 'completed' || reply.artifacts.length !== 1)
    throw Error('presentation_import_delivery');
  const bytes = await read(reply.artifacts[0]);
  const updated = await checkRevision(original, bytes, [1, 2, 3]);
  const parts = await contents(bytes);
  const selected =
    'document.querySelector(' +
    JSON.stringify('.thread-item[data-session-id="' + reply.sessionId + '"]') +
    ')';
  const wait = (script, reason) => poll(() => workbench.evaluate(script), 15000, reason);
  const view =
    'document.querySelector(' +
    JSON.stringify('[data-message-id="' + reply.replyId + '"] .slide-preview') +
    ')';
  await wait('!!' + selected, 'presentation_import_session');
  await workbench.evaluate(selected + ".querySelector('.thread-title').click()");
  await wait(
    view + "?.querySelector('.slide-compare summary')?.innerText.includes('对照 3 页修改')",
    'presentation_import_compare'
  );
  await workbench.evaluate(view + ".querySelector('.slide-compare summary').click()");
  const rows = view + ".querySelectorAll('.slide-compare-body li')";
  await wait(rows + '.length===3', 'presentation_import_diffs');
  await workbench.evaluate(rows + "[1].querySelector('button').click()");
  const jumped = await wait(
    view +
      ".querySelector('.slide-pages select')?.value==='1' && !!" +
      view +
      ".querySelector('.slide-text-view') && !!" +
      view +
      ".querySelector('.slide-actions button:last-child')",
    'presentation_import_page'
  );
  const differences = await workbench.evaluate(
    'Array.from(' + rows + ",row=>[row.querySelector('del')?.innerText,row.querySelector('ins')?.innerText])"
  );
  return {
    importedSlidesVerified:
      original.equals(await read(input)) &&
      reply.artifacts[0] !== input &&
      reply.calls.map((c) => c.action).join('|') === 'inspect|inspect|inspect|patch' &&
      parts.length === 3 &&
      parts[0].paragraphs.includes('交付背景') &&
      parts[2].paragraphs.includes('验收安排') &&
      updated.title === '区域交付进度' &&
      JSON.stringify(updated.body) ===
        JSON.stringify([
          ['华东区域 · ', '002233'],
          ['已验收', 'B04C21'],
          [' · 8 月', '006633']
        ]),
    importedComparisonVerified:
      jumped === true &&
      JSON.stringify(differences) ===
        JSON.stringify([
          ['交付计划', '交付背景'],
          ['华东区域 · 试运行 · 8 月', '华东区域 · 已验收 · 8 月'],
          ['后续安排', '验收安排']
        ])
  };
}

async function verifySlideCells(workbench, read, timeoutMs) {
  const { structureFixture, checkStructure, prompt } = require('./presentation-structures.cjs');
  const original = await structureFixture();
  const file = path.join(workbench.workspace, '区域进度.pptx');
  await writeFile(file, original, { flag: 'wx' });
  const reply = await workbench.send(prompt, 'auto', timeoutMs, [file]);
  if (reply.status !== 'completed' || reply.artifacts.length !== 1)
    throw Error('presentation_structure_delivery');
  const bytes = await read(reply.artifacts[0]);
  const first = await checkStructure(original, bytes);
  const wait = (script, reason) => poll(() => workbench.evaluate(script), 15000, reason);
  const selected =
    'document.querySelector(' +
    JSON.stringify('.thread-item[data-session-id="' + reply.sessionId + '"] .thread-title') +
    ')';
  const view =
    'document.querySelector(' +
    JSON.stringify('[data-message-id="' + reply.replyId + '"] .slide-preview') +
    ')';
  await wait('!!' + selected, 'presentation_table_session');
  await workbench.evaluate(selected + '.click()');
  const cell = (ref) => view + '?.querySelector(' + JSON.stringify('[data-slide-cell="1:' + ref + '"]') + ')';
  await wait(
    cell('B3') + "?.innerText==='68' && " + cell('B2') + "?.innerText==='55'",
    'presentation_table_values'
  );
  await workbench.evaluate(view + ".querySelector('.slide-compare summary').click()");
  const locations = view + ".querySelector('.slide-compare-body')";
  await wait(
    locations + "?.innerText.includes('第 1 张表 B3') && " + locations + "?.innerText.includes('华南进度')",
    'presentation_table_locations'
  );
  const active =
    "document.activeElement===document.querySelector('.composer-textarea') && document.activeElement.value===";
  const prefix = '修改《' + path.basename(reply.artifacts[0]) + '》第 1 页，第 1 张表 ';
  for (const ref of ['B2', 'C3']) {
    await workbench.evaluate(cell(ref) + '.click()');
    await wait(active + JSON.stringify(prefix + ref + ' 改为'), 'presentation_table_draft');
  }
  const value = '「本周验收」';
  await workbench.input('insertText', { text: value });
  await wait(active + JSON.stringify(prefix + 'C3 改为' + value), 'presentation_table_input');
  const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 0 };
  for (const type of ['rawKeyDown', 'keyUp']) await workbench.input('dispatchKeyEvent', { ...enter, type });
  const next = await workbench.awaitTurn(reply.sessionId, { after: reply.replyId, timeoutMs });
  if (next.status !== 'completed' || next.artifacts.length !== 1) throw Error('presentation_table_repeat');
  const updated = await checkStructure(original, await read(next.artifacts[0]));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const expected = [
    ['区域', '交付量', '说明'],
    ['华东', '55', '确认中'],
    ['华南', '68', '']
  ];
  return {
    targetedSlideCells:
      same(first.tables, [expected]) &&
      original.equals(await read(file)) &&
      [reply, next].every((r) => r.calls.map((c) => c.action).join('|') === 'inspect|patch'),
    nestedGroupPreserved:
      same(first.groups, [
        ['华东进度', '华东进度待复核'],
        ['华南进度', '华南进度已验收'],
        ['验收状态', '已验收']
      ]) && same(updated.groups, first.groups),
    cellEditorDelivered:
      reply.sessionId === next.sessionId &&
      bytes.equals(await read(reply.artifacts[0])) &&
      same(updated.tables, [[expected[0], expected[1], ['华南', '68', '本周验收']]])
  };
}

async function verifyMergedTable(workbench, read, timeoutMs) {
  const {
    matrixFixture,
    matrixRequest,
    checkStructure,
    matrixShape
  } = require('./presentation-structures.cjs');
  const original = await matrixFixture();
  const input = path.join(workbench.workspace, '交付明细.pptx');
  await writeFile(input, original, { flag: 'wx' });
  const reply = await workbench.send(matrixRequest, 'auto', timeoutMs, [input]);
  if (reply.status !== 'completed' || reply.artifacts.length !== 1)
    throw Error('presentation_merged_delivery');
  const first = await read(reply.artifacts[0]);
  const wait = (script, reason) => poll(() => workbench.evaluate(script), 15000, reason);
  const thread =
    'document.querySelector(' +
    JSON.stringify('.thread-item[data-session-id="' + reply.sessionId + '"] .thread-title') +
    ')';
  const view =
    'document.querySelector(' +
    JSON.stringify('[data-message-id="' + reply.replyId + '"] .slide-preview') +
    ')';
  const cell = (ref, modal = false) =>
    view +
    '?.querySelector(' +
    JSON.stringify((modal ? 'dialog[open] ' : '') + '[data-slide-cell="1:' + ref + '"]') +
    ')';
  await wait('!!' + thread, 'presentation_merged_thread');
  await workbench.evaluate(thread + '.click()');
  await wait(cell('F5') + "?.innerText==='68'", 'presentation_merged_value');
  const mapped = await workbench.evaluate(
    cell('A1:B2') +
      "?.closest('td')?.colSpan===2 && " +
      cell('A1:B2') +
      "?.closest('td')?.rowSpan===2 && " +
      cell('G5:G6') +
      "?.closest('td')?.rowSpan===2 && " +
      cell('C1:D1') +
      "?.closest('td')?.colSpan===2 && !" +
      cell('B2') +
      ' && !' +
      cell('G6') +
      ' && ' +
      view +
      ".querySelectorAll('[data-slide-cell]').length===32"
  );
  await workbench.evaluate(view + ".querySelector('.slide-compare summary').click()");
  const locations = view + ".querySelector('.slide-compare-body')";
  await wait(
    "['A1:B2','F5','G5:G6'].every(ref=>" + locations + "?.innerText.includes('第 1 张表 '+ref))",
    'presentation_merged_diff'
  );
  const active =
    "document.activeElement===document.querySelector('.composer-textarea') && document.activeElement.value===";
  const prefix = '修改《' + path.basename(reply.artifacts[0]) + '》第 1 页，第 1 张表 ';
  await workbench.evaluate(cell('A1:B2') + '.click()');
  await wait(active + JSON.stringify(prefix + 'A1:B2 改为'), 'presentation_merged_prompt');
  await workbench.evaluate(view + ".querySelector('[aria-label=放大预览]').click()");
  const target = cell('G5:G6', true);
  await wait('!!' + target, 'presentation_merged_focus_target');
  await workbench.evaluate(cell('A1:B2', true) + '.focus()');
  for (const [key, code, ref] of [
    ['ArrowRight', 39, 'C1:D1'],
    ['ArrowDown', 40, 'C2'],
    ['End', 35, 'G1:G2'],
    ['ArrowDown', 40, 'G3:G4'],
    ['ArrowDown', 40, 'G5:G6'],
    ['ArrowLeft', 37, 'F5'],
    ['ArrowRight', 39, 'G5:G6']
  ]) {
    for (const type of ['keyDown', 'keyUp'])
      await workbench.input('dispatchKeyEvent', {
        type,
        key,
        code: key,
        windowsVirtualKeyCode: code,
        modifiers: 0
      });
    await wait('document.activeElement===' + cell(ref, true), 'presentation_merged_navigation_' + key);
  }
  const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 0 };
  await workbench.input('dispatchKeyEvent', { ...enter, type: 'keyDown', text: '\r', unmodifiedText: '\r' });
  await workbench.input('dispatchKeyEvent', { ...enter, type: 'keyUp' });
  const draft = prefix + 'G5:G6 改为';
  await wait(active + JSON.stringify(draft), 'presentation_merged_keyboard');
  const value = '「按期交付」';
  await workbench.input('insertText', { text: value });
  await wait(active + JSON.stringify(draft + value), 'presentation_merged_input');
  for (const type of ['rawKeyDown', 'keyUp']) await workbench.input('dispatchKeyEvent', { ...enter, type });
  const next = await workbench.awaitTurn(reply.sessionId, { after: reply.replyId, timeoutMs });
  if (next.status !== 'completed' || next.artifacts.length !== 1) throw Error('presentation_merged_edit');
  const final = await read(next.artifacts[0]);
  const expected = (await checkStructure(original, original)).tables;
  const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  expected[0][0][0] = '经营分区';
  expected[0][4][5] = '68';
  expected[0][4][6] = '已复核';
  const targeted = equal((await checkStructure(original, first)).tables, expected);
  expected[0][4][6] = '按期交付';
  const layout = await matrixShape(original);
  return {
    mergedAddressing:
      targeted &&
      mapped === true &&
      [reply, next].every((r) => r.calls.map((c) => c.action).join('|') === 'inspect|patch'),
    mergedPreviewEdited:
      next.sessionId === reply.sessionId && equal((await checkStructure(original, final)).tables, expected),
    mergedLayoutPreserved:
      original.equals(await read(input)) &&
      first.equals(await read(reply.artifacts[0])) &&
      equal(await matrixShape(first), layout) &&
      equal(await matrixShape(final), layout)
  };
}

async function verifyNaturalEdit(workbench, read, timeoutMs) {
  const { matrixFixture, checkStructure, matrixShape } = require('./presentation-structures.cjs');
  const original = await matrixFixture();
  const file = path.join(workbench.workspace, '自然指令.pptx');
  await writeFile(file, original, { flag: 'wx' });
  const prompt = '把华南直营的第二季度实际交付量从 55 改为 68，复核意见改为已复核。';
  const reply = await workbench.send(prompt, 'auto', timeoutMs, [file]);
  if (
    reply.status !== 'answered' ||
    reply.artifacts.length ||
    reply.checkpoint ||
    !reply.content.includes('G5:G6')
  )
    throw Error('presentation_natural_choice');
  const wait = (script, reason) => poll(() => workbench.evaluate(script), 15000, reason);
  const query = (selector) => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const thread = query('.thread-item[data-session-id="' + reply.sessionId + '"] .thread-title');
  await wait('!!' + thread, 'presentation_choice_thread');
  await workbench.evaluate(thread + '.click()');
  const accept = '确认修改 G5:G6';
  const button = query('[data-message-id="' + reply.replyId + '"] [data-slide-choice="' + accept + '"]');
  const ready = button + '?.disabled===false';
  await wait(ready, 'presentation_choice_visible');
  const input = query('.composer-textarea');
  await workbench.evaluate(input + '.focus()');
  await workbench.input('insertText', { text: '保留草稿' });
  await wait(button + '?.disabled===true', 'presentation_choice_disabled');
  await workbench.evaluate(button + '.click()');
  await wait(input + ".value==='保留草稿'", 'presentation_choice_draft');
  await workbench.evaluate(input + '.select()');
  for (const type of ['rawKeyDown', 'keyUp'])
    await workbench.input('dispatchKeyEvent', {
      type,
      key: 'Backspace',
      code: 'Backspace',
      windowsVirtualKeyCode: 8,
      modifiers: 0
    });
  await wait(ready, 'presentation_choice_ready');
  await workbench.evaluate(button + '.click()');
  await wait(
    'document.activeElement===' + input + ' && ' + input + '.value===' + JSON.stringify(accept),
    'presentation_choice_filled'
  );
  for (const type of ['rawKeyDown', 'keyUp'])
    await workbench.input('dispatchKeyEvent', {
      type,
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      modifiers: 0
    });
  const done = await workbench.awaitTurn(reply.sessionId, { after: reply.replyId, timeoutMs });
  if (done.status !== 'completed' || done.artifacts.length !== 1) throw Error('presentation_choice_revision');
  await wait('!' + button, 'presentation_choice_obsolete');
  const revision = await read(done.artifacts[0]);
  const expected = (await checkStructure(original, original)).tables;
  expected[0][4][5] = '68';
  expected[0][4][6] = '已复核';
  const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  return {
    naturalScopeConfirmed:
      reply.content.includes('F5') &&
      reply.content.includes('直营') &&
      reply.content.includes('渠道') &&
      reply.calls.map((c) => c.action).join('|') === 'inspect|inspect' &&
      done.calls.map((c) => c.action).join('|') === 'inspect|inspect|patch' &&
      !reply.bundled &&
      !done.bundled &&
      [...reply.calls, ...done.calls].every((c) => c.name === 'office_file' && c.status === 'done'),
    naturalTargetsPreserved:
      original.equals(await read(file)) &&
      equal((await checkStructure(original, revision)).tables, expected) &&
      equal(await matrixShape(revision), await matrixShape(original))
  };
}

async function continuePresentation(workbench, question, details, timeoutMs) {
  const wait = (script, reason) => poll(() => workbench.evaluate(script), 15000, reason);
  await wait(
    `(()=>{const editor=document.querySelector('.composer-textarea'); if(!editor||editor.value||editor.disabled)return false;const mode=document.querySelector('select[aria-label="回复模式"]');if(!mode)return false;if(mode.value!=='auto'){mode.value='auto';mode.dispatchEvent(new Event('change',{bubbles:true}));}editor.focus();return mode.value==='auto'&&document.activeElement===editor;})()`,
    'presentation_topic_ready'
  );
  await workbench.input('insertText', { text: details });
  await wait('document.activeElement.value===' + JSON.stringify(details), 'presentation_topic_input');
  for (const type of ['rawKeyDown', 'keyUp'])
    await workbench.input('dispatchKeyEvent', {
      type,
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      modifiers: 0
    });
  return workbench.awaitTurn(question.sessionId, { after: question.replyId, timeoutMs });
}

// The local model can put the four facts on two, three or four lines. Match
// every body line against both its editable text and its own notes entry.
function answerMatchesSlides(answer, pages) {
  const body = answer
    .split(/\r?\n/u)
    .map((row, i) => ({
      line: i + 1,
      text: row
        .trim()
        .replace(/^[-*+•]\s+/u, '')
        .replaceAll('**', '')
    }))
    .filter(({ text }) => text && !/^(?:#{1,6}\s|[-=_*]{3,}$)/u.test(text));
  let next = 0;
  for (const page of pages.slice(1)) {
    const refs = Array.from(page.notes.matchAll(/上一条回复 · 第 (\d+) 行/gu));
    if (!refs.length) return false;
    let start = 0;
    for (const [i, ref] of refs.entries()) {
      const row = body[next++];
      if (!row || Number(ref[1]) !== row.line) return false;
      const position = page.paragraphs.indexOf(row.text, start);
      const entry = page.notes.slice(ref.index, refs[i + 1]?.index);
      if (position < 0 || !entry.includes(row.text)) return false;
      start = position + 1;
    }
  }
  return (
    next === body.length &&
    ['陈琳', '18万元', '6月12日', '门禁测试通过'].every((term) =>
      body.some(({ text }) => text.replace(/\s+/gu, '').includes(term))
    )
  );
}

async function verifyRestyle(workbench, read, timeoutMs, original) {
  const bytes = await read(original.artifacts[0]);
  const before = await contents(bytes);
  const next = await continuePresentation(
    workbench,
    original,
    '把这份 PPT 换成白底极简风格，文字和备注不变。',
    timeoutMs
  );
  if (next.status !== 'completed' || next.artifacts.length !== 1) throw Error('presentation_design_failed');
  const after = await contents(await read(next.artifacts[0]));
  const root =
    'document.querySelector(' +
    JSON.stringify('[data-message-id="' + next.replyId + '"] .slide-preview') +
    ')';
  const wait = (expr, reason) =>
    poll(() => workbench.evaluate('((root)=>!!root && (' + expr + '))(' + root + ')'), 15000, reason);
  await wait(
    "root.querySelector('.slide-layout-toggle')?.getAttribute('aria-pressed')==='false'",
    'presentation_layout_link'
  );
  await workbench.evaluate(root + ".querySelector('.slide-layout-toggle').click()");
  const pair = "Array.from(root.querySelectorAll('.slide-layout-pair .slide-canvas'))";
  await wait(
    pair + ".map(n=>n.style.backgroundColor).join('|')==='rgb(16, 38, 60)|rgb(255, 255, 255)'",
    'presentation_layout_pair'
  );
  await workbench.evaluate(root + ".querySelector('[aria-label=下一页]').click()");
  const comparison = await wait(
    pair +
      '.length===2 && ' +
      pair +
      '.every(n=>n.innerText.includes(' +
      JSON.stringify(before[1].paragraphs[0]) +
      ') && n.clientWidth>0) && root.scrollWidth<=root.clientWidth+1 && ' +
      '((a,b,p)=>a.right<b.left && Math.abs(a.top-b.top)<1 && a.top>=p.top && b.bottom<=p.bottom && a.left>=p.left && b.right<=p.right)(...' +
      pair +
      ".map(n=>n.getBoundingClientRect()),root.querySelector('.slide-layout-comparison').getBoundingClientRect())",
    'presentation_layout_page_sync'
  );
  await workbench.evaluate(root + ".querySelector('[aria-label=放大预览]').click()");
  await wait(
    "root.querySelectorAll('dialog[open] .slide-layout-pair .slide-canvas').length===2",
    'presentation_layout_zoom'
  );
  await workbench.evaluate(root + ".querySelector('dialog[open] [aria-label=关闭大图]').click()");
  await wait("!root.querySelector('dialog[open]')", 'presentation_layout_closed');
  await workbench.evaluate(root + ".querySelector('.slide-layout-toggle').click()");
  await wait(
    "!root.querySelector('.slide-layout-pair') && root.querySelector('.slide-pages select').value==='1'",
    'presentation_layout_exit'
  );
  return {
    restyleCompared:
      comparison === true &&
      !next.bundled &&
      next.calls.map((c) => c.action).join('|') === 'inspect|patch' &&
      next.calls.every((c) => c.name === 'office_file' && c.status === 'done'),
    restylePreserved:
      bytes.equals(await read(original.artifacts[0])) &&
      original.artifacts[0] !== next.artifacts[0] &&
      before.length === after.length &&
      before.every(
        (page, i) =>
          page.notes === after[i].notes &&
          JSON.stringify(page.paragraphs) === JSON.stringify(after[i].paragraphs)
      ) &&
      JSON.stringify(before[0].shapes) !== JSON.stringify(after[0].shapes)
  };
}

async function verifyPreviousAnswer(workbench, read, timeoutMs) {
  const first = await sendFromComposer(
    { ...workbench, awaitTurn: (id, options) => workbench.awaitTurn(id, { ...options, timeoutMs }) },
    '请把以下交接事项整理为会议纪要，直接回复整理结果。第一行用 Markdown 一级标题，下面按两个二级标题各列两条，不要添加解释和信息。展厅交接。布展准备，负责人为陈琳，预算上限为18万元。进场复核，截止日期为6月12日，验收条件为门禁测试通过。',
    'chat'
  );
  if (first.status !== 'answered' || !first.bundled || first.calls.length || first.artifacts.length)
    throw Error('presentation_answer_missing');
  const command = '把刚才的回答做成3页可编辑PPT，保留全部要点，不要联网。';
  const result = await continuePresentation(workbench, first, command, timeoutMs);
  if (result.status !== 'completed' || result.artifacts.length !== 1)
    throw Error('presentation_answer_export_failed');
  const pages = await contents(await read(result.artifacts[0]));
  const inOrder = await workbench.evaluate(
    'window.pilotAPI.getInitState().then(({sessions})=>{const m=sessions.find(s=>s.id===' +
      JSON.stringify(first.sessionId) +
      ').messages;return m.length===4 && m[1].id===' +
      JSON.stringify(first.replyId) +
      ' && m[2].content===' +
      JSON.stringify(command) +
      ' && m[3].id===' +
      JSON.stringify(result.replyId) +
      ' && !m[3].usage?.totalTokens;})'
  );
  return {
    answerExportedOnce:
      inOrder &&
      pages.length === 3 &&
      !result.bundled &&
      !result.checkpoint &&
      result.calls.length === 1 &&
      result.calls[0].name === 'export_office_document' &&
      result.calls[0].status === 'done',
    answerSourceVerified: answerMatchesSlides(first.content, pages),
    ...(await verifyRestyle(workbench, read, timeoutMs, result))
  };
}

function speakerText(page) {
  const doc = new DOMParser().parseFromString(page.notes, 'application/xml');
  const nodes = (node, tag) => Array.from(node.getElementsByTagNameNS('*', tag));
  const bodies = nodes(doc, 'sp').filter((sp) =>
    nodes(sp, 'ph').some((ph) => ph.getAttribute('type') === 'body')
  );
  if (bodies.length !== 1) throw Error('presentation_notes_body');
  return nodes(bodies[0], 'p')
    .map((p) =>
      nodes(p, 't')
        .map((t) => t.textContent)
        .join('')
    )
    .join('\n')
    .trim();
}

async function sameOutsideNotes(original, edited) {
  const [before, after] = await Promise.all([original, edited].map((bytes) => JSZip.loadAsync(bytes)));
  const files = (zip) => Object.keys(zip.files).filter((name) => !zip.files[name].dir);
  if (files(before).length !== files(after).length) return false;
  for (const name of files(before)) {
    if (!after.file(name)) return false;
    if (/^ppt\/notesSlides\/notesSlide\d+\.xml$/u.test(name)) continue;
    const bytes = await before.file(name).async('nodebuffer');
    if (!bytes.equals(await after.file(name).async('nodebuffer'))) return false;
  }
  return true;
}

async function verifyTopicReply(workbench, read, timeoutMs) {
  const question = await sendFromComposer(workbench, '帮我写一个PPT', 'auto');
  if (
    question.status !== 'answered' ||
    question.artifacts.length ||
    question.calls.length ||
    question.bundled ||
    !question.content.includes('主题')
  )
    throw Error('presentation_missing_topic');
  const details = '应届生面试准备，共5页，讲清自我介绍、项目举例和如何反问面试官。';
  const result = await continuePresentation(workbench, question, details, timeoutMs);
  if (result.status !== 'completed' || result.artifacts.length !== 1)
    throw Error('presentation_topic_delivery');
  const original = await read(result.artifacts[0]);
  const pages = await contents(original);
  const reply = await continuePresentation(
    workbench,
    result,
    '给刚才的 PPT 每页都补一段能直接读的讲稿，封面也要有开场白，保留原有备注和正文。',
    timeoutMs
  );
  if (
    reply.status !== 'completed' ||
    reply.artifacts.length !== 1 ||
    reply.artifacts[0] === result.artifacts[0]
  )
    throw Error('presentation_narration_delivery');
  const edited = await read(reply.artifacts[0]);
  const narrated = await contents(edited);
  if (narrated.length !== pages.length) throw Error('presentation_narration_length');
  const scripts = narrated.map((page, i) => {
    const prior = speakerText(pages[i]);
    const current = speakerText(page);
    if (!prior) return current;
    return current.endsWith('\n' + prior) ? current.slice(0, -prior.length).trim() : '';
  });
  const visible = pages
    .slice(1)
    .flatMap((p) => p.paragraphs)
    .join('\n');
  return {
    topicReplyCount:
      result.bundled &&
      !result.checkpoint &&
      result.calls.length === 1 &&
      result.calls[0].name === 'export_office_document' &&
      result.calls[0].status === 'done' &&
      pages.length === 5,
    topicReplyCoverage:
      pages.every((p, i) => p.paragraphs.filter((v) => /\p{L}/u.test(v)).length >= (i ? 3 : 1)) &&
      ['自我介绍', '项目举例', '反问面试官'].every((term) => visible.includes(term)),
    topicNarrationDelivered:
      reply.bundled &&
      !reply.checkpoint &&
      reply.calls.length === 2 &&
      reply.calls.every(
        (c, i) => c.name === 'office_file' && c.status === 'done' && c.action === (i ? 'patch' : 'inspect')
      ) &&
      scripts.every((s) => s.length >= 28) &&
      new Set(scripts).size === pages.length,
    topicNarrationPreserved:
      original.equals(await read(result.artifacts[0])) && (await sameOutsideNotes(original, edited))
  };
}

async function verifyInlineFigures(workbench, read, timeoutMs) {
  const initial = await sendFromComposer(
    workbench,
    '给管理层做一份 4 页的区域销售复盘 PPT，包含可编辑柱状图、总销售额和行动建议。各区销售额：华东 120 万元，华南 85 万元，华北 95 万元。',
    'auto'
  );
  const delivered = (r) =>
    r.status === 'completed' &&
    r.artifacts.length === 1 &&
    !r.bundled &&
    r.calls.length === 1 &&
    r.calls[0].name === 'export_office_document' &&
    r.calls[0].status === 'done';
  if (!delivered(initial)) throw Error('inline_figures_missing_deck');
  const original = await read(initial.artifacts[0]);
  const request = await workbench.call('sendAgentPrompt', {
    sessionId: initial.sessionId,
    mode: 'auto',
    prompt: '把图表改成饼图。'
  });
  if (!request.ok || request.sessionId !== initial.sessionId) throw Error('inline_figures_wrong_chat');
  const revised = await workbench.awaitTurn(initial.sessionId, {
    after: initial.replyId,
    executionId: request.executionId,
    timeoutMs
  });
  if (!delivered(revised)) throw Error('inline_figures_missing_revision');
  const readback = async (bytes, kind, corrected = false) => {
    const deck = await contents(bytes);
    const archive = await JSZip.loadAsync(bytes, { checkCRC32: true });
    const charts = archive.file(/^ppt\/charts\/chart\d+\.xml$/u);
    const books = archive.file(/^ppt\/embeddings\/.+\.xlsx$/u);
    if (charts.length !== 1 || books.length !== 1 || deck.length !== 4) throw Error('inline_figures_members');
    const parse = (text) => new DOMParser().parseFromString(text, 'application/xml');
    const nodes = (xml, key) => Array.from(xml.getElementsByTagNameNS('*', key));
    const chart = parse(await charts[0].async('string'));
    const cache = (name) =>
      nodes(nodes(chart, name)[0], 'v')
        .map((n) => n.textContent)
        .join('|');
    const book = await JSZip.loadAsync(await books[0].async('nodebuffer'), { checkCRC32: true });
    const sheet = parse(await book.file('xl/worksheets/sheet1.xml').async('string'));
    const cells = nodes(sheet, 'c');
    const column = (prefix) =>
      cells
        .filter((c) => c.getAttribute('r').startsWith(prefix))
        .slice(1)
        .map((c) => c.textContent)
        .join('|');
    const labels = '华东|华南|华北',
      values = corrected ? '120|105|95' : '120|85|95';
    const overview = deck[1].paragraphs.join(' ');
    return {
      accurate:
        deck[0].paragraphs[0] === '区域销售复盘' &&
        (corrected ? /销售额合计\s*320\s*万元/u : /销售额合计\s*300\s*万元/u).test(overview) &&
        (corrected ? /25\s*万元/u : /35\s*万元/u).test(overview) &&
        (corrected ? /华东.*37\.5%/u : /华东.*40%/u).test(overview) &&
        /销售额.*万元/u.test(deck[2].paragraphs[0]) &&
        deck[2].notes.includes('华南') &&
        /建议/u.test(deck[3].paragraphs[0]) &&
        deck[3].paragraphs.join('').includes(corrected ? '华北' : '华南'),
      editable:
        nodes(chart, kind).length === 1 &&
        (kind !== 'barChart' || nodes(chart, 'barDir')[0].getAttribute('val') === 'col') &&
        cache('cat') === labels &&
        cache('val') === values &&
        !nodes(sheet, 'f').length &&
        column('A') === labels &&
        column('B') === values &&
        cells.filter((c) => c.getAttribute('t') === 'n').length === 3
    };
  };
  const a = await readback(original, 'barChart');
  const pie = await read(revised.artifacts[0]);
  const b = await readback(pie, 'pieChart');
  const reply = await continuePresentation(workbench, revised, '给刚才的 PPT 每页补一段讲稿。', timeoutMs);
  if (reply.status !== 'completed' || reply.artifacts.length !== 1 || reply.checkpoint)
    throw Error('inline_figure_narration_delivery');
  const edited = await read(reply.artifacts[0]);
  const scripts = (await contents(edited)).map((page) => speakerText(page).split('\n')[0]);
  const memo = '请区域负责人用 2 分钟分享一个客户案例。';
  const annotated = await continuePresentation(
    workbench,
    reply,
    '给第3页加一句备注「' + memo + '」',
    timeoutMs
  );
  if (
    annotated.status !== 'completed' ||
    annotated.artifacts.length !== 1 ||
    annotated.bundled ||
    annotated.checkpoint
  )
    throw Error('inline_figure_narration_note');
  const pinned = await read(annotated.artifacts[0]);
  const changed = await continuePresentation(workbench, annotated, '换成柱状图。', timeoutMs);
  if (!delivered(changed)) throw Error('inline_figure_narration_rebuild');
  const rebuilt = await read(changed.artifacts[0]);
  const preserved = (await contents(rebuilt)).map(speakerText);
  const prior = (await contents(pinned)).map(speakerText);
  const fix = await continuePresentation(
    workbench,
    changed,
    '把华南的销售额从85万元改成105万元。',
    timeoutMs
  );
  if (!delivered(fix)) throw Error('inline_figure_narration_correction');
  const correction = await read(fix.artifacts[0]);
  const proof = await readback(correction, 'barChart', true);
  const corrected = (await contents(correction)).map(speakerText);
  const direct = await sendFromComposer(
    workbench,
    '给管理层做一份 4 页的区域销售复盘 PPT，包含可编辑柱状图、总销售额和行动建议。每页都配一段能直接读的讲稿，封面也要有开场白。各区销售额：华东 120 万元，华南 85 万元，华北 95 万元。',
    'auto'
  );
  if (!delivered(direct)) throw Error('inline_figure_first_turn_narration');
  const first = await read(direct.artifacts[0]);
  const directEvidence = await readback(first, 'barChart');
  const firstScripts = (await contents(first)).map((p) => speakerText(p).split('\n')[0]);
  const pair = await sendFromComposer(
    workbench,
    '给管理层做一份 4 页的区域销售复盘 PPT，包含可编辑柱状图、总销售额和行动建议，同时导出一份 PDF。每页配讲稿。各区销售额：华东 120 万元，华南 85 万元，华北 95 万元。',
    'auto'
  );
  const localExport = (r, names) =>
    r.status === 'completed' &&
    !r.bundled &&
    r.calls.map((c) => c.name).join(',') === names &&
    r.calls.every((c) => c.status === 'done');
  if (!localExport(pair, 'export_office_document,office_file,office_file') || pair.artifacts.length !== 2)
    throw Error('presentation_pdf_pair');
  const [source, print] = pair.artifacts;
  const sourceBytes = await read(source);
  const rendered = await read(print);
  const paired = await readback(sourceBytes, 'barChart');
  const validPdf = (data) => {
    const body = data.toString('latin1');
    return (
      body.startsWith('%PDF-') &&
      body.trimEnd().endsWith('%%EOF') &&
      body.match(/\/Type\s*\/Page\b/g)?.length === 4 &&
      body.match(/\/MediaBox\s*\[0\s+0\s+960\s+540\]/g)?.length === 4
    );
  };
  const copy = await continuePresentation(workbench, pair, '把刚才那份 PPT 也导出成 PDF。', timeoutMs);
  if (!localExport(copy, 'office_file,office_file') || copy.artifacts.length !== 1)
    throw Error('presentation_pdf_follow_up');
  const updated = await continuePresentation(
    workbench,
    copy,
    '把华南的销售额从85万元改成105万元。',
    timeoutMs
  );
  if (!delivered(updated)) throw Error('presentation_pdf_correction');
  const afterPrint = await readback(await read(updated.artifacts[0]), 'barChart', true);
  const converted = await continuePresentation(
    workbench,
    updated,
    '换成折线图，同时导出一份 PDF。',
    timeoutMs
  );
  if (
    !localExport(converted, 'export_office_document,office_file,office_file') ||
    converted.artifacts.length !== 2
  )
    throw Error('presentation_pdf_reflow');
  const line = await readback(await read(converted.artifacts[0]), 'lineChart', true);
  const start = await sendFromComposer(workbench, '帮我做一份 PPT。', 'auto');
  const format = await continuePresentation(workbench, start, '用商务蓝，做成 5 页。', timeoutMs);
  const count = await continuePresentation(
    workbench,
    format,
    '改成 4 页，听众是新同事，同时导出一份 PDF。',
    timeoutMs
  );
  const draft = await continuePresentation(workbench, count, '主题是时间管理。', timeoutMs);
  if (draft.status !== 'completed' || draft.artifacts.length !== 2) throw Error('presentation_brief_format');
  const before = await read(draft.artifacts[0]);
  const beforePrint = await read(draft.artifacts[1]);
  const title = '任务优先级与安排';
  const edit = await continuePresentation(
    workbench,
    draft,
    '把第 2 页标题改为「' + title + '」，再导出 PDF。',
    timeoutMs
  );
  if (!localExport(edit, 'office_file,office_file,office_file,office_file') || edit.artifacts.length !== 2)
    throw Error('presentation_brief_edit');
  const after = await contents(await read(edit.artifacts[0]));
  const editedPrint = await read(edit.artifacts[1]);
  return {
    briefChoiceRetention:
      [start, format, count].every(
        (r) =>
          r.status === 'answered' &&
          !r.calls.length &&
          !r.bundled &&
          !r.artifacts.length &&
          r.content.includes('主题')
      ) && ['商务蓝', '4 页', '新同事', 'PDF'].every((term) => count.content.includes(term)),
    briefDualDelivery:
      draft.bundled && !draft.checkpoint && (await contents(before)).length === 4 && validPdf(beforePrint),
    briefDualRevision:
      after.length === 4 &&
      after[1].paragraphs[0] === title &&
      validPdf(editedPrint) &&
      !editedPrint.equals(beforePrint) &&
      before.equals(await read(draft.artifacts[0])) &&
      beforePrint.equals(await read(draft.artifacts[1])),
    chartDualRevision: line.accurate && line.editable && validPdf(await read(converted.artifacts[1])),
    slidePdfPair: paired.editable && paired.accurate && validPdf(rendered),
    slidePdfFollowUp: copy.artifacts[0] !== print && validPdf(await read(copy.artifacts[0])),
    slidePdfRevision:
      afterPrint.editable &&
      afterPrint.accurate &&
      rendered.equals(await read(print)) &&
      sourceBytes.equals(await read(source)),
    inlineFigureFirstTurnSpeech:
      directEvidence.editable &&
      directEvidence.accurate &&
      firstScripts.every((s) => s.length >= 28) &&
      new Set(firstScripts).size === 4 &&
      firstScripts[0].includes('大家好') &&
      firstScripts[2].includes('华南为 85万元'),
    inlineFigureNotePreservation:
      (await readback(rebuilt, 'barChart')).editable &&
      prior[2].startsWith(memo + '\n' + scripts[2]) &&
      JSON.stringify(prior) === JSON.stringify(preserved) &&
      new Set([reply, annotated, changed, fix].map((r) => r.artifacts[0])).size === 4 &&
      edited.equals(await read(reply.artifacts[0])) &&
      pinned.equals(await read(annotated.artifacts[0])) &&
      rebuilt.equals(await read(changed.artifacts[0])),
    inlineFigureNoteCorrection:
      proof.accurate &&
      proof.editable &&
      /华东与华北相差 25万元/u.test(corrected[0]) &&
      /合计 320万元.*华北 95万元.*37\.5%/u.test(corrected[1].split('\n')[0]) &&
      corrected[2].startsWith(memo + '\n') &&
      /华南为 105万元.*华北为 95万元/u.test(corrected[2].split('\n')[1]) &&
      /华南.*B3 105（按对话更正）/u.test(corrected[2]) &&
      /华东与华北/u.test(corrected[3].split('\n')[0]) &&
      corrected.every((s) => !/85万元|300万元|35万元|40%/u.test(s)),
    inlineFigureTotals: a.accurate && b.accurate,
    inlineFigureWorkbook: a.editable && b.editable,
    inlineFigureNarration:
      reply.artifacts[0] !== revised.artifacts[0] &&
      pie.equals(await read(revised.artifacts[0])) &&
      (await sameOutsideNotes(pie, edited)) &&
      scripts.length === 4 &&
      scripts.every((line) => line.length >= 28) &&
      /35万元/u.test(scripts[0]) &&
      /合计 300万元.*40%/u.test(scripts[1]) &&
      /华东为 120万元.*华南为 85万元.*华北为 95万元/u.test(scripts[2]),
    inlineFigureRevision:
      initial.artifacts[0] !== revised.artifacts[0] && original.equals(await read(initial.artifacts[0]))
  };
}

async function verifyVendorCharts(workbench, read, timeoutMs) {
  const { vendorDeck } = require('./vendor-charts.cjs');
  const file = path.join(workbench.workspace, '外部交付核对.pptx');
  const original = await vendorDeck();
  await writeFile(file, original, { flag: 'wx' });
  const reply = await workbench.send('这份 PPT 里，华东的实际交付量是多少？', 'auto', timeoutMs, [file]);
  const local = (turn) =>
    turn.status === 'answered' &&
    !turn.bundled &&
    !turn.artifacts.length &&
    !turn.calls.length &&
    !turn.checkpoint;
  if (!local(reply) || !reply.content.includes('117台') || reply.content.includes('125台'))
    throw Error('attached_chart_wrong_value');
  const root =
    'document.querySelector(' +
    JSON.stringify('[data-message-id="' + reply.replyId + '"] .slide-evidence') +
    ')';
  const button = root + ".querySelector('button')";
  const wait = (script, reason) => poll(() => workbench.evaluate(script), 15000, reason);
  const thread =
    'document.querySelector(' +
    JSON.stringify('.thread-item[data-session-id="' + reply.sessionId + '"] .thread-title') +
    ')';
  await wait('!!' + thread, 'attached_chart_session_missing');
  await workbench.evaluate(thread + '.click()');
  await wait(
    root + "?.querySelector('button')?.textContent.includes('2')",
    'attached_chart_reference_missing'
  );
  await workbench.evaluate(button + '.click()');
  const table = root + ".querySelector('.verified-chart')";
  await wait(
    table + "?.querySelector('[data-matched]')?.textContent.includes('117')",
    'attached_chart_cell_missing'
  );
  const verified = await workbench.evaluate(
    '(()=>{const t=' +
      table +
      ';const cell=t.querySelector("[data-matched]");return ' +
      'cell.parentElement.querySelector("th").textContent==="华东" && t.tHead.rows[0].cells[cell.cellIndex].textContent==="实际交付量（台）" && t.tBodies[0].rows.length===3;})()'
  );
  const request = await workbench.call('sendAgentPrompt', {
    sessionId: reply.sessionId,
    mode: 'chat',
    prompt: '那华北呢？'
  });
  if (!request.ok || request.sessionId !== reply.sessionId) throw Error('attached_chart_wrong_session');
  const next = await workbench.awaitTurn(reply.sessionId, {
    after: reply.replyId,
    executionId: request.executionId,
    timeoutMs
  });
  return {
    attachedChartVerified:
      verified && local(next) && next.content.includes('112台') && original.equals(await read(file))
  };
}

async function verifyMetricReview(workbench, read, timeoutMs) {
  const initial = await sendFromComposer(
    workbench,
    '根据下表做一份 7 页的经营复盘 PPT，标题为「经营复盘」，用可编辑柱状图分别展示各项指标，汇总销售额、成本和利润，列出整体利润率，给出行动建议。利润=销售额-成本，利润率=利润÷销售额。\n| 月份 | 销售额（万元） | 成本（万元） |\n| --- | --- | --- |\n| 1月 | 120 | 60 |\n| 2月 | 80 | 88 |\n| 3月 | 200 | 140 |',
    'auto'
  );
  const readOne = async (reply) => {
    if (
      reply.status !== 'completed' ||
      reply.bundled ||
      reply.calls.length !== 1 ||
      reply.calls[0].name !== 'export_office_document' ||
      reply.calls[0].status !== 'done' ||
      reply.artifacts.length !== 1
    )
      throw Error('metric_review_not_delivered');
    return read(reply.artifacts[0]);
  };
  const original = await readOne(initial);
  const edit = async (previous, prompt) => {
    const request = await workbench.call('sendAgentPrompt', {
      sessionId: initial.sessionId,
      prompt,
      mode: 'auto'
    });
    if (!request.ok || request.sessionId !== initial.sessionId) throw Error('metric_review_wrong_chat');
    return workbench.awaitTurn(initial.sessionId, {
      after: previous.replyId,
      executionId: request.executionId,
      timeoutMs
    });
  };
  const revised = await edit(initial, '只看最后两个月，改成折线图。');
  const updated = await readOne(revised);
  const full = await edit(revised, '恢复全部月份，改成柱状图。');
  const before = await readOne(full);
  const renamed = await edit(
    full,
    '把第1页的标题改为「季度经营会」，第4页的标题改为「各月直接成本」，第7页的标题改为「下周跟进事项」。'
  );
  if (
    renamed.status !== 'completed' ||
    renamed.bundled ||
    renamed.artifacts.length !== 1 ||
    renamed.calls.length !== 4 ||
    !renamed.calls.every(
      (call, i) =>
        call.name === 'office_file' &&
        call.status === 'done' &&
        call.action === (i === 3 ? 'patch' : 'inspect')
    )
  )
    throw Error('metric_title_revision');
  const titled = await read(renamed.artifacts[0]);
  const confirmAnswer = async (previous, prompt, ...patterns) => {
    const answer = await edit(previous, prompt);
    if (
      answer.status !== 'answered' ||
      answer.bundled ||
      answer.artifacts.length ||
      answer.calls.length ||
      !patterns.every((p) => p.test(answer.content))
    )
      throw Error('metric_question_not_grounded');
    return answer;
  };
  const answer = await confirmAnswer(
    renamed,
    '这份 PPT 里，2 月的利润率是多少？是怎么算的？',
    /2月的利润率.*-10\.00%/u,
    /80万元.*88万元.*-8万元/u,
    /第 6/u
  );
  const root =
    'document.querySelector(' +
    JSON.stringify('[data-message-id="' + answer.replyId + '"] .slide-evidence') +
    ')';
  const button = root + ".querySelector('button')";
  const wait = (script, reason) => poll(() => workbench.evaluate(script), 15000, reason);
  await wait(root + "?.querySelector('button')?.textContent.includes('6')", 'metric_reference_missing');
  await workbench.evaluate(button + '.focus()');
  await wait('document.activeElement === ' + button, 'metric_reference_focus');
  for (const type of ['keyDown', 'keyUp'])
    await workbench.input('dispatchKeyEvent', {
      type,
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      text: type === 'keyDown' ? '\r' : ''
    });
  await wait(button + ".getAttribute('aria-expanded') === 'true'", 'metric_reference_closed');
  await wait(
    root +
      "?.querySelector('.slide-pages select')?.value==='5' && " +
      root +
      "?.querySelector('.slide-chart')?.getAttribute('aria-label').includes('2月 -10.00%')",
    'metric_reference_wrong_chart'
  );
  await workbench.evaluate(button + '.click()');
  await wait('!' + root + "?.querySelector('.slide-preview')", 'metric_reference_still_open');
  const march = await confirmAnswer(answer, '那3月呢？', /3月的利润率.*30\.00%/u);
  const conflict = await edit(march, '把2月的成本从90万元改为68万元。');
  if (
    conflict.status !== 'answered' ||
    conflict.bundled ||
    conflict.artifacts.length ||
    conflict.calls.length ||
    !conflict.content.includes('不符')
  )
    throw Error('metric_correction_conflict');
  const correction = await edit(conflict, '把2月的成本从88万元改为68万元，重新计算利润和利润率。');
  const corrected = await readOne(correction);
  const afterAnswer = await confirmAnswer(
    correction,
    '2月的利润率是多少？',
    /2月的利润率.*15\.00%/u,
    /12万元.*80万元/
  );
  const narrowed = await edit(afterAnswer, '只看最后两个月，改成折线图。');
  const latest = await readOne(narrowed);
  const weighted = await confirmAnswer(
    narrowed,
    '这份 PPT 的整体利润率是多少？',
    /25\.71%/u,
    /72万元.*280万元/u
  );

  const moved = await edit(weighted, '把封面移到最后一页。');
  if (
    moved.status !== 'completed' ||
    moved.bundled ||
    moved.artifacts.length !== 1 ||
    moved.calls.length !== 2 ||
    !moved.calls.every(
      (c, i) => c.name === 'office_file' && c.status === 'done' && c.action === (i ? 'patch' : 'inspect')
    )
  )
    throw Error('metric_cover_move');
  const rearranged = await read(moved.artifacts[0]);
  const restored = await edit(moved, '恢复全部月份，改成柱状图。');
  const recalculated = await readOne(restored);
  const matchesOrder = async (source, copy) => {
    const before = await contents(source);
    const after = await contents(copy);
    return (
      before.length === 7 &&
      after.length === 7 &&
      after.every((page, i) => {
        const expected = [...before[(i + 1) % 7].paragraphs];
        if (i !== 6) expected[expected.length - 1] = String(i + 1).padStart(2, '0');
        return JSON.stringify(page.paragraphs) === JSON.stringify(expected);
      })
    );
  };

  // Follow actual slide -> chart -> workbook relationships. The writer may reuse different numeric IDs.
  const inspect = async (bytes, shortened, edited = false, coverLast = false) => {
    const pages = await contents(bytes);
    if (coverLast) pages.unshift(pages.pop());
    const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
    if (
      pages.length !== 7 ||
      zip.file(/^ppt\/charts\/chart\d+\.xml$/u).length !== 4 ||
      zip.file(/^ppt\/embeddings\/.+\.xlsx$/u).length !== 4
    )
      throw Error('metric_review_wrong_members');
    const parse = async (pkg, name) =>
      new DOMParser().parseFromString(await pkg.file(name).async('string'), 'application/xml');
    const nodes = (doc, tag) => Array.from(doc.getElementsByTagNameNS('*', tag));
    const related = async (part, tag, type) => {
      const refs = nodes(await parse(zip, part), tag);
      const dir = path.posix.dirname(part);
      const rel = await parse(zip, dir + '/_rels/' + path.posix.basename(part) + '.rels');
      const target = nodes(rel, 'Relationship').find(
        (r) =>
          r.getAttribute('Id') === refs[0]?.getAttribute('r:id') &&
          r.getAttribute('Type').endsWith('/' + type) &&
          !r.getAttribute('TargetMode')
      );
      if (refs.length !== 1 || !target) throw Error('metric_review_broken_binding');
      return path.posix.resolve('/', dir, target.getAttribute('Target')).slice(1);
    };
    const start = shortened ? 1 : 0;
    const labels = ['1月', '2月', '3月'].slice(start);
    const summary = pages[1].paragraphs.join(' ').replace(/\s/gu, '');
    const expected = edited
      ? shortened
        ? ['销售额合计280万元', '成本合计208万元', '利润合计72万元', '整体利润率25.71%']
        : ['销售额合计400万元', '成本合计268万元', '利润合计132万元', '整体利润率33.00%']
      : shortened
        ? ['销售额合计280万元', '成本合计228万元', '利润合计52万元', '整体利润率18.57%']
        : ['销售额合计400万元', '成本合计288万元', '利润合计112万元', '整体利润率28.00%'];
    const metrics = [
      ['销售额（万元）', [120, 80, 200]],
      ['成本（万元）', [60, edited ? 68 : 88, 140]],
      ['利润（万元）', [60, edited ? 12 : -8, 60]],
      ['利润率', [0.5, edited ? 0.15 : -0.1, 0.3]]
    ];
    for (const [i, [name, all]] of metrics.entries()) {
      const values = all.slice(start);
      const part = await related(pages[2 + i].part, 'chart', 'chart');
      const chart = await parse(zip, part);
      const cache = (tag) => nodes(nodes(chart, tag)[0], 'v').map((v) => v.textContent);
      const data = await related(part, 'externalData', 'package');
      const book = await JSZip.loadAsync(await zip.file(data).async('nodebuffer'), { checkCRC32: true });
      const sheet = await parse(book, 'xl/worksheets/sheet1.xml');
      const cells = nodes(sheet, 'c');
      const cell = (address) => cells.find((c) => c.getAttribute('r') === address);
      const stored = cache('val');
      if (
        nodes(chart, shortened ? 'lineChart' : 'barChart').length !== 1 ||
        stored.length !== values.length ||
        cache('cat').join('|') !== labels.join('|') ||
        cell('B1')?.textContent !== name ||
        nodes(sheet, 'f').length ||
        cells.length !== 2 * (1 + values.length) ||
        !values.every(
          (v, j) =>
            Number(stored[j]) === v &&
            cell('A' + (2 + j))?.textContent === labels[j] &&
            cell('B' + (2 + j))?.getAttribute('t') === 'n' &&
            Number(cell('B' + (2 + j)).textContent) === v
        )
      )
        throw Error('metric_review_wrong_values');
    }
    return (
      expected.every((item) => summary.includes(item)) &&
      (edited ? /2月.*12\s*万元/u : /2月.*-8\s*万元/u).test(pages[6].paragraphs.join(' ')) &&
      (!edited || (/C3.*68.*更正/u.test(pages[3].notes) && !JSON.stringify(pages).includes('88万元'))) &&
      /利润\s*=\s*销售额\s*-\s*成本/u.test(pages[4].notes) &&
      /利润率\s*=\s*利润\s*÷\s*销售额/u.test(pages[5].notes) &&
      (!shortened || !JSON.stringify(pages).includes('1月'))
    );
  };
  return {
    slideOrderVerified:
      (await matchesOrder(latest, rearranged)) &&
      (await inspect(rearranged, true, true, true)) &&
      rearranged.equals(await read(moved.artifacts[0])),
    reflowAfterMove:
      (await matchesOrder(corrected, recalculated)) &&
      (await inspect(recalculated, false, true, true)) &&
      new Set([narrowed, moved, restored].map((reply) => reply.artifacts[0])).size === 3,
    groundedQuestionVerified:
      !answer.content.includes('-11%') &&
      weighted.sessionId === initial.sessionId &&
      latest.equals(await read(narrowed.artifacts[0])),
    mixedRevisionVerified:
      (await inspect(titled, false)) &&
      (await Promise.all([titled, corrected, latest].map(contents))).every(
        (pages) =>
          pages[0].paragraphs[0] === '季度经营会' &&
          pages[3].paragraphs[0] === '各月直接成本' &&
          pages[6].paragraphs[0] === '下周跟进事项'
      ) &&
      titled.equals(await read(renamed.artifacts[0])),
    metricReviewVerified: await inspect(original, false),
    correctionConflictVerified:
      (await inspect(before, false)) && before.equals(await read(full.artifacts[0])),
    correctedChartsVerified:
      (await inspect(corrected, false, true)) && /C3.*88.*68/u.test(correction.content),
    correctedWindowVerified:
      (await inspect(latest, true, true)) &&
      corrected.equals(await read(correction.artifacts[0])) &&
      updated.equals(await read(revised.artifacts[0])) &&
      new Set([initial, revised, full, renamed, correction, narrowed].map((r) => r.artifacts[0])).size === 6,
    metricRevisionVerified:
      (await inspect(updated, true)) &&
      initial.artifacts[0] !== revised.artifacts[0] &&
      original.equals(await read(initial.artifacts[0]))
  };
}

async function verifyPresentation({ workbench, fixture, artifact, timeoutMs }) {
  const before = fixture.counts();
  const prompt = '为新员工制作一份 6 页的仓库盘点培训 PPT，说明盘点前准备、异常处理和复核。';
  // Sample the visible chat status while the bundled writer is running. A
  // final file, a main-process event, or the elapsed timer alone is not enough.
  const draftPages = new Set();
  const awaitDraft = async (id, options) => {
    let running = true;
    const receipt = workbench.awaitTurn(id, { ...options, timeoutMs }).finally(() => {
      running = false;
    });
    const observe = async () => {
      while (running && draftPages.size < 2) {
        const page = await workbench.evaluate(`(() => {
          const el = document.querySelector('.turn-progress .response-status[role="status"]');
          if (!el?.getClientRects().length || !el.checkVisibility({opacityProperty:true,visibilityProperty:true})) return 0;
          return Number(/正在撰写第 ([2-6])[/]6 页/.exec(el.textContent)?.[1] || 0);
        })()`);
        if (page && running) draftPages.add(page);
        if (running) await new Promise((resolve) => setTimeout(resolve, 160));
      }
    };
    const [reply] = await Promise.all([receipt, observe()]);
    return reply;
  };
  const initial = await sendFromComposer({ ...workbench, awaitTurn: awaitDraft }, prompt, 'auto');
  const read = (file) => artifact(workbench.workspace, file, 12 * 1024 * 1024);
  const original = initial.artifacts[0];
  const bytes = await read(original);
  const expected = await contents(bytes);
  if (expected.length !== 6 || !expected[1].paragraphs[0]) throw Error('presentation_page_count');
  const reader = (reply) =>
    'document.querySelector(' +
    JSON.stringify('[data-message-id="' + reply.replyId + '"] .slide-reader') +
    ')';
  const wait = (condition, reason) => poll(() => workbench.evaluate(condition), 15000, reason);
  const view = reader(initial);
  await wait(view + "?.querySelector('.slide-pages select')?.value==='0'", 'presentation_preview_missing');
  const coverArt = await workbench.evaluate(
    'Array.from(' +
      view +
      '.querySelectorAll(".slide-canvas span[aria-hidden=true]")).filter(node=>node.style.borderRadius==="50%"&&node.style.backgroundColor).length'
  );
  await workbench.evaluate(view + ".querySelector('[aria-label=下一页]').click()");
  await wait(
    view +
      ".querySelector('.slide-canvas')?.innerText.includes(" +
      JSON.stringify(expected[1].paragraphs[0]) +
      ') && ' +
      view +
      ".querySelector('.slide-pages select').value==='1'",
    'presentation_navigation'
  );
  await workbench.evaluate(view + ".querySelector('.slide-actions button:last-child').click()");
  const prefix = '修改《' + path.basename(original) + '》第 2 页，';
  const input =
    "document.activeElement===document.querySelector('.composer-textarea') && document.activeElement.value===";
  await wait(input + JSON.stringify(prefix), 'presentation_wrong_page');
  const title = '仓库盘点准备复核要点（修订）';
  const suffix = '标题改成「' + title + '」';
  await workbench.input('insertText', { text: suffix });
  await wait(input + JSON.stringify(prefix + suffix), 'presentation_prompt_input');
  const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 0 };
  for (const type of ['rawKeyDown', 'keyUp']) await workbench.input('dispatchKeyEvent', { ...enter, type });
  const reply = await workbench.awaitTurn(initial.sessionId, { after: initial.replyId, timeoutMs });
  const copy = reply.artifacts[0];
  const actual = await contents(await read(copy));
  const updated = reader(reply);
  const preview = await wait(
    updated +
      "?.querySelector('.slide-pages select')?.value==='1' && " +
      updated +
      ".querySelector('.slide-canvas')?.innerText.includes(" +
      JSON.stringify(title) +
      ') && ((slide) => { const frame = slide.closest(".chat-scroll").getBoundingClientRect(); ' +
      'const rect = slide.getBoundingClientRect(); return rect.top >= frame.top && rect.bottom <= frame.bottom && rect.width > 0; })(' +
      updated +
      '.querySelector(".slide-canvas"))',
    'presentation_revision_preview'
  );
  const compare = updated + ".closest('.slide-preview').querySelector('.slide-compare')";
  await wait('!!' + compare, 'presentation_source_link');
  await workbench.evaluate(compare + ".querySelector('summary').click()");
  const compared = await wait(
    compare +
      ".querySelector('del')?.innerText===" +
      JSON.stringify(expected[1].paragraphs[0]) +
      ' && ' +
      compare +
      ".querySelector('ins')?.innerText===" +
      JSON.stringify(title) +
      ' && ' +
      compare +
      ".querySelectorAll('li').length===1",
    'presentation_wrong_comparison'
  );
  const receipt = await workbench.evaluate(
    'window.pilotAPI.getInitState().then(({sessions})=>{const messages=sessions.find(s=>s.id===' +
      JSON.stringify(initial.sessionId) +
      ').messages;return messages.length===4 && messages[2].content===' +
      JSON.stringify(prefix + suffix) +
      ' && messages[3].id===' +
      JSON.stringify(reply.replyId) +
      ' && !(messages[3].usage?.totalTokens)})'
  );
  const attachment = await verifyAttachment(workbench, read, timeoutMs);
  const coverage = await verifyCoverage(workbench, read, timeoutMs);
  const pastedNotes = await verifyPastedNotes(workbench, read, timeoutMs);
  const data = await verifyDataSlide(workbench, read, timeoutMs);
  const formula = await verifyFormulaSlide(workbench, read, timeoutMs);
  const repeat = await verifyFormulaSlide(workbench, read, timeoutMs, true);
  const selected = await verifySelectedMetric(workbench, read, timeoutMs);
  const imported = await verifyImportedSlides(workbench, read, timeoutMs);
  const structures = await verifySlideCells(workbench, read, timeoutMs);
  const merged = await verifyMergedTable(workbench, read, timeoutMs);
  const natural = await verifyNaturalEdit(workbench, read, timeoutMs);
  const topicReply = await verifyTopicReply(workbench, read, timeoutMs);
  const previousAnswer = await verifyPreviousAnswer(workbench, read, timeoutMs);
  const figures = await verifyInlineFigures(workbench, read, timeoutMs);
  const review = await verifyMetricReview(workbench, read, timeoutMs);
  const vendor = await verifyVendorCharts(workbench, read, timeoutMs);
  const after = fixture.counts();
  const titleChanged = expected[1].paragraphs[0] !== title;
  expected[1].paragraphs[0] = title;
  return {
    reply,
    evidence: {
      ...attachment,
      ...coverage,
      ...pastedNotes,
      ...data,
      ...selected,
      ...imported,
      ...structures,
      ...merged,
      ...natural,
      ...topicReply,
      ...previousAnswer,
      ...figures,
      ...review,
      ...vendor,
      formulaChartVerified: formula.verified,
      repeatedDeckPreserved:
        repeat.verified && formula.file !== repeat.file && formula.bytes.equals(await read(formula.file)),
      selectedBundled: initial.bundled && initial.status === 'completed',
      visibleDraftProgress: draftPages.size >= 2,
      singleExport:
        initial.artifacts.length === 1 &&
        initial.calls.length === 1 &&
        initial.calls[0].name === 'export_office_document' &&
        initial.calls[0].status === 'done',
      editablePages:
        actual.length === 6 &&
        actual.every(
          ({ paragraphs }, i) => paragraphs.filter((p) => /\p{L}/u.test(p)).length >= (i ? 3 : 1)
        ) &&
        /盘点/.test(actual.flatMap((page) => page.paragraphs).join('')),
      editableComposition:
        coverArt >= 2 &&
        expected[0].shapes.filter((s) => s.geometry === 'ellipse' && !s.text).length === coverArt &&
        expected.slice(1).every((p) => p.shapes.some((s) => !s.text)) &&
        expected.every((p) => p.shapes.every((s) => s.w > 0 && s.h > 0)) &&
        actual.every((p, i) => JSON.stringify(p.shapes) === JSON.stringify(expected[i].shapes)),
      previewOnRevisedPage: preview === true,
      comparedWithOriginal: compared === true,
      originalPreserved:
        original !== copy && reply.artifacts.length === 1 && bytes.equals(await read(original)),
      onlyTitleChanged: titleChanged && JSON.stringify(actual) === JSON.stringify(expected),
      singleRevision:
        reply.calls.length === 2 &&
        reply.calls.every(
          (c, i) => c.name === 'office_file' && c.status === 'done' && c.action === ['inspect', 'patch'][i]
        ),
      sameChatWithoutInference: receipt === true && !reply.bundled,
      noProviderRequest:
        after.apiRequests === before.apiRequests && after.liveRequests === before.liveRequests
    }
  };
}
module.exports = { verifyPresentation };
