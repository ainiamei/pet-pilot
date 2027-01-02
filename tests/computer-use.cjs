const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createServer } = require('node:http');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { pathToFileURL } = require('node:url');
const { setTimeout: wait } = require('node:timers/promises');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, nativeImage } = require('electron');
const { buildSync } = require('esbuild');
const JSZip = require('jszip');
const { createOfficeFixtures } = require('./office-fixtures.cjs');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-computer-test-'));
const root = path.resolve(__dirname, '..');
const bundle = path.join(scratch, 'app.cjs');
require('./build-stop-worker.cjs')(scratch);
buildSync({entryPoints:[path.join(root,'src/main/manufacturing/stepWorker.ts')],outfile:path.join(scratch,'stepWorker.js'),platform:'node',bundle:true});
fs.mkdirSync(path.join(scratch,'step'));
for(const file of ['occt-import-js.js','occt-import-js.wasm']){
  fs.copyFileSync(path.join(root,'node_modules/occt-import-js/dist',file),path.join(scratch,'step',file));
}
buildSync({
  stdin: {
    contents: "export { outlineDocuments } from './src/main/agent/presentationOutline'; " +
      "export { BUILTIN_TOOL_SPECS } from './src/main/agent/tools/builtinTools'; " +
      "export { namedSources } from './src/main/agent/namedSources'; " +
      "export { Harness2Learning } from './src/main/agent/harness2Learning'; " +
      "export { prepareTrials } from './src/main/agent/harness2Repairs'; " +
      "export { HarnessFeedback } from './src/main/agent/harness2Feedback'; " +
      "export { Harness2Worker } from './src/main/agent/harness2Worker'; " +
      "export { HarnessReplayGate } from './src/main/agent/harnessReplay'; " +
      "export { documentTurn } from './src/main/agent/documentTurn'; " +
      "export { readPdfBody } from './src/main/office/pdfDelivery'; " +
      "export { readOfficeBody } from './src/main/office/officeFile'; " +
      "export { verifyDraft } from './src/main/export/documentBody'; " +
      "export { industryRequest } from './src/main/manufacturing/intent'; " +
      "export { wordDocument } from './src/main/export/documentBody'; " +
      "export { readMaterialSheets } from './src/main/office/officeFile'; " +
      "export { cadRequest } from './src/main/cad/cadIntent'; " +
      "export { planCircleChanges } from './src/main/cad/circlePlan'; " +
      "export { wordRequest } from './src/main/agent/wordRequest'; " +
      "export { cadDrawing } from './src/main/cad/dwg'; " +
      "export { partGeometry } from './src/shared/cad'; " +
      "export { editModel } from './src/main/cad/dwgModel'; " +
      "export { ActionObservations } from './src/main/agent/actionObservations'; " +
      "export { exactPresentationPages, presentationBrief, presentationRequest } from './src/main/agent/presentationTurn'; " +
      "export { chartFollowUp } from './src/main/agent/chartFollowUp'; " +
      "export { practiceReview } from './src/main/agent/presentationGrounding'; " +
      "export { claimReview, checkClaims } from './src/main/agent/presentationClaims'; " +
      "export { requestSteering, readSteeringReceipt } from './src/main/agent/liveSteering'; " +
      "export { dispatchPrompt } from './src/main/agent/promptReceipt'; " +
      "export { resolveMentionInput } from './src/main/agent/contextMentions'; " +
      "export { draftFieldInstruction, handoffFieldInstruction } from './src/main/agent/browserEffects'; " +
      "export { chatTableRequest } from './src/main/agent/chatTableExport'; " +
      "export { chatMode } from './src/main/agent/queuedTurns'; " +
      "export { getSharedUndoLedger } from './src/main/store/undoLedger'; " +
      "export { buildWorkbook } from './src/main/export/spreadsheetWorkbook'; " +
      "export { verifyTableWorkbook, verifyPresentationPages, readPresentation } from './src/main/office/officeFile'; " +
      "export { presentationFollowUp } from './src/main/agent/presentationRevision'; " +
      "export { parseTabLookup } from './src/main/agent/tabPageLookup'; " +
      "export { beginSnapshot, finishSnapshot, reviewSessionChange, restoreReviewFile } from './src/main/store/fileChanges'; " +
      "export { stopOfflineModels, offlineModelStatus } from './src/main/models/offlineModels'; " +
      "export { TerminalDetails } from './src/main/store/terminalDetails'; " +
      "export { checkFollowUp } from './src/shared/checkFollowUp'; " +
      "export { terminalQuoteProof } from './src/shared/terminalQuote'; " +
      "export { sourceQuoteContext } from './src/main/agent/sourceReferences'; " +
      "export { HarnessMemory } from './src/main/agent/harnessMemory'; export { LiveCommands } from './src/main/agent/liveCommands'; export { DurableTasks } from './src/main/agent/durableTasks'; export { AgentOrchestrator } from './src/main/agent/orchestrator'; export { SemanticBrowserEngine } from './src/main/drivers/browserEngine'; export { OSDriver } from './src/main/drivers/osDriver'; export { runVerifiedMessagingSkill } from './src/main/agent/verifiedMessagingSkill'; export { exportMarkdownDocument } from './src/main/export/documentExporter'; export { inspectOfficeFile, patchOfficeFile } from './src/main/office/officeFile'; export { auditOfficeDelivery } from './src/main/office/deliveryAudit'; export { configureTaskChecks, verifyTaskChecks, prepareFileOutput } from './src/main/agent/taskChecks'; export { WorkflowRuntime } from './src/main/agent/workflowRuntime'; export { summarizeExecution } from './src/main/agent/executionQuality'; export { executeBuiltinTool } from './src/main/agent/tools/builtinTools';",
    resolveDir: root, loader: 'ts'
  },
  outfile: bundle, bundle: true, platform: 'node', external: ['electron'], logLevel: 'silent'
});
const { dispatchPrompt, chatMode, TerminalDetails, checkFollowUp, terminalQuoteProof, sourceQuoteContext, resolveMentionInput, AgentOrchestrator, HarnessMemory, LiveCommands, DurableTasks, SemanticBrowserEngine, OSDriver, runVerifiedMessagingSkill, exportMarkdownDocument, inspectOfficeFile, patchOfficeFile,
  configureTaskChecks, verifyTaskChecks, prepareFileOutput, WorkflowRuntime, summarizeExecution, executeBuiltinTool, auditOfficeDelivery } = require(bundle);
app.setPath('userData', path.join(scratch, 'electron'));
app.setPath('downloads', path.join(scratch, 'downloads'));
app.on('window-all-closed', () => {});
process.once('exit', () => {
  try { fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }); }
  catch (error) { console.warn('Fixture profile cleanup:', error.code); }
});

const cases = [];
function test(name, run) { cases.push({ name, run }); }

function orchestrate(browser, rounds, options = {}) {
  const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const session = options.session ?? {
    id: options.id || 'fixture', title: 'Fixture', messages: [],
    workspaceDir: options.workspace || scratch, currentCwd: options.workspace || scratch, fileDiffs: [], screenActions: []
  };
  const phases = [];
  const dependencies = {
    store: {
      getSettings: () => ({ memories: options.memories, ai: { provider: 'mock', mainModel: 'mock', visionModel: 'mock-vision', ...options.ai }, workspaceDir: scratch }),
      getSession: () => session,
      getSessions: () => [session],
      getWorkflowFile: () => options.workflowFile || path.join(scratch, 'workflows-fixture.json'),
      upsertSession: options.upsertSession ?? (() => {}),
      createFileSnapshot: () => ({ existedBefore: false })
    },
    osDriver: {}, somAnnotator: {}, browserEngine: browser,
    pluginManager: { getDynamicToolSpecs: () => [], isDynamicPluginTool: () => false },
    knowledgeBase: { getStatus: () => ({ totalChunks: 0 }) },
    getPetWindow: () => null, getWorkbenchWindow: () => null,
    onPresenceChange: (state) => { phases.push(state); options.onPresenceChange?.(state); },
    onSessionUpdate: () => {}, onSettingsChanged: () => {}, onPetSpeak: () => {},
    ...options.dependencies
  };
  const orchestrator = new AgentOrchestrator(dependencies);
  let current = 0;
  if (rounds) orchestrator.modelRouter.streamChatWithTools = async (_config, messages, tools, onDelta, signal) => {
    if (tools.length === 1 && tools[0].function.name === 'report_browser_evidence') {
      const input = JSON.parse(messages.at(-1).content);
      const proposal = await options.browserReview?.(input, tools);
      return { content: '', usage, toolCalls: proposal ? [{ id: 'test-review', name: proposal.name || 'report_browser_evidence',
        argumentsJson: JSON.stringify(proposal) }] : [] };
    }
    const next = rounds[current++];
    if (next === undefined) throw new Error('Unexpected model request at round ' + current);
    const reply = typeof next === 'function' ? await next(messages, tools, onDelta, signal) : next;
    const content = typeof reply === 'string' ? reply : '';
    if (content) onDelta(content);
    return {
      content, usage,
      toolCalls: !Array.isArray(reply) ? [] : reply.map(([name, args], index) => ({
        name, id: current + '-' + index, argumentsJson: JSON.stringify(args)
      }))
    };
  };
  return {
    orchestrator, session, phases,
    run: (mode = 'computer_use', prompt = '请完成测试导出') => orchestrator.sendMessage({ sessionId: session.id, prompt, mode })
  };
}

const steps = [['update_plan', { steps: [{ title: '测试导出', status: 'in_progress' }] }]];
const checks = (...items) => [['set_task_checks', { checks: items }]];
const file = (name) => ({ type: 'file_output', path: name });
const write = (name, content) => [['write_file', { path: name, content }]];
const status = (session) => session.messages.at(-1).runStatus;

test('1. exact numeric lookups use the requested physical line and preserve leading zeros', async ({ browser }) => {
  const file = '工单-01.txt';
  fs.writeFileSync(path.join(scratch, file), '设备1 编号 48391\r\n设备2 编号 27902\r\n设备3 编号 00541\r\n');
  for (const [prompt, range, expected] of [
    ['请读取本地文件 ' + file + ' 的第二行，只回复该行的五位编号。', { startLine: 2, endLine: 2 }, '27902'],
    ['帮我查一下 ' + file + '，只回答第三行中的五位数，不要解释。', {}, '00541'],
    ['本地文件 ' + file + ' 最后一行的编号是多少？只答五位数。', { startLine: -1, endLine: -1 }, '00541']
  ]) {
    const mock = orchestrate(browser, [[['read_file', { path: file, ...range }]]]);
    mock.orchestrator.modelRouter.usesBundledText = () => true;
    const answer = (await mock.run('auto', prompt)).messages.at(-1);
    assert.equal(answer.runStatus, 'answered', answer.content);
    assert.equal(answer.content, expected);
    assert.equal(answer.toolCalls.length, 1);
    assert.ok(answer.toolCalls[0].result.includes(expected));
  }
});

test('1. a line lookup declines competing values, labels, files, incomplete evidence and compound requests', async ({ browser }) => {
  const file = 'lookup-uncertain.txt';
  const other = 'lookup-unrelated.txt';
  fs.writeFileSync(path.join(scratch, file), '编号 3217 和 0123\n成本 7209\n编号 3200.75\n');
  fs.writeFileSync(path.join(scratch, other), '编号 1879\n');
  for (const [question, args] of [
    ['第一行的编号是多少', { path: file }],
    ['第二行的编号是多少', { path: file }],
    ['第三行的编号是多少', { path: file }],
    ['第二行', { path: file, endLine: 1 }],
    ['第一行', { path: other }],
    ['第二行加一', { path: file }]
  ]) {
    const mock = orchestrate(browser, [[['read_file', args]], '需要进一步核对。', '1879']);
    mock.orchestrator.modelRouter.usesBundledText = () => true;
    const answer = (await mock.run('auto', '请读取本地文件 ' + file + ' ' + question + '，只答四位数。')).messages.at(-1);
    if (args.path === other || args.endLine === 1) {
      assert.equal(answer.runStatus, 'needs_verification', answer.content);
      if (args.path === other) assert.equal(answer.toolCalls[0].status, 'error');
      else assert.match(answer.content, /第 2 行/);
      assert.doesNotMatch(answer.content, /1879/);
    } else assert.equal(answer.content, '需要进一步核对。', question);
  }
});

require('./named-sources.cjs')({ test, scratch, orchestrate, ...require(bundle) });
require('./image-review.cjs')({ test, scratch, root, verifyTaskChecks });

test('1. an unscoped local lookup keeps the source window for one answer and expands on failure or a further step', async ({ browser }) => {
  const name = 'windowed-source.txt';
  fs.writeFileSync(path.join(scratch, name), 'A-471\nB-582');
  for (const profile of ['local', 'failed', 'remote']) {
    const seen = [];
    const mock = orchestrate(browser, [
      (messages, tools) => {
        seen.push({ prompt: messages[0].content, tools });
        return [['read_file', { path: profile === 'failed' ? [name] : name, endLine: 1 }]];
      },
      (messages, tools) => {
        seen.push({ prompt: messages[0].content, tools });
        return [['read_file', { path: name, startLine: 2 }]];
      },
      (messages, tools) => {
        seen.push({ prompt: messages[0].content, tools });
        assert.match(messages.at(-1).content, /B-582/);
        return 'B-582';
      }
    ]);
    mock.orchestrator.modelRouter.usesBundledText = () => profile !== 'remote';
    const answer = (await mock.run('auto', '请查找本地文件 ' + name + ' 第二行的编号是多少？')).messages.at(-1);
    assert.equal(answer.runStatus, 'answered', answer.content);
    assert.equal(seen.length, 3);
    assert.ok(seen[0].tools.some((tool) => tool.function.name === 'read_file'));
    if (profile === 'local') assert.deepEqual(seen[1], seen[0]);
    else assert.ok(seen[1].tools.length > seen[0].tools.length, profile);
    assert.ok(seen[2].tools.length > seen[0].tools.length);
  }
});

test('1. a request grounded in indexed material rereads the original question after a premature answer', async ({ browser }) => {
  const expected = '在本地知识库里查一下，出差住宿超标需要谁确认？';
  let lookups = 0;
  const mock = orchestrate(browser, [
    (_messages, tools) => {
      assert.equal(tools[0].function.name, 'knowledge_base_search');
      return '通常由财务确认。';
    },
    (messages, tools) => {
      assert.match(messages.at(-1).content, /仍缺这些来源/);
      assert.ok(messages.at(-1).content.includes(expected));
      assert.deepEqual(tools.map(({ function: fn }) => fn.name), ['knowledge_base_search']);
      return [['knowledge_base_search', { query: '住宿超标审批' }]];
    },
    (messages) => {
      assert.match(messages.at(-1).content, /直属主管/);
      return '按《出差细则》，住宿超标由直属主管确认。';
    }
  ], { dependencies: { knowledgeBase: {
    getStatus: () => ({ totalChunks: 0 }),
    search: async (query) => {
      assert.equal(query, '住宿超标审批');
      lookups++;
      return [{ snippet: '住宿超标由直属主管确认。', fileName: '出差细则', heading: '住宿', score: 0.91 }];
    }
  } } });
  const answer = (await mock.run('auto', expected)).messages.at(-1);
  assert.equal(lookups, 1);
  assert.equal(answer.runStatus, 'answered');
  assert.match(answer.content, /直属主管/);
  assert.doesNotMatch(answer.content, /通常由财务确认/);
});

test('1. invalid required tool arguments never read a file and a second attempt can repair them', async ({ browser }) => {
  const name = 'fixture-repair-source.txt';
  fs.writeFileSync(path.join(scratch, name), '物料编码 K-482');
  const mock = orchestrate(browser, [
    [['read_file', { path: [name] }]],
    (messages) => {
      assert.match(messages.at(-1).content, /path 必须是字符串/);
      return [['read_file', { path: name }]];
    },
    (messages) => {
      assert.match(messages.at(-1).content, /K-482/);
      return '物料编码 K-482。';
    }
  ]);
  const answer = (await mock.run('auto', '请读取 ' + name + ' 里的物料编码。')).messages.at(-1);
  assert.deepEqual(answer.toolCalls.map(({ status }) => status), ['error', 'done']);
  assert.equal(answer.runStatus, 'answered');
});

test('1. a lookup that still has no evidence cannot finish with the models guessed answer', async ({ browser }) => {
  const mock = orchestrate(browser, ['明天没有安排。', '查过了，明天没有安排。']);
  const answer = (await mock.run('auto', '帮我看看明天的日历有没有安排？')).messages.at(-1);
  assert.equal(answer.runStatus, 'needs_verification');
  assert.match(answer.content, /还没有读到/);
  assert.doesNotMatch(answer.content, /明天没有安排/);
});

test('1. ordinary chat streams without loading tools, browser state or retrieval', async () => {
  const pushes = [];
  const unexpected = () => { assert.fail('chat should not consult task services'); };
  const run = orchestrate({ getState: unexpected }, [
    async (messages, tools, onDelta) => {
      assert.deepEqual(tools, []);
      assert.equal(messages.at(-1).content, '帮我解释一下 DNS？');
      assert.match(messages[0].content, /请直接用简体中文回答/);
      onDelta('DNS 是');
      assert.equal(pushes.at(-1).content, 'DNS 是');
      for (let token = 0; token < 10; token++) onDelta('.');
      assert.equal(pushes.at(-1).content, 'DNS 是');
      return 'DNS 是域名系统。';
    }
  ], { dependencies: {
    knowledgeBase: { getStatus: unexpected },
    pluginManager: { getDynamicToolSpecs: unexpected },
    onSessionUpdate: (session) => pushes.push({ ...session.messages.at(-1) })
  } });
  const session = await run.run('auto', '帮我解释一下 DNS？');
  assert.equal(session.messages[0].executionMode, 'chat');
  const reply = session.messages.at(-1);
  assert.equal(reply.runStatus, 'answered');
  assert.ok(reply.firstTokenMs >= 0);
  assert.equal(reply.content, 'DNS 是域名系统。');
  assert.ok(run.phases.some((phase) => phase.statusText === '正在回答…'));
  assert.equal(run.phases.at(-1).phase, 'idle');
});

test('1. automatic routing retains tools for a question about current information', async ({ browser }) => {
  const run = orchestrate(browser, [(_messages, tools) => {
    assert.ok(tools.length > 0);
    return '测试';
  }]);
  const session = await run.run('auto', '今天的天气是什么？');
  assert.equal(session.messages[0].executionMode, 'auto');
  assert.equal(status(session), 'answered');
});

test('1. default Chinese corrects a foreign reply while an explicit language is preserved', async () => {
  const original = 'What is DNS?';
  const defaultChinese = orchestrate({}, [
    (messages) => {
      assert.equal(messages.at(-1).content, original);
      return 'DNS converts domain names to network addresses.';
    },
    (messages, tools) => {
      assert.deepEqual(tools, []);
      assert.match(messages.at(-1).content, /DNS converts domain names/);
      return 'DNS 将域名转换为网络地址。';
    }
  ]);
  assert.equal((await defaultChinese.run('chat', original)).messages.at(-1).content, 'DNS 将域名转换为网络地址。');
  const explicitEnglish = orchestrate({}, ['DNS converts domain names to network addresses.']);
  assert.equal((await explicitEnglish.run('chat', 'Answer in English: What is DNS?')).messages.at(-1).content,
    'DNS converts domain names to network addresses.');
});

test('1. explicit chat cannot dispatch a model tool call and stop is session-scoped', async () => {
  const unexpected = () => { assert.fail('chat should not consult task services'); };
  const target = path.join(scratch, 'chat-must-not-write.txt');
  const proposedWrite = write(target, 'unintended output');
  const toolOnly = orchestrate({ getState: unexpected }, [(_messages, tools) => {
    assert.deepEqual(tools, []);
    return proposedWrite;
  }]);
  assert.equal(status(await toolOnly.run('chat', '请试着创建一个文件')), 'failed');
  let release;
  const entered = new Promise((resolve) => { release = resolve; });
  let finish;
  const modelResult = new Promise((resolve) => { finish = resolve; });
  const run = orchestrate({ getState: unexpected }, [(_messages, tools) => {
    assert.deepEqual(tools, []);
    release();
    return modelResult;
  }]);
  const response = run.run('chat', '请试着创建一个文件');
  await entered;
  assert.equal(run.orchestrator.stopActiveRun(undefined, 'other-session'), false);
  assert.equal(run.orchestrator.stopActiveRun(undefined, run.session.id), true);
  finish(proposedWrite);
  assert.equal(status(await response), 'stopped');
  assert.equal(fs.existsSync(target), false);
});

test('1. original named deliverables cannot be narrowed to one model-selected check', async ({ browser }) => {
  const first = 'contract-one.txt';
  const second = 'contract-two.txt';
  const protectedFile = 'contract-source.txt';
  fs.writeFileSync(path.join(scratch, protectedFile), 'protected original');
  const run = orchestrate(browser, [
    checks(file(first)), write(first, 'first output'), '所有文件都已生成。',
    [['read_file', { path: second }]], write(second, 'second output'), '第二份文件已生成。'
  ]);
  const initial = await run.run('safe_code', '请生成 ' + first + ' 和 ' + second + '；保留 ' + protectedFile + ' 原样。');
  assert.equal(status(initial), 'partially_completed', initial.messages.at(-1).content);
  assert.equal(initial.checkpoint?.requirements?.outputs.length, 2);
  assert.equal(initial.messages.at(-1).requirements.find(({ label }) => label.includes(second))?.passed, false);
  const firstTime = fs.statSync(path.join(scratch, first)).mtimeMs;
  const resumed = await run.orchestrator.resumeTask(initial.id, initial.checkpoint.assistantMessageId);
  assert.equal(status(resumed), 'completed', JSON.stringify({
    content: resumed.messages.at(-1).content, checks: resumed.checkpoint?.checks,
    requirements: resumed.checkpoint?.requirements,
    calls: resumed.messages.at(-1).toolCalls?.map(({ name, status, result }) => ({ name, status, result }))
  }));
  assert.equal(fs.statSync(path.join(scratch, first)).mtimeMs, firstTime);
  assert.equal(fs.readFileSync(path.join(scratch, second), 'utf8'), 'second output');
  assert.equal(fs.readFileSync(path.join(scratch, protectedFile), 'utf8'), 'protected original');
});

test('1. a queued run with a missing explicit session cannot create a default workspace', async ({ browser }) => {
  let recreated = false;
  const run = orchestrate(browser, [], { dependencies: { store: {
    getSettings: () => ({ ai: {}, workspaceDir: scratch }),
    getSession: () => undefined,
    createSession: () => { recreated = true; }
  } } });
  await assert.rejects(run.run('background'), /原任务会话及其工作目录已不存在/);
  assert.equal(recreated, false);
});

test('1. code mode rejects hidden desktop operations at dispatch', async ({ browser }) => {
  let desktopCalls = 0;
  const run = orchestrate(browser, [
    (_messages, tools) => {
      assert.ok(!tools.some((tool) => ['execute_gui_macro', 'desktop_app_control'].includes(tool.function.name)));
      return [
        ['desktop_app_control', { action: 'list_apps' }],
        ['execute_gui_macro', { steps: [] }],
        ['set_task_checks', { checks: [{ type: 'window_title', expected: 'Fixture' }] }]
      ];
    },
    (messages) => {
      assert.ok(messages.slice(-3, -1).every(({ content }) => /当前执行模式未开放/.test(content)));
      assert.match(messages.at(-1).content, /无法读取桌面窗口/);
      return '当前模式只执行代码与网页工具。';
    }
  ], { dependencies: { osDriver: { listRunningApps: () => { desktopCalls++; return []; } } } });
  const result = (await run.run('safe_code')).messages.at(-1);
  assert.equal(result.toolCalls.filter((entry) => entry.status === 'error').length, 3);
  assert.equal(desktopCalls, 0);
});

test('1. a verbal failure cannot complete an open plan', async ({ browser }) => {
  const run = orchestrate(browser, [steps, '无法导出，没有生成文件。']);
  const session = await run.run('auto');
  assert.equal(status(session), 'needs_verification');
  assert.equal(session.plan[0].status, 'in_progress');
});

test('1. missing, unchanged and empty output cannot pass', async ({ browser }) => {
  fs.writeFileSync(path.join(scratch, 'unchanged.csv'), 'stale');
  const run = orchestrate(browser, [
    checks(file('missing.csv'), file('unchanged.csv'), file('empty.csv')),
    write('empty.csv', ''), '导出成功'
  ]);
  assert.equal(status(await run.run()), 'needs_verification');
});

test('1. new readable output passes, a mixed result stays partial', async ({ browser }) => {
  const run = orchestrate(browser, [checks(file('actual.csv')), write('actual.csv', 'id\n7\n'), '已生成']);
  assert.equal(status(await run.run()), 'completed');
  assert.equal(fs.readFileSync(path.join(scratch, 'actual.csv'), 'utf8'), 'id\n7\n');

  const partial = orchestrate(browser, [checks(file('partial.csv'), file('no.csv')), write('partial.csv', 'id\n8\n'), '已生成']);
  assert.equal(status(await partial.run()), 'partially_completed');
});

test('1. a generated text file is checked even when its expected content is registered after writing', async ({ browser }) => {
  const output = (name, expected) => ({ ...file(name), expected });
  const correct = orchestrate(browser, [write('late-output.txt', '41'), checks(output('late-output.txt', '41')), '已生成']);
  assert.equal(status(await correct.run()), 'completed');

  const incorrect = orchestrate(browser, [write('wrong-output.txt', '42'), checks(output('wrong-output.txt', '41')), '已生成']);
  assert.equal(status(await incorrect.run()), 'needs_verification');

  const replaced = orchestrate(browser, [checks(file('replaced-output.txt')), write('replaced-output.txt', '41'), () => {
    fs.writeFileSync(path.join(scratch, 'replaced-output.txt'), '42');
    return '已生成';
  }]);
  assert.equal(status(await replaced.run()), 'needs_verification');
});

