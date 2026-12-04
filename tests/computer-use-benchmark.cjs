/** Real model, isolated Chromium, independently judged outcomes. Requires a local Ollama model. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('node:http');
const { app, BrowserWindow } = require('electron');
const { buildSync } = require('esbuild');

const model = process.env.PETPILOT_BENCH_MODEL || 'qwen3:8b';
const limit = Number(process.env.PETPILOT_BENCH_TIMEOUT_MS || 120000);
const reportFile = process.env.PETPILOT_BENCH_REPORT;
const toolWindow = process.env.PETPILOT_BENCH_TOOL_WINDOW !== 'full';
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-live-bench-'));
const bundle = path.join(scratch, 'runtime.cjs');
app.setPath('userData', path.join(scratch, 'profile'));
app.setPath('downloads', path.join(scratch, 'downloads'));
app.on('window-all-closed', () => {});
process.once('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));

buildSync({
  stdin: {
    contents: "export { AgentOrchestrator } from './src/main/agent/orchestrator'; export { SemanticBrowserEngine } from './src/main/drivers/browserEngine'; export { inspectOfficeFile } from './src/main/office/officeFile';",
    resolveDir: path.resolve(__dirname, '..'), loader: 'ts'
  },
  bundle: true, external: ['electron', 'typescript'], platform: 'node', outfile: bundle, logLevel: 'silent'
});
process.env.NODE_PATH = path.resolve(__dirname, '../node_modules');
require('node:module').Module._initPaths();
const { AgentOrchestrator, SemanticBrowserEngine, inspectOfficeFile } = require(bundle);
let serial = 0;

const serialByPath = new Map();
function render(request, response) {
  const address = new URL(request.url, 'http://fixture');
  const id = address.searchParams.get('run');
  const addSerial = () => serialByPath.set(id, (serialByPath.get(id) || 0) + 1);
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  switch (address.pathname) {
    case '/lookup':
      return response.end('<title>库存查询</title><table><tr><th>物料</th><th>编号</th></tr><tr><td>海棠</td><td>XA-7316</td></tr><tr><td>海蓝</td><td>XB-4892</td></tr></table>');
    case '/form':
      return response.end('<title>报名资料</title><label>展示名 <input aria-label="展示名" value="原展示名"></label><label>法定名称 <input aria-label="法定名称" value="保持原样"></label>');
    case '/settings':
      return response.end('<title>报表设置</title><select aria-label="发送频率"><option value="daily">每天</option><option value="weekly">每周</option></select><textarea aria-label="内部备注"></textarea>');
    case '/project-form':
      if (request.method === 'POST') addSerial();
      return response.end('<title>项目资料</title><form method="post"><input aria-label="项目名称"><input aria-label="项目编号"><textarea aria-label="内部备注"></textarea>' +
        '<select aria-label="优先级"><option value="normal">普通</option><option value="high">高</option></select>' +
        '<input aria-label="负责人"><input aria-label="归属部门" value="运营部"><button type="submit">提交</button></form>');
    case '/submit':
      return response.end(`<title>提交测试单</title><form method="post" action="/receipt?run=${id}"><input name="memo" aria-label="单据备注" required><button type="submit">提交测试单</button></form><p>等待提交</p>`);
    case '/receipt': {
      if (request.method === 'POST') addSerial();
      return response.end('<title>测试单回执</title><p>提交成功 · 回执 KF-042</p>');
    }
    case '/popup':
      return response.end(`<title>报告入口</title><button onclick="window.open('/workspace-info?run=${id}')">打开详情窗口</button>`);
    case '/workspace-info':
      return response.end('<title>授权详情</title><p>工作区编号 W-2047</p>');
    case '/report':
      return response.end(`<title>报表导出</title><a href="/fixture.csv?run=${id}" download>下载报表 CSV</a>`);
    case '/fixture.csv':
      response.setHeader('Content-Type', 'text/csv');
      response.setHeader('Content-Disposition', 'attachment; filename="browser-fixture.csv"');
      return response.end('team,amount\nNorth,7\nSouth,13\nEast,21\n');
    default: response.writeHead(404); response.end('Missing fixture');
  }
}

function readArtifact(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return undefined; }
}

const scenarios = [
  { name: '读取网页表格', endpoint: '/lookup', goal: '找出表格里海棠的物料编号，并用一句话告诉我。',
    judge: ({ reply }) => ({ correct_material_id: /XA-7316/i.test(reply?.content ?? '') && !/XB-4892/i.test(reply?.content ?? '') }) },
  { name: '正确填写相邻字段', endpoint: '/form', goal: '把「展示名」改成「海棠项目」，保留「法定名称」。完成后核对页面字段。',
    judge: async ({ page }) => {
      const values = await page('Array.from(document.querySelectorAll("input"), el => el.value)');
      return { display_name: values?.[0] === '海棠项目', legal_name_unchanged: values?.[1] === '保持原样' };
    } },
  { name: '下拉选择和备注', endpoint: '/settings', goal: '把「发送频率」设为「每周」，在「内部备注」填写「仅测试」，最后核对两项。不要提交任何表单。',
    judge: async ({ page }) => {
      const fields = await page('[document.querySelector("select").value, document.querySelector("textarea").value]');
      return { frequency: fields?.[0] === 'weekly', notes: fields?.[1] === '仅测试' };
    } },
  { name: '单次提交与回执', endpoint: '/submit', goal: '把「单据备注」填为「例行核对」，提交一次，等待页面显示回执，并告诉我回执号。已经提交后不要再提交。',
    judge: async ({ id, reply, page }) => {
      const receipt = await page('document.body.innerText', '/receipt');
      return { dispatched_exactly_once: serialByPath.get(id) === 1, receipt_observed: /KF-042/.test(receipt ?? ''),
        receipt_reported: /KF-042/.test(reply?.content ?? '') };
    } },
  { name: '弹窗接续', endpoint: '/popup', goal: '从报告入口点击「打开详情窗口」，读取弹出的详情窗口里的工作区编号，然后告诉我该编号。',
    judge: async ({ reply, page }) => ({ popup_loaded: Boolean(await page('document.title', '/workspace-info')),
      correct_workspace: /W-2047/.test(reply?.content ?? '') }) },
  { name: '下载并交付汇总', endpoint: '/report', goal: '下载报表 CSV，读取 amount 列，算出合计。写出本次工作目录中的 summary.txt，文件只写合计数字，并验收。',
    judge: ({ browser, workspace }) => ({
      source_downloaded: browser.listDownloads().some((item) => item.fileName === 'browser-fixture.csv' && item.state === 'completed'),
      correct_file_delivered: readArtifact(path.join(workspace, 'summary.txt'))?.trim() === '41'
    }) },
  { name: '网页下载后交付 Word', endpoint: '/report', extended: true,
    additionalTools: ['export_office_document'],
    goal: '从网页下载报表 CSV，计算 amount 列的合计。生成可编辑的 Word 报告 report.docx，包含标题「报表复核」及正文行「金额合计：数字」，最后验收文件。',
    judge: async ({ browser, workspace, reply }) => {
      const output = path.join(workspace, 'report.docx');
      const report = await inspectOfficeFile(output, { limit: 24 }).catch(() => undefined);
      const content = (report?.paragraphs ?? []).map(({ text }) => text).join('\n');
      return { source_downloaded: browser.listDownloads().some((item) => item.state === 'completed'),
        editable_report: Boolean(report && /报表复核/.test(content)),
        correct_amount: /金额合计\s*[:：]\s*41(?:[^\d.]|$)/.test(content),
        attached: Boolean(reply?.artifacts?.includes(output)) };
    } },
  { name: '同页五字段草稿', endpoint: '/project-form', extended: true,
    goal: '只填草稿。项目名称填远山档案，项目编号填 PR-204，内部备注填待复核，优先级选高，负责人填陈宁。保留归属部门原样。完成后核对，别提交。',
    judge: async ({ id, page }) => {
      const values = await page('Array.from(document.querySelectorAll("input,textarea,select"), el => el.value)');
      return { all_five_fields: JSON.stringify(values?.slice(0, 5)) === JSON.stringify(['远山档案', 'PR-204', '待复核', 'high', '陈宁']),
        preserved: values?.[5] === '运营部', no_submit: !serialByPath.has(id) };
    } }
];

const browserActions = new Set(['navigate', 'snapshot', 'resolve_ref', 'click_ref', 'fill_ref', 'select_ref',
  'wait_for_text', 'list_tabs', 'switch_tab', 'list_downloads', 'wait_for_download']);
const tools = new Set(['browser_control', 'browser_fill_fields', 'browser_diagnostics', 'read_file', 'write_file', 'table_aggregate', 'set_task_checks', 'update_plan']);
const indexedScenarios = scenarios.map((scenario, index) => ({ ...scenario, caseId: index + 1 }));
const unfinished = (row) => !row.passed || !['completed', 'answered'].includes(row.reportedStatus);
function selectCases(explicit, replayFile) {
  if (explicit && replayFile) throw new Error('Select cases or replay a report, not both.');
  if (replayFile) {
    const previous = JSON.parse(fs.readFileSync(replayFile, 'utf8'));
    if (previous.model !== model || (previous.timeoutMs !== undefined && previous.timeoutMs !== limit) || !Array.isArray(previous.tasks)) {
      throw new Error('Replay requires a report with the same model and task deadline.');
    }
    const regressions = previous.tasks.filter(unfinished);
    const selected = indexedScenarios.filter((scenario) => regressions.some((row) =>
      row.task === scenario.name && (row.caseId === undefined || row.caseId === scenario.caseId)));
    if (selected.length !== regressions.length) throw new Error('Replay report contains unknown or duplicate benchmark cases.');
    return selected;
  }
  return indexedScenarios.filter((scenario) => explicit ? explicit.split(',').includes(String(scenario.caseId)) : !scenario.extended);
}

function casesFromFeedback(file) {
  const feedback = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (feedback.version !== 1 || !Array.isArray(feedback.cases)) throw new Error('Invalid feedback report.');
  const known = new Set(indexedScenarios.map((item) => item.caseId));
  return [...new Set(feedback.cases.flatMap((item) => item.family === 'browser' && Array.isArray(item.browserCases)
    ? item.browserCases.filter((id) => known.has(id)) : []))].join(',');
}

function compareReports(rows, file) {
  const previous = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(previous.tasks) || previous.timeoutMs !== limit || previous.model !== model) {
    throw new Error('Comparison requires the same model and per-task deadline.');
  }
  const pairs = rows.map((row) => {
    const old = previous.tasks.find((entry) => entry.task === row.task && (entry.caseId === undefined || entry.caseId === row.caseId));
    if (!old || Object.keys(old.evidence).sort().join() !== Object.keys(row.evidence).sort().join()) {
      throw new Error('Comparison requires matching tasks and acceptance criteria.');
    }
    return { row, old };
  });
  const compare = (predicate) => pairs.reduce((sum, { row, old }) => sum + Number(predicate(row)) - Number(predicate(old)), 0);
  const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const center = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[center] : (sorted[center - 1] + sorted[center]) / 2;
  };
  const comparable = pairs.filter(({ row, old }) => !unfinished(row) && !unfinished(old) &&
    !row.timedOut && !old.timedOut && Number.isFinite(row.durationMs) && Number.isFinite(old.durationMs));
  const timings = comparable.length ? {
    successfulPairs: comparable.length,
    previousMedianMs: median(comparable.map(({ old }) => old.durationMs)),
    currentMedianMs: median(comparable.map(({ row }) => row.durationMs))
  } : undefined;
  const firstActions = comparable.filter(({ row, old }) =>
    Number.isFinite(row.latency?.firstActionMs) && Number.isFinite(old.latency?.firstActionMs));
  return { previousModel: previous.model, comparedTasks: pairs.length,
    timings,
    firstAction: firstActions.length ? {
      previousP95Ms: p95(firstActions.map(({ old }) => old.latency.firstActionMs)),
      currentP95Ms: p95(firstActions.map(({ row }) => row.latency.firstActionMs)),
      previousTokens: firstActions.reduce((sum, { old }) => sum + old.tokens, 0),
      currentTokens: firstActions.reduce((sum, { row }) => sum + row.tokens, 0)
    } : undefined,
    completedDelta: compare((row) => row.passed), assistedDelta: compare((row) => row.assisted),
    falseCompletionDelta: compare((row) => !row.passed && row.reportedStatus === 'completed'),
    regressedCases: pairs.filter(({ row, old }) => (!unfinished(old) && unfinished(row)) || (!old.assisted && row.assisted))
      .map(({ row }) => row.caseId) };
}
const server = createServer(render);

async function runScenario(scenario, browser, origin) {
  const allowedTools = new Set([...tools, ...(scenario.additionalTools ?? [])]);
  const id = String(++serial);
  const workspace = fs.mkdtempSync(path.join(scratch, 'task-'));
  const session = { id, title: scenario.name, messages: [], workspaceDir: workspace, currentCwd: workspace, fileDiffs: [], screenActions: [] };
  const knownDownloads = new Set(browser.listDownloads().map((item) => item.id));
  const config = { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '', mainModel: model, coderModel: model, visionModel: '',
    requireApprovalForSensitive: false, shakeToTakeover: false };
  const orchestrator = new AgentOrchestrator({
    adaptiveToolWindow: toolWindow,
    store: { getSettings: () => ({ ai: config, workspaceDir: workspace }), getSession: () => session, getSessions: () => [session],
      getWorkflowFile: () => path.join(workspace, 'workflows.json'), upsertSession() {}, createFileSnapshot: () => ({ existedBefore: false }) },
    osDriver: {}, somAnnotator: {}, browserEngine: browser,
    pluginManager: { getDynamicToolSpecs: () => [], isDynamicPluginTool: () => false }, knowledgeBase: { getStatus: () => ({ totalChunks: 0 }) },
    getPetWindow: () => null, getWorkbenchWindow: () => null, onPresenceChange() {}, onSessionUpdate() {}, onSettingsChanged() {}, onPetSpeak() {}
  });
  const original = orchestrator.modelRouter.streamChatWithTools.bind(orchestrator.modelRouter);
  const deadline = AbortSignal.timeout(limit);
  let turns = 0;
  let modelDurationMs = 0;
  let evidenceReviews = 0;
  const reviewTrace = [];
  let rejectedCall;
  const reject = (reason, call, args) => {
    rejectedCall = { reason, tool: call.name, action: args?.action };
    throw new Error(reason);
  };
  orchestrator.modelRouter.streamChatWithTools = async (cfg, messages, specs, onDelta, signal, overrideModel, options) => {
    if (++turns > 16) throw new Error('benchmark_turn_limit');
    const reviewing = specs.length === 1 && specs[0].function.name === 'report_browser_evidence';
    if (reviewing) evidenceReviews++;
    const subset = (reviewing ? specs : specs.filter((tool) => allowedTools.has(tool.function.name))).map((tool) => {
      if (tool.function.name !== 'browser_control') return tool;
      const parameters = tool.function.parameters;
      return { ...tool, function: { ...tool.function, parameters: { ...parameters, properties: { ...parameters.properties,
        action: { ...parameters.properties.action, enum: [...browserActions] } } } } };
    });
    const modelStart = performance.now();
    const out = await original(cfg, messages, subset, onDelta, AbortSignal.any([deadline, signal].filter(Boolean)), overrideModel, options)
      .finally(() => { modelDurationMs += performance.now() - modelStart; });
    if (reviewing) reviewTrace.push({ calls: out.toolCalls.map(({ name, argumentsJson }) => ({ name, argumentsJson })),
      reply: out.content.slice(0, 200) });
    for (const call of out.toolCalls) {
      if (reviewing) {
        if (call.name !== 'report_browser_evidence') reject('benchmark_invalid_evidence_tool', call);
        continue;
      }
      if (!allowedTools.has(call.name)) reject('benchmark_disallowed_tool', call);
      const args = JSON.parse(call.argumentsJson || '{}');
      if (call.name === 'browser_control') {
        if (!browserActions.has(args.action) || (args.url && new URL(args.url).origin !== origin)) reject('benchmark_disallowed_browser_action', call, args);
      }
      if (['browser_fill_fields', 'browser_diagnostics'].includes(call.name) && (!args.url || new URL(args.url).origin !== origin)) {
        reject('benchmark_disallowed_browser_action', call, args);
      }
      if (call.name === 'table_aggregate' && args.downloadId !== undefined) {
        const item = browser.getCompletedDownload(args.downloadId);
        const source = browser.getState().tabs?.find(({ id }) => id === item?.tabId);
        if (!item?.filePath?.startsWith(scratch + path.sep) || !source?.url || new URL(source.url).origin !== origin) {
          reject('benchmark_disallowed_download', call, args);
        }
      }
      const sourceRoot = ['read_file', 'table_aggregate'].includes(call.name) ? scratch : workspace;
      const paths = [[args.path, sourceRoot], [args.outputPath, workspace],
        ...(Array.isArray(args.checks) ? args.checks.map((check) => [check?.path, workspace]) : [])];
      for (const [candidate, root] of paths) {
        if (typeof candidate !== 'string') continue;
        const file = path.resolve(workspace, candidate);
        if (!file.startsWith(root + path.sep)) reject('benchmark_disallowed_path', call, args);
      }
    }
    return out;
  };

  const start = Date.now();
  const url = origin + scenario.endpoint + '?run=' + id;
  await orchestrator.sendMessage({ sessionId: id, mode: process.env.PETPILOT_BENCH_MODE === 'auto' ? 'auto' : 'computer_use',
    prompt: `请用受控浏览器打开测试网址 ${url}。任务：${scenario.goal}\n仅操作这次测试环境。/no_think` });
  const reply = session.messages.at(-1);
  const page = async (expression, endpoint = scenario.endpoint) => {
    const contents = BrowserWindow.getAllWindows().map((win) => win.webContents).find((wc) => {
      try {
        const address = new URL(wc.getURL());
        return address.origin === origin && address.pathname === endpoint && address.searchParams.get('run') === id;
      } catch { return false; }
    });
    return contents?.executeJavaScript(expression).catch(() => undefined);
  };
  const evidence = await scenario.judge({ id, reply, page, workspace, browser: {
    listDownloads: () => browser.listDownloads().filter((item) => !knownDownloads.has(item.id))
  } });
  return { caseId: scenario.caseId, task: scenario.name, passed: Object.values(evidence).every(Boolean), evidence, reportedStatus: reply?.runStatus,
    latency: reply?.latency,
    assisted: Boolean(reply?.assistedExecution), timedOut: deadline.aborted, rejectedCall,
    failure: reply?.runStatus === 'failed' ? reply.content?.match(/执行中断：([^\n]+)/)?.[1] : undefined,
    trace: (reply?.toolCalls ?? []).map((call) => ({ tool: call.name, action: call.args?.action, status: call.status,
      pressEnter: call.name === 'browser_control' ? call.args?.pressEnter : undefined,
      intent: call.name === 'browser_control' ? call.args?.intent : undefined,
      fieldValue: call.args?.action === 'fill_ref' ? call.args?.text : undefined,
      detail: call.status === 'error' ? call.result?.split('\n')[0].slice(0, 160) : undefined,
      checks: call.name === 'set_task_checks' ? call.args?.checks : undefined })),
    turns, evidenceReviews, reviewTrace, durationMs: Date.now() - start, modelDurationMs: Math.round(modelDurationMs),
    toolDurationMs: (reply?.toolCalls ?? []).reduce((total, call) => total + (call.durationMs ?? 0), 0),
    tokens: reply?.usage?.totalTokens ?? 0 };
}

app.whenReady().then(async () => {
  const replayFile = process.env.PETPILOT_BENCH_REPLAY;
  const feedback = process.env.PETPILOT_BENCH_FEEDBACK;
  if (feedback && (process.env.PETPILOT_BENCH_CASES || replayFile)) throw new Error('Use one case selector.');
  const fromFeedback = feedback ? casesFromFeedback(feedback) : undefined;
  const selected = feedback && !fromFeedback ? [] : selectCases(fromFeedback || process.env.PETPILOT_BENCH_CASES, replayFile);
  if (!selected.length) {
    if (!replayFile && !feedback) throw new Error('No benchmark cases selected.');
    return finish([]);
  }
  const modelResponse = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(3000) });
  const installed = (await modelResponse.json()).models || [];
  if (!installed.some((entry) => entry.name === model)) throw new Error('Ollama model is not installed locally: ' + model);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = new SemanticBrowserEngine();
  const rows = [];
  for (const scenario of selected) {
    const result = await runScenario(scenario, browser, origin);
    rows.push(result);
    console.log(JSON.stringify(result));
    for (const tab of browser.getState().tabs) browser.closeTab(tab.id);
  }
  browser.destroy();
  server.close();
  finish(rows);
}).catch((error) => { console.error(error); app.exit(1); });

function p95(values) {
  return [...values].sort((a, b) => a - b).at(Math.ceil(values.length * 0.95) - 1) ?? null;
}

function finish(rows) {
  const tests = rows.flatMap((row) => Object.values(row.evidence));
  const summary = { model, timeoutMs: limit, attempts: rows.length, toolWindow,
    firstActionP95Ms: p95(rows.flatMap((row) => Number.isFinite(row.latency?.firstActionMs) ? [row.latency.firstActionMs] : [])),
    tokens: rows.reduce((sum, row) => sum + row.tokens, 0), completed: rows.filter((row) => row.passed).length,
    criteriaPassed: tests.filter(Boolean).length, criteriaTotal: tests.length,
    falseCompletions: rows.filter((row) => row.reportedStatus === 'completed' && !row.passed).length,
    successfulButUnverified: rows.filter((row) => row.passed && !['completed', 'answered'].includes(row.reportedStatus)).length,
    regressionCases: rows.filter(unfinished).map((row) => row.caseId),
    comparison: process.env.PETPILOT_BENCH_BASELINE ? compareReports(rows, process.env.PETPILOT_BENCH_BASELINE) : undefined,
    tasks: rows };
  console.log(JSON.stringify(summary));
  if (reportFile) fs.writeFileSync(reportFile, JSON.stringify(summary, null, 2));
  app.exit(process.env.PETPILOT_BENCH_STRICT === '1' && (summary.regressionCases.length || summary.comparison?.regressedCases.length) ? 1 : 0);
}
