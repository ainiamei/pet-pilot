const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const JSZip = require('jszip');
const { nativeImage } = require('electron');

// Use a predefined CJK CMap without a ToUnicode table, common in exported engineering PDFs.
function chinesePdf(value) {
  const hex = Buffer.from(value, 'utf16le').swap16().toString('hex');
  const stream = 'BT /F1 18 Tf 50 200 Td <' + hex + '> Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [5 0 R] >>',
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 0 >> >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream'
  ];
  let pdf = '%PDF-1.4\n',
    xref = 'xref\n0 7\n0000000000 65535 f \n';
  objects.forEach((data, index) => {
    xref += String(pdf.length).padStart(10, '0') + ' 00000 n \n';
    pdf += index + 1 + ' 0 obj\n' + data + '\nendobj\n';
  });
  return Buffer.from(
    pdf + xref + 'trailer\n<< /Root 1 0 R /Size 7 >>\nstartxref\n' + pdf.length + '\n%%EOF\n'
  );
}

module.exports = ({
  test,
  scratch,
  orchestrate,
  industryRequest,
  readMaterialSheets,
  wordDocument,
  buildWorkbook,
  readOfficeBody,
  chatMode
}) => {
  function setup(browser, ai) {
    const workspace = fs.realpathSync(fs.mkdtempSync(path.join(scratch, 'materials-')));
    const trial = orchestrate(browser, [], {
      workspace,
      workflowFile: path.join(workspace, 'workflow.json'),
      ai
    });
    const add = (name, content) => {
      const file = path.join(workspace, name);
      fs.writeFileSync(file, content);
      return file;
    };
    const send = async (prompt, attachments = [], mode = 'auto') =>
      (
        await trial.orchestrator.sendMessage({ sessionId: trial.session.id, mode, prompt, attachments })
      ).messages.at(-1);
    const output = async (...args) => {
      const reply = await send(...args);
      assert.equal(reply.runStatus, 'completed', reply.content);
      assert.ok(reply.localOnly);
      assert.ok(reply.quickActions.some((a) => a.undoTxId));
      return reply.artifacts[0];
    };
    const sheet = async (...args) => {
      const file = await output(...args);
      const [book] = await readMaterialSheets(fs.readFileSync(file));
      return book.rows.slice(1).map((r) => r.values);
    };
    return { add, send, output, sheet, trial, workspace };
  }

  test('6. Manufacturing estimates a real STEP with shop rates and blocks invented substitutes', async ({
    browser
  }) => {
    const { add, send, output } = setup(browser);
    const part = add(
      'box.step',
      fs.readFileSync(
        path.resolve(__dirname, '../node_modules/occt-import-js/test/testfiles/simple-basic-cube/cube.stp')
      )
    );
    const price = add(
      '费率表.csv',
      '材料,密度(g/cm³),材料单价(元/kg),机时费(元/h),单件工时(分钟),调机时间(分钟),数量,加价率,税率\nA1,1,10,60,30,10,2,10%,13%'
    );
    const file = await output('读取STEP图纸，计算加工报价，每边余量：0mm', [part, price]);
    const [sheet, , shape] = await readMaterialSheets(fs.readFileSync(file));
    assert.deepEqual(
      shape.rows.slice(1).map((r) => r.values[1]),
      ['300', '300', '300']
    );
    assert.deepEqual(
      sheet.rows.slice(1, 9).map((r) => r.values[1]),
      ['2', '27', '540', '70', '610', '335.5', '671', '758.23']
    );
    const missing = await send('根据图纸估算加工报价', [part]);
    assert.equal(missing.runStatus, 'needs_verification', missing.content);
    assert.match(missing.content, /待|缺少/);
    assert.ok(missing.requirements.some((r) => !r.passed));
    const tooSmall = await send('根据图纸估算加工报价，毛坯：10×10×10mm', [part, price]);
    assert.match(tooSmall.content, /小于 STEP/);
    assert.ok(!tooSmall.artifacts);
    const invalid = await send('根据图纸计算机加工报价', [add('broken.step', 'no geometry'), price]);
    assert.equal(invalid.runStatus, 'needs_verification');
    assert.ok(!invalid.artifacts);
  });
  test('6. Manufacturing prices explicit PDF stock with matching material, but never guesses from an overall dimension', async ({
    browser
  }) => {
    const { add, send, sheet } = setup(browser);
    const part = add('零件.pdf', chinesePdf('材料:AL01 毛坯:100x50x20mm'));
    const price = add(
      '费率.csv',
      '材料,密度,材料单价,机时费,单件工时,调机时间,加价率,税率\nX,5,1,1,0,0,0%,0%\nAL01,2.7,20,120,6,15,20%,13%'
    );
    const result = await sheet('按图纸估算机加工报价，数量10件', [part, price]);
    assert.deepEqual(
      result.slice(0, 8).map((r) => r[1]),
      ['10', '0.27', '54', '150', '204', '24.48', '244.8', '276.62']
    );
    const ask = await send('按图纸估算机加工报价，数量10件', [
      add('外形.pdf', chinesePdf('材料:AL01 尺寸:100x50x20mm')),
      price
    ]);
    assert.equal(ask.runStatus, 'needs_verification');
    assert.match(ask.content, /毛坯/);
    const mismatch = await send('根据图纸报价，材料：AC12，数量10件', [part, price]);
    assert.match(mismatch.content, /不一致/);
    assert.ok(!mismatch.artifacts);
  });
  test('6. Manufacturing extracts CJK PDF labels and links changes to the original page', async ({
    browser
  }) => {
    const { add, sheet } = setup(browser);
    const params = await sheet('提取图纸公差', [add('图纸.pdf', chinesePdf('尺寸 30 ±0.05 mm'))]);
    assert.equal(params.filter((r) => r[0] === '尺寸').length, 1);
    assert.ok(params.some((r) => r[0] === '公差' && r[1].includes('±0.05') && r[2].includes('第 1 页')));
    const diff = await sheet('对比技术协议', [
      add('甲.pdf', chinesePdf('质保期:12个月')),
      add('乙.pdf', chinesePdf('质保期:24个月'))
    ]);
    assert.equal(diff[0][0], '有差异');
    assert.match(diff[0][2], /12/);
    assert.match(diff[0][3], /24/);
  });
  test('6. Manufacturing routes direct requests without taking over explanations or CAD', async () => {
    for (const prompt of [
      '对比两份物料清单',
      '提取图纸尺寸公差',
      '计算缺料',
      '生成8D报告',
      '编写 SOP',
      '整理供应商报价'
    ]) {
      assert.ok(industryRequest(prompt), prompt);
      assert.equal(chatMode({ mode: 'auto', source: 'chat', prompt }), 'auto');
    }
    for (const prompt of [
      'BOM 是什么',
      '教我怎么写 SOP',
      '如何生成8D报告',
      '不要生成 FMEA',
      '把这张机械图的孔径改大',
      '写个脚本比对物料编码'
    ])
      assert.equal(industryRequest(prompt), undefined, prompt);
  });
  test('6. Manufacturing combines only compatible rows, retains traceability and flags conflicting placements', async ({
    browser
  }) => {
    const { add, output, trial } = setup(browser);
    const header = '父项,物料编码,名称,版本,规格,单位,用量,位号\n';
    const a = add(
      'A.csv',
      '\ufeff' +
        header +
        'P,0007,"联,轴器",A,S,个,0.1,R1\nP,0007,"联,轴器",A,S,个,0.2,R2\nQ,0007,件,A,S,个,1,R1\nP,88,测试,A,X,箱,4,R3\nP,99,测试,A,X,箱,4,R3\nP,22,线,A,C,m,7,C1'
    );
    const b = add(
      'B.csv',
      header +
        'P,0007,"联,轴器",A,S,个,0.4,R1 R2\nQ,0007,件,A,S,个,1,R1\nP,22,线,A,C,cm,7,C1\nP,=1+2,测试,A,Z,箱,未知,R4'
    );
    const file = await output('对比两份BOM，差异标黄，另存为 核对.xlsx', [a, b]);
    assert.equal(path.basename(file), '核对.xlsx');
    assert.deepEqual(trial.orchestrator.getActiveHistory(trial.session), []);
    const bytes = fs.readFileSync(file);
    const [summary, trace] = await readMaterialSheets(bytes);
    const rows = summary.rows.map((r) => r.values);
    assert.equal(trace.rows.length, 11);
    assert.deepEqual(rows[1].slice(1, 10), ['P', '0007', '联,轴器', 'A', 'S', '个', '0.3', '0.4', '0.1']);
    assert.match(rows[1][11], /R1、R2/);
    assert.match(rows[1][12], /2 行\n.*3 行/);
    assert.equal(rows[2][0], '一致');
    assert.match(rows[3][0], /重复位号.*一物多码/);
    assert.equal(rows.filter((r) => r[2] === '22' && r[9] === undefined && /复核/.test(r[0])).length, 2);
    assert.match(rows.at(-1)[0], /数量缺失/);
    assert.equal(rows.at(-1)[2], '=1+2');
    const zip = await JSZip.loadAsync(bytes);
    const xml = await zip.file('xl/worksheets/sheet1.xml').async('string');
    assert.doesNotMatch(xml, /<f[ >]/);
    assert.match(xml, /r="A2" s="4"/);
    assert.match(xml, /r="A4" s="5"/);
  });
  test('6. Manufacturing recalculates formulas and preserves padded codes in a two-sheet workbook', async ({
    browser
  }) => {
    const { add, sheet } = setup(browser);
    const rows = [
      ['SKU', 'Qty', 'Unit'],
      ['00007', '4', 'PCS']
    ];
    const zip = await JSZip.loadAsync(
      await buildWorkbook([
        { name: '原版', rows },
        { name: '变更版', rows }
      ])
    );
    const part = 'xl/worksheets/sheet1.xml',
      styles = 'xl/styles.xml';
    zip.file(
      styles,
      (await zip.file(styles).async('string')).replace('formatCode="0"', 'formatCode="00000"')
    );
    zip.file(
      part,
      (await zip.file(part).async('string'))
        .replace(/<c r="A2".*?<\/c>/, '<c r="A2" s="6" t="n"><v>7</v></c>')
        .replace(/<c r="B2".*?<\/c>/, '<c r="B2" t="n"><f>2*3</f><v>999</v></c>')
    );
    const result = await sheet('比对 BOM', [
      add('bom.xlsx', await zip.generateAsync({ type: 'nodebuffer' }))
    ]);
    assert.equal(result.length, 1);
    assert.equal(result[0][2], '00007');
    assert.deepEqual(result[0].slice(7, 10), ['6', '4', '-2']);
  });
  test('6. Manufacturing never double spends one stock pool nor invents missing balances', async ({
    browser
  }) => {
    const { add, sheet } = setup(browser);
    const a = add('a.csv', '料号,需求量,父项,单位\n1,3,A,件\n1,4,B,件\n2,9,A,件');
    const b = add('b.csv', '编码,可用库存,单位\n1,5,件');
    const rows = await sheet('计算缺料', [a, b]);
    assert.deepEqual(rows[0].slice(7, 10), ['7', '5', '2']);
    assert.match(rows[1][0], /缺库存记录/);
    assert.equal(rows[1][9], undefined);
  });
  test('6. Manufacturing handles parameters, clause changes and suppliers with source lines', async ({
    browser
  }) => {
    const { add, sheet } = setup(browser);
    const a = add('A.txt', '质保期：12个月\n验收标准：图纸A\n包装：防潮');
    const b = add('B.txt', '质保期：24个月\n验收标准：图纸A');
    const diffs = await sheet('对比两份技术协议', [a, b]);
    assert.deepEqual(
      diffs.map((r) => r[0]),
      ['有差异', '相同', '仅 A 有']
    );
    const params = await sheet('提取图纸尺寸和公差', [
      add('图纸.txt', 'Ø20 ±0.05 mm\nRa 1.6\n材料: 45#\n功率 220 W')
    ]);
    for (const text of ['Ø20', '±0.05', 'Ra 1.6', '45#', '220 W'])
      assert.ok(
        params.some((r) => r[1].includes(text)),
        text
      );
    const offers = await sheet('制作供应商比价表', [
      add('报价.txt', '料号:001 单价:42.50 税率:13% 交期:3天'),
      add('乙.csv', '料号,含税单价,交期\n001,43,七天')
    ]);
    assert.equal(offers[0][0], '001');
    assert.equal(offers[0][8], '13%');
    assert.equal(offers[1][6], '含税单价');
  });
  test('6. Manufacturing 8D, SIP and FMEA retain facts, do not infer approval or root cause', async ({
    browser
  }) => {
    const { output } = setup(browser);
    const doc = await readOfficeBody(
      await output('生成 8D 报告\n问题：轴承异响，批次：ZK017\n围堵：隔离三箱\nWhy1：待拆检'),
      100000
    );
    for (const str of ['D1', 'D8', '5 Why', 'ZK017', '隔离三箱', '待拆检']) assert.ok(doc.includes(str));
    assert.match(doc, /D4 根因与证据\s+待确认/);
    assert.match(
      await readOfficeBody(await output('编写 SIP 检验规范\n检验项目：外观、长度\n量具：卡尺'), 100000),
      /外观[\s\S]*卡尺[\s\S]*长度/
    );
    assert.match(
      await readOfficeBody(await output('编写FMEA\n失效模式：断裂\n原因：待试验'), 100000),
      /断裂[\s\S]*待试验/
    );
  });
  test('6. Manufacturing embeds ordered photos in a Word template without changing the original', async ({
    browser
  }) => {
    const { add, output } = setup(browser);
    const template = await wordDocument('厂内受控模板', [
      { type: 'text', text: '{{正文}}', level: 0, prefix: '' }
    ]);
    const bytes = nativeImage
      .createFromBitmap(Buffer.alloc(16 * 16 * 4, 255), { width: 16, height: 16 })
      .toPNG();
    const file = add('模板.docx', template);
    const result = await output('套用模板编写SOP\n产品：支架\n步骤：检查外观、记录结果', [
      file,
      add('甲.png', bytes),
      add('乙.png', bytes)
    ]);
    assert.ok(fs.readFileSync(file).equals(template));
    const doc = await readOfficeBody(result, 100000);
    assert.match(doc, /厂内受控模板[\s\S]*检查外观[\s\S]*图 1 · 甲.png[\s\S]*记录结果[\s\S]*图 2 · 乙.png/);
    assert.ok(!doc.includes('{{正文}}'));
  });
  test('6. Manufacturing blocks stale approvals, read-only writes, duplicate columns, malformed CSV and mismatched output names', async ({
    browser
  }) => {
    const { add, send, trial } = setup(browser);
    const a = add('a.csv', '料号,用量\n001,4'),
      b = add('b.csv', '料号,用量\n001,5');
    for (const bad of ['物料编码,料号,用量\nX,Y,1', '料号,用量\nX,"4']) {
      const reply = await send('比对BOM', [a, add('bad.csv', bad)]);
      assert.equal(reply.runStatus, 'needs_verification');
      assert.ok(!reply.artifacts?.length);
    }
    assert.equal((await send('比对BOM 保存为 ../outside.xlsx', [a, b])).runStatus, 'needs_verification');
    trial.orchestrator.authorize = async () => {
      fs.appendFileSync(a, '\n002,1');
    };
    const changed = await send('比对BOM', [a, b]);
    assert.match(changed.content, /附件已变化/);
    assert.ok(!changed.artifacts);
    const locked = setup(browser, { sandboxMode: 'read-only', approvalPolicy: 'never' });
    const reply = await locked.send('生成 8D 报告\n问题：毛刺');
    assert.match(reply.content, /只读/);
    assert.ok(!reply.artifacts);
  });
};