test('1. source table aggregation writes exact decimal results and refuses invalid rows', async ({ browser }) => {
  fs.writeFileSync(path.join(scratch, 'source-table.csv'), '\uFEFFperiod,net\r\n"North, West",0.1\r\n"line\nbreak",0.2\r\nEast,-0.04\r\nEmpty,\r\n');
  const aggregate = (outputPath, column = 'net') => [['table_aggregate', { path: 'source-table.csv', operation: 'sum', column, outputPath }]];
  const good = orchestrate(browser, [aggregate('table-sum.txt'), '已交付']);
  const result = await good.run();
  assert.equal(status(result), 'completed');
  assert.equal(fs.readFileSync(path.join(scratch, 'table-sum.txt'), 'utf8'), '0.26');
  assert.deepEqual(result.messages.at(-1).artifacts, [path.join(scratch, 'table-sum.txt')]);

  const wrong = orchestrate(browser, [aggregate('table-altered.txt'), () => {
    fs.writeFileSync(path.join(scratch, 'table-altered.txt'), '0.29');
    return '已交付';
  }]);
  assert.equal(status(await wrong.run()), 'needs_verification');

  fs.appendFileSync(path.join(scratch, 'source-table.csv'), 'Invalid,not-a-number\n');
  const bad = orchestrate(browser, [aggregate('table-invalid.txt'), '已交付']);
  assert.equal(status(await bad.run()), 'needs_verification');
  assert.equal(fs.existsSync(path.join(scratch, 'table-invalid.txt')), false);

  fs.writeFileSync(path.join(scratch, 'bounds.tsv'), 'label\tnet\nneg\t-1.5e2\nsmall\t.01\nmax\t1.23\nempty\t\n');
  const bounds = orchestrate(browser, [
    ['min', 'max', 'count'].map((operation) => ['table_aggregate', { path: 'bounds.tsv', column: 'net', operation }]),
    '已计算'
  ]);
  const boundsResult = await bounds.run('auto');
  assert.deepEqual(boundsResult.messages.at(-1).toolCalls.map((call) => JSON.parse(call.result).value), ['-150', '1.23', '3']);
});

test('1. actual DOM verification requires URL, a visible receipt and an exact field value', async ({ browser, origin }) => {
  const url = origin + '/form';
  await browser.navigate(url);
  const input = { type: 'input_value', url, label: '报告名称', expected: '十一月' };
  const receipt = { type: 'page_text', url, expected: '导出准备完毕' };
  const bad = orchestrate(browser, [checks({ ...input, expected: '十二月' }, { ...receipt, expected: '未公开回执' }), '已完成']);
  assert.equal(status(await bad.run()), 'needs_verification');
  const wrongPage = orchestrate(browser, [checks({ ...receipt, url: origin + '/other' }), '已完成']);
  assert.equal(status(await wrongPage.run()), 'needs_verification');
  const good = orchestrate(browser, [checks(input, receipt), '已核对']);
  assert.equal(status(await good.run()), 'completed');
});

const findRef = (snapshot, label) => {
  const line = snapshot.elementsText.split('\n').find((item) => /\[@b\d+\]/.test(item) && item.includes(label));
  assert.ok(line, 'Missing control: ' + label);
  return line.match(/\[@(b\d+)\]/)[1];
};

function currentContents(origin) {
  return BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().startsWith(origin)).webContents;
}

test('2. delayed content is observed without making a second click', async ({ browser, origin }) => {
  const url = origin + '/delayed';
  const snap = await browser.navigate(url);
  const run = orchestrate(browser, [
    checks({ type: 'page_text', url, expected: '报告可下载' }),
    [['browser_control', { action: 'click_ref', ref: findRef(snap, '生成测试报告') }]],
    [['browser_control', { action: 'wait_for', url, expected: '报告可下载', timeoutMs: 3000 }]],
    '完成'
  ]);
  assert.equal(status(await run.run()), 'completed');
  assert.equal(await currentContents(origin).executeJavaScript('window.calls'), 1);
});

test('2. stale, disabled, and obscured controls do not fire', async ({ browser, origin }) => {
  const snap = await browser.navigate(origin + '/controls');
  const old = findRef(snap, 'Click counter');
  const view = currentContents(origin);
  await view.executeJavaScript('document.querySelector("#act").textContent = "Changed control"');
  const changed = await browser.clickRef(old);
  assert.equal(changed.outcome, 'blocked');
  assert.equal((await browser.clickRef(old)).outcome, 'blocked');
  let next = await browser.snapshot();
  const disabled = await browser.clickRef(findRef(next, 'Disabled test'));
  assert.equal(disabled.outcome, 'blocked');
  assert.match(disabled.message, /禁用/);
  next = disabled.snapshot;
  const covered = await browser.clickRef(findRef(next, 'Changed control'));
  assert.equal(covered.outcome, 'blocked');
  assert.match(covered.message, /遮挡/);
  assert.equal(await view.executeJavaScript('window.calls'), 0);
});

test('2. semantic actions skip image capture and verify only the recorded tab', async ({ browser, origin }) => {
  const url = origin + '/form';
  const firstId = await browser.newTab(url);
  const view = BrowserWindow.getAllWindows().find((window) => window.webContents.getURL() === url).webContents;
  const capture = view.capturePage.bind(view);
  let captures = 0;
  view.capturePage = (...args) => {
    captures++;
    return capture(...args);
  };
  const snap = await browser.navigate(url);
  const fill = await browser.fillRef(findRef(snap, '报告名称'), '只写到原标签');
  assert.equal(fill.outcome, 'verified');
  assert.equal(fill.verification.tabId, firstId);
  assert.equal(captures, 0);
  assert.match((await browser.snapshot(true)).previewDataUrl, /^data:image\/jpeg;base64,/);
  assert.equal(captures, 1);
  const secondId = await browser.newTab(url);
  assert.equal(await browser.verifyCheck(fill.verification), true);
  assert.equal(await browser.verifyCheck({ ...fill.verification, tabId: secondId }), false);
  assert.equal(browser.getState().activeTabId, secondId);
  await browser.switchProfile('work');
  assert.equal(await browser.verifyCheck(fill.verification), false);
  browser.switchTab(secondId);
  browser.closeTab(firstId);
  assert.equal(await browser.verifyCheck(fill.verification), false);
});

test('2. an unbound input is considered a verified edit and does not receive an implicit submit key', async ({ browser, origin }) => {
  const url = origin + '/form';
  await browser.navigate(url);
  const view = currentContents(origin);
  await view.executeJavaScript('window.enterKeys = 0; document.addEventListener("keydown", () => window.enterKeys++)');
  const run = orchestrate(browser, [
    [['browser_control', { action: 'fill_ref', label: '报告名称', text: '只改字段', pressEnter: true, intent: 'submit' }]],
    (messages) => {
      assert.match(messages.at(-1).content, /未发送回车/);
      return checks({ type: 'page_text', expected: '报告名称: 只改字段' });
    },
    '已填写。'
  ]);
  assert.equal(status(await run.run()), 'completed');
  assert.equal(await view.executeJavaScript('window.enterKeys'), 0);
});

test('2. one explicit submission produces one event and an unknown receipt prevents immediate repeat', async ({ browser, origin }) => {
  const snap = await browser.navigate(origin + '/submit');
  const run = orchestrate(browser, [
    [['browser_control', { action: 'fill_ref', ref: findRef(snap, '测试名称'), text: 'dummy' }]],
    (messages) => {
      const last = messages.at(-1).content;
      const ref = findRef({ elementsText: last }, 'dummy');
      return [['browser_control', { action: 'fill_ref', ref, text: 'dummy', pressEnter: true }]];
    },
    (messages) => {
      const ref = findRef({ elementsText: messages.at(-1).content }, 'dummy');
      return [['browser_control', { action: 'fill_ref', ref, text: 'dummy', pressEnter: true }]];
    },
    (messages) => {
      assert.match(messages.at(-1).content, /结果仍待确认/);
      return '没有看到提交回执。';
    }
  ]);
  assert.equal(status(await run.run()), 'needs_verification');
  assert.equal(await currentContents(origin).executeJavaScript('window.submits'), 1);
});

test('2. an invalid native form is blocked before clicking the submit button', async ({ browser, origin }) => {
  const snap = await browser.navigate(origin + '/submit');
  const view = currentContents(origin);
  await view.executeJavaScript('window.buttonClicks = 0; document.querySelector("button").onclick = () => window.buttonClicks++; void 0;');

  const blocked = await browser.clickRef(findRef(snap, '提交'));
  assert.equal(blocked.outcome, 'blocked');
  assert.match(blocked.message, /表单校验未通过/);
  assert.deepEqual(await view.executeJavaScript('[window.buttonClicks, window.submits]'), [0, 0]);

  const filled = await browser.fillRef(findRef(blocked.snapshot, '测试名称'), 'fixture');
  const submitted = await browser.clickRef(findRef(filled.snapshot, '提交'));
  assert.notEqual(submitted.outcome, 'blocked');
  assert.deepEqual(await view.executeJavaScript('[window.buttonClicks, window.submits]'), [1, 1]);
});

test('2. attachment target is exact and the native change event fires once', async ({ browser, origin }) => {
  const snap = await browser.navigate(origin + '/attachments');
  const input = path.join(scratch, 'attachment.txt');
  fs.writeFileSync(input, 'fixture only');
  const initial = await browser.uploadFiles(undefined, [input]);
  assert.equal(initial.outcome, 'blocked');
  assert.equal((await browser.uploadFiles(findRef(snap, 'Second attachment'), [input])).outcome, 'blocked');
  const latest = await browser.snapshot();
  const exact = await browser.uploadFiles(findRef(latest, 'Second attachment'), [input]);
  assert.equal(exact.outcome, 'verified', exact.message);
  assert.deepEqual(await currentContents(origin).executeJavaScript('window.changes'), [0, 1]);
});

test('2. cancelling during a clipboard delay prevents the pending paste', async ({ browser }) => {
  let pasted = false;
  let run;
  run = orchestrate(browser, [
    [['execute_gui_macro', { steps: [{ kind: 'paste_text', value: 'fixture' }] }]]
  ], { dependencies: { osDriver: {
    pasteTextNonDestructive: OSDriver.prototype.pasteTextNonDestructive,
    captureClipboardSnapshot: () => [],
    restoreClipboardSnapshot: () => {},
    readClipboard: () => 'fixture',
    writeClipboard: () => run.orchestrator.stopActiveRun(),
    pressKey: () => { pasted = true; }
  } } });
  assert.equal(status(await run.run()), 'stopped');
  assert.equal(pasted, false);
});

test('3. takeover stops its whole tool batch and resume observes current state', async ({ browser, origin }) => {
  const url = origin + '/handoff';
  await browser.navigate(url);
  const run = orchestrate(browser, [
    checks(file('handoff-result.csv')),
    write('handoff-result.csv', 'report output'),
    [
      ['write_file', { path: 'forbidden-batch.csv', content: 'must never run' }],
      ['request_user_takeover', { reason: '请在测试页完成验证。', surface: 'other', nextStep: '核对已登录标记' }]
    ],
    (messages) => {
      assert.ok(messages.some((message) => String(message.content).includes('核对已登录标记')));
      assert.ok(messages.some((message) => String(message.content).includes('原始业务请求')));
      return write('forbidden-before-observe.csv', 'must never run');
    },
    (messages) => {
      assert.match(messages.at(-1).content, /先观察/);
      return [['browser_control', { action: 'snapshot' }]];
    },
    (messages) => {
      assert.match(messages.at(-1).content, /登录已完成/);
      return '已核对当前状态。';
    }
  ]);
  const session = await run.run('computer_use', '原始业务请求');
  assert.equal(status(session), 'awaiting_user');
  assert.equal(run.phases.at(-1).phase, 'awaiting_user');
  assert.equal(run.orchestrator.isBusy(), false);
  assert.equal(fs.existsSync(path.join(scratch, 'forbidden-batch.csv')), false);
  const originalCheckpoint = JSON.parse(JSON.stringify(session.checkpoint));
  assert.equal(originalCheckpoint.checks[0].baseline, null);

  // Simulate the user's action and reload the stored checkpoint independently of object identity.
  await currentContents(origin).executeJavaScript('document.body.textContent="登录已完成"');
  session.checkpoint = originalCheckpoint;
  assert.throws(() => run.orchestrator.resumeTask(session.id, 'old-message'), /失效/);
  assert.equal(status(await run.orchestrator.resumeTask(session.id, originalCheckpoint.assistantMessageId)), 'completed');
  assert.equal(session.checkpoint, undefined);
  assert.equal(fs.existsSync(path.join(scratch, 'forbidden-before-observe.csv')), false);
});

test('3. a learned browser guard requires the same document, even after a tab listing or same-URL reload', async ({ browser, origin }) => {
  const url = origin + '/fresh-receipt?guard=target';
  await browser.navigate(url);
  const task = '在当前单据页面提交测试记录，并且检查完成回执';
  const prior = {
    id: 'learned-fixture', title: 'Fixture', workspaceDir: scratch, currentCwd: scratch, messages: [
      { id: 'user-prior', role: 'user', content: '在当前单据页面提交测试记录，并检查完成回执' },
      { id: 'answer-prior', role: 'assistant', wrongAction: true, runStatus: 'completed',
        toolCalls: [{ name: 'browser_control', args: { action: 'click_ref', intent: 'submit' } }] }
    ]
  };
  const action = [['browser_control', { action: 'click_ref', label: '发出单据', intent: 'submit',
    receipt: { url, text: '完成回执 R-28' } }]];
  const run = orchestrate(browser, [
    [['browser_control', { action: 'list_tabs' }]],
    action,
    (messages) => {
      assert.match(messages.at(-1).content, /先观察本次要操作的网页/);
      return [['browser_control', { action: 'snapshot' }]];
    },
    async () => {
      await browser.navigate(url);
      return action;
    },
    (messages) => {
      assert.match(messages.at(-1).content, /先观察本次要操作的网页/);
      return [['browser_control', { action: 'snapshot' }]];
    },
    action,
    '已提交，回执已核验。'
  ], { ai: { requireApprovalForSensitive: true }, dependencies: {
    harnessReplay: { check: () => 'rejected' }
  } });
  run.orchestrator.store.getSessions = () => [run.session, prior];
  const pending = run.run('computer_use', task);
  let session;
  try {
    const approval = await until(() => run.phases.at(-1)?.pendingApproval, 'Feedback guard must retain approval');
    assert.equal(await currentContents(origin).executeJavaScript('window.submits'), 0);
    run.orchestrator.resolveApproval(approval.id, true);
    session = await pending;
  } finally {
    if (run.orchestrator.isBusy()) {
      run.orchestrator.stopActiveRun();
      await pending;
    }
  }
  assert.equal(await currentContents(origin).executeJavaScript('window.submits'), 1);
  assert.equal(status(session), 'completed', session.messages.at(-1).content);
});

test('3. only replay-approved browser evidence changes the live observation guard', async ({ browser, origin }) => {
  const prompt = '把报表设置的发送频率和内部备注填写完成，再核对两个字段';
  const profile = browser.getState().profile;
  const seedUrl = origin + '/batch-fields?harness=verified';
  await browser.navigate(seedUrl);
  const batch = (url, note = '已确认测试') => [['browser_control', { action: 'fill_fields', url, fields: [
    { label: '频率', value: '每周' },
    { label: '内部备注', value: note }
  ] }]];
  const trackChanges = (view) => view.executeJavaScript(`
    window.harnessChanges = 0;
    document.addEventListener("change", () => window.harnessChanges++);
  `);
  const replaceRemark = (view) => view.executeJavaScript(`
    const previous = document.querySelector("textarea");
    previous.replaceWith(previous.cloneNode(true));
  `);
  const queuedFile = path.join(scratch, 'harness-stale-batch.txt');
  const seed = orchestrate(browser, [batch(seedUrl), '字段核验完成。'], { id: 'harness-source' });
  const history = JSON.parse(JSON.stringify(await seed.run('computer_use', prompt)));
  const priorReply = history.messages.at(-1);
  assert.equal(priorReply.runStatus, 'completed', priorReply.content);
  assert.equal(priorReply.toolCalls[0].verification, 'readback');
  assert.equal(priorReply.harnessBrowserProfile, profile);

  const current = async (scenario, validate, prior, { expectGuard = false, workspace, replaceField = false } = {}) => {
    const url = origin + '/batch-fields?harness=' + scenario;
    await browser.navigate(url);
    const view = currentContents(url);
    const values = () => view.executeJavaScript('[document.querySelector("select").value, document.querySelector("textarea").value]');
    await trackChanges(view);
    const rounds = [batch(url)];
    if (expectGuard) {
      rounds.push(async (messages) => {
        assert.match(messages.at(-1).content, /先观察本次要操作的网页/);
        assert.deepEqual(await values(), ['daily', '']);
        return [['browser_control', { action: 'snapshot' }]];
      });
      if (replaceField) {
        rounds.push(async () => {
          await replaceRemark(view);
          return [...batch(url), ...write(queuedFile, 'must wait for a new plan')];
        }, async (messages, tools) => {
          assert.match(messages.at(-1).content, /先读取原目标/);
          assert.deepEqual(tools.map(({ function: fn }) => fn.name), ['browser_control']);
          assert.equal(fs.existsSync(queuedFile), false);
          assert.deepEqual(await values(), ['daily', '']);
          assert.equal(await view.executeJavaScript('window.harnessChanges'), 0);
          return [['browser_control', { action: 'snapshot' }]];
        });
      }
      rounds.push(batch(url), checks(
        { type: 'input_value', url, label: '频率', expected: '每周' },
        { type: 'input_value', url, label: '内部备注', expected: '已确认测试' }
      ));
    }
    rounds.push('字段核验完成。');
    const run = orchestrate(browser, rounds, { workspace, dependencies: {
      harnessReplay: { check: () => validate }
    } });
    run.orchestrator.store.getSessions = () => [run.session, prior];
    const result = (await run.run('computer_use', prompt)).messages.at(-1);
    assert.equal(result.runStatus, 'completed', scenario + ': ' + result.content);
    assert.deepEqual(await values(), ['weekly', '已确认测试']);
    assert.equal(await view.executeJavaScript('window.harnessChanges'), 2, scenario + ': no duplicate write');
    assert.equal(result.toolCalls.some(({ harnessFailure }) => harnessFailure === 'observation_required'), expectGuard, scenario);
    assert.equal(result.toolCalls.findLast(({ args }) => args.action === 'fill_fields')?.verification, 'readback');
    if (replaceField) {
      assert.equal(result.toolCalls.find(({ name, args }) => name === 'write_file' && args.path === queuedFile)?.status, 'error');
      assert.equal(fs.existsSync(queuedFile), false);
    }
  };

  await current('pending', 'pending', history);
  await current('rejected', 'rejected', history);
  await current('passed', 'passed', history, { expectGuard: true });
  await current('replaced-field', 'passed', history, { expectGuard: true, replaceField: true });

  const legacy = structuredClone(history);
  delete legacy.messages.at(-1).toolCalls[0].verification;
  await current('old-unverified', 'passed', legacy);

  const otherWorkspace = path.join(scratch, 'unrelated-harness-workspace');
  fs.mkdirSync(otherWorkspace, { recursive: true });
  await current('workspace-isolation', 'passed', history, { workspace: otherWorkspace });

  const otherProfile = profile === 'work' ? 'test' : 'work';
  const foreign = structuredClone(history);
  foreign.messages.at(-1).harnessBrowserProfile = otherProfile;
  await current('profile-isolation', 'passed', foreign);

  const approvalUrl = origin + '/batch-fields?harness=replaced-during-approval';
  await browser.navigate(approvalUrl);
  const approvalView = currentContents(approvalUrl);
  await trackChanges(approvalView);
  const guardedApproval = orchestrate(browser, [
    [['browser_control', { action: 'snapshot' }]],
    batch(approvalUrl, '确认支付测试'),
    '该批次等待重新核对。'
  ], { ai: { requireApprovalForSensitive: true, harnessLearningEnabled: false } });
  const pending = guardedApproval.run('computer_use', prompt);
  try {
    const approval = await until(() => guardedApproval.phases.at(-1)?.pendingApproval, 'A first sensitive batch still needs approval without history');
    await replaceRemark(approvalView);
    guardedApproval.orchestrator.resolveApproval(approval.id, true);
    const blocked = (await pending).messages.at(-1);
    assert.equal(blocked.toolCalls.find(({ args }) => args.action === 'fill_fields')?.status, 'error');
    assert.equal(await approvalView.executeJavaScript('window.harnessChanges'), 0);
  } finally {
    if (guardedApproval.orchestrator.isBusy()) {
      guardedApproval.orchestrator.stopActiveRun();
      await pending;
    }
  }
});

test('3. a model interruption retracts incomplete output and continues after verified writes', async ({ browser }) => {
  const first = 'interruption-first.txt';
  const second = 'interruption-second.txt';
  const result = orchestrate(browser, [
    write(first, 'durable output'),
    (_messages, _tools, onDelta) => {
      onDelta('输出尚未完成');
      throw Object.assign(new Error('fixture stream interrupted'), { streamInterrupted: true });
    },
    (messages) => {
      assert.match(messages.at(-1).content, /interruption-first/);
      return write(path.join(scratch, first), 'durable output');
    },
    (messages) => {
      assert.match(messages.at(-1).content, /避免重复执行/);
      return write(second, 'continued output');
    },
    '已核验两个文件。'
  ]);
  const session = await result.run('auto', '生成两个独立交付文件。');
  assert.equal(status(session), 'completed', session.messages.at(-1).content);
  assert.doesNotMatch(session.messages.at(-1).content, /输出尚未完成/);
  assert.equal(fs.readFileSync(path.join(scratch, first), 'utf8'), 'durable output');
  assert.equal(fs.readFileSync(path.join(scratch, second), 'utf8'), 'continued output');
  assert.equal(session.messages.at(-1).toolCalls.filter((call) => call.args.path === first && call.status === 'done').length, 1);
});

test('3. offline attachment transcription uses native OCR and excludes image generation', async ({ browser }) => {
  const image = path.join(scratch, 'text-transcription.png');
  fs.writeFileSync(image, nativeImage.createFromBitmap(Buffer.alloc(16, 255), { width: 2, height: 2 }).toPNG());
  const result = orchestrate(browser, [(messages, tools) => {
    assert.ok(messages.some(({ content }) => String(content).includes('TEST 7249')));
    assert.ok(!tools.some((tool) => tool.function.name === 'generate_image'));
    return '7249';
  }], {
    ai: { modelMode: 'bundled' },
    dependencies: { osDriver: { recognizeImageText: async (file) => {
      assert.equal(file, image);
      return 'TEST 7249';
    } } }
  });
  const session = await result.orchestrator.sendMessage({ sessionId: result.session.id, mode: 'auto',
    prompt: 'Read the 4-digit code in the attached image.', attachments: [image] });
  assert.equal(status(session), 'answered', session.messages.at(-1).content);
  assert.equal(session.messages.at(-1).content.trim(), '7249');
  const exact = orchestrate(browser, [], {
    ai: { modelMode: 'bundled' },
    dependencies: { osDriver: { recognizeImageText: async () => 'TEST 7249' } }
  });
  const direct = await exact.orchestrator.sendMessage({ sessionId: exact.session.id, mode: 'auto',
    prompt: '请读取截图里的四位代码。只返回四位数字。', attachments: [image] });
  assert.equal(status(direct), 'answered', direct.messages.at(-1).content);
  assert.equal(direct.messages.at(-1).content, '7249');
});

test('3. failure after dispatch retains a resumable checkpoint with prior work', async ({ browser }) => {
  const run = orchestrate(browser, [
    checks(file('before-failure.csv')),
    write('before-failure.csv', 'fixture'),
    () => { throw new Error('mock transport interrupted'); }
  ]);
  const session = await run.run();
  assert.equal(status(session), 'failed');
  assert.ok(session.checkpoint);
  assert.equal(session.checkpoint.recentActions.at(-1).tool, 'write_file');
  assert.equal(session.checkpoint.recentActions.at(-1).status, 'reported');
  assert.match(session.checkpoint.reason, /中断/);
});

test('3. changed output blocks resumed mutations across files and the browser', async ({ browser, origin }) => {
  const name = 'altered-after-interrupt.txt';
  const url = origin + '/fresh-receipt';
  await browser.navigate(url);
  const run = orchestrate(browser, [
    write(name, 'expected digest'),
    () => { throw new Error('mock interruption'); },
    [['read_file', { path: name }]],
    (messages) => {
      assert.match(messages.at(-1).content, /changed on disk/);
      return [
        ...write('must-not-continue.txt', 'unverified'),
        ['browser_control', { action: 'click_ref', label: '发出单据', intent: 'submit' }]
      ];
    },
    (messages) => {
      assert.ok(messages.slice(-2).every(({ content }) => /结果未知/.test(content)));
      return '需要核对被更改的文件。';
    }
  ]);
  const session = await run.run();
  assert.equal(status(session), 'failed');
  fs.writeFileSync(path.join(scratch, name), 'changed on disk');
  assert.equal(status(await run.orchestrator.resumeTask(session.id, session.checkpoint.assistantMessageId)), 'needs_verification');
  assert.equal(fs.existsSync(path.join(scratch, 'must-not-continue.txt')), false);
  assert.equal(await currentContents(origin).executeJavaScript('window.submits'), 0);
});

