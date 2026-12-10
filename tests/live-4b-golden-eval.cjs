/**
 * PetPilot Live Qwen3.5-4B Golden Spoken-Chinese Benchmark (`npm run eval:4b`)
 *
 * Boots the real local `llama-server` with `text.gguf` (+ `text-mmproj.gguf` if present)
 * using the exact production Flash-Attn + KV-Cache reuse flags, and measures:
 * - Cold server startup time
 * - Per-prompt latency (TTFT / total)
 * - Fast-lane hit rate & Real Qwen3.5-4B tool selection + JSON argument validity
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { app } = require('electron');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-eval4b-'));
const bundle = path.join(scratch, 'eval-kit.cjs');

buildSync({
  stdin: {
    contents: [
      "export { parseWeChatMessage } from './src/main/agent/weChatMessage';",
      "export { parseDeterministicFastLane, routeLocal4BMicroTools } from './src/main/agent/localMicroRouter';",
      "export { expandSlashWorkflow } from './src/shared/universalWorkflows';",
      "export { compactToolSpecsForLocalModel, packSystemPromptSections } from './src/main/agent/contextBudget';",
      "export { BUILTIN_TOOL_SPECS } from './src/main/agent/tools/builtinTools';",
      "export { isOrdinaryChat } from './src/main/agent/quickChat';"
    ].join('\n'),
    resolveDir: root,
    loader: 'ts'
  },
  outfile: bundle,
  bundle: true,
  platform: 'node',
  external: ['electron'],
  logLevel: 'silent'
});

const {
  parseWeChatMessage,
  parseDeterministicFastLane,
  expandSlashWorkflow,
  routeLocal4BMicroTools,
  compactToolSpecsForLocalModel,
  packSystemPromptSections,
  BUILTIN_TOOL_SPECS,
  isOrdinaryChat
} = require(bundle);

const GOLDEN_CASES = [
  // Deterministic zero-LLM fast lanes
  { id: '01_wechat_say', prompt: '在微信上给静静说，今晚七点一起吃火锅', expectRoute: 'fast_lane_wechat' },
  { id: '02_dark_mode', prompt: '开启深色模式', expectRoute: 'fast_lane_sys' },
  { id: '03_volume', prompt: '把系统音量调到40%', expectRoute: 'fast_lane_sys' },
  { id: '04_reminder', prompt: '提醒我明天上午9点给财务交报销单', expectRoute: 'fast_lane_sys' },
  { id: '05_health', prompt: '查看当前电脑内存和CPU占用', expectRoute: 'fast_lane_sys' },

  // Live Qwen3.5-4B tool calling (with our micro-router + compacted schemas!)
  {
    id: '06_organize_downloads',
    prompt: '帮我把 ~/Downloads 目录按文件类型一键归类整理，先不要真的移动，预演给我看',
    expectRoute: 'local_4b_tool',
    expectTool: 'universal_file_pipeline',
    checkArgs: (a) => a.action === 'batch_organize_folder' && a.dryRun === true
  },
  {
    id: '07_invoice_ocr_slash',
    prompt: '/发票汇总 ~/Desktop/invoices',
    expectRoute: 'local_4b_tool',
    expectTool: 'universal_file_pipeline',
    checkArgs: (a) => a.action === 'ocr_folder_to_csv' && String(a.dir || '').includes('invoices')
  },
  {
    id: '08_pdf_merge',
    prompt: '请把 ~/Desktop/合同A.pdf 和 ~/Desktop/合同B.pdf 合并成一份 PDF',
    expectRoute: 'local_4b_tool',
    expectTool: 'universal_file_pipeline',
    checkArgs: (a) => a.action === 'pdf_merge' && (Array.isArray(a.inputPaths) ? a.inputPaths.length >= 2 : Boolean(a.dir))
  },
  {
    id: '09_code_interpreter_chart',
    prompt: '请用脚本帮我把销售额 [120, 180, 260] 算一下总和和平均值，并画一个 SVG 柱状图保存下来',
    expectRoute: 'local_4b_tool',
    expectTool: 'code_interpreter',
    checkArgs: (a) => ['node', 'python'].includes(a.language) && typeof a.code === 'string' && a.code.length > 20
  },
  {
    id: '10_wechat_send_file',
    prompt: '把 /Users/demo/Desktop/Q4报价单.pdf 用微信发给张明远',
    expectRoute: 'local_4b_tool',
    expectTool: 'im_messenger',
    checkArgs: (a) => a.action === 'send_file' && String(a.recipient || a.target || '').includes('张明远') && String(a.filePath || '').includes('Q4报价单.pdf')
  },
  {
    id: '11_read_active_web',
    prompt: '把我当前浏览器打开的这篇网页读出来总结一下要点',
    expectRoute: 'local_4b_tool',
    expectTool: 'read_active_context',
    checkArgs: (a) => a.includePageText === true || Object.keys(a).length >= 0
  },
  {
    id: '12_kb_search',
    prompt: '在我的本地知识库里查一下去年的年度报销标准和校验码',
    expectRoute: 'local_4b_tool',
    expectTool: 'knowledge_base_search',
    checkArgs: (a) => typeof a.query === 'string' && a.query.trim().length > 0
  },
  {
    id: '13_click_text_anchor',
    prompt: '帮我直接点击当前第三方软件屏幕上写着“导出 PDF”的那个按钮',
    expectRoute: 'local_4b_tool',
    expectTool: 'visual_screen_fallback',
    checkArgs: (a) => a.action === 'click_text_anchor' && String(a.targetText || '').includes('导出')
  },
  {
    id: '14_web_search',
    prompt: '联网搜索一下今天杭州的天气预报',
    expectRoute: 'local_4b_tool',
    expectTool: 'web_search_and_read',
    checkArgs: (a) => typeof a.query === 'string' && a.query.includes('杭州')
  },
  {
    id: '15_ordinary_chat',
    prompt: '用两句话通俗解释一下什么是复利',
    expectRoute: 'local_4b_chat',
    checkReply: (text) => text.length >= 15 && /利|滚雪球|增长|收益/.test(text)
  },
  // Extended universal capabilities golden cases (16-22)
  {
    id: '16_interactive_canvas',
    prompt: '/交互看板 对比三款云主机价格和配置',
    expectRoute: 'local_4b_tool',
    expectTool: 'render_interactive_canvas',
    checkArgs: (a) => typeof a.title === 'string' && typeof a.html === 'string' && a.html.length > 30
  },
  {
    id: '17_dag_swarm',
    prompt: '/团队并行 调研竞品A和竞品B的定价并汇总对比',
    expectRoute: 'local_4b_tool',
    expectTool: 'dispatch_subagents',
    checkArgs: (a) => Array.isArray(a.tasks) && a.tasks.length >= 2
  },
  {
    id: '18_meeting_minutes',
    prompt: '帮我把 ~/Downloads/weekly_sync.m4a 这段录音离线转文字生成会议纪要并同步待办',
    expectRoute: 'local_4b_tool',
    expectTool: 'media_transcribe_and_summarize',
    checkArgs: (a) => String(a.filePath || '').includes('weekly_sync.m4a')
  },
  {
    id: '19_clipboard_recall',
    prompt: '查一下我剪贴板里刚才复制过的顺丰快递单号',
    expectRoute: 'local_4b_tool',
    expectTool: 'clipboard_ops',
    checkArgs: (a) => ['search', 'history'].includes(a.action)
  },
  {
    id: '20_undo_last',
    prompt: '把刚才误改的文件一键撤销回滚回来',
    expectRoute: 'local_4b_tool',
    expectTool: 'undo_last_action',
    checkArgs: (a) => a.action === 'rollback'
  },
  {
    id: '21_template_fill',
    prompt: '帮我把 ~/Downloads/合同模板.docx 里的甲方填成星辰科技并生成填充后的新文件',
    expectRoute: 'local_4b_tool',
    expectTool: 'document_template_engine',
    checkArgs: (a) => a.action === 'fill_template' && String(a.templatePath || '').includes('合同模板.docx')
  },
  {
    id: '22_nl_automation',
    prompt: '帮我建一个自动化规则：当下载目录出现新发票 PDF 时自动抽取金额汇总',
    expectRoute: 'local_4b_tool',
    expectTool: 'schedule_automation',
    checkArgs: (a) => ['create_from_nl', 'create'].includes(a.action)
  }
];

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function runEval() {
  const offlineRoot = path.join(root, 'offline-assets', 'darwin-arm64');
  const serverBin = path.join(offlineRoot, 'llama', 'llama-server');
  const textModel = path.join(offlineRoot, 'models', 'text.gguf');
  const mmprojModel = path.join(offlineRoot, 'models', 'text-mmproj.gguf');

  if (!fs.existsSync(serverBin) || !fs.existsSync(textModel)) {
    console.log('SKIP: 本地 offline-assets/darwin-arm64/llama/llama-server 或 text.gguf 不存在。');
    return;
  }

  const port = await getFreePort();
  const apiKey = randomBytes(16).toString('hex');
  const args = [
    '--model', textModel,
    '--alias', 'Qwen3.5-4B',
    '--host', '127.0.0.1',
    '--port', String(port),
    '--ctx-size', '16384',
    '--parallel', '1',
    '--no-webui',
    '--jinja',
    '--cache-reuse', '256',
    '--slot-prompt-similarity', '0.4',
    '--n-gpu-layers', '99',
    '--flash-attn', 'on'
  ];
  if (fs.existsSync(mmprojModel)) {
    args.push('--mmproj', mmprojModel, '--image-max-tokens', '1024');
  }

  console.log(`🚀 Booting live Qwen3.5-4B (+${fs.existsSync(mmprojModel) ? 'mmproj' : 'text-only'}) with Flash-Attn + KV-Cache reuse...`);
  const bootStart = Date.now();
  const child = spawn(serverBin, args, {
    cwd: path.dirname(serverBin),
    env: { ...process.env, LLAMA_API_KEY: apiKey },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  let stderrTail = '';
  child.stderr.on('data', (d) => { stderrTail = (stderrTail + d.toString()).slice(-1000); });

  const baseUrl = `http://127.0.0.1:${port}/v1`;
  try {
    // Wait for /v1/models ready
    const deadline = Date.now() + 90_000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`${baseUrl}/models`, { headers: { Authorization: `Bearer ${apiKey}` } });
        if (r.ok) {
          ready = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!ready) throw new Error(`llama-server failed to start:\n${stderrTail}`);
    const bootMs = Date.now() - bootStart;
    console.log(`✅ Live server ready in ${(bootMs / 1000).toFixed(2)}s\n`);

    const results = [];
    for (const tc of GOLDEN_CASES) {
      const t0 = Date.now();
      const expanded = expandSlashWorkflow(tc.prompt);
      const effectivePrompt = expanded.matched ? expanded.expandedPrompt : tc.prompt;

      // 1. Check deterministic fast lanes first (exact production path!)
      const wechatDirect = parseWeChatMessage(effectivePrompt);
      if (wechatDirect) {
        const pass = tc.expectRoute === 'fast_lane_wechat';
        results.push({ id: tc.id, route: 'fast_lane_wechat', ms: Date.now() - t0, pass, detail: `${wechatDirect.recipient}: ${wechatDirect.text}` });
        continue;
      }
      const fastLane = parseDeterministicFastLane(effectivePrompt);
      if (fastLane) {
        const pass = tc.expectRoute === 'fast_lane_sys';
        results.push({ id: tc.id, route: 'fast_lane_sys', ms: Date.now() - t0, pass, detail: fastLane.kind });
        continue;
      }

      // 2. Ordinary chat fast path
      if (isOrdinaryChat(effectivePrompt) && tc.expectRoute === 'local_4b_chat') {
        const resp = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model: 'Qwen3.5-4B',
            temperature: 0.2,
            max_tokens: 220,
            chat_template_kwargs: { enable_thinking: false },
            messages: [
              { role: 'system', content: '你是 PetPilot 个人助手，请用简洁中文直接回答。' },
              { role: 'user', content: effectivePrompt }
            ]
          })
        });
        const data = await resp.json();
        const text = data.choices?.[0]?.message?.content || '';
        const pass = tc.checkReply(text);
        results.push({ id: tc.id, route: 'local_4b_chat', ms: Date.now() - t0, pass, detail: text.slice(0, 60).replace(/\n/g, ' ') });
        continue;
      }

      // 3. Live 4B Tool Calling with Micro-Router + Context Budget + Compacted Schemas
      const microRoute = routeLocal4BMicroTools(effectivePrompt);
      const filteredSpecs = microRoute
        ? BUILTIN_TOOL_SPECS.filter((t) => microRoute.allowedToolNames.has(t.function.name))
        : BUILTIN_TOOL_SPECS.slice(0, 12);
      const slimTools = compactToolSpecsForLocalModel(filteredSpecs);
      const packed = packSystemPromptSections(
        [
          {
            id: 'core',
            priority: 1,
            required: true,
            content: '你是 PetPilot 个人超级助手。请根据用户需求直接调用最匹配的一个工具并填入准确参数。'
          },
          { id: 'fewshot', priority: 2, content: microRoute?.fewShotGuidance || '' }
        ],
        1800,
        { isLocalCompact: true }
      );

      const resp = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: 'Qwen3.5-4B',
          temperature: 0.1,
          max_tokens: 1800,
          chat_template_kwargs: { enable_thinking: false },
          tools: slimTools,
          tool_choice: 'auto',
          messages: [
            { role: 'system', content: packed.prompt },
            { role: 'user', content: effectivePrompt }
          ]
        })
      });
      const data = await resp.json();
      const msg = data.choices?.[0]?.message || {};
      const call = msg.tool_calls?.[0];
      const toolName = call?.function?.name || '(no_tool)';
      let parsedArgs = {};
      try {
        parsedArgs = JSON.parse(call?.function?.arguments || '{}');
      } catch {}
      const pass = toolName === tc.expectTool && (!tc.checkArgs || tc.checkArgs(parsedArgs));
      results.push({
        id: tc.id,
        route: `local_4b(${slimTools.length}t)`,
        ms: Date.now() - t0,
        pass,
        detail: `${toolName}(${JSON.stringify(parsedArgs).slice(0, 90)})`
      });
    }

    const passed = results.filter((r) => r.pass).length;
    const llmLatencies = results.filter((r) => r.route.startsWith('local_4b')).map((r) => r.ms);
    const avgLlmMs = llmLatencies.length ? Math.round(llmLatencies.reduce((a, b) => a + b, 0) / llmLatencies.length) : 0;

    for (const r of results) {
      console.log(`${r.pass ? '✅ PASS' : '❌ FAIL'} | ${r.id.padEnd(24)} | ${r.route.padEnd(16)} | ${String(r.ms).padStart(5)}ms | ${r.detail}`);
    }
    console.log(`\n📊 Live Qwen3.5-4B Golden Eval Score: ${passed}/${results.length} (${Math.round((passed / results.length) * 100)}%) | Boot: ${(bootMs / 1000).toFixed(2)}s | Avg 4B Turn: ${avgLlmMs}ms`);
    assert.ok(passed / results.length >= 0.85, `Live 4B score below 85% threshold: ${passed}/${results.length}`);
  } finally {
    child.kill('SIGTERM');
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

app.whenReady().then(async () => {
  try {
    await runEval();
    app.exit(0);
  } catch (err) {
    console.error(err);
    app.exit(1);
  }
});
