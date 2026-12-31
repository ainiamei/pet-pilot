const assert = require('node:assert/strict');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');
const { buildSync } = require('esbuild');
const path = require('node:path');

const bundle = buildSync({
  stdin: {
    contents:
      "export * from './src/main/agent/rewriteIntegrity'; export {SelectionCompanionManager} from './src/main/companion/selectionToolbar';",
    resolveDir: path.resolve(__dirname, '..')
  },
  bundle: true,
  platform: 'node',
  external: ['electron'],
  write: false
});
const moduleUnderTest = {};
compileFunction(bundle.outputFiles[0].text, ['module', 'require', '__dirname'])(
  moduleUnderTest,
  (id) =>
    id === 'electron'
      ? { screen: { getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1000, height: 800 } }) } }
      : require(id),
  __dirname
);
const { rewriteIssue, quantitativeClaims, SelectionCompanionManager } = moduleUnderTest.exports;

test('preserve parties, recipients, currency, units and negative or conditional instructions in order', () => {
  for (const [source, changed] of [
    ['发现差异立即记录并上报主管确认原因。', '发现差异立即上报主管确认原因。'],
    ['未完成复核之前，严禁调整原始凭证。', '未复核前严禁调整原始凭证。'],
    ['发现差异立即记录并上报主管确认原因。', '发现差异立即记录上报确认原因。'],
    ['发现差异立即上报主管并记录原始凭证。', '发现差异立即上报主管并记录凭证。'],
    ['由赵敏负责审批，陈晨负责复核', '由陈晨负责审批，赵敏负责复核'],
    ['发给林岚确认，抄送财务', '发给罗平确认，抄送财务'],
    ['预算上限 1.5 万元', '预算上限 1.5 万美元'],
    ['不得低于五分之一', '不得低于三分之一'],
    ['发票总金额 12,000.25 元', '发票总金额 12000.25 万元'],
    ['付款在验收后 3 个工作日内完成', '付款在验收前 3 个工作日内完成'],
    ['额度为 30 个工作日', '额度为 30 个自然日'],
    ['不得在签字前放行', '在签字前放行'],
    ['A-102 和 A-103 的报告按顺序合并', 'A-103 和 A-102 的报告按顺序合并'],
    ['Share with Ops by Monday. Do not upload.', 'Share with Ops by Tuesday. Do not upload.'],
    ['Total: 50 USD, 50 USD', 'Total: 50 USD'],
    ['Please do not send until Friday', 'Please send until Friday'],
    ['Only to Janet for review', 'Only to James for review'],
    ['记录编号为 1 2', '记录编号为 12'],
    ['当前温度为 -3 度', '当前温度为 3 度'],
    ['总预算为 3%', '总预算为 3‰'],
    ['合同名为《新产品协议》', '合同名为《产品协议》']
  ])
    assert.ok(rewriteIssue(source, changed), source);
  assert.ok(rewriteIssue('蓝色玻璃容器先贴标签', '玻璃容器先贴标签', ['蓝色玻璃容器']));
  assert.equal(rewriteIssue('发票总金额为 12,000.25 元', '发票总金额 12000.25元'), undefined);
  assert.equal(rewriteIssue('请由王芳负责及时进行复核。', '由王芳负责及时复核。'), undefined);
  assert.equal(
    rewriteIssue('预算上限为 1.5 万元，必须由王芳负责审核。', '预算上限 1.5 万元必须由王芳审核。'),
    undefined
  );
  assert.equal(rewriteIssue('华北区域等待验收', '华北待验收'), undefined);
  assert.equal(rewriteIssue('三项任务已经完成', '三项任务已完成'), undefined);
  assert.deepEqual(quantitativeClaims('融资 １.５ 万美元，占股三分之一，季度利率 3%，预算 $1,500.25。'), [
    '1.5万美元',
    '三分之一',
    '3%',
    '$1500.25'
  ]);
});

function toolbar(response) {
  const frames = [];
  const window = {
    setBounds() {},
    setFocusable() {},
    hide() {},
    showInactive() {},
    isDestroyed: () => false,
    getBounds: () => ({ x: 0, y: 0 }),
    webContents: { send: (_channel, frame) => frames.push(frame) }
  };
  const manager = new SelectionCompanionManager({ modelRouter: { streamChatWithTools: response } });
  manager.win = window;
  manager.showNearCursor('未经确认不得向赵敏付款，金额为 2 万元。', 10, 20);
  return { frames, manager };
}
test('a polish candidate with changed terms is never made copyable or displayed, including during streaming', async () => {
  let calls = 0;
  const safe = '未经确认不得向赵敏付款，金额 2 万元。';
  const { manager, frames } = toolbar(async (_, messages, tools, delta) => {
    calls++;
    assert.deepEqual(tools, []);
    assert.equal(messages[0].role, 'system');
    const content = calls === 1 ? '未经确认允许付款 20 美元。' : safe;
    delta(content);
    return { content, toolCalls: [] };
  });
  await manager.executeAction('polish', {});
  assert.equal(calls, 2);
  assert.equal(frames.at(-1).text, safe);
  assert.deepEqual(
    frames.filter((f) => f.copyable).map((f) => f.text),
    [safe]
  );
  assert(!JSON.stringify(frames).includes('允许付款'));
});
test('two invalid rewrites show a non-copyable failure, with no tool execution', async () => {
  let requests = 0;
  const { manager, frames } = toolbar(async () => {
    requests++;
    return { content: '批准转账', toolCalls: [{ name: 'write_file' }] };
  });
  await manager.executeAction('polish', {});
  assert.equal(requests, 2);
  assert.match(frames.at(-1).text, /未通过/);
  assert(!frames.some((f) => f.copyable));
});
test('replacement selection and closing the toolbar discard late model callbacks', async () => {
  let finish;
  let aborted;
  const { manager, frames } = toolbar(async (_ai, _msgs, _tools, delta, signal) => {
    await new Promise((resolve) => {
      finish = resolve;
    });
    aborted = signal.aborted;
    delta('上一次操作');
    return { content: '上一次操作', toolCalls: [] };
  });
  for (const action of ['polish', 'translate']) {
    const pending = manager.executeAction(action, {});
    if (action === 'polish') manager.showNearCursor('另一份资料', 50, 80);
    else manager.hide();
    const length = frames.length;
    finish();
    await pending;
    assert.equal(aborted, true);
    assert.equal(frames.length, length);
  }
});