test('3. a read-only checkpoint can reattach to an explicitly reopened page after restart', async ({ origin }) => {
  const url = origin + '/form';
  const originalBrowser = new SemanticBrowserEngine();
  const newBrowser = new SemanticBrowserEngine();
  newBrowser.showInteractiveWindow = () => {};
  try {
    const first = orchestrate(originalBrowser, [
      [['browser_control', { action: 'navigate', url }]],
      checks({ type: 'page_text', url, expected: '导出准备完毕' }),
      [['request_user_takeover', { reason: '请确认登录状态。', surface: 'other' }]]
    ]);
    const paused = await first.run();
    assert.equal(status(paused), 'awaiting_user');
    const session = JSON.parse(JSON.stringify(paused));
    const prior = session.checkpoint.browserTabId;
    originalBrowser.destroy();
    const recovery = orchestrate(newBrowser, [[['browser_control', { action: 'snapshot' }]], '已核对页面。'], { session });
    const assistantId = session.checkpoint.assistantMessageId;
    await recovery.orchestrator.reopenCheckpointPage(session.id, assistantId);
    assert.notEqual(newBrowser.getState().activeTabId, prior);
    assert.equal(newBrowser.getState().url, url);
    assert.equal(status(await recovery.orchestrator.resumeTask(session.id, assistantId)), 'completed');
  } finally { originalBrowser.destroy(); newBrowser.destroy(); }
});

test('3. a replacement tab never confirms an unknown earlier submission after restart', async ({ origin }) => {
  const url = origin + '/fresh-receipt?case=replacement';
  const originalBrowser = new SemanticBrowserEngine();
  const newBrowser = new SemanticBrowserEngine();
  newBrowser.showInteractiveWindow = () => {};
  try {
    const first = orchestrate(originalBrowser, [
      [['browser_control', { action: 'navigate', url }]],
      [['browser_control', { action: 'click_ref', label: '发出单据', intent: 'submit', timeoutMs: 100,
        receipt: { url, text: '完成回执 R-28' } }]],
      [['request_user_takeover', { reason: '请核对待确认回执。', surface: 'other' }]]
    ]);
    const paused = await first.run();
    assert.equal(status(paused), 'awaiting_user');
    const session = JSON.parse(JSON.stringify(paused));
    assert.equal(session.checkpoint.browserEffects[0].receipt.confirmed, false);
    originalBrowser.destroy();
    const recovery = orchestrate(newBrowser, [
      [['browser_control', { action: 'snapshot' }]],
      [['browser_control', { action: 'click_ref', label: '发出单据', intent: 'submit' }]],
      (messages) => {
        assert.match(messages.at(-1).content, /结果未知/);
        return '请核对原提交记录。';
      }
    ], { session });
    const assistantId = session.checkpoint.assistantMessageId;
    await recovery.orchestrator.reopenCheckpointPage(session.id, assistantId);
    const view = BrowserWindow.getAllWindows().find((window) => window.webContents.getURL() === url).webContents;
    await view.executeJavaScript('document.body.append("完成回执 R-28")');
    assert.equal(status(await recovery.orchestrator.resumeTask(session.id, assistantId)), 'needs_verification');
    assert.equal(await view.executeJavaScript('window.submits'), 0);
    assert.equal(session.checkpoint.browserEffects[0].receipt.confirmed, false);
  } finally { originalBrowser.destroy(); newBrowser.destroy(); }
});

async function until(read, message) {
  const end = Date.now() + 5000;
  do {
    const result = await read();
    if (result) return result;
    await wait(40);
  } while (Date.now() < end);
  throw new Error(message);
}

test('4. a popup keeps the original tab and can return a message through its opener', async ({ browser, origin }) => {
  const original = origin + '/popup-source';
  const snap = await browser.navigate(original);
  const opener = browser.getState().activeTabId;
  await browser.clickRef(findRef(snap, 'Open verification window'));
  const popup = await until(() => browser.getState().tabs.find((tab) => tab.openerId === opener && tab.url === origin + '/popup-child'), 'Popup never loaded');
  assert.equal(browser.getState().activeTabId, popup.id);

  const popupSnap = await browser.snapshot();
  await browser.clickRef(findRef(popupSnap, 'Finish simulated login'));
  await until(() => browser.getState().activeTabId === opener, 'Popup did not return to the opener');
  const result = await browser.snapshot();
  assert.equal(result.url, original);
  assert.match(result.textExcerpt, /Login returned through opener/);
  assert.equal(browser.getState().tabs.find((tab) => tab.id === popup.id), undefined);
});

test('4. switching tabs invalidates old references and keeps each page independent', async ({ browser, origin }) => {
  const first = browser.getState().activeTabId;
  const old = findRef(await browser.navigate(origin + '/popup-source'), 'Open verification window');
  const second = await browser.newTab(origin + '/form');
  assert.notEqual(second, first);
  assert.equal((await browser.clickRef(old)).outcome, 'blocked');
  browser.switchTab(first);
  assert.equal((await browser.snapshot()).url, origin + '/popup-source');
  browser.closeTab(second);
});

test('4. downloaded files are verified by ID, isolated per download, and survive a new browser engine', async ({ browser, origin }) => {
  await browser.navigate(origin + '/export');
  const sourceTab = browser.getState().activeTabId;
  const ids = [];
  for (let n = 0; n < 2; n++) {
    const { download: item } = await browser.clickRef(findRef(await browser.snapshot(), 'Download fixture CSV'));
    assert.ok(item && !ids.includes(item.id));
    assert.equal(item.tabId, sourceTab);
    const done = await browser.waitForDownload(item.id, 8000, new AbortController().signal);
    assert.equal(done.state, 'completed');
    assert.equal(fs.readFileSync(done.filePath, 'utf8'), 'id,amount\n7,18\n');
    ids.push(done.id);
  }
  const loaded = new SemanticBrowserEngine();
  const first = loaded.getCompletedDownload(ids[0]);
  const second = loaded.getCompletedDownload(ids[1]);
  assert.notEqual(first.filePath, second.filePath);
  fs.unlinkSync(first.filePath);
  assert.equal(browser.getCompletedDownload(first.id), undefined);
  assert.equal(await browser.waitForDownload('missing', 300, new AbortController().signal), undefined);
  const onlyDownload = orchestrate(browser, [checks({ type: 'browser_download', downloadId: second.id }), '已验证下载']);
  assert.equal(status(await onlyDownload.run()), 'completed');
  const fromDownload = orchestrate(browser, [
    [['table_aggregate', { downloadId: first.id, column: 'amount', operation: 'sum' }]],
    (messages) => {
      assert.match(messages.at(-1).content, /该下载尚未就绪/);
      return [['table_aggregate', { downloadId: second.id, column: 'amount', operation: 'sum', outputPath: 'download-total.txt' }]];
    },
    '已保存本次下载的合计。'
  ]);
  assert.equal(status(await fromDownload.run()), 'completed');
  assert.equal(fs.readFileSync(path.join(scratch, 'download-total.txt'), 'utf8'), '18');
});

function skillDriver(appName, matches, opts = {}) {
  let opened = false;
  let queried = false;
  let search = false;
  let reads = 0;
  const events = [];
  return {
    events,
    observeDesktopContext: async () => ({
      trusted: true, isSelf: false,
      appName: search && opts.loseFocus ? 'Other App' : appName,
      focusedRole: search ? 'SearchField' : 'Button',
      windowTitle: opened ? 'Project A' : appName
    }),
    listRunningApps: async () => [appName],
    inspectAppSemanticTree: async () => {
      const labels = queried && ++reads > 1 ? matches : [];
      return { trusted: true, elements: labels.map((label, i) => ({
        ref: 'u' + (i + 1), role: 'Row', app: appName, x: 40 + 30 * i, y: 80, label, value: '', w: 12, h: 12
      })) };
    },
    pressKey: async (key) => { events.push(key); search = true; },
    pasteTextNonDestructive: async (text, signal, check) => {
      signal.throwIfAborted();
      assert.equal(await check(), true);
      events.push('search:' + text);
      queried = true;
    },
    pressVerifiedElement: async (_name, ref, expected) => {
      events.push('verified:' + ref + ':' + expected);
      if (opts.stale) return false;
      opened = true;
      search = false;
      return true;
    }
  };
}

test('5. WeChat, Lark, and DingTalk wait for an exact result and verify the opened title', async () => {
  for (const [key, appName, platform, shortcut] of [
    ['wechat', 'WeChat', 'darwin', 'cmd+f'],
    ['lark', 'Lark', 'win32', 'ctrl+k'],
    ['dingtalk', 'DingTalk', 'darwin', 'cmd+f']
  ]) {
    const driver = skillDriver(appName, ['Project AB', 'Project A']);
    const result = await runVerifiedMessagingSkill(key, 'Project A', driver, new AbortController().signal, platform);
    assert.equal(result.ok, true, result.text);
    assert.deepEqual(driver.events, [shortcut, 'search:Project A', 'verified:u2:Project A']);
  }
});

test('5. same-name matches and a stale result cannot open a different item', async () => {
  const same = skillDriver('WeChat', ['Project A', 'Project A']);
  const result = await runVerifiedMessagingSkill('wechat', 'Project A', same, new AbortController().signal, 'darwin');
  assert.equal(result.ok, false);
  assert.match(result.text, /同名/);
  assert.equal(same.events.some((event) => event.startsWith('verified:')), false);

  const stale = skillDriver('Lark', ['Project A'], { stale: true });
  const fail = await runVerifiedMessagingSkill('lark', 'Project A', stale, new AbortController().signal, 'darwin');
  assert.equal(fail.ok, false);
  assert.match(fail.text, /发生变化/);
  assert.equal(stale.events.includes('enter'), false);
});

function weChatDriver({ ambiguous = false, interrupted = false } = {}) {
  const recipient = '测试联系人';
  const text = '你几点下班？';
  let searchFocused = false;
  let searchValue;
  let header;
  let draft;
  let sends = 0;
  let dispatches = 0;
  const block = (label, x, y) => ({ text: label, x, y, w: 52, h: 14, confidence: 0.99 });
  const events = [];
  return {
    events, recipient, text,
    get sends() { return sends; },
    get dispatches() { return dispatches; },
    set header(value) { header = value; },
    focusMacBundle: async (bundle) => assert.equal(bundle, 'com.tencent.xinWeChat'),
    readWindowText: async (_bundle, floating) => ({
      windowId: floating ? 10 : 9, primaryWindowId: 9, x: 0, y: 0, width: 900, height: 700, searchFocused, searchValue,
      blocks: floating ? [block('联系人', 140, 80), block(recipient, 140, 120),
        ...(ambiguous ? [block(recipient, 140, 173)] : []), block('搜索网络结果', 140, 365), block(recipient, 140, 400)] :
        searchFocused ? [] :
        (header ? [block(header, 295, 34), block('发送', 856, 671), ...(draft ? [block(draft, 330, 614)] : []),
          ...(sends ? [block(text, 780, 555)] : [])] : [])
    }),
    keyInWindow: async (_bundle, id, key) => {
      assert.equal(id, 9);
      events.push(key);
      if (key === 'cmd+f') searchFocused = true;
      return true;
    },
    clickWindowText: async (_bundle, id, _x, y) => {
      if (y === 120) { assert.equal(id, 10); header = recipient; searchFocused = false; }
      else { assert.equal(id, 9); assert.equal(y, 611); }
      return true;
    },
    pasteTextNonDestructive: async (value, signal, _verify, dispatch) => {
      signal.throwIfAborted();
      await dispatch();
      if (searchFocused) searchValue = value;
      else draft = value;
    },
    clickVerifiedWindowText: async (_bundle, id, anchors) => {
      assert.equal(id, 9);
      assert.deepEqual(anchors.map((anchor) => anchor.text), [recipient, text, '发送']);
      assert.deepEqual([header, draft], [recipient, text]);
      dispatches++;
      draft = undefined;
      sends++;
      if (interrupted) throw new Error('Disconnected after the click');
      return true;
    }
  };
}

if (process.platform === 'darwin') {
  require('./wechat-permission-recovery.cjs')({ test, orchestrate, weChatDriver, OSDriver });
  test('5. explicit WeChat instructions send one verified message without a model call', async ({ browser }) => {
    const driver = weChatDriver();
    const mock = orchestrate(browser, [], { dependencies: { osDriver: driver }, ai: { requireApprovalForSensitive: true } });
    const session = await mock.run('auto', '你帮我在微信上给测试联系人发一句话，问她几点下班');
    assert.equal(status(session), 'completed');
    assert.deepEqual([driver.sends, driver.dispatches, session.checkpoint], [1, 1, undefined]);
    assert.match(session.messages.at(-1).content, /核对了新消息/);
  });

  test('5. a same-name WeChat result cannot be sent a message', async ({ browser }) => {
    const driver = weChatDriver({ ambiguous: true });
    const mock = orchestrate(browser, [], { dependencies: { osDriver: driver } });
    const session = await mock.run('auto', '在微信里给测试联系人发送「你几点下班？」');
    assert.equal(status(session), 'needs_verification');
    assert.equal(driver.dispatches, 0);
    assert.match(session.messages.at(-1).content, /同名/);
  });

  test('5. a disconnected WeChat send checks the receipt before resuming', async ({ browser }) => {
    const driver = weChatDriver({ interrupted: true });
    const mock = orchestrate(browser, [], { dependencies: { osDriver: driver } });
    const session = await mock.run('auto', '微信给测试联系人发：你几点下班？');
    assert.equal(status(session), 'needs_verification');
    assert.ok(session.checkpoint.weChatDispatch);
    const resumed = await mock.orchestrator.resumeTask(session.id, session.checkpoint.assistantMessageId);
    assert.equal(status(resumed), 'completed');
    assert.deepEqual([driver.sends, driver.dispatches], [1, 1]);
  });

  test('5. resuming a disconnected dispatch pins the original recipient even if the alias changes', async ({ browser }) => {
    const driver = weChatDriver({ interrupted: true });
    const mock = orchestrate(browser, [], { dependencies: { osDriver: driver } });
    const run = await mock.run('auto', '微信给测试联系人发：你几点下班？');
    const memories = [{ category: 'contact', subjectKey: 'contact.wechat.测试联系人',
      content: '微信联系人称呼「测试联系人」对应真实备注「另一位联系人」' }];
    const recovered = orchestrate(browser, [], { session: structuredClone(run), memories, dependencies: { osDriver: driver } });
    const resumed = await recovered.orchestrator.resumeTask(run.id, run.checkpoint.assistantMessageId);
    assert.equal(status(resumed), 'completed');
    assert.match(resumed.messages.at(-1).content, /测试联系人/);
    assert.doesNotMatch(resumed.messages.at(-1).content, /另一位联系人/);
    assert.deepEqual([driver.sends, driver.dispatches], [1, 1]);
  });

  const message = ['im_messenger', { action: 'send_text', app: 'wechat', recipient: '测试联系人', text: '你几点下班？' }];

  test('5. model tool recovery after a click reads the durable receipt before replanning', async ({ browser }) => {
    const driver = weChatDriver({ interrupted: true });
    let snapshot;
    const mock = orchestrate(browser, [[message, message], '已经发送。'], {
      upsertSession: (session, durable) => {
        if (durable && session.checkpoint?.imDispatches?.length && !driver.sends) snapshot = structuredClone(session);
      },
      dependencies: { osDriver: driver }
    });
    const run = await mock.run('computer_use', '确认后用微信给测试联系人发一句工作时间的问候');
    assert.deepEqual([driver.sends, driver.dispatches], [1, 1]);
    assert.equal(status(run), 'needs_verification');
    assert.equal(run.messages.at(-1).toolCalls.length, 1);
    assert.ok(snapshot?.checkpoint.actionAttempted, 'must persist before sending');
    const recovered = orchestrate(browser, ['已核对原消息。'], { session: snapshot, dependencies: { osDriver: driver } });
    const resumed = await recovered.orchestrator.resumeTask(run.id, snapshot.checkpoint.assistantMessageId);
    assert.equal(status(resumed), 'completed', resumed.messages.at(-1).content);
    assert.deepEqual([driver.sends, driver.dispatches], [1, 1]);
  });

  test('5. two same-turn IM calls reuse a verified receipt and dispatch exactly once', async ({ browser }) => {
    const driver = weChatDriver();
    const mock = orchestrate(browser, [[message], [message], '已经发好。'], { dependencies: { osDriver: driver } });
    const run = await mock.run('computer_use', '确认后用微信给测试联系人发一句工作时间的问候');
    assert.equal(status(run), 'completed', run.messages.at(-1).content);
    assert.deepEqual([driver.sends, driver.dispatches], [1, 1]);
    assert.equal(run.messages.at(-1).toolCalls[0].verification, 'receipt');
  });

  test('5. rejecting attachment approval shows the resolved destination and prevents even the first paste', async ({ browser }) => {
    const driver = weChatDriver();
    driver.header = driver.recipient;
    let pastes = 0;
    driver.pasteFilesNonDestructive = async () => { pastes++; };
    const attachment = path.join(scratch, 'cancel.pdf');
    fs.writeFileSync(attachment, 'private fixture');
    const approvals = [];
    const mock = orchestrate(browser, [
      [['im_messenger', { action: 'send_file', app: 'wechat', recipient: '项目别名', filePath: attachment, text: '请查收合同' }]],
      '已发送。'
    ], {
      dependencies: { osDriver: driver },
      memories: [{ category: 'contact', subjectKey: 'contact.wechat.项目别名',
        content: '微信联系人称呼「项目别名」对应真实备注「测试联系人」' }],
      ai: { requireApprovalForSensitive: true, confirmVerifiedDesktopMessages: true },
      onPresenceChange: ({ pendingApproval }) => {
        if (!pendingApproval) return;
        approvals.push(pendingApproval.detail);
        mock.orchestrator.resolveApproval(pendingApproval.id, false);
      }
    });
    const session = await mock.run('computer_use', '请确认文件后在微信中发给项目别名');
    assert.equal(status(session), 'needs_verification', session.messages.at(-1).content);
    assert.equal(approvals.length, 1);
    for (const expected of [attachment, driver.recipient, '请查收合同']) assert.ok(approvals[0].includes(expected), approvals[0]);
    assert.deepEqual([pastes, driver.dispatches], [0, 0]);
  });

  test('5. a verified file with a missing caption stays partial across recovery without repeating the paste', async ({ browser }) => {
    const driver = weChatDriver();
    driver.header = driver.recipient;
    const attachment = path.join(scratch, 'term.pdf');
    fs.writeFileSync(attachment, 'fixture');
    const read = driver.readWindowText;
    let pastes = 0;
    driver.readWindowText = async (...args) => {
      const frame = await read(...args);
      if (pastes) frame.blocks.push({ text: 'term.pdf', x: 780, y: 510, w: 55, h: 14, confidence: 0.99 });
      return frame;
    };
    driver.pasteFilesNonDestructive = async (files, signal, paste) => {
      assert.deepEqual(files, [attachment]);
      signal.throwIfAborted();
      await paste();
      pastes++;
    };
    driver.pasteTextNonDestructive = async () => { throw new Error('Caption editor unavailable'); };
    const mock = orchestrate(browser, [], {
      dependencies: { osDriver: driver }, ai: { requireApprovalForSensitive: false }
    });
    const session = await mock.orchestrator.sendMessage({
      sessionId: mock.session.id, prompt: '选择微信联系人', mode: 'computer_use',
      imChoice: { app: 'wechat', alias: '项目别名', resolvedName: driver.recipient,
        pendingAction: 'send_file', text: '请查收合同', filePath: attachment }
    });
    assert.equal(status(session), 'partially_completed', session.messages.at(-1).content);
    assert.match(session.messages.at(-1).content, /附言/);
    assert.equal(session.checkpoint.imDispatches[0].fileVerified, true);
    const resumed = await mock.orchestrator.resumeTask(session.id, session.checkpoint.assistantMessageId);
    assert.equal(status(resumed), 'partially_completed', resumed.messages.at(-1).content);
    assert.deepEqual([pastes, driver.dispatches], [1, 0]);
  });

  test('5. dedicated per-message confirmation still applies under full access', async ({ browser }) => {
    for (const prompt of ['微信给测试联系人发：你几点下班？', '确认后用微信给测试联系人发一句工作时间的问候']) {
      const driver = weChatDriver();
      let approvals = 0;
      const mock = orchestrate(browser, [[message], '已发送。'], {
        dependencies: { osDriver: driver },
        ai: { approvalPolicy: 'never', requireApprovalForSensitive: false, confirmVerifiedDesktopMessages: true },
        onPresenceChange: ({ pendingApproval }) => {
          if (!pendingApproval) return;
          approvals++;
          mock.orchestrator.resolveApproval(pendingApproval.id, false);
        }
      });
      const run = await mock.run('computer_use', prompt);
      assert.equal(status(run), 'needs_verification', run.messages.at(-1).content);
      assert.deepEqual([approvals,driver.dispatches], [1,0]);
    }
  });

  test('5. repeating a prompt with a pending tool dispatch reviews it under the new execution ID', async ({ browser }) => {
    const prompt = '确认后用微信给测试联系人发一句工作时间的问候';
    const driver = weChatDriver({ interrupted: true });
    const mock = orchestrate(browser, [[message], '已核对原会话。'], { dependencies: { osDriver: driver } });
    const run = await mock.run('computer_use', prompt);
    assert.equal(status(run), 'needs_verification');
    const resumed = await mock.orchestrator.sendMessage({sessionId: run.id, prompt, mode:'computer_use', executionId:'new-job'});
    assert.equal(status(resumed), 'completed', resumed.messages.at(-1).content);
    assert.equal(resumed.messages.at(-1).executionId,'new-job');
    assert.equal(resumed.messages.at(-1).toolCalls[0].args.action, 'verify_receipt');
    assert.deepEqual([driver.dispatches, driver.sends], [1,1]);
  });

  test('5. a model cannot replace a named attachment with a text message or send after a draft-only request', async ({ browser }) => {
    for (const prompt of ['用微信给测试联系人发送文件“合同.pdf”', '不要用微信给测试联系人发送消息', '请用微信给另一个人发送消息']) {
      const driver = weChatDriver();
      const mock = orchestrate(browser, [[message], '已发送。'], { dependencies: { osDriver: driver } });
      const run = await mock.run('computer_use', prompt);
      assert.equal(status(run), 'needs_verification', run.messages.at(-1).content);
      assert.deepEqual([driver.dispatches,driver.events], [0,[]]);
    }
  });

  test('5. WeChat rechecks the recipient after optional approval before dispatch', async ({ browser }) => {
    const driver = weChatDriver();
    const mock = orchestrate(browser, [], { dependencies: { osDriver: driver }, ai: { confirmVerifiedDesktopMessages: true },
      onPresenceChange: (event) => {
        if (!event.pendingApproval) return;
        assert.match(event.pendingApproval.detail, /测试联系人/);
        driver.header = '另一个联系人';
        mock.orchestrator.resolveApproval(event.pendingApproval.id, true);
      }
    });
    const session = await mock.run('auto', '用微信给测试联系人发消息：你几点下班？');
    assert.equal(status(session), 'needs_verification');
    assert.equal(driver.dispatches, 0);
    assert.match(session.messages.at(-1).content, /已变化/);
  });
}

test('6. PowerPoint tool creates editable slide XML and notes and verifies the output', async ({ browser }) => {
  const result = orchestrate(browser, [
    [['export_office_document', {
      format: 'pptx', outputPath: 'quarter-plan', title: '季度运营汇报', subtitle: '第四季度',
      slides: [
        { title: '业务回顾', bullets: ['完成年度重点项', '交付关键项目'], notes: '介绍两个交付里程碑' },
        { title: '下季度计划', bullets: ['优先优化客户反馈闭环'] }
      ]
    }]],
    '已生成演示文稿。'
  ]);
  assert.equal(status(await result.run('auto')), 'completed');
  const filePath = path.join(scratch, 'quarter-plan.pptx');
  const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
  const unzip = (entry) => zip.file(entry).async('string');
  assert.match(await unzip('ppt/slides/slide1.xml'), /季度运营汇报/);
  assert.match(await unzip('ppt/slides/slide2.xml'), /<a:t>完成年度重点项<\/a:t>/);
  assert.match(await unzip('ppt/slides/slide3.xml'), /下季度计划/);
  assert.match(await unzip('ppt/notesSlides/notesSlide2.xml'), /介绍两个交付里程碑/);
  if (process.env.PETPILOT_PPTX_FIXTURE) fs.copyFileSync(filePath, process.env.PETPILOT_PPTX_FIXTURE);
});

test('6. reply export converts Markdown headings and splits dense content across editable pages', async () => {
  const filePath = path.join(scratch, 'from-reply.pptx');
  const response = await exportMarkdownDocument({
    title: '项目复盘',
    markdown: '## 本月进展\n' + Array.from({ length: 18 }, (_, i) => '- 复盘项目 ' + (i + 1)).join('\n'),
    format: 'pptx', outputPath: filePath
  });
  assert.ok(response.ok, response.error);
  const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
  const last = await zip.file('ppt/slides/slide3.xml').async('string');
  assert.match(last, /复盘项目 18/);
  const empty = await exportMarkdownDocument({ title: '空白', markdown: '', format: 'pptx', outputPath: path.join(scratch, 'invalid.pptx') });
  assert.equal(empty.ok, false);
});

