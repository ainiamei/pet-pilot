const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const plate = '帮我画一块 120×80mm 的安装板，四角圆角 R5，四个安装孔直径 8mm，孔中心距离边缘 15mm。';
const flange = '绘制外径 160mm、中心孔 65mm、分度圆直径 125mm、均布六个直径 12mm 螺栓孔的法兰。';
const enlarge = '把刚才安装板左下角的孔径从 8mm 改为 10mm';
const circles = (drawing) => drawing.entities.filter((e) => e.kind === 'circle');
module.exports = ({
  test,
  scratch,
  orchestrate,
  cadRequest,
  planCircleChanges,
  partGeometry,
  editModel,
  cadDrawing,
  chatMode,
  executeBuiltinTool,
  verifyTaskChecks,
  getSharedUndoLedger
}) => {
  const workspaceFor = () => fs.realpathSync(fs.mkdtempSync(path.join(scratch, 'cad-')));
  const model = (prompt) => {
    const plan = cadRequest(prompt);
    assert.equal(plan?.action, 'create', JSON.stringify(plan));
    return {
      entities: partGeometry(plan.part).map((e, i) => ({
        ...e,
        id: (44 + i).toString(16).toUpperCase(),
        layer: '0'
      }))
    };
  };
  const plan = (drawing, prompt) => {
    const request = cadRequest(prompt, ['test.dwg']);
    assert.equal(request?.action, 'patch', prompt + ' ' + request?.clarify);
    return planCircleChanges(drawing, request.changes);
  };
  const target = (drawing, prompt) => {
    const { edits } = plan(drawing, prompt);
    assert.equal(edits.length, 1);
    return circles(drawing).find((c) => c.id === edits[0].id);
  };
  test('6. CAD reserves dimensioned drawings without hijacking art, tutorials or approval-free chat', async () => {
    assert.equal(chatMode({ source: 'chat', mode: 'auto', prompt: plate }), 'auto');
    assert.equal(circles(model(plate)).length, 4);
    assert.equal(circles(model(flange)).length, 8);
    const center = model('画一块100×60 mm的矩形板，中间打一个直径20的孔');
    assert.deepEqual(target(center, '把中心孔改为 22mm').center, [50, 30]);
    assert.throws(() => target(center, '把中心孔缩小到 22mm'), /方向/u);
    assert.equal(cadRequest('画100x60安装板，命名为「新图 A.dwg」').filename, '新图 A.dwg');
    assert.equal(cadRequest('画一张法兰克福的风景画'), undefined);
    assert.equal(circles(model('画一块长120宽80的安装板，四角各一个Φ8孔，孔心距边15')).length, 4);
    assert.equal(model('画一个 50×30 mm 的矩形').entities.length, 6);
    assert.deepEqual(circles(model('画一个圆心在(-10,5)，半径 6 mm的圆'))[0].center, [-10, 5]);
    assert.equal(model('画一条 CAD 线段，从 (0,0) 到 (50,20)').entities[0].kind, 'line');
    for (const prompt of [
      '画一只在窗边睡觉的猫',
      '如何画一张法兰图？',
      '可以帮我修改 CAD 图吗？',
      '请不要画安装板',
      '画一张日落壁纸'
    ])
      assert.equal(cadRequest(prompt), undefined, prompt);
    for (const prompt of [
      '画安装板',
      '画 120×80 安装板，四孔孔径 8',
      '画 120×80 cm 安装板',
      '画 120×80 安装板，带两个槽',
      '画一块120×80的安装板，四个孔直径20，边距8',
      '画 120×80 安装板，保存为 ../外部.dwg',
      '画 120×80 安装板，然后发送给客户',
      '画一张三维法兰图',
      '画120×80安装板，四角孔直径0，边距20',
      '画一块120×80安装板，宽100'
    ])
      assert.ok(cadRequest(prompt)?.clarify, prompt);
    assert.ok(cadRequest(enlarge, ['a.dwg', 'b.dwg']).clarify);
    assert.ok(
      cadRequest(enlarge, [], {
        role: 'assistant',
        inherited: true,
        runStatus: 'completed',
        cadSnapshot: { path: 'a.dwg' }
      }).clarify
    );
  });
  test('6. CAD binds exact coordinates, hex handles and unique directions and rejects contradictory changes', async () => {
    const a = model(plate),
      b = model(flange);
    assert.deepEqual(target(a, enlarge).center, [15, 15]);
    assert.deepEqual(target(a, '把图元 #34 的直径改为10').center, [15, 15]);
    assert.deepEqual(target(a, '把孔心在 (105,65) 的孔径改为10').center, [105, 65]);
    assert.deepEqual(target(b, '把右侧指定螺栓孔扩大至14mm').center, [62.5, 0]);
    assert.equal(target(b, '把中心孔改为 68 mm').diameter, 65);
    assert.throws(() => target(a, '把右侧孔改为10'), /唯一/u);
    assert.throws(() => target(a, '把左下孔从7改为10'), /原始/u);
    assert.throws(() => target(a, '把左下孔改为8'), /重复/u);
    for (const [drawing, prompt, diameter] of [
      [a, enlarge, 30],
      [b, '把中心孔改为130', 130],
      [b, '把最右孔改为38', 38]
    ]) {
      assert.throws(
        () => editModel({ HEADER: {}, OBJECTS: [] }, drawing, [{ id: target(drawing, prompt).id, diameter }]),
        /轮廓/u
      );
    }
  });
  test('6. CAD rejects fake files and blocks plain text writes and read-only creation', async ({
    browser
  }) => {
    const workspace = workspaceFor();
    const trial = orchestrate(browser, [], {
      workspace,
      ai: { sandboxMode: 'read-only', approvalPolicy: 'never' }
    });
    const result = (await trial.run('auto', plate)).messages.at(-1);
    assert.equal(result.runStatus, 'needs_verification', result.content);
    assert.match(result.content, /只读/u);
    assert.deepEqual(fs.readdirSync(workspace), []);
    const file = path.join(workspace, 'fake.DWG');
    for (const tool of ['write_file', 'edit_file']) {
      assert.equal(
        (await executeBuiltinTool(tool, { path: file, content: 'text' }, { currentCwd: workspace })).outcome,
        'blocked'
      );
    }
    fs.writeFileSync(file, 'not a drawing');
    assert.deepEqual(await verifyTaskChecks([{ type: 'file_output', path: file }], browser), [false]);
  });

  test('6. CAD resolves both pitches, hole counts and diameters on the original rectangular pattern', async () => {
    const drawing = model(plate);
    const { edits, summaries } = plan(drawing, '把横向孔距改为100、纵向孔距改为60，四个安装孔的孔径都改为10');
    assert.deepEqual(
      edits.map((e) => [e.center, e.diameter]),
      [
        [[10, 10], 10],
        [[10, 70], 10],
        [[110, 10], 10],
        [[110, 70], 10]
      ]
    );
    assert.equal(summaries.length, 3);
    assert.deepEqual(
      plan(drawing, '把水平孔距从90改为100毫米，保持中心不变').edits.map((e) => e.center),
      [
        [10, 15],
        [10, 65],
        [110, 15],
        [110, 65]
      ]
    );
    assert.deepEqual(
      plan(drawing, '将孔距从90×50调整为100×60，孔径不变').edits.map((e) => e.center),
      edits.map((e) => e.center)
    );
    assert.deepEqual(plan(drawing, '把左下角的孔向右移动5毫米').edits, [{ id: '34', center: [20, 15] }]);
    assert.deepEqual(plan(drawing, '将图元 #34 的圆心移到 (23, 20)，左下孔直径改为 10').edits, [
      { id: '34', center: [23, 20], diameter: 10 }
    ]);
    assert.deepEqual(
      plan(drawing, '将右侧两个孔往左平移 5 mm').edits.map((e) => e.center),
      [
        [100, 15],
        [100, 65]
      ]
    );
    assert.deepEqual(plan(drawing, '把孔心在 (15,15) 的孔向下移2毫米').edits, [
      { id: '34', center: [15, 13] }
    ]);
    assert.deepEqual(
      circles(drawing).map((e) => e.center),
      [
        [15, 15],
        [15, 65],
        [105, 15],
        [105, 65]
      ]
    );
  });
  test('6. CAD pattern operations exclude bores and preserve rotated bolt angles and the centre', async () => {
    const drawing = model(flange + ' 起始角30°');
    const { edits } = plan(drawing, '把分度圆直径从125改到130，六个螺栓孔的孔径从12改到14');
    const original = circles(drawing);
    assert.equal(edits.length, 6);
    for (const [i, e] of edits.entries()) {
      assert.equal(e.id, original[i + 2].id);
      assert.equal(e.diameter, 14);
      assert.ok(Math.abs(Math.hypot(...e.center) - 65) < 1e-6);
      assert.ok(
        Math.abs(
          Math.atan2(e.center[1], e.center[0]) -
            Math.atan2(original[i + 2].center[1], original[i + 2].center[0])
        ) < 1e-6
      );
    }
    assert.throws(() => plan(drawing, '把所有孔径改为14'), /中心圆/u);
    original.at(-1).center[0] += 0.1;
    assert.throws(() => plan(drawing, '将PCD改为130'), /均布/u);
    const withBore = model('画120×80安装板，四角各一个直径8孔，孔心距边15，中心孔直径20');
    assert.equal(plan(withBore, '把所有安装孔直径改为10').edits.length, 4);
    assert.equal(plan(withBore, '把四个安装孔的直径从8改为10毫米').edits.length, 4);
    assert.deepEqual(circles(withBore).at(-1).center, [60, 40]);
  });
  test('6. CAD applies no subset for ambiguous, contradictory, repeated or unsupported edits', async () => {
    for (const text of [
      '把孔距改为42',
      '把横向孔距改为100，再加一个孔',
      '把右侧孔移到 (80,40)',
      '把三个安装孔改为10',
      '将左下孔向右移动5，保持中心不变',
      '把四个安装孔直径改为10，孔径不变',
      '把水平孔距从80调整为100',
      '把横向孔距改为100，左下角孔右移5',
      '把四角孔直径改为10，右上孔改为12',
      '把右侧两个孔移到(12,13)',
      '把左下孔向左移3cm',
      '先不要移动左下孔',
      '把左下孔右移5然后发送给同事',
      '把横向孔距改为直径100'
    ]) {
      const request = cadRequest(text, ['p.dwg']);
      if (request?.clarify) continue;
      assert.equal(request?.action, 'patch', text);
      assert.throws(() => planCircleChanges(model(plate), request.changes), Error, text);
    }
    const mixed = model(plate);
    assert.throws(() => plan(mixed, '横向孔距改为100，左下孔上移2'), /四角/u);
    const pitch = plan(mixed, '横向孔距改为100');
    assert.throws(() => pitch.verify(mixed), /实际孔距/u);
    circles(mixed)[1].layer = '1';
    assert.throws(() => plan(mixed, '把水平孔距改为100'), /图层/u);
    circles(mixed)[1].center[0] += 1;
    assert.throws(() => plan(mixed, '把纵向孔距改为60'), /四角/u);
  });
  test('6. CAD checks continuous clearance against moving holes, short edges, arcs and closed paths', async () => {
    const move = (obstacle, edits = [{ id: 'a', center: [30, 0] }]) =>
      editModel(
        { HEADER: {}, OBJECTS: [] },
        {
          entities: [
            { id: 'a', kind: 'circle', center: [0, 0], diameter: 2 },
            { id: 'b', ...obstacle }
          ]
        },
        edits
      );
    const other = { kind: 'circle', center: [10, 0], diameter: 2 };
    for (const obstacle of [
      other,
      { kind: 'line', start: [12, -5], end: [12, 5] },
      { kind: 'line', start: [15, 1], end: [15, 2] },
      {
        kind: 'polyline',
        points: [
          [16, -4],
          [60, -4],
          [60, 4],
          [16, 4]
        ],
        closed: true
      },
      { kind: 'arc', center: [12, 4], radius: 4, startAngle: 240, endAngle: 300 },
      { kind: 'arc', center: [13, 0], radius: 4, startAngle: -30, endAngle: 30 }
    ])
      assert.throws(() => move(obstacle), /轮廓/u);
    assert.throws(
      () =>
        move(other, [
          { id: 'a', center: [10, 0] },
          { id: 'b', center: [0, 0] }
        ]),
      /轮廓/u
    );
    assert.throws(
      () =>
        move(other, [
          { id: 'a', diameter: 12 },
          { id: 'b', diameter: 12 }
        ]),
      /轮廓/u
    );
    assert.doesNotThrow(() =>
      move(other, [
        { id: 'a', center: [30, 0] },
        { id: 'b', center: [40, 0] }
      ])
    );
    assert.doesNotThrow(() =>
      move({ kind: 'arc', center: [12, 4], radius: 4, startAngle: 60, endAngle: 120 })
    );
    assert.doesNotThrow(() => move({ kind: 'line', start: [4, 1.01], end: [28, 1.01] }));
  });

  test('6. CAD explicit hole lists operate independently of rectangular patterns and short follow-up clauses stay scoped', async () => {
    const drawing = model('画一块120×80安装板，四个安装孔直径8，孔距90×50');
    assert.deepEqual(circles(drawing), circles(model('画120×80安装板，四孔直径8，水平孔距90，垂直孔距50')));
    assert.deepEqual(
      circles(drawing).map((e) => e.center),
      [
        [15, 15],
        [15, 65],
        [105, 15],
        [105, 65]
      ]
    );
    circles(drawing)[0].center[0] += 2;
    assert.deepEqual(plan(drawing, '把图元 #30、#33 的直径改为10').edits, [
      { id: '30', diameter: 10 },
      { id: '33', diameter: 10 }
    ]);
    assert.deepEqual(
      plan(drawing, '把左上孔和右下孔向上移1毫米').edits.map((e) => e.center),
      [
        [15, 66],
        [105, 16]
      ]
    );
    assert.deepEqual(plan(drawing, '将右上孔往左移2，再往下移4，孔径改为10').edits, [
      { id: '33', center: [103, 61], diameter: 10 }
    ]);
    assert.throws(() => plan(drawing, '把#30和#30直径改为10'), /重复/u);
    assert.throws(() => plan(drawing, '把#30和#FF直径改为10'), /唯一/u);
    assert.ok(cadRequest('画120×80安装板，四个孔直径8，孔距90×50，边距12').clarify);
  });
  test('6. CAD corner references survive a two-axis move and never guess between two holes on one side', async () => {
    const drawing = model(plate);
    const moved = circles(drawing)[0];
    moved.center = [21, 17];
    assert.equal(target(drawing, '把左下孔直径改为10').id, moved.id);
    assert.deepEqual(plan(drawing, '把左下孔向右移5毫米').edits, [{ id: moved.id, center: [26, 17] }]);
    assert.throws(() => plan(drawing, '把左侧孔向右移5毫米'), /唯一/u);
    assert.deepEqual(target(drawing, '将最左孔改为10').center, [15, 65]);
    drawing.entities.push({ ...moved, id: 'F1', center: [38, 32] });
    assert.throws(() => plan(drawing, '把左下孔向右移5毫米'), /唯一/u);
  });
  const available = ['dwgread', 'dwgadd', 'dwgwrite'].every(
    (bin) => !spawnSync(bin, ['--version'], { windowsHide: true }).error
  );
  if (!available && !process.env.INTOVO_REQUIRE_DWG) return;
  test('6. CAD one ambiguous pitch question pins its source, waits for the axis and retains the requested filename', async ({
    browser
  }) => {
    const workspace = workspaceFor();
    const trial = orchestrate(browser, [], { workspace });
    const run = async (prompt) => (await trial.run('auto', prompt)).messages.at(-1);
    const original = await run(plate);
    const pending = await run('把孔距改为60，另存为新版.dwg');
    assert.equal(pending.runStatus, 'needs_verification', pending.content);
    assert.match(pending.content, /横向.*纵向/u);
    assert.equal(pending.cadSnapshot.revision, original.cadSnapshot.revision);
    assert.equal(pending.artifacts, undefined);
    assert.ok(!fs.existsSync(path.join(workspace, '新版.dwg')));
    const corrected = await run('纵向');
    assert.equal(corrected.runStatus, 'completed', corrected.content);
    assert.equal(path.basename(corrected.artifacts[0]), '新版.dwg');
    assert.deepEqual(
      circles(corrected.cadSnapshot).map((c) => c.center),
      [
        [15, 10],
        [15, 70],
        [105, 10],
        [105, 70]
      ]
    );
    assert.equal(cadRequest('横向', [], corrected), undefined);
    const second = await run('把孔距改为80');
    assert.ok(second.cadSnapshot.pitchPrompt);
    fs.copyFileSync(original.artifacts[0], corrected.artifacts[0]);
    const conflict = await run('横向孔距');
    assert.equal(conflict.runStatus, 'needs_verification');
    assert.equal(conflict.artifacts, undefined);
    assert.match(conflict.content, /已变化/u);
  });
  test('6. CAD real closed outline preserves vertex order and a centered bore keeps its origin', async ({
    browser
  }) => {
    const workspace = workspaceFor();
    const trial = orchestrate(browser, [], { workspace });
    const run = async (prompt) => (await trial.run('auto', prompt)).messages.at(-1);
    const outline = await run(
      '画一个闭合轮廓，顶点依次为 (0,0)、(70,0)、(70,10)、(40,30)、(0,30)、(0,0)，保存为 支架 A.dwg'
    );
    assert.equal(outline.runStatus, 'completed', outline.content);
    assert.equal(path.basename(outline.artifacts[0]), '支架 A.dwg');
    const poly = outline.cadSnapshot.entities[0];
    assert.equal(poly.closed, true);
    assert.deepEqual(poly.points, [
      [0, 0],
      [70, 0],
      [70, 10],
      [40, 30],
      [0, 30]
    ]);
    const original = await run('画一块100×60毫米的矩形板，中间打一个直径20的孔');
    assert.equal(original.runStatus, 'completed', original.content);
    const edit = await run('把中心孔改为 22mm');
    assert.equal(edit.runStatus, 'completed', edit.content);
    assert.deepEqual(circles(edit.cadSnapshot)[0].center, [50, 30]);
    assert.equal(circles(edit.cadSnapshot)[0].diameter, 22);
  });
  test('6. CAD real DWG plate readback edits one hole and diameter, preserves source and supports undo', async ({
    browser
  }) => {
    const workspace = workspaceFor();
    const trial = orchestrate(browser, [], {
      workspace,
      workflowFile: path.join(workspace, 'workflow.json')
    });
    const run = async (prompt) => (await trial.run('auto', prompt)).messages.at(-1);
    const first = await run(plate + ' 保存为 部件.dwg');
    assert.equal(first.runStatus, 'completed', first.content);
    const file = path.join(workspace, '部件.dwg');
    const original = fs.readFileSync(file);
    assert.equal(original.subarray(0, 6).toString(), 'AC1015');
    assert.equal(first.cadSnapshot.entities.length, 17);
    const edit = await run(enlarge);
    assert.equal(edit.runStatus, 'completed', edit.content);
    const saved = edit.artifacts[0];
    const read = await cadDrawing({ action: 'inspect', path: saved }, workspace);
    assert.equal(read.units, 'mm');
    assert.deepEqual(
      circles(read).map((e) => e.diameter),
      [10, 8, 8, 8]
    );
    assert.ok(Math.abs(read.entities.find((e) => e.kind === 'diameter').diameter - 10) < 1e-6);
    for (const e of first.cadSnapshot.entities)
      if (e.kind !== 'diameter' && e.id !== edit.cadSnapshot.changed[0])
        assert.deepEqual(
          read.entities.find((n) => n.id === e.id),
          e
        );
    assert.deepEqual(await verifyTaskChecks([{ type: 'file_output', path: saved }], browser), [true]);
    assert.equal(edit.undoTransactionIds.length, 1);
    getSharedUndoLedger(workspace).rollback(edit.undoTransactionIds[0]);
    assert.ok(!fs.existsSync(saved));
    assert.deepEqual(fs.readFileSync(file), original);
  });
  test('6. CAD real flange attachment, preview and a changed source never overwrite another drawing', async ({
    browser
  }) => {
    const workspace = workspaceFor();
    const trial = orchestrate(browser, [], { workspace });
    const first = (await trial.run('auto', flange)).messages.at(-1);
    assert.equal(first.runStatus, 'completed', first.content);
    const original = first.artifacts[0];
    const attach = async (prompt) =>
      (
        await trial.orchestrator.sendMessage({
          sessionId: trial.session.id,
          prompt,
          mode: 'auto',
          attachments: [original]
        })
      ).messages.at(-1);
    const read = await attach('预览这张 DWG 图纸');
    assert.equal(read.runStatus, 'completed', read.content);
    assert.equal(circles(read.cadSnapshot).length, 8);
    const edit = (await trial.run('auto', '把右侧指定螺栓孔扩大至14mm')).messages.at(-1);
    assert.equal(edit.runStatus, 'completed', edit.content);
    assert.deepEqual(
      circles(edit.cadSnapshot).map((e) => e.diameter),
      [160, 65, 14, 12, 12, 12, 12, 12]
    );
    const duplicate = await attach('把中心孔改为68，另存为法兰.dwg');
    assert.match(duplicate.content, /已存在/u);
    await attach('读取图纸');
    fs.copyFileSync(edit.artifacts[0], original);
    const stale = (await trial.run('auto', '把中心孔改为68')).messages.at(-1);
    assert.match(stale.content, /已变化/u);
    assert.equal(stale.artifacts, undefined);
    const direct = await attach('把中心孔改为68');
    assert.equal(direct.runStatus, 'completed', direct.content);
    assert.equal(circles(direct.cadSnapshot)[1].diameter, 68);
  });

  test('6. CAD real DWG combined pitch and diameter revision rechecks all four holes, annotations and undo', async ({
    browser
  }) => {
    const workspace = workspaceFor();
    const trial = orchestrate(browser, [], {
      workspace,
      workflowFile: path.join(workspace, 'workflow.json')
    });
    const run = async (prompt) => (await trial.run('auto', prompt)).messages.at(-1);
    const original = await run(plate);
    const bytes = fs.readFileSync(original.artifacts[0]);
    const reply = await run('把横向孔距改为100、纵向孔距改为60，四个安装孔的孔径都改为10，另存为 调整后.dwg');
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.equal(reply.requirements.length, 4);
    assert.ok(reply.requirements.every((x) => x.passed));
    assert.deepEqual(
      reply.cadSnapshot.previousCircles.map((e) => e.center),
      [
        [15, 15],
        [15, 65],
        [105, 15],
        [105, 65]
      ]
    );
    assert.deepEqual(
      reply.cadSnapshot.changed,
      circles(original.cadSnapshot).map((e) => e.id)
    );
    const file = reply.artifacts[0];
    assert.equal(path.basename(file), '调整后.dwg');
    const saved = await cadDrawing({ action: 'inspect', path: file }, workspace);
    assert.deepEqual(saved.revision, reply.cadSnapshot.revision);
    assert.deepEqual(
      circles(saved).map((c) => [...c.center, c.diameter]),
      [
        [10, 10, 10],
        [10, 70, 10],
        [110, 10, 10],
        [110, 70, 10]
      ]
    );
    const aligned = saved.entities.filter((e) => e.kind === 'aligned');
    assert.ok(Math.abs(aligned[2].start[1] + aligned[2].offset - 92.6) < 1e-6);
    assert.ok(Math.abs(aligned[3].start[0] - aligned[3].offset - 132.6) < 1e-6);
    assert.deepEqual(
      aligned.map((e) => [e.start, e.end]),
      [
        [
          [0, 0],
          [120, 0]
        ],
        [
          [0, 0],
          [0, 80]
        ],
        [
          [10, 70],
          [110, 70]
        ],
        [
          [110, 10],
          [110, 70]
        ]
      ]
    );
    const label = saved.entities.find((e) => e.kind === 'diameter');
    assert.ok(Math.hypot(label.center[0] - 10, label.center[1] - 10) < 1e-6);
    assert.ok(Math.abs(label.diameter - 10) < 1e-6);
    const changed = await run('将右侧两个孔向左移5毫米');
    assert.equal(changed.runStatus, 'completed', changed.content);
    assert.equal(changed.cadSnapshot.changed.length, 2);
    assert.deepEqual(
      circles(changed.cadSnapshot).map((c) => c.center),
      [
        [10, 10],
        [10, 70],
        [105, 10],
        [105, 70]
      ]
    );
    assert.deepEqual(changed.cadSnapshot.entities.filter((e) => e.kind === 'aligned')[2].end, [105, 70]);
    getSharedUndoLedger(workspace).rollback(changed.undoTransactionIds[0]);
    assert.ok(!fs.existsSync(changed.artifacts[0]));
    assert.ok(fs.existsSync(file));
    assert.deepEqual(fs.readFileSync(original.artifacts[0]), bytes);
  });
  test('6. CAD real DWG preserves the source after a collision and pins the retry to the same uploaded drawing', async ({
    browser
  }) => {
    const workspace = workspaceFor();
    const trial = orchestrate(browser, [], { workspace });
    const run = async (prompt) => (await trial.run('auto', prompt)).messages.at(-1);
    const original = await run(plate);
    const file = original.artifacts[0],
      bytes = fs.readFileSync(file);
    const failed = (
      await trial.orchestrator.sendMessage({
        sessionId: trial.session.id,
        mode: 'auto',
        prompt: '把横向孔距改为110，四个安装孔直径改为12',
        attachments: [file]
      })
    ).messages.at(-1);
    assert.equal(failed.runStatus, 'needs_verification', failed.content);
    assert.match(failed.content, /轮廓/u);
    assert.equal(failed.artifacts, undefined);
    assert.equal(failed.undoTransactionIds, undefined);
    assert.equal(fs.readdirSync(workspace).filter((f) => f.endsWith('.dwg')).length, 1);
    const corrected = await run('把左下角的孔向右移动5毫米');
    assert.equal(corrected.runStatus, 'completed', corrected.content);
    assert.deepEqual(
      circles(corrected.cadSnapshot).map((c) => c.center),
      [
        [20, 15],
        [15, 65],
        [105, 15],
        [105, 65]
      ]
    );
    const absolute = await run('把图元 #34 的圆心移到 (20,22)');
    assert.equal(absolute.runStatus, 'completed', absolute.content);
    assert.deepEqual(circles(absolute.cadSnapshot)[0].center, [20, 22]);
    assert.deepEqual(fs.readFileSync(file), bytes);
    const next = absolute.artifacts[0];
    fs.renameSync(next, next + '.old');
    fs.copyFileSync(next + '.old', next);
    const stale = await run('把左下孔右移3毫米');
    assert.equal(stale.runStatus, 'needs_verification');
    assert.match(stale.content, /原图已变化/u);
    assert.equal(stale.artifacts, undefined);
  });
  test('6. CAD real flange pitch revision preserves every angle, linked diameter, bore and outer edge', async ({
    browser
  }) => {
    const workspace = workspaceFor();
    const trial = orchestrate(browser, [], { workspace });
    const run = async (prompt) => (await trial.run('auto', prompt)).messages.at(-1);
    const original = await run(flange + '起始角30°');
    const reply = await run('把分度圆直径改为130，六个螺栓孔直径改为14');
    assert.equal(reply.runStatus, 'completed', reply.content);
    const saved = await cadDrawing({ action: 'inspect', path: reply.artifacts[0] }, workspace);
    const a = circles(original.cadSnapshot),
      b = circles(saved);
    assert.equal(reply.cadSnapshot.changed.length, 6);
    assert.deepEqual(b.slice(0, 2), a.slice(0, 2));
    for (const [i, c] of b.slice(2).entries()) {
      const angle = ((30 + i * 60) * Math.PI) / 180;
      assert.ok(Math.hypot(c.center[0] - 65 * Math.cos(angle), c.center[1] - 65 * Math.sin(angle)) < 1e-6);
      assert.equal(c.diameter, 14);
    }
    const label = saved.entities.filter((e) => e.kind === 'diameter').at(-1);
    assert.ok(Math.abs(label.diameter - 14) < 1e-6 && Math.abs(Math.hypot(...label.center) - 65) < 1e-6);
    const collision = await run('把分度圆直径改为150');
    assert.equal(collision.runStatus, 'needs_verification');
    assert.equal(collision.artifacts, undefined);
  });
  test('6. CAD a replacement with identical bytes during approval invalidates the whole multi-edit', async ({
    browser
  }) => {
    const workspace = workspaceFor();
    const drawing = await cadDrawing(
      { action: 'create', outputPath: 'p.dwg', part: cadRequest(plate).part },
      workspace
    );
    let approvals = 0;
    const trial = orchestrate(browser, [], {
      workspace,
      ai: { sandboxMode: 'read-only', approvalPolicy: 'on-request', requireApprovalForSensitive: true },
      onPresenceChange: ({ pendingApproval }) => {
        if (!pendingApproval) return;
        approvals++;
        fs.renameSync(drawing.path, drawing.path + '.old');
        fs.copyFileSync(drawing.path + '.old', drawing.path);
        trial.orchestrator.resolveApproval(pendingApproval.id, true);
      }
    });
    const result = (
      await trial.orchestrator.sendMessage({
        sessionId: trial.session.id,
        mode: 'auto',
        prompt: '把横向孔距改为100，四角安装孔直径改为10，另存为 output.dwg',
        attachments: [drawing.path]
      })
    ).messages.at(-1);
    assert.equal(approvals, 1, result.content);
    assert.equal(result.runStatus, 'needs_verification');
    assert.match(result.content, /原图已变化/u);
    assert.equal(result.artifacts, undefined);
    assert.equal(result.undoTransactionIds, undefined);
    assert.ok(!fs.existsSync(path.join(workspace, 'output.dwg')));
  });
};
