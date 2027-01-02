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
  selectedCircle,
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
  const target = (drawing, prompt) => selectedCircle(drawing, cadRequest(prompt, ['test.dwg']));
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
  const available = ['dwgread', 'dwgadd', 'dwgwrite'].every(
    (bin) => !spawnSync(bin, ['--version'], { windowsHide: true }).error
  );
  if (!available && !process.env.INTOVO_REQUIRE_DWG) return;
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
};