test('7. handoff, browser download and local processing complete as one verified task', async ({ browser, origin }) => {
  const original = origin + '/popup-source';
  const initial = await browser.navigate(original);
  const priorDownloads = new Set(browser.listDownloads().map((download) => download.id));
  const run = orchestrate(browser, [
    checks(file('export-total.csv'), file('export-summary.docx')),
    [['browser_control', { action: 'click_ref', ref: findRef(initial, 'Open verification window') }]],
    [['request_user_takeover', { reason: '请在弹窗完成模拟登录。', surface: 'other', nextStep: '返回原页确认登录' }]],
    [['browser_control', { action: 'snapshot' }]],
    (messages) => {
      assert.match(messages.at(-1).content, /Login returned through opener/);
      return [['browser_control', { action: 'navigate', url: origin + '/export' }]];
    },
    (messages) => [['browser_control', { action: 'click_ref', ref: findRef({ elementsText: messages.at(-1).content }, 'Download fixture CSV') }]],
    (messages) => {
      const click = messages.at(-1).content;
      const item = browser.listProfileDownloads().find((entry) => !priorDownloads.has(entry.id));
      assert.ok(item && click.includes(item.id) && click.includes(JSON.stringify(item.filePath)),
        'The browser result should provide the completed download ID and its JSON-encoded path');
      assert.equal(item.state, 'completed');
      return [['read_file', { path: item.filePath }]];
    },
    (messages) => {
      const amounts = messages.at(-1).content.trim().split('\n').slice(1).map((line) => Number(line.split(',')[1]));
      assert.deepEqual(amounts, [18]);
      return [['read_file', { path: 'export-total.csv' }]];
    },
    (messages) => {
      assert.match(messages.at(-1).content, /文件不存在/);
      return write('export-total.csv', 'count,total\n1,18\n');
    },
    () => { throw new Error('mock transport interrupted after CSV delivery'); },
    (messages) => {
      const recovery = messages.find((message) => String(message.content).includes('检查点资料'));
      assert.match(recovery.content, /export-total.csv","verifiedNow":true/);
      return [['read_file', { path: 'export-total.csv' }]];
    },
    (messages) => {
      assert.match(messages.at(-1).content, /1,18/);
      return [['read_file', { path: 'export-summary.docx' }]];
    },
    (messages) => {
      assert.match(messages.at(-1).content, /文件不存在/);
      return [['export_office_document', {
        title: '下载报告汇总', markdown: '# 核验结果\n\n报表总计 18。', format: 'docx', outputPath: 'export-summary.docx'
      }]];
    },
    '已生成汇总与 Word 报告。'
  ]);
  const paused = await run.run('computer_use', '下载测试报表并计算汇总');
  assert.equal(status(paused), 'awaiting_user');
  const popup = await until(() => browser.getState().tabs.find((tab) => tab.url === origin + '/popup-child'), 'No login popup');
  const popupWindow = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === popup.url);
  await popupWindow.webContents.executeJavaScript('document.querySelector("button").click()');
  await until(() => browser.getState().url === original, 'Did not return to report');
  const interrupted = await run.orchestrator.resumeTask(paused.id, paused.checkpoint.assistantMessageId);
  assert.equal(status(interrupted), 'failed');
  assert.match(interrupted.messages.at(-1).content, /mock transport interrupted after CSV delivery/);
  interrupted.checkpoint = JSON.parse(JSON.stringify(interrupted.checkpoint));
  // Simulate a crash after the file write, before its operation result reached the journal.
  interrupted.checkpoint.recentActions.at(-1).status = 'pending';
  const complete = await run.orchestrator.resumeTask(interrupted.id, interrupted.checkpoint.assistantMessageId);
  assert.equal(status(complete), 'completed', complete.messages.at(-1).content);
  assert.equal(fs.readFileSync(path.join(scratch, 'export-total.csv'), 'utf8'), 'count,total\n1,18\n');
  const report = await inspectOfficeFile(path.join(scratch, 'export-summary.docx'), {});
  assert.ok(report.paragraphs.some(({ text }) => text.includes('报表总计 18')));
  assert.equal(browser.listDownloads().filter((item) => !priorDownloads.has(item.id)).length, 1);
});

test('7. an isolated file turn completes while a foreground browser turn waits for approval', async ({ browser, origin }) => {
  const url = origin + '/fresh-receipt';
  await browser.navigate(url);
  const foreground = orchestrate(browser, [
    [['browser_control', { action: 'click_ref', label: '发出单据', intent: 'submit' }]],
    (messages) => { assert.match(messages.at(-1).content, /拒绝/); return '取消发送。'; }
  ], { ai: { requireApprovalForSensitive: true } });
  const front = foreground.run();
  const approval = await until(() => foreground.phases.at(-1)?.pendingApproval, 'Foreground turn did not request approval');
  const workspace = fs.mkdtempSync(path.join(scratch, 'isolated-'));
  const isolatedBrowser = new SemanticBrowserEngine();
  try {
    const background = orchestrate(isolatedBrowser, [
      (_messages, tools) => {
        assert.ok(!tools.some((tool) => ['browser_control', 'desktop_app_control', 'run_shell'].includes(tool.function.name)));
        return [
          ['request_user_takeover', { reason: 'should not open the foreground UI' }],
          ['desktop_app_control', { action: 'list_apps' }],
          ['read_file', { path: [path.join(scratch, 'export-total.csv')] }],
          ['write_file', { path: '../escaped-background.txt', content: 'unsafe' }],
          ['web_search_and_read', { action: 'read_url', url: origin }]
        ];
      },
      (messages) => {
        const errors = messages.slice(-5).map(({ content }) => content);
        assert.match(errors[0], /需要在桌面端运行/);
        assert.match(errors[1], /需要在桌面端运行/);
        assert.match(errors[2], /必须是字符串/);
        assert.match(errors[3], /任务目录/);
        assert.match(errors[4], /端口不受支持/);
        return write('background-output.txt', '后台交付');
      },
      '后台文件已交付。'
    ], { workspace });
    assert.equal(status(await background.run('background')), 'completed');
    assert.equal(fs.readFileSync(path.join(workspace, 'background-output.txt'), 'utf8'), '后台交付');
    assert.equal(fs.existsSync(path.join(scratch, 'escaped-background.txt')), false);
    assert.equal(foreground.phases.at(-1).pendingApproval.id, approval.id);
    assert.equal(browser.getActiveTaskUrl(), url);
    assert.equal(isolatedBrowser.getState().open, false);
  } finally {
    foreground.orchestrator.resolveApproval(approval.id, false);
    await front;
    isolatedBrowser.destroy();
  }
});

let fixtures;
const officeFixtures = () => fixtures ??= createOfficeFixtures(path.join(scratch, 'samples'));
const readZip = async (file, part) => (await JSZip.loadAsync(fs.readFileSync(file))).file(part).async('string');

test('8. Excel edit preserves styles, both formulas and the source workbook', async () => {
  const { xlsx } = await officeFixtures();
  const original = fs.readFileSync(xlsx);
  const output = path.join(scratch, 'edited-catalog.xlsx');
  const sheet = await inspectOfficeFile(xlsx, { sheet: 'Inventory', range: 'B2:C2' });
  assert.equal(sheet.cells[0].value, 7);
  await patchOfficeFile(xlsx, output, [{ sheet: 'Inventory', cell: 'B2', expected: 7, value: 12 }]);
  assert.deepEqual(fs.readFileSync(xlsx), original);
  assert.equal(await readZip(output, 'xl/styles.xml'), await readZip(xlsx, 'xl/styles.xml'));
  assert.match(await readZip(output, 'xl/worksheets/sheet1.xml'), /r="B2" s="1"/);
  const local = await inspectOfficeFile(output, { sheet: 'Inventory', range: 'B2:C2' });
  assert.deepEqual(local.cells.map((cell) => [cell.value, cell.formula, cell.requiresRecalculation]), [[12, undefined, false], [null, 'B2*3', true]]);
  const linked = await inspectOfficeFile(output, { sheet: 'Regional', range: 'A1' });
  assert.equal(linked.cells[0].formula, 'Inventory!C2');
  assert.equal(linked.cells[0].requiresRecalculation, true);
  await assert.rejects(patchOfficeFile(xlsx, output, [{ sheet: 'Inventory', cell: 'B2', value: 99 }]), /EEXIST/);
  await assert.rejects(patchOfficeFile(xlsx, path.join(scratch, 'no-overwrite.xlsx'),
    [{ sheet: 'Inventory', cell: 'C2', value: 99 }]), /公式/);
});

test('8. Word split runs and PowerPoint template edits preserve layout and other parts', async () => {
  const { docx, pptx } = await officeFixtures();
  const editedWord = path.join(scratch, 'meeting-v2.docx');
  const editedDeck = path.join(scratch, 'briefing-v2.pptx');
  await patchOfficeFile(docx, editedWord, [{ paragraph: 1, from: 'Next review', to: 'Final review' },
    { paragraph: 2, from: 'Team A', to: 'Team B' }]);
  const word = await inspectOfficeFile(editedWord);
  assert.deepEqual(word.paragraphs.map((p) => p.text), ['Final review', 'Team B']);
  assert.match(await readZip(editedWord, 'word/document.xml'), /<w:b\/>/);
  assert.match(await readZip(editedWord, 'word/document.xml'), /<w:tbl>/);
  await patchOfficeFile(pptx, editedDeck, [{ slide: 1, paragraph: 1, from: '{{capacity}}', to: '12' }]);
  const firstSlide = await inspectOfficeFile(editedDeck, { slide: 1 });
  assert.equal(firstSlide.paragraphs[0].text, 'Planned capacity: 12');
  for (const part of ['ppt/slides/slide2.xml', 'ppt/slideMasters/slideMaster1.xml', 'ppt/notesSlides/notesSlide1.xml']) {
    assert.equal(await readZip(editedDeck, part), await readZip(pptx, part));
  }
});

test('9. result acceptance rejects disguised Office, wrong windows and stale formulas', async ({ browser }) => {
  const fake = path.join(scratch, 'fake.pptx');
  const { xlsx } = await officeFixtures();
  const output = path.join(scratch, 'for-verification.xlsx');
  const checks = await configureTaskChecks([
    { type: 'file_output', path: fake },
    { type: 'window_title', app: 'Target App', expected: 'Expected title' },
    { type: 'file_output', path: output },
    { type: 'office_content', path: output, sheet: 'Inventory', cell: 'B2', expected: 9 },
    { type: 'office_content', path: output, sheet: 'Inventory', cell: 'C2', formula: 'B2*3' },
    { type: 'office_content', path: output, sheet: 'Inventory', cell: 'C2', expected: 21 }
  ], scratch);
  fs.writeFileSync(fake, 'this is not an Office document');
  await patchOfficeFile(xlsx, output, [{ sheet: 'Inventory', cell: 'B2', value: 9 }]);
  const wrong = { observeDesktopContext: async () => ({ trusted: true, appName: 'Wrong App', windowTitle: 'Expected title' }),
    listRunningApps: async () => ['Expected title'] };
  assert.deepEqual(await verifyTaskChecks(checks, browser, wrong), [false, false, true, true, true, false]);
  const correct = { observeDesktopContext: async () => ({ trusted: true, appName: 'Target App', windowTitle: 'Expected title' }) };
  assert.deepEqual(await verifyTaskChecks(checks.slice(1, 2), browser, correct), [true]);
});

test('9. Office editing is available through the regular assistant tool and verifies output', async ({ browser }) => {
  const { docx } = await officeFixtures();
  const model = orchestrate(browser, [[['office_file', {
    action: 'patch', path: docx, outputPath: 'regular-tool.docx', edits: [{ paragraph: 2, from: 'Team A', to: 'Team C' }]
  }]], '文档已更新']);
  assert.equal(status(await model.run('auto')), 'completed');
  const result = await inspectOfficeFile(path.join(scratch, 'regular-tool.docx'));
  assert.equal(result.paragraphs[1].text, 'Team C');
});

test('9. a Word delivery rejects text with a renamed extension and can recover with the document exporter', async ({ browser }) => {
  const filePath = path.join(scratch, 'verified-word.docx');
  const content = '金额合计：41';
  const legacyCheck = await prepareFileOutput(filePath, content);
  fs.writeFileSync(filePath, content);
  assert.deepEqual(await verifyTaskChecks([legacyCheck], browser), [false]);
  await assert.rejects(configureTaskChecks([{ type: 'file_output', path: filePath, expected: content }], scratch), /office_content/);
  fs.rmSync(filePath);

  const run = orchestrate(browser, [
    write('verified-word.docx', content),
    (messages) => {
      assert.match(messages.at(-1).content, /export_office_document/);
      assert.ok(!fs.existsSync(filePath));
      return [['export_office_document', { title: '报表复核', markdown: content, format: 'docx', outputPath: 'verified-word.docx' }]];
    },
    async () => {
      const docx = await inspectOfficeFile(filePath);
      const paragraph = docx.paragraphs.find(({ text }) => text === content);
      assert.ok(paragraph, 'The total must be written as an editable Word paragraph');
      return checks({ type: 'file_output', path: 'verified-word.docx' },
        { type: 'office_content', path: 'verified-word.docx', paragraph: paragraph.index, expected: content });
    },
    '生成并核对了报表复核。'
  ]);
  const result = await run.run('computer_use', '生成可编辑的 Word 报告 verified-word.docx，包含以下正文：金额合计：41。');
  assert.equal(status(result), 'completed', result.messages.at(-1).content);
  assert.equal(result.messages.at(-1).artifacts[0], filePath);
  const docx = await inspectOfficeFile(filePath);
  assert.equal(docx.paragraphs[0].text, '报表复核');
  assert.ok(docx.paragraphs.some((paragraph) => paragraph.text === content));
});

test('10. workflow combines user parameters, one tool result and a condition in normal agent execution', async ({ browser }) => {
  const { xlsx, pptx } = await officeFixtures();
  const definition = { id: 'capacity-from-source', title: '绑定来源数值', inputs: ['source', 'deck', 'output', 'apply'], steps: [
    { id: 'values', tool: 'office_file', args: { action: 'inspect', path: { $input: 'source' }, sheet: 'Inventory', range: 'B2' } },
    { id: 'local-copy', tool: 'office_file',
      when: { value: { $input: 'apply' }, equals: true },
      args: { action: 'patch', path: { $input: 'deck' }, outputPath: { $input: 'output' },
        edits: [{ slide: 1, paragraph: 1, from: '{{capacity}}', to: { $text: [{ $step: 'values', path: ['cells', 0, 'value'] }] } }] },
      checks: [{ type: 'file_output', path: { $input: 'output' } },
        { type: 'office_content', path: { $input: 'output' }, slide: 1, paragraph: 1, expected: { $text: ['Planned capacity: ', { $step: 'values', path: ['cells', 0, 'value'] }] } }] }
  ] };
  const inputs = { source: xlsx, deck: pptx, output: path.join(scratch, 'generic-flow.pptx'), apply: true };
  const first = orchestrate(browser, [[['workflow_ops', { action: 'define', definition }]],
    [['workflow_ops', { action: 'run', workflowId: definition.id, inputs }]], '完成']);
  const result = await first.run('auto');
  assert.equal(status(result), 'completed', result.messages.at(-1).content);
  const before = fs.statSync(inputs.output).mtimeMs;
  const retry = orchestrate(browser, [[['workflow_ops', { action: 'run', workflowId: definition.id, inputs }]], '完成']);
  assert.equal(status(await retry.run('auto')), 'completed');
  assert.equal(fs.statSync(inputs.output).mtimeMs, before);
});

test('10. persisted workflow resumes only retryable reads and refuses an altered prior artifact', async ({ browser }) => {
  const store = path.join(scratch, 'runtime-resume.json');
  const output = path.join(scratch, 'committed.txt');
  const definitions = { id: 'arbitrary-steps', title: '任意步骤', inputs: ['name'],
    steps: [
      { id: 'prepare', tool: 'write_file', args: { path: { $input: 'name' } }, checks: [{ type: 'file_output', path: { $input: 'name' } }] },
      { id: 'review', tool: 'read_file', args: { path: { $step: 'prepare', path: ['filePath'] } } }
    ] };
  let firstRead = true;
  let writes = 0;
  const execution = { cwd: scratch, tools: new Set(['read_file', 'write_file']), signal: new AbortController().signal,
    verify: (checks) => verifyTaskChecks(checks, browser),
    call: async (tool, args) => {
      if (tool === 'write_file') { writes++; fs.writeFileSync(args.path, 'completed'); return { text: 'saved', data: { filePath: args.path } }; }
      if (firstRead) { firstRead = false; throw new Error('Temporary fixture interruption'); }
      return { text: fs.readFileSync(args.path, 'utf8') };
    } };
  const before = new WorkflowRuntime(store);
  before.define(definitions);
  const first = await before.run(definitions.id, { name: output }, undefined, execution);
  assert.equal(first.state, 'blocked');
  const reload = new WorkflowRuntime(store);
  const second = await reload.run(definitions.id, { name: output }, undefined, execution);
  assert.equal(second.state, 'completed');
  assert.equal(second.id, first.id);
  assert.equal(writes, 1);
  fs.writeFileSync(output, 'different content');
  assert.equal((await reload.run(definitions.id, { name: output }, undefined, execution)).state, 'blocked');
  assert.equal(writes, 1);
});

test('10. export, Excel update, PPT delivery and submission resume without repeating effects', async ({ browser, origin }) => {
  const fixture = await officeFixtures();
  const audit = { export: 0, excel: 0, deck: 0, submit: 0 };
  const store = path.join(scratch, 'cross-app-recovery.json');
  const book = path.join(scratch, 'cross-app-updated.xlsx');
  const deck = path.join(scratch, 'cross-app-summary.pptx');
  const exportPage = origin + '/export';
  const submitPage = origin + '/durable-submit?case=cross-app-flow';
  const source = origin + '/files/report.csv';
  const output = (file) => [{ type: 'file_output', path: file }];
  const definition = { id: 'cross-app-recovery', title: '导出、录入、交付并核对', steps: [
    { id: 'export', tool: 'browser_control', args: { action: 'click_ref', expectedDownloadUrl: source } },
    { id: 'excel', tool: 'office_file', args: { action: 'patch', input: fixture.xlsx, output: book,
      source: { $step: 'export', path: ['filePath'] } }, checks: [...output(book),
      { type: 'office_content', path: book, sheet: 'Inventory', cell: 'C2', formula: 'B2*3' }] },
    { id: 'deck', tool: 'office_file', args: { action: 'patch', input: fixture.pptx, output: deck },
      checks: [...output(deck), { type: 'office_content', path: deck, slide: 1, paragraph: 1, expected: 'Planned capacity: 18' }] },
    { id: 'submit', tool: 'browser_control', args: { action: 'click_ref' },
      checks: [{ type: 'page_text', url: submitPage, expected: 'Cross-app received N82' }] }
  ] };
  await browser.navigate(exportPage);
  const exportTab = browser.getActionTabId();
  const submitTab = await browser.newTab(submitPage);
  browser.switchTab(exportTab);
  const calls = { cwd: scratch, tools: new Set(['browser_control', 'office_file']), signal: new AbortController().signal,
    verify: (checks) => verifyTaskChecks(checks, browser),
    bindChecks: async (checks) => checks.map((check) => check.type === 'page_text' ? { ...check, tabId: submitTab } : check),
    anchorDownload: (url) => ({ tabId: exportTab, source: url, previousIds: browser.listDownloads().map(({ id }) => id) }),
    recoverDownload: (anchor) => browser.linkedDownload(anchor.tabId, anchor.source, new Set(anchor.previousIds), 3500, calls.signal),
    call: async (_name, args) => {
      if (args.expectedDownloadUrl) {
        audit.export++;
        await browser.clickRef(findRef(await browser.snapshot(), 'Download fixture CSV'));
        throw new Error('Interrupted after export');
      }
      if (args.output === book) {
        audit.excel++;
        assert.match(fs.readFileSync(args.source, 'utf8'), /18/);
        await patchOfficeFile(args.input, args.output, [{ sheet: 'Inventory', cell: 'B2', value: 18 }]);
        throw new Error('Interrupted after Excel write');
      }
      if (args.output === deck) {
        audit.deck++;
        assert.equal((await inspectOfficeFile(book, { sheet: 'Inventory', range: 'B2' })).cells[0].value, 18);
        await patchOfficeFile(args.input, args.output, [{ slide: 1, paragraph: 1, from: '{{capacity}}', to: '18' }]);
        return { text: 'Delivered', data: { filePath: deck } };
      }
      audit.submit++;
      browser.switchTab(submitTab);
      await browser.clickRef(findRef(await browser.snapshot(), '提交测试单'));
      throw new Error('Connection lost after submit');
    }
  };
  new WorkflowRuntime(store).define(definition);
  const run = () => new WorkflowRuntime(store).run(definition.id, {}, undefined, calls);
  try {
    assert.equal((await run()).state, 'blocked');
    assert.equal((await run()).state, 'blocked');
    assert.equal((await run()).state, 'blocked');
    assert.deepEqual(audit, { export: 1, excel: 1, deck: 1, submit: 1 });
    assert.equal((await run()).state, 'blocked', 'An unknown submit outcome does not trigger a second dispatch.');
    const page = currentContents(submitPage);
    assert.equal(await page.executeJavaScript('window.submits'), 1);
    await page.executeJavaScript('document.querySelector("#state").textContent="Cross-app received N82"');
    assert.equal((await run()).state, 'completed');
    assert.deepEqual(audit, { export: 1, excel: 1, deck: 1, submit: 1 });
    assert.equal((await inspectOfficeFile(deck, { slide: 1 })).paragraphs[0].text, 'Planned capacity: 18');
  } finally {
    browser.closeTab(submitTab);
    browser.closeTab(exportTab);
  }
});

for (const action of ['click_ref', 'wait_for_download']) {
  test(`10. ${action} recovery requires the original download, profile and every extra check`, async ({
    browser,
    origin
  }) => {
    const store = path.join(scratch, action + '-recovery.json');
    const proof = path.join(scratch, action + '-receipt.txt');
    const destination = path.join(scratch, action + '-delivered.csv');
    const source = origin + '/files/report.csv';
    await browser.navigate(origin + '/export');
    const tabId = browser.getActionTabId();
    const anchor = { tabId, source, previousIds: browser.listProfileDownloads().map(({ id }) => id) };
    const signal = new AbortController().signal;
    const recoverDownload = () =>
      browser.linkedDownload(tabId, source, new Set(anchor.previousIds), 3500, signal);
    const audit = { clicks: 0, waits: 0, writes: 0 };
    const click = async () => {
      audit.clicks++;
      await browser.clickRef(findRef(await browser.snapshot(), 'Download fixture CSV'));
    };
    let profile = 'work';
    try {
      let args = { action, expectedDownloadUrl: source };
      if (action === 'wait_for_download') {
        await click();
        args = { action, downloadId: (await recoverDownload()).id };
      }
      const workflow = {
        id: action,
        title: '下载后复核',
        steps: [
          {
            id: 'export',
            tool: 'browser_control',
            args,
            checks: [{ type: 'file_output', path: proof, expected: 'Approved R42' }]
          },
          {
            id: 'deliver',
            tool: 'write_file',
            args: { source: { $step: 'export', path: ['filePath'] } },
            checks: [{ type: 'file_output', path: destination, expected: 'id,amount\n7,18\n' }]
          }
        ]
      };
      const execution = {
        cwd: scratch,
        tools: new Set(['browser_control', 'write_file']),
        signal,
        verify: (checks) => verifyTaskChecks(checks, browser),
        binding: (_, download) => download ? profile : undefined,
        anchorDownload: () => anchor,
        recoverDownload,
        call: async (_, input) => {
          if (input.action === 'click_ref') {
            await click();
            throw new Error('Lost response after download');
          }
          if (input.action === 'wait_for_download') {
            audit.waits++;
            return { text: 'Downloaded', data: browser.getCompletedDownload(input.downloadId) };
          }
          audit.writes++;
          fs.copyFileSync(input.source, destination);
          return { text: 'Delivered' };
        }
      };
      new WorkflowRuntime(store).define(workflow);
      const run = () => new WorkflowRuntime(store).run(workflow.id, {}, undefined, execution);
      if (action === 'click_ref') {
        await assert.rejects(
          new WorkflowRuntime(store).run(workflow.id, {}, undefined, {
            ...execution,
            anchorDownload: () => undefined
          }),
          /无法绑定/
        );
        assert.equal(audit.clicks, 0);
      }
      assert.equal((await run()).state, 'blocked');
      fs.writeFileSync(proof, 'Wrong receipt');
      const pending = await run();
      assert.equal(pending.state, 'blocked', 'The download alone cannot satisfy the content check');
      assert.ok(pending.steps.export.download?.id);
      assert.equal(audit.writes, 0);
      fs.writeFileSync(proof, 'Approved R42');
      const verify = execution.verify;
      for (const missing of ['browser_download', 'file_output']) {
        execution.verify = async (checks) =>
          checks.some((check) => check.type === missing) ? [] : verify(checks);
        assert.equal((await run()).state, 'blocked', 'A missing verdict cannot count as success');
      }
      execution.verify = verify;
      profile = 'personal';
      assert.equal((await run()).state, 'blocked');
      assert.equal(audit.writes, 0);
      profile = 'work';
      assert.equal((await run()).state, 'completed');
      assert.equal((await run()).state, 'completed');
      fs.renameSync(proof, proof + '.old');
      fs.writeFileSync(proof, 'Approved R42');
      assert.equal(
        (await run()).state,
        'blocked',
        'Do not accept a replaced artifact with identical contents'
      );
      const state = JSON.parse(fs.readFileSync(store, 'utf8'));
      const legacy = state.runs[pending.id].steps.export;
      delete legacy.checks;
      delete legacy.artifacts;
      fs.writeFileSync(store, JSON.stringify(state));
      assert.equal((await run()).state, 'blocked', 'An incomplete legacy checkpoint cannot certify delivery');
      assert.deepEqual(audit, { clicks: 1, waits: Number(action === 'wait_for_download'), writes: 1 });
    } finally {
      browser.closeTab(tabId);
    }
  });
}

test('10. clicking Continue resumes the saved workflow before asking the model to plan', async ({ browser }) => {
  const id = 'saved-before-model';
  const output = path.join(scratch, 'saved-before-model.txt');
  const input = path.join(scratch, 'missing-before-resume.txt');
  const definition = { id, title: '可续跑的产物与复核', steps: [
    { id: 'deliver', tool: 'write_file', args: { path: output, content: 'retained output' },
      checks: [{ type: 'file_output', path: output, expected: 'retained output' }] },
    { id: 'review', tool: 'read_file', args: { path: input } }
  ] };
  const run = orchestrate(browser, [
    [['workflow_ops', { action: 'define', definition }]],
    [['workflow_ops', { action: 'run', workflowId: id }]],
    '等待补齐复核来源。',
    (messages) => {
      assert.match(messages.at(-1).content, /confirmed-source/);
      return '已读取补齐的来源。';
    }
  ]);
  // The stable check before the last tool call survives across the pause.
  const blocked = await run.run('auto', '执行流程，交付 saved-before-model.txt，然后复核来源。');
  assert.equal(status(blocked), 'partially_completed');
  assert.equal(blocked.checkpoint.workflow.id, id);
  const before = fs.statSync(output, { bigint: true }).mtimeNs;
  fs.writeFileSync(input, 'confirmed-source');
  const resumed = await run.orchestrator.resumeTask(blocked.id, blocked.checkpoint.assistantMessageId);
  assert.equal(status(resumed), 'completed', resumed.messages.at(-1).content);
  assert.equal(fs.statSync(output, { bigint: true }).mtimeNs, before);
});

require('./browser-binding.cjs')({ test, currentContents, orchestrate, findRef, status });
require('./handoff-receipts.cjs')({ test, orchestrate });
require('./draft-field-instructions.cjs')({ test, draftFieldInstruction: require(bundle).draftFieldInstruction,
  handoffFieldInstruction: require(bundle).handoffFieldInstruction });
require('./handoff-fields.cjs')({ test, orchestrate });
require('./handoff-readonly.cjs')({ test, orchestrate, parseTabLookup: require(bundle).parseTabLookup });
require('./handoff-conversation.cjs')({ test, orchestrate });
require('./chat-table-export.cjs')({ test, orchestrate, scratch, ...require(bundle) });
require('./tab-export.cjs')({ test, orchestrate, scratch, ...require(bundle) });
require('./tab-pagination.cjs')({ test, orchestrate, scratch, ...require(bundle) });
require('./tab-export-steering.cjs')({ test, orchestrate, scratch, ...require(bundle) });
require('./tab-export-recovery.cjs')({ test, orchestrate, scratch, ...require(bundle) });

test('11. approval shows live account and recipient, then refuses a changed destination', async ({ browser, origin }) => {
  const url = origin + '/approval';
  const snap = await browser.navigate(url);
  const args = { action: 'click_ref', ref: findRef(snap, 'Send draft fixture'), accountRef: findRef(snap, 'Account North'),
    recipientRef: findRef(snap, 'Recipient Green'), intent: 'send' };
  let pending;
  const run = orchestrate(browser, [[['browser_control', args]], (messages) => {
    assert.match(messages.at(-1).content, /对象或附件已变化/);
    return '目标发生变化';
  }], { ai: { requireApprovalForSensitive: true }, onPresenceChange: (event) => { if (event.pendingApproval) pending = event.pendingApproval; } });
  const completion = run.run();
  await until(() => pending, 'Approval never requested');
  assert.match(pending.detail, /Account North/);
  assert.match(pending.detail, /Recipient Green/);
  assert.match(pending.detail, /\/fixture-send/);
  const page = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url).webContents;
  await page.executeJavaScript('document.querySelector("#recipient").textContent="Recipient Blue"');
  run.orchestrator.resolveApproval(pending.id, true);
  assert.equal(status(await completion), 'needs_verification');
  assert.equal(await page.executeJavaScript('window.sends'), 0);
});

test('11. an approved submit cannot switch between identically labeled accounts', async ({ browser, origin }) => {
  const url = origin + '/approval';
  await browser.navigate(url);
  const page = currentContents(url);
  await page.executeJavaScript(`document.querySelector('#account').outerHTML =
    '<select id="account" aria-label="Account selector"><option value="north">Same account label</option><option value="south">Same account label</option></select>'`);
  const snapshot = await browser.snapshot();
  const account = browser.listNamedFields().find(({ label }) => label === 'Account selector');
  assert.ok(account?.ref, 'account selector was not observed');
  const args = { action: 'click_ref', ref: findRef(snapshot, 'Send draft fixture'), accountRef: account.ref, intent: 'send' };
  const run = orchestrate(browser, [[['browser_control', args]], '需要重新确认账号。'], {
    ai: { requireApprovalForSensitive: true, harnessLearningEnabled: false }
  });
  const completion = run.run();
  try {
    const approval = await until(() => run.phases.at(-1)?.pendingApproval, 'Account approval never requested');
    assert.match(approval.detail, /Same account label/);
    await page.executeJavaScript("document.querySelector('#account').value='south'");
    run.orchestrator.resolveApproval(approval.id, true);
    const result = await completion;
    assert.equal(status(result), 'needs_verification');
    assert.equal(await page.executeJavaScript('window.sends'), 0);
  } finally {
    if (run.orchestrator.isBusy()) {
      run.orchestrator.stopActiveRun();
      await completion;
    }
  }
});

test('11. an unchanged approved submit reaches the intended page exactly once', async ({ browser, origin }) => {
  const url = origin + '/approval';
  const snap = await browser.navigate(url);
  const run = orchestrate(browser, [checks({ type: 'page_text', url, expected: 'Fixture sent' }),
    [['browser_control', { action: 'click_ref', ref: findRef(snap, 'Send draft fixture') }]], '已提交'],
    { ai: { requireApprovalForSensitive: true }, onPresenceChange: (event) => {
      if (event.pendingApproval) run.orchestrator.resolveApproval(event.pendingApproval.id, true);
    } });
  assert.equal(status(await run.run()), 'completed');
  const page = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url).webContents;
  assert.equal(await page.executeJavaScript('window.sends'), 1);
});

test('11. approval binds the on-disk attachment version before upload', async ({ browser, origin }) => {
  const url = origin + '/upload-for-review';
  const snap = await browser.navigate(url);
  const input = path.join(scratch, 'approved-draft.txt');
  fs.writeFileSync(input, 'first');
  const args = { action: 'upload_files', ref: findRef(snap, 'Attachment to approve'), files: [input] };
  let pending;
  const run = orchestrate(browser, [[['browser_control', args]], (messages) => {
    assert.match(messages.at(-1).content, /附件已变化/);
    return '文件版本已变化';
  }], { ai: { requireApprovalForSensitive: true }, onPresenceChange: (event) => { if (event.pendingApproval) pending = event.pendingApproval; } });
  const completion = run.run();
  await until(() => pending, 'Upload approval never requested');
  assert.match(pending.detail, /approved-draft.txt/);
  assert.match(pending.detail, /5 字节/);
  fs.writeFileSync(input, 'other');
  const changed = new Date(Date.now() + 10000);
  fs.utimesSync(input, changed, changed);
  run.orchestrator.resolveApproval(pending.id, true);
  assert.equal(status(await completion), 'needs_verification');
  const page = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url).webContents;
  assert.equal(await page.executeJavaScript('document.querySelector("input").files.length'), 0);
});

test('10. a non-Office workflow binds live browser controls and files without a preset', async ({ browser, origin }) => {
  const input = { page: origin + '/generic-action', button: 'Run sample', output: path.join(scratch, 'generic-browser.txt') };
  const definition = { id: 'browser-and-local', title: '读取网页结果', inputs: Object.keys(input), steps: [
    { id: 'visit', tool: 'browser_control', args: { action: 'navigate', url: { $input: 'page' } } },
    { id: 'lookup', tool: 'browser_control', args: { action: 'resolve_ref', label: { $input: 'button' } } },
    { id: 'observe', tool: 'browser_control', args: { action: 'click_ref', ref: { $step: 'lookup', path: ['ref'] } },
      checks: [{ type: 'page_text', url: { $input: 'page' }, expected: 'Fixture operation confirmed' }] },
    { id: 'record', tool: 'write_file', args: { path: { $input: 'output' }, content: 'Confirmed' },
      checks: [{ type: 'file_output', path: { $input: 'output' } }] }
  ] };
  const run = orchestrate(browser, [[['workflow_ops', { action: 'define', definition }]], [['workflow_ops', {
    action: 'run', workflowId: definition.id, inputs: input
  }]], '完成']);
  assert.equal(status(await run.run()), 'completed');
  const view = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === input.page).webContents;
  assert.equal(await view.executeJavaScript('window.calls'), 1);
  assert.equal(fs.readFileSync(input.output, 'utf8'), 'Confirmed');
});

test('12. execution report deduplicates resumed turns and separates assisted work and reported mistakes', async () => {
  const task = (id, role, extra) => ({ id, role, content: id, createdAt: 100, ...extra });
  const toolCalls = [{ name: 'read_file' }];
  const records = [{ id: 'first', messages: [
    task('u1', 'user', { executionMode: 'computer_use' }),
    task('a1', 'assistant', { runStatus: 'awaiting_user', wrongAction: true, toolCalls }),
    task('u2', 'user', { executionMode: 'computer_use' }),
    task('a2', 'assistant', { runStatus: 'completed', taskOriginId: 'u1', toolCalls }),
    task('u3', 'user', {}),
    task('a3', 'assistant', { runStatus: 'completed', toolCalls }),
    task('u4', 'user', {}),
    task('a4', 'assistant', { runStatus: 'failed', toolCalls }),
    task('u5', 'user', {}),
    task('a5', 'assistant', { runStatus: 'answered' })
  ] }];
  assert.deepEqual(summarizeExecution(records, 0), {
    attempts: 3, autonomousCompleted: 1, assistedCompleted: 1, awaitingUser: 0, incomplete: 1, reportedWrongActions: 1
  });
  assert.equal(summarizeExecution(records, 101).attempts, 0);
});

if (process.env.PETPILOT_OFFICE_CLI) {
  const convert = async (input, format, outputDir) => {
    fs.mkdirSync(outputDir, { recursive: true });
    const profile = pathToFileURL(path.join(scratch, 'office-roundtrip-profile')).href;
    await promisify(execFile)(process.env.PETPILOT_OFFICE_CLI, [
      '-env:UserInstallation=' + profile, '--headless', '--convert-to', format, '--outdir', outputDir, input
    ], { timeout: 25000 });
    return path.join(outputDir, path.basename(input, path.extname(input)) + '.' + format.split(':')[0]);
  };

  test('13. real Calc reopens the edited Excel file and recalculates linked sheet formulas', async () => {
    const { xlsx } = await officeFixtures();
    const edited = path.join(scratch, 'calc-reopen.xlsx');
    await patchOfficeFile(xlsx, edited, [{ sheet: 'Inventory', cell: 'B2', value: 14 },
      { sheet: 'Inventory', cell: 'D4', value: 'new field' }]);
    const readable = await convert(edited, 'xlsx', path.join(scratch, 'actual-calc'));
    assert.equal((await inspectOfficeFile(readable, { sheet: 'Inventory', range: 'C2' })).cells[0].value, 42);
    assert.equal((await inspectOfficeFile(readable, { sheet: 'Regional', range: 'A1' })).cells[0].value, 42);
    assert.equal((await inspectOfficeFile(readable, { sheet: 'Inventory', range: 'D4' })).cells[0].value, 'new field');
  });

  test('13. real Writer and Impress open edited files and export PDF', async () => {
    const { docx, pptx } = await officeFixtures();
    const doc = path.join(scratch, 'writer-reopen.docx');
    const ppt = path.join(scratch, 'impress-reopen.pptx');
    await patchOfficeFile(docx, doc, [{ paragraph: 1, from: 'review', to: 'briefing' }]);
    await patchOfficeFile(pptx, ppt, [{ slide: 1, paragraph: 1, from: '{{capacity}}', to: '14' }]);
    for (const input of [doc, ppt]) {
      const pdf = await convert(input, 'pdf', path.join(scratch, 'real-document-reader'));
      const bytes = fs.readFileSync(pdf);
      assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
      assert.ok(bytes.length > 1000);
    }
  });

  test('13. delivery verification reopens edited slides and independently recalculates an output copy', async () => {
    const { pptx, xlsx } = await officeFixtures();
    const abort = new AbortController();
    const preview = path.join(scratch, 'qa-delivery.pdf');
    const deck = await auditOfficeDelivery(pptx, 'audit', preview, abort.signal);
    assert.equal(deck.rendered, true);
    assert.equal(deck.renderedPages, deck.pages.length);
    assert.ok(deck.pages.length > 0);
    assert.equal(fs.readFileSync(preview).subarray(0, 5).toString(), '%PDF-');
    const edit = path.join(scratch, 'qa-calc-input.xlsx');
    await patchOfficeFile(xlsx, edit, [{ sheet: 'Inventory', cell: 'B2', value: 16 }]);
    const output = path.join(scratch, 'qa-calc-output.xlsx');
    const book = await auditOfficeDelivery(edit, 'recalculate', output, abort.signal);
    assert.equal(book.calculated, true);
    assert.equal((await inspectOfficeFile(output, { sheet: 'Regional', range: 'A1' })).cells[0].value, 48);
    assert.equal((await inspectOfficeFile(edit, { sheet: 'Regional', range: 'A1' })).cells[0].requiresRecalculation, true);
  });
}

test('14. native select verifies the value and refuses ambiguous or disabled choices', async ({ browser, origin }) => {
  let snap = await browser.navigate(origin + '/precision-controls');
  const view = currentContents(origin);
  for (const option of ['North', 'East', 'missing', '']) {
    const result = await browser.selectOptionRef(findRef(snap, 'Report destination'), option);
    assert.equal(result.outcome, 'blocked');
    snap = result.snapshot;
  }
  assert.deepEqual(await view.executeJavaScript('[dest.value, changes]'), ['none', 0]);
  const result = await browser.selectOptionRef(findRef(snap, 'Report destination'), 'n2');
  assert.equal(result.outcome, 'verified');
  assert.deepEqual(await view.executeJavaScript('[dest.value, changes]'), ['n2', 1]);
});

test('14. stale browser controls and overlays emit zero hover or select events', async ({ browser, origin }) => {
  let snap = await browser.navigate(origin + '/precision-controls');
  const view = currentContents(origin);
  const oldSelect = findRef(snap, 'Report destination');
  await view.executeJavaScript('dest.setAttribute("aria-label","Different destination")');
  let result = await browser.selectOptionRef(oldSelect, 'n1');
  assert.equal(result.outcome, 'blocked');
  snap = result.snapshot;
  const button = findRef(snap, 'Show details');
  await view.executeJavaScript('document.querySelector("#cover").style.display="block"');
  result = await browser.hoverRef(button);
  assert.equal(result.outcome, 'blocked');
  assert.deepEqual(await view.executeJavaScript('[dest.value, changes, hovers]'), ['none', 0, 0]);
  await view.executeJavaScript('document.querySelector("#cover").style.display="none"');
  assert.equal((await browser.hoverRef(findRef(result.snapshot, 'Show details'))).outcome, 'dispatched');
  assert.equal(await view.executeJavaScript('hovers'), 1);
});

test('14. ARIA select targets its associated listbox and ignores unrelated options', async ({ browser, origin }) => {
  let snap = await browser.navigate(origin + '/precision-controls');
  const view = currentContents(origin);
  let result = await browser.selectOptionRef(findRef(snap, 'Pick channel'), 'Daily');
  assert.equal(result.outcome, 'dispatched');
  assert.deepEqual(await view.executeJavaScript('choiceEvents'), [0, 0]);
  snap = result.snapshot;
  result = await browser.selectOptionRef(findRef(snap, 'Pick channel'), 'Daily');
  assert.equal(result.outcome, 'dispatched');
  assert.deepEqual(await view.executeJavaScript('choiceEvents'), [0, 1]);
});

test('14. interrupted browser snapshot loses all old-public references', async ({ browser, origin }) => {
  const first = await browser.navigate(origin + '/controls');
  const firstTab = browser.getState().activeTabId;
  const secondTab = await browser.newTab(origin + '/precision-controls');
  browser.switchTab(firstTab);
  const view = BrowserWindow.getAllWindows().find((window) => window.webContents.getURL() === origin + '/controls').webContents;
  const frame = view.mainFrame;
  const execute = frame.executeJavaScript;
  frame.executeJavaScript = async function (...args) {
    browser.switchTab(secondTab);
    return execute.apply(this, args);
  };
  try {
    const current = await browser.snapshot();
    assert.equal(current.url, origin + '/precision-controls');
    assert.match(current.elementsText, /Report destination/);
    assert.doesNotMatch(current.elementsText, /Click counter/);
  }
  finally { frame.executeJavaScript = execute; }
  const result = await browser.clickRef(findRef(first, 'Click counter'));
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.snapshot.url, origin + '/precision-controls');
  assert.equal(await view.executeJavaScript('window.calls'), 0);
});

function fixtureFrame(id, bounds, dirty, scale = 1) {
  const width = bounds.width * scale;
  const height = bounds.height * scale;
  const pixels = Buffer.alloc(width * height * 4);
  const dirtyWidth = dirty?.width ?? 48;
  const dirtyHeight = dirty?.height ?? 36;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4;
      const base = dirty && x >= dirty.x && x < dirty.x + dirtyWidth && y >= dirty.y && y < dirty.y + dirtyHeight ? 220 : 35;
      pixels.fill(base, offset, offset + 3);
      pixels[offset + 3] = 255;
    }
  }
  const dataUrl = nativeImage.createFromBitmap(pixels, { width, height }).toDataURL();
  return { displayId: id, displayBounds: bounds, dataUrl, thumbnailWidth: width, thumbnailHeight: height };
}

function visualFixture() {
  const driver = new OSDriver(); // Native image crop and bitmap diff run through Electron.
  const front = { trusted: true, isSelf: false, appName: 'Test app', windowTitle: 'Fixture',
    windowId: 'window-1', focusedRole: 'TextField', focusedId: 'field-1' };
  const primary = { index: 0, id: 100, isPrimary: true, bounds: { x: 0, y: 0, width: 320, height: 240 } };
  const other = { index: 1, id: 200, isPrimary: false, bounds: { x: -320, y: -40, width: 320, height: 240 } };
  const frames = [primary, other].map(({ id, bounds }) => fixtureFrame(id, bounds));
  const calls = [];
  let controls = [];
  Object.assign(driver, {
    listDisplays: () => [primary, other],
    observeDesktopContext: async () => ({ ...front }),
    captureScreenClean: async (_windows, _res, index) => frames[index],
    captureAfterUiSettle: async (baseline, _windows, index) => ({
      shot: frames[index], diffPercent: driver.computeVisualDiffPercent(baseline, frames[index].dataUrl)
    }),
    inspectAppSemanticTree: async () => ({ trusted: true, elements: controls }),
    inspectElementAtPoint: async () => ({ ok: false, trusted: false }),
    pressVerifiedElement: async (...args) => { calls.push(['native-press', ...args]); return true; },
    click: async (...args) => { calls.push(['click', ...args]); },
    pressKey: async (...args) => { calls.push(['key', ...args]); },
    pasteTextNonDestructive: async (text, _signal, validateFocus) => {
      if (await validateFocus()) calls.push(['paste', text]);
    }
  });
  const controller = new AbortController();
  const somAnnotator = {
    annotate: async (dataUrl, b) => ({
      annotatedDataUrl: dataUrl, marksLegend: '#1 Sample target',
      marks: [{ id: 1, label: 'Sample target', x: b.x + 160, y: b.y + 120 }]
    })
  };
  const modelRouter = { isModelLikelyMultimodal: () => true,
    locateTargetOnScreen: async () => ({ found: true, u: 500, v: 500 }) };
  const ctx = { osDriver: driver, visualState: {}, somAnnotator, modelRouter, aiConfig: { mainModel: 'vision' },
    signal: controller.signal, onScreenAction: () => {}, getPetWindow: () => null, getWorkbenchWindow: () => null };
  const run = (action, args = {}, context = ctx) => executeBuiltinTool('visual_screen_fallback', { action, ...args }, context);
  const screenshot = async (displayIndex = 0) => (await run('screenshot', { displayIndex })).data.observationId;
  return { front, frames, calls, driver, primary, other, controller, ctx, run, screenshot,
    setControls(next) { controls = next; } };
}

test('15. visual actions bind to a run and screen, preserving negative origins and the last pixel', async () => {
  const f = visualFixture();
  const observationId = await f.screenshot(1);
  assert.equal((await f.run('click_mark', { observationId, markId: 1, displayIndex: 0 })).outcome, 'blocked');
  assert.equal((await f.run('click_mark', { observationId, markId: 1 }, { ...f.ctx, visualState: {} })).outcome, 'blocked');
  assert.equal((await f.run('click_xy', { observationId, x: null, y: 0 })).outcome, 'blocked');
  assert.equal((await f.run('click_xy', { observationId, x: 1001, y: 400, coordSpace: 'normalized_1000' })).outcome, 'blocked');
  assert.deepEqual(f.calls, []);
  const click = await f.run('click_xy', { observationId, x: 1000, y: 0, coordSpace: 'normalized_1000' });
  assert.equal(click.data.visualOutcome, 'unchanged');
  assert.deepEqual(f.calls, [['click', -1, -40, 'left', '']]);
  assert.equal((await f.run('click_xy', { observationId, x: -1, y: -40 })).outcome, 'blocked');
  const fresh = await f.screenshot(1);
  assert.equal((await f.run('click_xy', { observationId: fresh, x: -1, y: -40 })).outcome, 'blocked');
  assert.equal(f.calls.length, 1);
});

test('15. visual controls allow unrelated activity and stop when the target or display changes', async () => {
  const f = visualFixture();
  let observationId = await f.screenshot();
  f.frames[0] = fixtureFrame(f.primary.id, f.primary.bounds, { x: 12, y: 12 });
  const dispatched = await f.run('click_mark', { observationId, markId: 1 });
  assert.ok(['dispatched', 'unchanged'].includes(dispatched.data.visualOutcome));
  observationId = await f.screenshot();
  f.frames[0] = fixtureFrame(f.primary.id, f.primary.bounds, { x: 145, y: 100 });
  const moved = await f.run('hover_xy', { observationId, x: 160, y: 120 });
  assert.equal(moved.outcome, 'blocked');
  assert.match(moved.text, /附近画面已变化/);
  f.frames[0] = fixtureFrame(101, f.primary.bounds);
  assert.equal((await f.run('click_xy', { observationId, x: 190, y: 110 })).outcome, 'blocked');
  assert.equal(f.calls.length, 1);
});

test('15. a 1 Hz caret permits pointer and paste actions but structural changes stop clicks', async () => {
  const f = visualFixture();
  const target = { x: 160, y: 120, label: 'Search', role: 'TextField', source: 'ax' };
  f.setControls([target]);
  let hit = { ...target, trusted: true, ok: true };
  f.driver.inspectElementAtPoint = async () => hit;
  const blinkAt = (ms) => fixtureFrame(f.primary.id, f.primary.bounds, ms % 1000 < 500
    ? undefined : { x: 155, y: 106, width: 10, height: 28 });
  f.frames[0] = blinkAt(0);
  let observationId = await f.screenshot();
  f.frames[0] = blinkAt(500);
  const crop = (frame) => f.driver.cropScreen(frame, target.x, target.y, 64, 48).dataUrl;
  const blinkDiff = f.driver.computeVisualDiffPercent(crop(blinkAt(0)), crop(f.frames[0]));
  assert.ok(blinkDiff > 4 && blinkDiff <= 18, `Fixture caret difference was ${blinkDiff}%`);
  const active = await f.run('click_xy', { observationId, x: 160, y: 120 });
  assert.notEqual(active.outcome, 'blocked');
  observationId = await f.screenshot();
  f.frames[0] = blinkAt(1000);
  const pasted = await f.run('paste_text', { observationId, text: 'Blinking field' });
  assert.notEqual(pasted.outcome, 'blocked');
  assert.deepEqual(f.calls.at(-1), ['paste', 'Blinking field']);
  observationId = await f.screenshot();
  f.frames[0] = fixtureFrame(f.primary.id, f.primary.bounds, { x: 136, y: 102 });
  assert.equal((await f.run('click_xy', { observationId, x: 160, y: 120 })).outcome, 'blocked');
  observationId = await f.screenshot();
  hit = { ...hit, label: 'Delete', role: 'Button' };
  const moved = await f.run('click_xy', { observationId, x: 160, y: 120 });
  assert.equal(moved.outcome, 'blocked');
  assert.equal(f.calls.filter(([name]) => name === 'click').length, 1);
});

test('15. a floating window from another app blocks pointer actions with the original window still active', async () => {
  const f = visualFixture();
  const target = { x: 160, y: 120, label: 'Details', role: 'Button', source: 'ax' };
  f.setControls([{ ...target, app: f.front.appName }]);
  f.driver.inspectElementAtPoint = async () => ({ ...target, app: 'Floating panel', ok: true, trusted: true });
  f.driver.scroll = async () => f.calls.push(['scroll']);
  const observationId = await f.screenshot();
  const action = await f.run('click_xy', { observationId, x: 160, y: 120 });
  assert.equal(action.outcome, 'blocked');
  assert.match(action.text, /其他应用的窗口遮挡/);
  const scroll = await f.run('scroll_until_visible', {
    observationId, targetText: 'Details', direction: 'down', x: 160, y: 120
  });
  assert.equal(scroll.outcome, 'blocked');
  assert.deepEqual(f.calls, []);
});

test('15. compound visual gestures resolve fresh menu anchors, scroll only as needed, and drive one path', async () => {
  const f = visualFixture();
  const child = { x: 235, y: 110, label: 'Menu child', role: 'Button', source: 'ax' };
  const row = { x: 165, y: 115, label: 'Find row twenty', role: 'Button', source: 'ax' };
  const revealed = new Map();
  f.driver.inspectElementAtPoint = async (x, y) => ({ ...revealed.get(`${x},${y}`), ok: true, trusted: true });
  f.driver.moveMouse = async (...args) => {
    f.calls.push(['move', ...args]);
    revealed.set('235,110', child);
    f.setControls([child]);
    f.frames[0] = fixtureFrame(f.primary.id, f.primary.bounds, { x: 211, y: 92 });
  };
  const menu = await f.run('hover_and_click', { observationId: await f.screenshot(), hoverX: 160, hoverY: 120,
    hoverWaitMs: 80, subTarget: child.label });
  assert.notEqual(menu.outcome, 'blocked', menu.text);
  assert.deepEqual(f.calls, [['move', 160, 120], ['click', 235, 110, 'left', '']]);

  let scrolls = 0;
  f.driver.scroll = async () => {
    scrolls++;
    f.frames[0] = fixtureFrame(f.primary.id, f.primary.bounds, { x: scrolls * 40, y: 15 });
    if (scrolls === 4) { revealed.set('165,115', row); f.setControls([child, row]); }
  };
  const found = await f.run('scroll_until_visible', { observationId: await f.screenshot(), direction: 'down',
    targetText: row.label, x: 165, y: 115 });
  assert.equal(found.data.count, 4, found.text);
  assert.deepEqual(found.data.found, { x: 165, y: 115 });
  assert.equal(f.calls.filter(([name]) => name === 'click').length, 1);

  const path = [{ x: 50, y: 60 }, { x: 100, y: 40 }, { x: 120, y: 80 }];
  f.driver.dragPath = async (...args) => { f.calls.push(['path', ...args]); };
  const dragged = await f.run('drag_path', { observationId: found.data.observationId, points: path, durationMs: 256, modifiers: 'shift' });
  assert.notEqual(dragged.outcome, 'blocked', dragged.text);
  assert.deepEqual(f.calls.at(-1), ['path', path, 256, 'shift']);
});

test('15. an unexpected native sheet returns a structured modal hint without dismissing it', async () => {
  const f = visualFixture();
  f.driver.click = async (...args) => {
    f.calls.push(args);
    f.front.modalRole = 'AXSheet';
    f.setControls([{ role: 'Button', label: 'Cancel', ref: 'u72', x: 75, y: 85 }]);
  };
  const result = await f.run('click_mark', { observationId: await f.screenshot(), markId: 1 });
  assert.match(result.text, /\[UI_MODAL_DETECTED\].*AXSheet.*Cancel/);
  assert.equal(f.calls.length, 1);
});

test('15. scroll keeps following a narrow list when the full-display difference rounds to zero', async () => {
  const f = visualFixture();
  const row = { x: 165, y: 115, label: 'Find narrow row', role: 'Button', source: 'ax' };
  const computeDiff = f.driver.computeVisualDiffPercent.bind(f.driver);
  f.driver.computeVisualDiffPercent = (before, after) => before.startsWith('data:image/png;') ? 0 : computeDiff(before, after);
  let scrolls = 0;
  f.driver.inspectElementAtPoint = async () => ({ ...row, trusted: true, ok: scrolls === 4 });
  f.driver.scroll = async () => {
    scrolls++;
    f.frames[0] = fixtureFrame(f.primary.id, f.primary.bounds, { x: 92 + scrolls * 15, y: 85 });
    if (scrolls === 4) f.setControls([row]);
  };
  const found = await f.run('scroll_until_visible', { observationId: await f.screenshot(), direction: 'down',
    targetText: row.label, x: row.x, y: row.y });
  assert.equal(found.data?.count, 4, found.text);
  assert.deepEqual(found.data.found, { x: row.x, y: row.y });
  f.driver.scroll = async () => { scrolls++; };
  const stopped = await f.run('scroll_until_visible', { observationId: found.data.observationId, direction: 'down',
    targetText: 'Absent row', x: row.x, y: row.y });
  assert.equal(stopped.outcome, 'blocked', stopped.text);
  assert.equal(stopped.data?.count, 1);
  assert.equal(scrolls, 5);
});

test('15. delayed model grounding and human confirmation cannot click a moved target', async () => {
  const f = visualFixture();
  f.ctx.modelRouter.locateTargetOnScreen = async () => {
    f.frames[0] = fixtureFrame(f.primary.id, f.primary.bounds, { x: 145, y: 100 });
    return { found: true, u: 500, v: 500 };
  };
  const changed = await f.run('smart_click', { target: 'Ambiguous photo icon' });
  assert.equal(changed.outcome, 'blocked');
  const observationId = await f.screenshot();
  f.ctx.authorizeVisualAction = async () => { f.front.windowId = 'same-title-window-2'; };
  assert.equal((await f.run('click_mark', { observationId, markId: 1 })).outcome, 'blocked');
  assert.deepEqual(f.calls, []);
});

test('15. smart click refines a native scale crop and maps it onto a negative-origin display', async () => {
  const f = visualFixture();
  f.other.bounds = { x: -1440, y: -40, width: 660, height: 480 };
  f.frames[1] = fixtureFrame(f.other.id, f.other.bounds, undefined, 2);
  const layers = [];
  f.ctx.modelRouter.locateTargetOnScreen = async (_settings, dataUrl, _target, _signal, hasRuler) => {
    layers.push({ hasRuler, ...nativeImage.createFromDataURL(dataUrl).getSize() });
    return hasRuler ? { found: true, u: 500, v: 500, needsZoom: true }
      : { found: true, u: 1000, v: 0, confidence: 0.9 };
  };

  await f.run('smart_click', { target: 'Unlabelled icon', displayIndex: 1 });
  assert.deepEqual(layers, [{ hasRuler: true, width: 1320, height: 960 }, { hasRuler: false, width: 760, height: 560 }]);
  assert.deepEqual(f.calls, [['click', -921, 60, 'left', '']]);
});

test('15. Grounder routes images with independent model and credentials and can fall back to vision', async ({ browser }) => {
  const { orchestrator } = orchestrate(browser, []);
  const router = orchestrator.modelRouter;
  const calls = [];
  const iconFrames = [];
  let rejectGrounder = false;
  const fixture = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    calls.push({ route: request.url, authorization: request.headers.authorization,
      workspace: request.headers['x-dashscope-workspace'], model: body.model,
      image: body.messages[0].content[0].type });
    if (body.model === 'fixture-grounder' && rejectGrounder) {
      response.writeHead(503).end();
      return;
    }
    const prompt = body.messages[0].content[1].text;
    const icon = prompt.includes('Icon without text') && prompt.includes('高精度桌面');
    if (icon) iconFrames.push(nativeImage.createFromDataURL(body.messages[0].content[0].image_url.url).getSize());
    const content = request.url.startsWith('/planner') ? '{"found":true,"point":[100,200]}'
      : prompt.includes('刚刚在电脑桌面上执行了动作') ? 'Fixture UI OK'
        : icon ? '{"found":true,"point":[500,500],"confidence":0.94}' : 'Action: click(start_box=\'<|box_start|>(430,720)<|box_end|>\')';
    response.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${fixture.address().port}`;
  const cfg = { provider: 'openai', baseUrl: origin + '/planner', apiKey: 'fixture-planner-key', mainModel: 'text-only',
    workspaceId: 'fixture-workspace', visionModel: 'fixture-vision', grounderProvider: 'openai', grounderBaseUrl: origin + '/grounder',
    grounderModel: 'fixture-grounder', grounderApiKey: 'fixture-grounder-key' };
  const image = fixtureFrame(1, { x: 0, y: 0, width: 32, height: 32 }).dataUrl;
  try {
    const independent = await router.locateTargetOnScreen(cfg, image, 'Fixture icon');
    assert.deepEqual([independent.u, independent.v], [430, 720]);
    assert.equal(await router.verifyPostActionScreen(cfg, image, 'Fixture icon'), 'Fixture UI OK');
    rejectGrounder = true;
    const fallback = await router.locateTargetOnScreen(cfg, image, 'Fixture icon');
    assert.deepEqual([fallback.u, fallback.v], [100, 200]);
    assert.deepEqual(calls, [
      ...Array.from({ length: 3 }, () => ({ route: '/grounder/chat/completions', model: 'fixture-grounder',
        authorization: 'Bearer fixture-grounder-key', workspace: undefined, image: 'image_url' })),
      { route: '/planner/chat/completions', model: 'fixture-vision', authorization: 'Bearer fixture-planner-key',
        workspace: 'fixture-workspace', image: 'image_url' }
    ]);
    rejectGrounder = false;
    calls.length = 0;
    const f = visualFixture();
    Object.assign(f.primary.bounds, { width: 640, height: 480 });
    f.frames[0] = fixtureFrame(f.primary.id, f.primary.bounds, { x: 296, y: 222 });
    f.ctx.aiConfig = cfg;
    f.ctx.modelRouter = router;
    const clicked = await f.run('smart_click', { target: 'Icon without text' });
    assert.notEqual(clicked.outcome, 'blocked', clicked.text);
    assert.deepEqual(f.calls, [['click', 320, 240, 'left', '']]);
    assert.deepEqual(iconFrames, [{ width: 640, height: 480 }, { width: 380, height: 280 }]);
    assert.equal(calls.length, 3);
    assert.ok(calls.every(({ route, model, authorization }) => route === '/grounder/chat/completions' &&
      model === 'fixture-grounder' && authorization === 'Bearer fixture-grounder-key'));
  } finally {
    fixture.close();
  }
});

if (process.platform === 'darwin' && process.env.PETPILOT_TEST_NATIVE_CAPTURE === '1') {
  test('15. native capture uses in-memory JPEG frames and improves consecutive reads', async () => {
    const driver = new OSDriver();
    driver.getBinDir = () => path.join(root, 'resources', 'bin');
    const monitor = driver.listDisplays().find(({ isPrimary }) => isPrimary);
    const paths = [];
    const watcher = fs.watch(os.tmpdir(), (_event, name) => {
      if (name?.startsWith(`pilot_cap_${process.pid}_`)) paths.push(name);
    });
    const mean = (items) => items.reduce((sum, item) => sum + item, 0) / items.length;
    const sample = async (read) => {
      const times = [];
      for (let index = 0; index < 10; index++) {
        const start = performance.now();
        await read();
        times.push(performance.now() - start);
      }
      return mean(times);
    };
    try {
      const warm = await driver.captureScreenClean([], false, monitor.index, false);
      assert.equal(warm.zeroFlicker, true, 'Requires macOS 14+ and screen recording permission for the native driver');
      const file = path.join(scratch, 'legacy-capture.jpg');
      const legacyMs = await sample(async () => {
        const result = await driver.runNative(['capture-clean', String(monitor.id), '1440', file, '0'], 5500);
        assert.equal(JSON.parse(result).ok, true);
        assert.ok((await fs.promises.readFile(file)).length > 0);
        await fs.promises.unlink(file);
      });
      await wait(130);
      const observed = new Set();
      const memoryMs = await sample(async () => {
        const frame = await driver.captureScreenClean([], false, monitor.index, false, true);
        assert.equal(frame.zeroFlicker, true);
        assert.match(frame.dataUrl, /^data:image\/jpeg;base64,\/9j\//);
        observed.add(frame);
      });
      await wait(20);
      assert.deepEqual(paths, []);
      assert.ok(observed.size < 10 && observed.size >= 1);
      const savedPercent = Math.round((1 - memoryMs / legacyMs) * 100);
      console.log(JSON.stringify({ captureLegacyMeanMs: legacyMs, captureMemoryMeanMs: memoryMs, savedPercent, nativeFrames: observed.size }));
      assert.ok(savedPercent >= 40, `Average improvement ${savedPercent}% < 40%`);
    } finally {
      watcher.close();
      driver.destroy();
    }
  });
}

test('15. visual clicks reject hidden Intovo overlays and malformed model grounding', async () => {
  const f = visualFixture();
  const observationId = await f.screenshot();
  f.driver.inspectElementAtPoint = async () => ({ ok: true, trusted: true, isSelf: true });
  assert.match((await f.run('click_mark', { observationId, markId: 1 })).text, /遮挡/);
  f.ctx.modelRouter.locateTargetOnScreen = async () => ({ found: true, u: NaN, v: 100 });
  assert.equal((await f.run('smart_click', { target: 'Unknown icon' })).outcome, 'blocked');
  f.ctx.modelRouter.locateTargetOnScreen = async () => ({ found: true, markId: 9999, u: 100, v: 100 });
  assert.equal((await f.run('smart_click', { target: 'Unknown icon' })).outcome, 'blocked');
  assert.deepEqual(f.calls, []);
});

test('15. visual batches report partial progress and stop on focus changes, denial or cancellation', async () => {
  const f = visualFixture();
  let observationId = await f.screenshot();
  f.ctx.authorizeVisualAction = async (details) => {
    if (details.action === 'press_hotkey') return 'Fixture approval denied.';
  };
  const denied = await f.run('batch_actions', { observationId, steps: [
    { kind: 'paste_text', text: 'dummy' }, { kind: 'press_hotkey', hotkey: 'Enter' }
  ] });
  assert.equal(denied.outcome, 'blocked');
  assert.equal(denied.data.completed, 1);
  assert.deepEqual(f.calls, [['paste', 'dummy']]);

  observationId = await f.screenshot();
  f.ctx.authorizeVisualAction = async () => { f.front.focusedId = 'same-label-field-2'; };
  assert.equal((await f.run('paste_text', { observationId, text: 'another' })).outcome, 'blocked');
  assert.equal(f.calls.length, 1);

  observationId = await f.screenshot();
  setTimeout(() => f.controller.abort(), 30);
  await assert.rejects(f.run('batch_actions', { observationId, steps: [
    { kind: 'wait_ms', waitMs: 3000 }, { kind: 'press_hotkey', hotkey: 'Enter' }
  ] }), { name: 'AbortError' });
  assert.equal(f.calls.length, 1);
});

test('15. the normal orchestrator accepts the newest visual observation ID', async ({ browser }) => {
  const f = visualFixture();
  const run = orchestrate(browser, [
    [['visual_screen_fallback', { action: 'screenshot', displayIndex: 1 }]],
    (messages) => {
      const tool = messages.filter((message) => message.role === 'tool').at(-1);
      const observationId = tool.content.match(/observationId=([a-f0-9-]+)/)?.[1];
      assert.ok(observationId);
      return [['visual_screen_fallback', { action: 'click_mark', observationId, markId: 1 }]];
    },
    '已点击，尚待核对回执。'
  ], { dependencies: { osDriver: f.driver, somAnnotator: f.ctx.somAnnotator } });
  run.orchestrator.modelRouter.isModelLikelyMultimodal = () => true;
  await run.run();
  assert.deepEqual(f.calls, [['click', -160, 80, 'left', '']]);
  assert.equal(run.session.screenActions.length, 2);
});

test('15. marked visual submissions require real orchestrator approval and revalidate before input', async ({ browser }) => {
  const f = visualFixture();
  f.driver.inspectElementAtPoint = async (x, y) => ({ ok: true, trusted: true, app: f.front.appName,
    label: 'Send fixture', role: 'Button', x, y });
  let pending;
  const run = orchestrate(browser, [
    [['visual_screen_fallback', { action: 'screenshot' }]],
    (messages) => {
      const observationId = messages.filter((message) => message.role === 'tool').at(-1)
        .content.match(/observationId=([a-f0-9-]+)/)?.[1];
      return [['visual_screen_fallback', { action: 'click_mark', observationId, markId: 1 }]];
    },
    (messages) => {
      assert.match(messages.filter((message) => message.role === 'tool').at(-1).content, /附近画面已变化/);
      return '目标变化，测试操作未发送。';
    }
  ], {
    ai: { requireApprovalForSensitive: true },
    dependencies: { osDriver: f.driver, somAnnotator: f.ctx.somAnnotator },
    onPresenceChange: (event) => { pending ??= event.pendingApproval; }
  });
  run.orchestrator.modelRouter.isModelLikelyMultimodal = () => true;
  const completion = run.run();
  await until(() => pending, 'Visual approval never requested');
  assert.match(pending.detail, /Send fixture/);
  assert.equal(f.calls.length, 0);
  f.frames[0] = fixtureFrame(f.primary.id, f.primary.bounds, { x: 145, y: 100 });
  run.orchestrator.resolveApproval(pending.id, true);
  await completion;
  assert.equal(f.calls.length, 0);
});

test('15. desktop semantic press rejects stale refs and same-title window swaps', async () => {
  const f = visualFixture();
  const action = (name, selector) => executeBuiltinTool('desktop_app_control', { action: name, selector }, f.ctx);
  f.setControls(Array.from({ length: 4 }, (_, n) => ({ ref: 'u' + (n + 1),
    app: 'Test app', role: 'Button', label: 'Fixture ' + n, x: 80 + n * 50, y: 120, w: 40, h: 22 })));
  let snap = await action('inspect_tree');
  const old = snap.text.match(/@u[0-9]+/)[0];
  snap = await action('inspect_tree');
  const ref = snap.text.match(/@u[0-9]+/)[0];
  assert.notEqual(old, ref);
  assert.equal((await action('press_element', old)).outcome, 'blocked');
  f.front.windowId = 'window-2';
  assert.equal((await action('press_element', ref)).outcome, 'blocked');
  assert.equal(f.calls.length, 0);
  snap = await action('inspect_tree');
  await action('press_element', snap.text.match(/\[@u[0-9]+\]/)[0]);
  assert.deepEqual(f.calls, [['native-press', 'Test app', 'u1', 'Fixture 0', 'window-2']]);
});

test('16. a moved desktop field can rebind within the same window and the final value must still match', async ({ browser }) => {
  let x = 50;
  let value = 'old';
  let attempts = 0;
  const windowId = 'fixture-window';
  const osDriver = {
    observeDesktopContext: async () => ({ trusted: true, isSelf: false, appName: 'NativeFixture', windowTitle: 'Editor', windowId }),
    inspectAppSemanticTree: async () => ({ trusted: true, elements: [
      { ref: 'u1', app: 'NativeFixture', role: 'TextField', label: 'Display title', value, x, y: 10, w: 100, h: 20 }
    ] }),
    performVerifiedSemanticAction: async (node, id, action, next) => {
      assert.equal(id, windowId);
      assert.equal(node.x, 110);
      assert.equal(action, 'set_value');
      attempts++;
      value = next;
      return { ok: true, method: 'AXSetValue' };
    }
  };
  const read = [['desktop_app_control', { action: 'inspect_tree', app: 'NativeFixture' }]];
  const missing = orchestrate(browser, [
    read, [['desktop_app_control', { action: 'set_element_value', app: 'NativeFixture', selector: 'Display title' }]],
    '未写入。'
  ], { dependencies: { osDriver } });
  assert.equal((await missing.run()).messages.at(-1).toolCalls[1].status, 'error');
  assert.equal(value, 'old');
  assert.equal(attempts, 0);

  const change = () => { x = 110; return [['desktop_app_control', { action: 'set_element_value', app: 'NativeFixture', selector: '@u1', value: 'new' }]]; };
  const good = orchestrate(browser, [read, change, '已更新'], { dependencies: { osDriver } });
  assert.equal(status(await good.run()), 'completed');
  assert.equal(attempts, 1);
  const qualified = (role, value) => [['desktop_app_control', {
    action: 'set_element_value', app: 'NativeFixture', selector: `[NativeFixture · ${role}] "Display title"`, value
  }]];
  const wrongRole = orchestrate(browser, [read, qualified('Button', 'wrong'), '跳过写入。'], { dependencies: { osDriver } });
  assert.equal((await wrongRole.run()).messages.at(-1).toolCalls[1].status, 'error');
  assert.equal(value, 'new');
  const byLabel = orchestrate(browser, [read, qualified('TextField', 'qualified'), '已更新'], { dependencies: { osDriver } });
  assert.equal(status(await byLabel.run()), 'completed');
  assert.equal(value, 'qualified');
  x = 50;
  const rollback = orchestrate(browser, [read, change, () => { value = 'old'; return '已更新'; }], { dependencies: { osDriver } });
  assert.equal(status(await rollback.run()), 'needs_verification');
});

test('16. a background native action verifies against the same window without taking focus', async ({ browser }) => {
  for (const changedWindow of [false, true]) {
    let windowId = 'native-background-1';
    let pressed = 0;
    const app = 'NativeFixture';
    const osDriver = {
      observeDesktopContext: async () => ({ trusted: true, appName: 'Foreground Editor', windowId: 'current-editor' }),
      inspectBackgroundApp: async () => ({
        windowId, windowTitle: pressed ? 'Fixture receipt BG-42' : 'Fixture',
        elements: [{ ref: 'u1', app, role: 'Button', label: 'Show receipt', x: 10, y: 20, w: 60, h: 20 }]
      }),
      pressBackgroundElement: async (name, id, ref, label) => {
        assert.deepEqual([name, id, ref, label], [app, windowId, 'u1', 'Show receipt']);
        pressed++;
        return true;
      }
    };
    const run = orchestrate(browser, [
      [['desktop_app_control', { action: 'inspect_tree', app }]],
      [['desktop_app_control', { action: 'press_element', app, selector: '@u1' }]],
      checks({ type: 'window_title', app, expected: 'BG-42' }),
      () => {
        assert.equal(run.session.checkpoint.checks[0].backgroundWindowId, 'native-background-1');
        if (changedWindow) windowId = 'native-background-2';
        return '回执 BG-42。';
      }
    ], { dependencies: { osDriver } });
    const result = await run.run();
    assert.equal(pressed, 1);
    assert.equal(status(result), changedWindow ? 'needs_verification' : 'completed');
  }
});

test('16. refresh and task resume cannot resubmit the same form through another action', async ({ browser, origin }) => {
  const url = origin + '/durable-submit?case=resume';
  await browser.navigate(url);
  const clicked = [['browser_control', { action: 'click_ref', label: '提交测试单', intent: 'submit' }]];
  const run = orchestrate(browser, [
    clicked,
    [['request_user_takeover', { reason: '核对测试回执', surface: 'other', nextStep: '读取页面' }]],
    [['browser_control', { action: 'snapshot' }]],
    [['browser_control', { action: 'fill_ref', label: '单据备注', text: 'again', pressEnter: true }]],
    (messages) => {
      assert.match(messages.at(-1).content, /已拦截重复提交/);
      return '此前已经发出，不会重复提交。';
    }
  ]);
  const paused = await run.run();
  assert.equal(status(paused), 'awaiting_user');
  assert.equal(paused.checkpoint.browserEffects.length, 1);
  paused.checkpoint = JSON.parse(JSON.stringify(paused.checkpoint));
  const view = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url).webContents;
  await browser.navigate(url);
  assert.equal(await view.executeJavaScript('window.submits'), 1);
  await run.orchestrator.resumeTask(paused.id, paused.checkpoint.assistantMessageId);
  assert.equal(await view.executeJavaScript('window.submits'), 1);
  assert.equal(await view.executeJavaScript('document.querySelector("input").value'), 'fixture');
});

test('16. a new visible receipt verifies the action without a separate check', async ({ browser, origin }) => {
  const url = origin + '/fresh-receipt';
  await browser.navigate(url);
  assert.equal(await browser.verifyCheck({ type: 'page_text', url, expected: '完成回执 R-28' }), false);
  const run = orchestrate(browser, [
    [['browser_control', { action: 'click_ref', label: '发出单据', intent: 'submit',
      receipt: { text: '完成回执 R-28', url } }]],
    (messages) => {
      assert.match(messages.at(-1).content, /核验到预期回执/);
      return '已核对回执 R-28。';
    }
  ]);
  const session = await run.run();
  assert.equal(status(session), 'completed');
  const view = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url).webContents;
  assert.equal(await view.executeJavaScript('window.submits'), 1);
  const stale = orchestrate(browser, [
    [['browser_control', { action: 'click_ref', label: '发出单据', intent: 'submit',
      receipt: { text: '完成回执 R-28', url } }]],
    (messages) => {
      assert.match(messages.at(-1).content, /操作前已经存在/);
      return '已有回执，需人工核对。';
    }
  ]);
  assert.equal(status(await stale.run()), 'needs_verification');
  assert.equal(await view.executeJavaScript('window.submits'), 1);
});

test('16. an explicit success receipt rejects negation, instructions and partial IDs without changing ordinary text search', async ({ browser, origin }) => {
  const url = origin + '/explicit-receipt';
  await browser.navigate(url);
  const view = BrowserWindow.getAllWindows().find(win => win.webContents.getURL() === url).webContents;
  const examples = [
    ['未提交成功，请重试', '提交成功', false],
    ['<span>没有</span><strong>提交成功</strong>', '提交成功', false],
    ['如果提交成功，可查看记录', '提交成功', false],
    ['提交成功后请关闭窗口', '提交成功', false],
    ['Submission confirmed R-3047', 'R-304', false],
    ['Not submitted successfully', 'submitted successfully', false],
    ['提交失败，记录无效</p><p>提交成功 · 回执 R-304', '提交成功', false],
    ['提交成功 · 回执 <b>R-304</b>', 'R-304', true],
    ['Fixture submission confirmed R-304', 'Fixture submission confirmed R-304', true],
    ['提交成功 · 回执 R-304', '提交成功', true]
  ];
  for (const [html,expected,ok] of examples) {
    await view.executeJavaScript('document.body.innerHTML=' + JSON.stringify('<p>'+html+'</p>'));
    const check = { type:'page_text',url,expected };
    assert.equal(await browser.verifyCheck(check), true, 'literal search ' + html);
    assert.equal(await browser.verifyCheck(check, 'receipt'), ok, html);
  }
});

test('16. an explicit negative receipt stays unverified on resume and does not resubmit', async ({ browser, origin }) => {
  const url = origin + '/explicit-receipt';
  await browser.navigate(url);
  const call = [['browser_control', { action:'click_ref',label:'提交表单',intent:'submit',receipt:{text:'提交成功',url},timeoutMs:120 }]];
  const run = orchestrate(browser, [call,'已经提交。','继续核对原回执。','核对已有结果。']);
  const session = await run.run('computer_use','提交表单一次。');
  const view = BrowserWindow.getAllWindows().find(win => win.webContents.getURL() === url).webContents;
  assert.equal(status(session), 'needs_verification',session.messages.at(-1).content);
  assert.doesNotMatch(session.messages.at(-1).content, /已经提交/);
  assert.equal(session.checkpoint.browserEffects[0].receipt.confirmed, false);
  const review = () => run.orchestrator.resumeTask(session.id,session.checkpoint.assistantMessageId);
  assert.equal(status(await review()),'needs_verification');
  await view.executeJavaScript('document.querySelector("p").innerText="提交成功 · 回执 R-304"');
  assert.equal(status(await review()),'completed');
  assert.equal(await view.executeJavaScript('window.submitCount'),1);
});

test('16. a late receipt can verify a resumed task without dispatching again', async ({ browser, origin }) => {
  const url = origin + '/fresh-receipt';
  await browser.navigate(url);
  const run = orchestrate(browser, [
    [['browser_control', { action: 'click_ref', label: '发出单据', receipt: { text: '完成回执 R-28', url },
      intent: 'submit', timeoutMs: 100 }]],
    [['request_user_takeover', { reason: '测试用延迟回执', surface: 'other', nextStep: '重新核对同一页面' }]],
    '继续核对已有回执。'
  ]);
  const session = await run.run();
  assert.equal(status(session), 'awaiting_user');
  const saved = JSON.parse(JSON.stringify(session.checkpoint));
  assert.equal(saved.browserEffects[0].receipt.confirmed, false);
  session.checkpoint = saved;
  assert.equal((await browser.waitForText('完成回执 R-28', 1800, undefined, url)).found, true);
  assert.equal(status(await run.orchestrator.resumeTask(session.id, saved.assistantMessageId)), 'completed');
  const visible = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url).webContents;
  assert.equal(await visible.executeJavaScript('window.submits'), 1);
});

test('16. automatic field evidence is read back at task end and cannot mask a failed field', async ({ browser, origin }) => {
  const url = origin + '/form';
  const writeField = (text, label = '报告名称') => [['browser_control', { action: 'fill_ref', label, text }]];
  await browser.navigate(url);
  const expected = '需要核对的报告';
  const positive = orchestrate(browser, [writeField(expected), '已填写。']);
  assert.equal(status(await positive.run()), 'completed');
  const view = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url).webContents;
  assert.equal(await view.executeJavaScript('document.querySelector("input").value'), expected);

  const reset = orchestrate(browser, [writeField('临时值'), async () => {
    await view.executeJavaScript('document.querySelector("input").value="服务器回滚"');
    return '已填写。';
  }]);
  assert.equal(status(await reset.run()), 'needs_verification');

  const partial = orchestrate(browser, [writeField('有效值'), writeField('无法写入', '不存在的字段'), '已填写两项。']);
  assert.equal(status(await partial.run()), 'needs_verification');
});

test('16. failed browser field checks can be repaired once before completing', async ({ browser, origin }) => {
  const url = origin + '/form';
  await browser.navigate(url);
  const fill = (text) => [['browser_control', { action: 'fill_ref', label: '报告名称', text }]];
  const run = orchestrate(browser, [
    checks({ type: 'input_value', label: '报告名称', expected: '已确认名称' }),
    fill('错误名称'),
    '已填写。',
    (messages) => {
      assert.match(messages.at(-1).content, /字段读回未通过/);
      return [['browser_control', { action: 'snapshot' }]];
    },
    (messages) => {
      assert.match(messages.at(-1).content, /错误名称/);
      return fill('已确认名称');
    },
    '已核对。'
  ]);
  assert.equal(status(await run.run()), 'completed');
  assert.equal(await currentContents(origin).executeJavaScript('document.querySelector("input").value'), '已确认名称');
});

test('16. a field-write request can select an exact native option in the same turn', async ({ browser, origin }) => {
  const url = origin + '/batch-fields';
  await browser.navigate(url);
  const run = orchestrate(browser, [
    [['browser_control', { action: 'fill_ref', label: '频率', text: '每周' }]],
    '已核对频率。'
  ]);
  const result = (await run.run()).messages.at(-1);
  assert.equal(result.runStatus, 'completed');
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].status, 'done');
  assert.equal(await currentContents(origin).executeJavaScript('document.querySelector("select").value'), 'weekly');
});

test('16. a browser batch uses one tool call with native readback and emits no submit event', async ({ browser, origin }) => {
  const url = origin + '/batch-fields';
  await browser.navigate(url);
  const contents = currentContents(origin);
  await contents.executeJavaScript('window.submits=0; window.edits=0; document.addEventListener("submit", (event) => { event.preventDefault(); window.submits++ }); document.addEventListener("change", () => window.edits++)');
  const fields = [{ label: '频率', value: '每周' }, { label: '内部备注', value: '批量验收' }];
  const run = orchestrate(browser, [
    [['browser_fill_fields', { url, fields }]], '已填好并核对。'
  ]);
  const result = (await run.run()).messages.at(-1);
  assert.equal(result.runStatus, 'completed', result.content);
  assert.equal(result.toolCalls.length, 1);
  assert.match(result.toolCalls[0].result, /已填写并读回 2 个字段/);
  assert.deepEqual(await contents.executeJavaScript('[document.querySelector("select").value, document.querySelector("textarea").value, window.submits]'), ['weekly', '批量验收', 0]);
  assert.equal((await browser.fillFields(url, fields, new AbortController().signal)).outcome, 'verified');
  assert.equal(await contents.executeJavaScript('window.edits'), 2);
});

test('16. an explicit browser draft cannot submit by clicking, pressing Enter or filling and sending', async ({ browser, origin }) => {
  const url = origin + '/durable-submit?case=draft-veto';
  const run = orchestrate(browser, [
    [['browser_control', { action: 'navigate', url }]],
    [['browser_control', { action: 'fill_ref', label: '单据备注', text: '已填写的草稿' }]],
    [['browser_control', { action: 'click_ref', label: '提交测试单' }]],
    [['browser_control', { action: 'press_key', key: 'Enter' }]],
    [['browser_control', { action: 'fill_ref', label: '单据备注', text: '最终草稿', pressEnter: true }]],
    checks({ type: 'desktop_text', app: '内置受控浏览器', expected: '网页表单' }),
    checks({ type: 'input_value', label: '单据备注', expected: '最终草稿' }),
    '草稿已填写并核对。'
  ]);
  const result = (await run.run('computer_use', '只填草稿。把单据备注填成最终草稿，别提交。')).messages.at(-1);
  assert.equal(result.runStatus, 'completed');
  assert.equal(result.toolCalls.filter((call) => call.result?.includes('已拦截提交操作')).length, 2);
  assert.ok(result.toolCalls.some((call) => call.result?.includes('按草稿要求取消了回车提交')));
  assert.ok(result.toolCalls.some((call) => call.result?.includes('网页结果请使用 input_value')));
  assert.deepEqual(await currentContents(url).executeJavaScript('[document.querySelector("input").value, window.submits]'),
    ['最终草稿', 0]);
});

test('16. a malformed single-field tool call leaves the existing value intact', async ({ browser, origin }) => {
  const url = origin + '/form';
  await browser.navigate(url);
  const run = orchestrate(browser, [
    [['browser_control', { action: 'fill_ref', label: '报告名称' }]],
    '缺少字段值。'
  ]);
  const result = (await run.run()).messages.at(-1);
  assert.equal(result.toolCalls[0].status, 'error');
  assert.match(result.toolCalls[0].result, /需要明确的字符串参数 text/);
  assert.equal(await currentContents(origin).executeJavaScript('document.querySelector("input").value'), '十一月');
});

test('16. a draft preserves declared fields and verifies the user values instead of model-chosen values', async ({ browser, origin }) => {
  const url = origin + '/draft-fields';
  const run = orchestrate(browser, [
    [['browser_control', { action: 'navigate', url }]],
    [['browser_fill_fields', { url, fields: [{ label: '频率', value: '每周' }, { label: '归属部门', value: '交付二部' }] }]],
    async (messages) => {
      assert.match(messages.at(-1).content, /保留「归属部门」原值/);
      assert.equal(await currentContents(url).executeJavaScript('document.querySelector("select").value'), 'daily');
      return [['browser_control', { action: 'fill_ref', label: '内部备注', text: '已确认' }]];
    },
    (messages) => {
      assert.match(messages.at(-1).content, /按用户原文填写为「待复核」/);
      return [['browser_fill_fields', { url, fields: [{ label: '项目编号', value: 'PX-22' }, { label: '内部备注', value: '待复核' }] }]];
    },
    checks({ type: 'input_value', label: '内部备注', expected: '已确认' }, { type: 'input_value', label: '归属部门', expected: '交付二部' },
      { type: 'page_text', expected: '每天' }),
    '已填写草稿。',
    (messages) => {
      assert.match(messages.at(-1).content, /字段读回未通过/);
      assert.match(messages.at(-1).content, /"label":"频率","expected":"每周"/);
      return [['browser_control', { action: 'select_ref', label: '频率', option: '每周' }]];
    },
    '已核对草稿。'
  ]);
  const result = await run.run('computer_use', '只填草稿。频率选每周，内部备注填待复核，项目编号填 PX-22。保留归属部门原样。不要提交。');
  assert.equal(status(result), 'completed', result.messages.at(-1).content);
  assert.deepEqual(await currentContents(url).executeJavaScript('[document.querySelector("select").value, document.querySelector("textarea").value, document.querySelector("input").value]'),
    ['weekly', '待复核', '运营部']);
});

test('16. login gates pause without focusing the browser and resume the same tab after human login', async ({ browser, origin }) => {
  const url = origin + '/takeover/login';
  const run = orchestrate(browser, [
    [['browser_control', { action: 'navigate', url }], ['browser_control', { action: 'click_ref', label: 'Finish login' }]],
    [['browser_control', { action: 'snapshot' }]],
    checks({ type: 'page_text', expected: 'Fixture account report 471' }),
    '报表编号 471。'
  ]);
  const paused = await run.run('computer_use', '读取测试站点报表编号');
  assert.equal(status(paused), 'awaiting_user');
  assert.equal(paused.checkpoint.takeoverGate.kind, 'login');
  const loginTab = paused.checkpoint.browserTabId;
  const contents = currentContents(origin);
  const target = BrowserWindow.fromWebContents(contents);
  assert.equal(target.isFocused(), false);
  assert.equal(await contents.executeJavaScript('sessionStorage.getItem("login-clicks")'), null);
  void contents.executeJavaScript('document.querySelector("button").click(); void 0;').catch(() => {});
  const deadline = Date.now() + 2000;
  while (status(paused) !== 'completed' && Date.now() < deadline) await wait(25);
  assert.equal(status(paused), 'completed');
  assert.equal(browser.getActionTabId(), loginTab);
  assert.match(paused.messages.at(-1).content, /471/);
});

test('16. a visible verification form stops a queued browser mutation before dispatch', async ({ browser, origin }) => {
  const url = origin + '/takeover/challenge';
  const run = orchestrate(browser, [
    [['browser_control', { action: 'navigate', url }], ['browser_control', { action: 'click_ref', label: 'Verify' }]]
  ]);
  assert.equal(status(await run.run()), 'awaiting_user');
  assert.equal(run.session.checkpoint.takeoverGate.kind, 'verification');
  assert.equal(await currentContents(origin).executeJavaScript('window.verificationClicks'), 0);
});

test('16. a structured takeover resumes when the observed blocker disappears in the original tab', async ({ browser, origin }) => {
  const url = origin + '/takeover/manual-review';
  const run = orchestrate(browser, [
    [['browser_control', { action: 'navigate', url }]],
    [['request_human_takeover', {
      reason: '请在测试页完成复核',
      surface: 'browser',
      resumeCondition: { blockerText: 'Waiting for manual review' }
    }]],
    [['browser_control', { action: 'snapshot' }]],
    checks({ type: 'page_text', expected: 'Manual review acknowledged' }),
    '已核验用户复核。'
  ]);
  const paused = await run.run('computer_use', '核对人工复核后的报表页面');
  assert.equal(status(paused), 'awaiting_user');
  assert.equal(paused.checkpoint.takeoverGate.kind, 'visible_blocker');
  const selected = paused.checkpoint.takeoverGate.tabId;
  const contents = currentContents(url);
  assert.ok(await contents.executeJavaScript('Boolean(document.querySelector("#manual-blocker"))'));
  await contents.executeJavaScript('document.querySelector("button").click(); void 0');
  const deadline = Date.now() + 2000;
  while (status(paused) !== 'completed' && Date.now() < deadline) await wait(25);
  assert.equal(status(paused), 'completed');
  assert.equal(browser.getActionTabId(), selected);
});

test('16. research tabs are read without switching focus and reject a reloaded document', async ({ browser, origin }) => {
  const privateTab = await browser.newTab(origin + '/takeover/report');
  let visible;
  try {
    const anchor = await until(() => browser.researchTabAnchor(privateTab), 'Research page did not settle');
    visible = await browser.newTab(origin + '/form');
    assert.match((await browser.readResearchTab(anchor))?.text ?? '', /Fixture account report 471/);
    assert.equal(browser.getActionTabId(), visible);
    browser.switchTab(privateTab);
    await browser.navigate(origin + '/takeover/report');
    const reloaded = await until(() => browser.researchTabAnchor(privateTab), 'Reloaded research page did not settle');
    assert.notEqual(reloaded.version, anchor.version);
    assert.equal(await browser.readResearchTab(anchor), undefined);
  } finally {
    browser.closeTab(privateTab);
    if (visible) browser.closeTab(visible);
  }
});

test('16. remote browser previews stay in the owner profile and mask input controls', async ({
  browser,
  origin
}) => {
  const url = origin + '/preview-redaction#first-frame';
  const id = await browser.newTab(url);
  try {
    const { profile } = await until(() => browser.researchTabAnchor(id), 'Preview page did not settle');
    const view = currentContents(url);
    const viewport = await view.executeJavaScript('({ width: innerWidth, height: innerHeight })');
    const image = await browser.captureRemotePage(id, profile);
    assert.ok(image?.length > 0 && image.length <= 250000);
    assert.ok((await browser.captureRemotePage(id, profile === 'work' ? 'test' : 'work')) === undefined);
    const picture = nativeImage.createFromBuffer(image);
    const { width, height } = picture.getSize();
    const pixel = (x, y) =>
      (Math.floor((y * height) / viewport.height) * width + Math.floor((x * width) / viewport.width)) * 4;
    const bytes = picture.toBitmap();
    const privateSample = [...bytes.subarray(pixel(55, 50), pixel(55, 50) + 3)];
    const publicSample = [...bytes.subarray(pixel(230, 50), pixel(230, 50) + 3)];
    assert.ok(privateSample.every((value) => value < 70));
    assert.ok(publicSample.every((value) => value > 190));
  } finally {
    browser.closeTab(id);
  }
});

test('16. a hidden remote preview recovers from missing frames only while owner and masks stay fixed', async ({
  browser,
  origin
}) => {
  const url = origin + '/preview-redaction#retry';
  const id = await browser.newTab(url);
  const view = currentContents(url);
  const target = BrowserWindow.fromWebContents(view);
  const capture = view.capturePage.bind(view);
  const { profile, version } = await until(
    () => browser.researchTabAnchor(id),
    'Preview page did not settle'
  );
  const measure = () =>
    view.executeJavaScript(`
    (() => {
      const { left, top, right, bottom } = document.querySelector('input').getBoundingClientRect();
      return { width: innerWidth, height: innerHeight, mask: [left, top, right, bottom] };
    })()
  `);
  const attempts = [];
  let scenario = 'recovery';
  let initial;
  let originalSize;
  let resized;
  try {
    // A hidden window can settle its client size after load. Wait for three
    // identical layout samples before simulating lost frames, without capturing one.
    let stable = 0;
    await until(async () => {
      const sample = await measure();
      const [left, top, right, bottom] = sample.mask;
      stable = JSON.stringify(initial) === JSON.stringify(sample) ? stable + 1 : 1;
      initial = sample;
      return (
        stable >= 3 &&
        sample.width > right &&
        sample.height > bottom &&
        right > left &&
        left >= 0 &&
        bottom > top &&
        top >= 0
      );
    }, 'Preview viewport and mask did not settle');
    view.capturePage = async (rect, options) => {
      attempts.push(options);
      if (scenario === 'unavailable') return nativeImage.createEmpty();
      if (scenario === 'switched') {
        const other = await browser.newTab();
        browser.switchTab(id);
        browser.closeTab(other);
        return nativeImage.createEmpty();
      }
      if (scenario === 'moved') {
        await view.executeJavaScript('document.querySelector("input").style.left = "254px"; void 0');
        return nativeImage.createEmpty();
      }
      if (scenario === 'resized') {
        originalSize = target.getContentSize();
        target.setContentSize(originalSize[0], originalSize[1] + 24);
        resized = await until(async () => {
          const after = await measure();
          return after.height > initial.height && after;
        }, 'Preview viewport did not resize');
        return nativeImage.createEmpty();
      }
      if (scenario === 'reload') {
        await view.loadURL(url);
        return nativeImage.createEmpty();
      }
      if (attempts.length === 1) throw new Error('frame unavailable');
      if (attempts.length === 2) return nativeImage.createEmpty();
      return capture(rect, options);
    };
    const image = await browser.captureRemotePage(id, profile);
    assert.ok(image?.length > 0 && image.length <= 250000, 'missing first frames should be retried');
    assert.ok(attempts.length >= 3 && attempts.length <= 5);
    assert.ok(attempts.every((options) => options?.stayHidden));
    const picture = nativeImage.createFromBuffer(image);
    const { width, height } = picture.getSize();
    const viewport = await view.executeJavaScript('({ width: innerWidth, height: innerHeight })');
    const sample =
      (Math.floor((50 * height) / viewport.height) * width + Math.floor((55 * width) / viewport.width)) * 4;
    assert.ok(
      picture
        .toBitmap()
        .subarray(sample, sample + 3)
        .every((value) => value < 70)
    );
    for (scenario of ['unavailable', 'resized', 'switched', 'moved', 'reload']) {
      attempts.length = 0;
      assert.ok((await browser.captureRemotePage(id, profile)) === undefined, 'Unexpected preview');
      if (scenario === 'unavailable') assert.ok(attempts.length >= 2 && attempts.length <= 5);
      else assert.equal(attempts.length, 1, scenario);
      if (scenario === 'resized') {
        assert.ok(resized, 'The viewport must actually resize during capture');
        assert.equal(resized.width, initial.width);
        assert.deepEqual(resized.mask, initial.mask, 'Only the viewport dimensions should change');
      }
    }
  } catch (error) {
    const current = browser.researchTabAnchor(id);
    const final = view.isDestroyed() ? undefined : await measure().catch(() => undefined);
    const diagnostics = JSON.stringify({
      scenario,
      attempts: attempts.length,
      initial,
      final,
      active: browser.getActionTabId() === id,
      sameProfile: current?.profile === profile,
      sameDocument: current?.version === version
    });
    throw new Error('Preview check failed ' + diagnostics, { cause: error });
  } finally {
    view.capturePage = capture;
    if (originalSize && !target.isDestroyed()) target.setContentSize(...originalSize);
    browser.closeTab(id);
  }
});

test('16. a browser batch preflights all fields and stops on changed controls', async ({ browser, origin }) => {
  const url = origin + '/batch-fields';
  await browser.navigate(url);
  const contents = currentContents(url);
  const edit = { label: '内部备注', value: '尚未写入' };
  const blocked = await browser.fillFields(url, [edit, { label: '频率', value: '不存在' }], new AbortController().signal);
  assert.equal(blocked.outcome, 'blocked');
  assert.equal(await contents.executeJavaScript('document.querySelector("textarea").value'), '');
  await contents.executeJavaScript('document.querySelector("select").addEventListener("change", () => { document.querySelector("textarea").disabled = true })');
  const run = orchestrate(browser, [
    [['browser_control', { action: 'fill_fields', url, fields: [{ label: '频率', value: '每周' }, edit] }]],
    '后续字段不可填写。'
  ]);
  const result = (await run.run()).messages.at(-1);
  assert.equal(result.runStatus, 'needs_verification');
  assert.match(result.toolCalls[0].result, /后续字段待处理/);
  assert.deepEqual(await contents.executeJavaScript('[document.querySelector("select").value, document.querySelector("textarea").value]'), ['weekly', '']);
});

test('16. an approved sensitive browser batch loses its authorization on same-URL reload', async ({ browser, origin }) => {
  const url = origin + '/batch-fields';
  await browser.navigate(url);
  const run = orchestrate(browser, [
    [['browser_control', { action: 'fill_fields', url, fields: [
      { label: '频率', value: '每周' }, { label: '内部备注', value: '确认支付测试' }
    ] }]], '等待核对。'
  ], { ai: { requireApprovalForSensitive: true } });
  const pending = run.run();
  const approval = await until(() => run.phases.at(-1)?.pendingApproval, 'Missing approval');
  await browser.navigate(url);
  run.orchestrator.resolveApproval(approval.id, true);
  const result = (await pending).messages.at(-1);
  assert.equal(result.runStatus, 'needs_verification');
  assert.match(result.toolCalls[0].result, /批准后目标页面/);
  assert.equal(await currentContents(url).executeJavaScript('document.querySelector("select").value'), 'daily');
});

test('16. autonomous local page health checks distinguish failures and the fixed reloaded page', async ({ browser, origin }) => {
  const url = origin + '/health-check';
  fs.writeFileSync(healthFixture, 'broken');
  await browser.navigate(url);
  const failed = orchestrate(browser, [
    [['browser_diagnostics', { url }]],
    (messages) => {
      const diagnostic = JSON.parse(messages.at(-1).content);
      assert.equal(diagnostic.status, 503);
      assert.equal(diagnostic.errors[0].kind, 'ReferenceError');
      assert.doesNotMatch(messages.at(-1).content, /private-fixture-value/);
      return checks({ type: 'browser_health', url });
    }, '页面需要修复。'
  ]);
  assert.equal(status(await failed.run()), 'needs_verification');
  const fixed = orchestrate(browser, [
    write(path.basename(healthFixture), 'fixed'),
    [['browser_control', { action: 'navigate', url }]],
    [['browser_diagnostics', { url }]],
    (messages) => {
      assert.equal(JSON.parse(messages.at(-1).content).errorCount, 0);
      return checks({ type: 'browser_health', url });
    }, '已核验修复页面。'
  ]);
  assert.equal(status(await fixed.run()), 'completed');
  const original = browser.getActionTabId();
  const other = await browser.newTab(origin + '/form');
  try {
    assert.equal(browser.readPageDiagnostics(url), undefined);
  } finally {
    browser.switchTab(original);
    browser.closeTab(other);
  }
  assert.equal(browser.readPageDiagnostics(url, original)?.errorCount, 0);
});

test('16. a new tab finishes loading before a follow-up navigation and retains its identity', async ({ browser, origin }) => {
  const original = browser.getActionTabId();
  const first = origin + '/form';
  const second = origin + '/durable-submit?case=consecutive';
  const id = await browser.newTab(first);
  try {
    const state = browser.getState();
    assert.equal(state.activeTabId, id);
    assert.equal(state.url, first);
    assert.equal(state.loading, false, 'newTab returned while the previous navigation was still finishing');
    const page = await browser.navigate(second);
    assert.equal(page.url, second);
    assert.equal(browser.getActionTabId(), id);
    assert.equal(await currentContents(second).executeJavaScript('window.submits'), 0);
  } finally {
    if (original) browser.switchTab(original);
    browser.closeTab(id);
  }
});

test('16. parallel profile tabs finish independently without taking focus from the last tab', async ({ origin }) => {
  const isolated = new SemanticBrowserEngine();
  try {
    const profiles = ['personal', 'work', 'test'];
    const ids = await Promise.all(profiles.map((profile) => isolated.newTab(origin + '/form', profile)));
    const state = isolated.getState();
    assert.equal(state.activeTabId, ids.at(-1));
    assert.equal(new Set(ids).size, profiles.length);
    for (const [index, id] of ids.entries()) {
      const tab = state.tabs.find((item) => item.id === id);
      assert.equal(tab.profile, profiles[index]);
      assert.equal(tab.loading, false);
    }
  } finally {
    isolated.destroy();
  }
});

test('16. switching away while a new tab opens does not hand the next action to another tab', async ({ origin }) => {
  const isolated = new SemanticBrowserEngine();
  try {
    const first = await isolated.newTab(origin + '/form');
    const pending = isolated.openActiveTab(origin + '/durable-submit?case=switched');
    isolated.switchTab(first);
    await assert.rejects(pending, /新标签页已切换/);
    assert.equal(isolated.getActionTabId(), first);
    assert.equal(isolated.getState().url, origin + '/form');
  } finally {
    isolated.destroy();
  }
});

test('16. ambiguous labels and a missing web key emit no input', async ({ browser, origin }) => {
  const url = origin + '/durable-submit?case=ambiguous';
  await browser.navigate(url);
  const view = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url).webContents;
  await view.executeJavaScript(`document.body.insertAdjacentHTML('beforeend','<button>提交测试单</button>');document.querySelector('input').focus();`);
  const run = orchestrate(browser, [
    [['browser_control', { action: 'click_ref', label: '提交测试单' }]],
    (messages) => {
      assert.match(messages.at(-1).content, /没有找到唯一/);
      return [['browser_control', { action: 'press_key' }]];
    },
    (messages) => {
      assert.match(messages.at(-1).content, /指定要按下的按键/);
      return '没有执行输入。';
    }
  ]);
  await run.run();
  assert.equal(await view.executeJavaScript('window.submits'), 0);
});

test('16. a batch can refresh a second HTML control only on the same tab', async ({ browser, origin }) => {
  const url = origin + '/batch-fields?case=ref-rebind';
  await browser.navigate(url);
  const initial = await until(async () => {
    const snap = await browser.snapshot();
    return snap.elementsText.includes('频率') ? snap : undefined;
  }, 'The batch controls did not become visible');
  const run = orchestrate(browser, [
    [
      ['browser_control', { action: 'select_ref', ref: findRef(initial, '频率'), option: '每周', receipt: {} }],
      ['browser_control', { action: 'fill_ref', ref: `[@${findRef(initial, '内部备注')}]`, text: '测试批次', receipt: { text: '不可见回执' } }]
    ],
    '已设置频率和备注。'
  ]);
  assert.equal(status(await run.run()), 'completed');
  const view = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url).webContents;
  assert.deepEqual(await view.executeJavaScript('[document.querySelector("select").value, document.querySelector("textarea").value]'),
    ['weekly', '测试批次']);

  const anchors = browser.captureRefAnchors();
  const old = findRef(await browser.snapshot(), '内部备注');
  const source = browser.captureRefAnchors();
  const another = await browser.newTab(url);
  try {
    await browser.snapshot();
    assert.equal(browser.rebindRef(old, source), undefined);
    assert.notEqual(anchors.tab, another);
  } finally {
    browser.closeTab(another);
  }
});

test('16. field values and option labels are verified independently of visible receipts', async ({ browser, origin }) => {
  const url = origin + '/batch-fields?case=field-proof';
  const update = [
    ['browser_control', { action: 'select_ref', label: '频率', option: '每周' }],
    ['browser_control', { action: 'fill_ref', label: '内部备注', text: '仅测试续接' }]
  ];
  const declarations = checks({ type: 'page_text', expected: '频率已更新为每周' }, { type: 'page_text', expected: '内部备注：仅测试续接' });

  await browser.navigate(url);
  const good = orchestrate(browser, [update, declarations, '已更新']);
  assert.equal(status(await good.run()), 'completed');
  assert.equal(await browser.verifyCheck({ type: 'input_value', url, label: '频率', expected: '每周' }), true);
  assert.equal(await browser.verifyCheck({ type: 'page_text', url, expected: '仅测试续接' }), false);

  await browser.navigate(url);
  const recovered = orchestrate(browser, [
    [['browser_control', { action: 'fill_ref', label: '频率', text: '不存在的选项' }]], update, '已更新'
  ]);
  const session = await recovered.run();
  assert.equal(session.messages.at(-1).toolCalls[0].status, 'error');
  assert.equal(status(session), 'completed');

  await browser.navigate(url);
  const view = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url).webContents;
  const changed = orchestrate(browser, [update, declarations, async () => {
    await view.executeJavaScript('document.querySelector("select").value = "daily"');
    return '已更新';
  }]);
  assert.equal(status(await changed.run()), 'partially_completed');
});

test('16. an observation-only finish gets one check against the original request', async ({ browser, origin }) => {
  const url = origin + '/form';
  const navigate = [['browser_control', { action: 'navigate', url }]];
  const readonly = orchestrate(browser, [navigate, '显示导出准备完毕。', (messages) => {
    assert.match(messages.at(-1).content, /执行器验收反馈/);
    return checks({ type: 'page_text', expected: '导出准备完毕' });
  }, '已核实导出准备完毕。']);
  assert.equal(status(await readonly.run()), 'completed');

  const premature = orchestrate(browser, [navigate, '已修改。', (messages) => {
    assert.match(messages.at(-1).content, /继续执行/);
    return [['browser_control', { action: 'fill_ref', label: '报告名称', text: '新月份' }]];
  }, '已核对。']);
  const result = await premature.run('computer_use', '请把报告名称改成新月份。');
  assert.equal(status(result), 'completed');
  assert.doesNotMatch(result.messages.at(-1).content, /已修改。/);

  const unsupported = orchestrate(browser, [navigate, '已修改。', '仍未执行。']);
  assert.equal(status(await unsupported.run()), 'needs_verification');

  const blocked = orchestrate(browser, [navigate, [['browser_control', { action: 'fill_ref', label: '不存在', text: '无' }]], '已更新']);
  assert.equal(status(await blocked.run()), 'needs_verification');
});

test('16. a receipt in another browser identity cannot verify or rebind the task', async ({ browser, origin }) => {
  const url = origin + '/fresh-receipt';
  await browser.switchProfile('personal');
  await browser.navigate(url);
  const run = orchestrate(browser, [
    checks({ type: 'page_text', url, expected: '完成回执 R-28' }),
    async () => {
      await browser.switchProfile('work');
      const tab = browser.getState().activeTabId;
      await browser.navigate(url);
      const view = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url &&
        win.webContents.session.getStoragePath()?.includes('browser-work'));
      assert.equal(browser.getState().activeTabId, tab);
      await view.webContents.executeJavaScript("document.querySelector('#receipt').style.opacity=1");
      return '同网址显示了回执。';
    }
  ]);
  try {
    const interrupted = await run.run();
    assert.equal(status(interrupted), 'needs_verification');
    assert.equal(interrupted.checkpoint.browserProfile, 'personal');
  } finally { await browser.switchProfile('personal'); }
});

test('16. external browser checks reject URL prefixes and hidden receipts', async ({ browser, origin }) => {
  const live = origin + '/fresh-receipt?case=external';
  await browser.navigate(live);
  const view = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === live).webContents;
  const external = new SemanticBrowserEngine();
  external.externalCdp = { client: {
    isOpen: () => true, close() {},
    async send(_method, { expression }) {
      return { result: { value: await view.executeJavaScript(expression) } };
    }
  } };
  try {
    assert.equal(await external.verifyCheck({ type: 'page_text', url: live, expected: '完成回执 R-28' }), false);
    await view.executeJavaScript("document.querySelector('#receipt').style.opacity=1");
    assert.equal(await external.verifyCheck({ type: 'page_text', url: origin + '/fresh', expected: '完成回执 R-28' }), false);
    assert.equal(await external.verifyCheck({ type: 'page_text', url: live, expected: '完成回执 R-28' }), true);
  } finally { external.destroy(); }
});

test('16. read-only browser review checks exact live table evidence and rejects a partial identifier', async ({ browser, origin }) => {
  const navigate = [['browser_control', { action: 'navigate', url: origin + '/evidence-table' }]];
  const makeReview = (answer) => ({ lines }, tools) => {
    assert.deepEqual(tools.map((tool) => tool.function.name), ['report_browser_evidence']);
    assert.ok(!lines.some(({ text }) => text.includes('HIDDEN')));
    const row = lines.find(({ text }) => text === '海棠 K-507');
    assert.ok(row);
    return { index: row.index, answer };
  };
  const goal = '读取海棠的编号并告诉我。';
  const correct = orchestrate(browser, [navigate, checks({ type: 'page_text', expected: '海棠的编号是 K-507。' }), '海棠的编号是 K-507。'],
    { browserReview: makeReview('K-507') });
  assert.equal(status(await correct.run('computer_use', goal)), 'completed');

  const truncated = orchestrate(browser, [navigate, checks({ type: 'page_text', expected: '海棠的编号是 K-50。' }), '海棠的编号是 K-50。'],
    { browserReview: makeReview('K-50') });
  assert.equal(status(await truncated.run('computer_use', goal)), 'needs_verification');
});

test('16. popup evidence is tied to its opener and must still exist after review', async ({ browser, origin }) => {
  const navigate = [['browser_control', { action: 'navigate', url: origin + '/evidence-popup' }]];
  const click = [['browser_control', { action: 'click_ref', label: '打开详情' }]];
  const response = '工作区编号是 W-671。';
  const goal = '打开详情弹窗，告诉我工作区编号。';
  const choose = ({ lines }) => ({ index: lines.find(({ text }) => text.includes('W-671')).index, answer: '工作区编号 W-671' });
  const good = orchestrate(browser, [navigate, click, response], { browserReview: choose });
  assert.equal(status(await good.run('computer_use', goal)), 'completed');
  browser.closeTab(browser.getState().activeTabId);

  const changed = orchestrate(browser, [navigate, click, response], { browserReview: async (input) => {
    const tab = browser.getState().tabs.find((item) => item.id === browser.getState().activeTabId);
    browser.switchTab(tab.openerId);
    return choose(input);
  } });
  assert.equal(status(await changed.run('computer_use', goal)), 'needs_verification');
});

test('16. only an actual new positive receipt can verify a submission and review cannot repeat it', async ({ browser, origin }) => {
  for (const scenario of ['new', 'preexisting', 'failure', 'malformed-proposal']) {
    const navigate = [['browser_control', { action: 'navigate', url: origin + '/evidence-submit?scenario=' + scenario }]];
    const click = [['browser_control', { action: 'click_ref', label: '提交表单' }]];
    let reviews = 0;
    const run = orchestrate(browser, [navigate, click, '回执编号 R-304。'], { browserReview: ({ lines }) => {
      reviews++;
      return { index: lines[0].index, answer: 'R-304',
        name: scenario === 'malformed-proposal' ? 'browser_control' : undefined, action: 'click_ref', label: '提交表单' };
    } });
    const result = await run.run('computer_use', '提交表单一次并告诉我回执编号。');
    assert.equal(status(result), scenario === 'new' ? 'completed' : 'needs_verification', scenario);
    assert.equal(reviews, ['new', 'malformed-proposal'].includes(scenario) ? 1 : 0, scenario);
    const view = BrowserWindow.getAllWindows().find((window) => window.webContents.getURL() === origin + '/evidence-submit?scenario=' + scenario).webContents;
    assert.equal(await view.executeJavaScript('window.submitCount'), 1);
  }
});

test('16. a receipt already visible before dispatch cannot pass even when registered afterwards', async ({ browser, origin }) => {
  const url = origin + '/evidence-submit?scenario=preexisting';
  const run = orchestrate(browser, [
    [['browser_control', { action: 'navigate', url }]],
    [['browser_control', { action: 'click_ref', label: '提交表单' }]],
    checks({ type: 'page_text', expected: 'R-304' }),
    '回执编号 R-304。'
  ]);
  assert.equal(status(await run.run('computer_use', '提交表单一次并告诉我回执编号。')), 'needs_verification');
});

const healthFixture = path.join(scratch, 'local-health-fixture.txt');
const server = createServer((request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (request.url === '/explicit-receipt') {
    response.end('<form><button>提交表单</button></form><p>等待提交</p><script>window.submitCount=0; document.querySelector("form").onsubmit=e=>{e.preventDefault();window.submitCount++;document.querySelector("p").innerText="未提交成功，请重试";};</script>');
    return;
  }
  if (request.url === '/evidence-table') {
    response.end('<table><tr><td>海棠</td><td>K-507</td></tr><tr><td>海蓝</td><td>K-509</td></tr></table><p style="opacity:0">HIDDEN</p>');
    return;
  }
  if (request.url === '/evidence-popup') {
    response.end('<button onclick="window.open(\'/evidence-popup-child\')">打开详情</button>');
    return;
  }
  if (request.url === '/evidence-popup-child') {
    response.end('<p>工作区编号 W-671</p>');
    return;
  }
  if (request.url?.startsWith('/evidence-submit?')) {
    const scenario = new URL(request.url, 'http://fixture').searchParams.get('scenario');
    const receipt = '提交成功 · 回执 R-304';
    const initial = scenario === 'preexisting' ? receipt : '等待提交';
    const final = scenario === 'failure' ? '<p>提交失败，记录无效</p><p>' + receipt + '</p>' : '<p>' + receipt + '</p>';
    response.end(`<form><button>提交表单</button></form><div id="receipt"><p>${initial}</p></div><script>window.submitCount=0; document.querySelector('form').onsubmit=e=>{e.preventDefault();window.submitCount++;document.querySelector('#receipt').innerHTML=${JSON.stringify(final)};};</script>`);
    return;
  }
  if (request.url?.split('?')[0] === '/batch-fields') {
    response.end('<select aria-label="频率"><option value="daily">每天</option><option value="weekly">每周</option></select><textarea aria-label="内部备注"></textarea>');
    return;
  }
  if (request.url === '/draft-fields') {
    response.end('<select aria-label="频率"><option value="daily">每天</option><option value="weekly">每周</option></select><textarea aria-label="内部备注"></textarea><input aria-label="归属部门" value="运营部"><input aria-label="项目编号">');
    return;
  }
  if (request.url === '/health-check') {
    const broken = fs.readFileSync(healthFixture, 'utf8') === 'broken';
    response.statusCode = broken ? 503 : 200;
    response.end(broken ? '<p>页面异常</p><script>throw new ReferenceError("private-fixture-value")</script>' : '<p>页面已恢复</p>');
    return;
  }
  if (request.url?.startsWith('/durable-submit')) {
    response.end('<form method="post" action="/result"><input aria-label="单据备注" value="fixture" required><button type="submit">提交测试单</button></form><p id="state">等待回执</p><script>const counterKey="durable"+location.search;window.submits=Number(sessionStorage.getItem(counterKey)||0);document.querySelector("form").onsubmit=e=>{e.preventDefault(); window.submits++; sessionStorage.setItem(counterKey,String(window.submits)); state.textContent="已接受，后台等待生成回执";};</script>');
    return;
  }
  if (request.url?.startsWith('/fresh-receipt')) {
    response.end('<button id="submit">发出单据</button><p id="receipt" style="opacity:0">完成回执 R-28</p><script>window.submits=0;document.querySelector("button").onclick=()=>{window.submits++;setTimeout(()=>receipt.style.opacity=1,650);};</script>');
    return;
  }
  if (request.url === '/form') {
    response.end('<label for="name">报告名称</label><input id="name" value="十一月"><p>导出准备完毕</p><div hidden>未公开回执</div>');
    return;
  }
  if (request.url === '/delayed') {
    response.end('<button id="go">生成测试报告</button><p id="state">待生成</p><script>window.calls=0; go.onclick=()=>{window.calls++;setTimeout(()=>state.textContent="报告可下载",650);};</script>');
    return;
  }
  if (request.url === '/controls') {
    response.end('<button id="act">Click counter</button><button disabled>Disabled test</button><div style="position:fixed;top:0;left:0;width:95px;height:38px;background:#ccc;z-index:2"></div><script>window.calls=0; document.querySelectorAll("button").forEach(b=>b.onclick=()=>window.calls++);</script>');
    return;
  }
  if (request.url === '/precision-controls') {
    response.end(`<label for="dest">Report destination</label><select id="dest" aria-label="Report destination">
      <option value="none">Choose</option><option value="n1">North</option><option value="n2">North</option>
      <optgroup disabled label="Unavailable"><option value="e1">East</option></optgroup></select>
      <button id="details">Show details</button>
      <div id="cover" style="display:none;position:fixed;inset:0;z-index:4;background:#ccc"></div>
      <button id="combo" role="combobox" aria-controls="owned" aria-expanded="false" aria-label="Pick channel">Pick channel</button>
      <div role="listbox"><button role="option" id="outside">Daily</button></div>
      <div id="owned" hidden role="listbox"><button role="option" id="inside">Daily</button></div>
      <script>window.changes=0;window.hovers=0;window.choiceEvents=[0,0];
      dest.onchange=()=>changes++;details.onmouseover=()=>hovers++; outside.onclick=()=>choiceEvents[0]++;
      inside.onclick=()=>choiceEvents[1]++; combo.onclick=()=>{combo.setAttribute('aria-expanded','true');owned.hidden=false;};</script>`);
    return;
  }
  if (request.url === '/takeover/manual-review') {
    response.end(`<title>Manual review</title><p id="manual-blocker">Waiting for manual review</p>
      <button onclick="document.querySelector('#manual-blocker').textContent='Manual review acknowledged';this.remove()">Complete review</button>`);
    return;
  }
  if (request.url === '/takeover/login') {
    response.end('<title>Sign in</title><h1>Sign in</h1><input type="password" aria-label="Password"><button onclick="sessionStorage.setItem(\'login-clicks\',\'1\');location.href=\'/takeover/report\'">Finish login</button>');
    return;
  }
  if (request.url === '/takeover/report') {
    response.end('<title>Report</title><p>Fixture account report 471</p>');
    return;
  }
  if (request.url === '/takeover/challenge') {
    response.end('<title>Security check</title><input autocomplete="one-time-code"><button onclick="window.verificationClicks++">Verify</button><script>window.verificationClicks=0;</script>');
    return;
  }
  if (request.url === '/preview-redaction') {
    response.end('<body style="margin:0;background:white"><input value="fixture-secret-value" style="position:absolute;left:32px;top:30px;width:125px;height:40px"><p style="margin-left:250px">Public fixture status</p></body>');
    return;
  }
  if (request.url === '/submit') {
    response.end('<form><input aria-label="测试名称" required><button>提交</button></form><script>window.submits=0; const f=document.querySelector("form"); f.onsubmit=(e)=>{e.preventDefault();submits++;}; f.onkeydown=(e)=>{if(e.key==="Enter"){e.preventDefault();f.requestSubmit();}};</script>');
    return;
  }
  if (request.url === '/attachments') {
    response.end('<input type="file" aria-label="First attachment"><input type="file" aria-label="Second attachment"><script>window.changes=[0,0];document.querySelectorAll("input").forEach((i,n)=>i.onchange=()=>changes[n]++);</script>');
    return;
  }
  if (request.url === '/popup-source') {
    response.end('<title>Report original</title><button onclick="window.open(\'/popup-child\', \'login\')">Open verification window</button><p id="result">Waiting</p><script>window.onmessage=e=>{if(e.origin===location.origin && e.data==="ready")result.textContent="Login returned through opener"}</script>');
    return;
  }
  if (request.url === '/popup-child') {
    response.end('<title>Verification tab</title><button onclick="window.opener.postMessage(\'ready\',location.origin);setTimeout(()=>window.close(),30)">Finish simulated login</button>');
    return;
  }
  if (request.url === '/export') {
    response.end('<title>Report export</title><a href="/files/report.csv" download>Download fixture CSV</a>');
    return;
  }
  if (request.url === '/files/report.csv') {
    const body = 'id,amount\n7,18\n';
    response.setHeader('Content-Type', 'text/csv');
    response.setHeader('Content-Disposition', 'attachment; filename="report.csv"');
    response.setHeader('Content-Length', Buffer.byteLength(body));
    response.end(body);
    return;
  }
  if (request.url === '/approval') {
    response.end('<button id="account" type="button">Account North</button><button id="recipient" type="button">Recipient Green</button><form method="post" action="/fixture-send"><button type="submit">Send draft fixture</button></form><p id="state">Ready</p><script>window.sends=0; document.querySelector("form").onsubmit=e=>{e.preventDefault();window.sends++;state.textContent="Fixture sent";}</script>');
    return;
  }
  if (request.url === '/generic-action') {
    response.end('<button onclick="window.calls++;document.querySelector(\'#state\').textContent=\'Fixture operation confirmed\'">Run sample</button><p id="state">Ready</p><script>window.calls=0</script>');
    return;
  }
  if (request.url === '/upload-for-review') {
    response.end('<form method="post" action="/fixture-files"><input type="file" aria-label="Attachment to approve"></form>');
    return;
  }
  response.end('<p>Fixture</p>');
});

require('./linked-documents.cjs')({ test, scratch, orchestrate, ...require(bundle) });
require('./vision-context-turn.cjs')({ test, scratch, orchestrate });
require('./ordered-lookup-turn.cjs')({ test, scratch, orchestrate });
require('./presentation-layout.cjs')({test, scratch, orchestrate, exactPresentationPages: require(bundle).exactPresentationPages, presentationBrief: require(bundle).presentationBrief, presentationRequest: require(bundle).presentationRequest, readPresentation: require(bundle).readPresentation, presentationFollowUp: require(bundle).presentationFollowUp});
require('./presentation-data.cjs')({test, scratch, orchestrate, ActionObservations: require(bundle).ActionObservations, verifyPresentationPages: require(bundle).verifyPresentationPages, readPresentation: require(bundle).readPresentation,
  buildWorkbook: require(bundle).buildWorkbook, chartFollowUp: require(bundle).chartFollowUp, presentationRequest: require(bundle).presentationRequest});
require('./presentation-turn.cjs')({test, scratch, orchestrate, inspectOfficeFile, patchOfficeFile,
  readPresentation: require(bundle).readPresentation,
  practiceReview: require(bundle).practiceReview,
  claimReview: require(bundle).claimReview, checkClaims: require(bundle).checkClaims,
  verifyPresentationPages: require(bundle).verifyPresentationPages, outlineDocuments: require(bundle).outlineDocuments,
  presentationRequest: require(bundle).presentationRequest});
require('./output-content-turn.cjs')({ test, scratch, orchestrate });
require('./steered-output-turn.cjs')({ test, scratch, orchestrate });
require('./output-repair-guard.cjs')({ test, scratch, orchestrate });
require('./local-response-turn.cjs')({ test, scratch, orchestrate });
require('./project-verification.cjs')({ test, scratch, orchestrate });
require('./project-revision-turn.cjs')({ test, scratch, orchestrate, LiveCommands });
require('./project-recovery.cjs')({ test, scratch, orchestrate });
require('./mention-turn.cjs')({test,scratch,orchestrate,DurableTasks,resolveMentionInput});
require('./source-quote-turn.cjs')({ test, scratch, orchestrate, DurableTasks, dispatchPrompt, sourceQuoteContext });
require('./review-turn.cjs')({ test, scratch, orchestrate, ...require(bundle) });
require('./quoted-recheck.cjs')({ test, scratch, orchestrate, TerminalDetails, terminalQuoteProof, checkFollowUp, chatMode });
require('./message-quote-turn.cjs')({ test, scratch, orchestrate, DurableTasks, dispatchPrompt, sourceQuoteContext, terminalQuoteProof });
require('./patch-recovery.cjs')({ test, scratch, orchestrate });
require('./queued-steering-turn.cjs')({ test, scratch, orchestrate, ...require(bundle) });
require('./live-steering.cjs')({ test, scratch, orchestrate, currentContents });
require('./background-approval.cjs')({ test, scratch, orchestrate, DurableTasks });
require('./approval-boundary.test.cjs')({ test, scratch, orchestrate });
require('./steering-retry.cjs')({ test, scratch, orchestrate, DurableTasks });
require('./queue-recovery.cjs')({ test, scratch, orchestrate, DurableTasks });
require('./checkpoint-ownership.cjs')({ test, scratch, orchestrate, DurableTasks, SemanticBrowserEngine });
require('./command-run.cjs')({ test, scratch, orchestrate, LiveCommands });
require('./plan-run.cjs')({ test, scratch, orchestrate });
require('./learned-file-output.cjs')({ test, scratch, orchestrate, HarnessMemory });
require('./document-turn.cjs')({ test, scratch, orchestrate, ...require(bundle) });
require('./manufacturing-turn.cjs')({ test, scratch, orchestrate, ...require(bundle) });
require('./cad-turn.cjs')({ test, scratch, orchestrate, ...require(bundle) });
require('./word-revision.cjs')({ test, scratch, orchestrate, officeFixtures, ...require(bundle) });

server.listen(0, '127.0.0.1', async () => {
  let browser;
  try {
    await app.whenReady();
    const origin = 'http://127.0.0.1:' + server.address().port;
    browser = new SemanticBrowserEngine();
    const stages = process.argv.filter((arg) => /^(?:[1-9]|1[0-8])$/.test(arg));
    const measurements = [];
    const selected = process.argv.includes('--harness2')
      ? [{ name: 'Harness² offline policy learning', run: () =>
          require('./harness2-runtime.cjs')({ browser, root, scratch, orchestrate, ...require(bundle) }) }]
      : process.argv.includes('--live-template')
      ? cases.filter(item => item.name.startsWith('live-template.'))
      : process.argv.includes('--live-presentation')
      ? [{ name: 'live. editable presentation with bundled inference', run: () =>
          require('./live-presentation.cjs')({ browser, root, scratch, orchestrate, ...require(bundle) }) }]
      : process.argv.includes('--live-quoted-repair')
      ? [{ name: 'live. repair a failed check with bundled inference', run: () =>
          require('./live-quoted-repair.cjs')({ browser, root, scratch, orchestrate, ...require(bundle) }) }]
      : cases;
    for (const { name, run } of selected) {
      if (stages.length && !stages.includes(name.split('.')[0])) continue;
      const started = Date.now();
      try {
        await run({ browser, origin });
        measurements.push({ task: name, result: 'pass', durationMs: Date.now() - started });
        console.log('PASS ' + name);
      } catch (error) {
        measurements.push({ task: name, result: 'fail', durationMs: Date.now() - started });
        console.error('FAIL ' + name, error);
        process.exitCode = 1;
      }
    }
    if (process.env.PETPILOT_TEST_REPORT) {
      fs.writeFileSync(process.env.PETPILOT_TEST_REPORT, JSON.stringify(measurements, null, 2));
    }
    console.log(`Computer Use results: ${measurements.filter(({ result }) => result === 'pass').length}/${measurements.length} passed`);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    try {
      browser?.destroy();
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.destroy();
      }
    } catch (error) {
      console.error('Fixture browser cleanup failed:', error);
      process.exitCode = 1;
    } finally {
      server.closeAllConnections();
      server.close();
      app.exit(process.exitCode ?? 0);
    }
  }
});
