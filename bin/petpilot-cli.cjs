#!/usr/bin/env node
/**
 * PetPilot Headless Codex CLI (`petpilot`)
 *
 * Usage:
 *   petpilot context [--cwd <dir>] [--json]
 *   petpilot verify  [--cwd <dir>] [--checks typecheck,build,test] [--cmd "<cmd>"] [--json]
 *   petpilot review  [--cwd <dir>] [--base HEAD~1] [--staged] [--json]
 *   petpilot patch   [--cwd <dir>] [--file <patch.diff>] [--dry-run] [--json]
 *   petpilot agent "<prompt>" [--cwd <dir>] [--sandbox read-only|workspace-write|danger-full-access]
 *                             [--no-network] [--jsonl] [--json] [--output-schema <schema.json>]
 *                             [--output-last-message <file>] [--max-rounds 12]
 *   petpilot exec  "<prompt>" (alias of `petpilot agent`)
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');

function loadBundledModules() {
  const { buildSync } = require('esbuild');
  const cacheDir = path.join(os.tmpdir(), 'petpilot-cli-cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const outFile = path.join(cacheDir, 'cli-core-v3.cjs');
  const mtimeFile = path.join(cacheDir, 'cli-core-v3.mtime');

  const sources = [
    __filename,
    path.join(repoRoot, 'src/main/agent/projectContext.ts'),
    path.join(repoRoot, 'src/main/agent/tools/codexPatchEngine.ts'),
    path.join(repoRoot, 'src/main/agent/tools/codexVerifyAndReview.ts'),
    path.join(repoRoot, 'src/main/agent/structuredCodeReview.ts'),
    path.join(repoRoot, 'src/main/agent/tools/gitOpsTool.ts'),
    path.join(repoRoot, 'src/main/agent/headlessAgentEngine.ts'),
    path.join(repoRoot, 'src/main/agent/headlessMcpBridge.ts'),
    path.join(repoRoot, 'src/main/agent/codexAppServer.ts'),
    path.join(repoRoot, 'src/main/agent/petpilotMcpServer.ts'),
    path.join(repoRoot, 'src/main/agent/agentSkillsLoader.ts'),
    path.join(repoRoot, 'src/main/agent/lifecycleHooks.ts'),
    path.join(repoRoot, 'src/main/agent/parallelToolBatch.ts'),
    path.join(repoRoot, 'src/main/agent/editDiagnosticsAndCompaction.ts'),
    path.join(repoRoot, 'src/main/agent/autoCompactionEngine.ts'),
    path.join(repoRoot, 'src/main/agent/anthropicAdapter.ts'),
    path.join(repoRoot, 'src/main/agent/geminiAdapter.ts'),
    path.join(repoRoot, 'src/main/agent/openaiResponsesAdapter.ts'),
    path.join(repoRoot, 'src/main/agent/costAndFailover.ts'),
    path.join(repoRoot, 'src/main/agent/evalHarness.ts'),
    path.join(repoRoot, 'src/main/agent/deterministicFastLanes.ts'),
    path.join(repoRoot, 'src/main/agent/goldenEvalSuite.ts'),
    path.join(repoRoot, 'src/main/agent/codexConfigToml.ts'),
    path.join(repoRoot, 'src/main/agent/prCiTriage.ts'),
    path.join(repoRoot, 'src/main/agent/projectScaffoldInit.ts'),
    path.join(repoRoot, 'src/main/agent/ciWorkflowGenerator.ts'),
    path.join(repoRoot, 'src/main/agent/cliFormatter.ts'),
    path.join(repoRoot, 'src/main/agent/cliTui.ts'),
    path.join(repoRoot, 'src/main/agent/htmlSessionReplay.ts'),
    path.join(repoRoot, 'src/main/agent/customAgentsLoader.ts'),
    path.join(repoRoot, 'src/main/agent/claudeCompatLoader.ts'),
    path.join(repoRoot, 'src/main/agent/projectAutoMemory.ts'),
    path.join(repoRoot, 'src/main/agent/turnRewindEngine.ts'),
    path.join(repoRoot, 'src/main/agent/doctorDiagnostics.ts'),
    path.join(repoRoot, 'src/main/agent/auditTrailStore.ts'),
    path.join(repoRoot, 'src/main/agent/scheduledPatrolEngine.ts'),
    path.join(repoRoot, 'src/main/agent/codeDiagnostics.ts'),
    path.join(repoRoot, 'src/main/agent/gitDiffWorkbench.ts'),
    path.join(repoRoot, 'src/main/agent/execPolicy.ts'),
    path.join(repoRoot, 'src/main/drivers/statefulShell.ts'),
    path.join(repoRoot, 'src/main/security/shellEnvPolicy.ts'),
    path.join(repoRoot, 'src/main/store/undoLedger.ts'),
    path.join(repoRoot, 'src/main/store/encryptedCloudSync.ts')
  ];
  const sig = sources.map((s) => `${s}:${fs.existsSync(s) ? fs.statSync(s).mtimeMs : 0}`).join('|');

  if (!fs.existsSync(outFile) || !fs.existsSync(mtimeFile) || fs.readFileSync(mtimeFile, 'utf-8') !== sig) {
    buildSync({
      stdin: {
        contents: [
          "export { discoverProjectInstructions, buildWorkspaceRepoMap, buildCodexProjectPromptBlock } from './src/main/agent/projectContext';",
          "export { applyCodexPatch, advancedGrepSearch } from './src/main/agent/tools/codexPatchEngine';",
          "export { executeVerifyProject, inspectGitDiffForReview } from './src/main/agent/tools/codexVerifyAndReview';",
          "export { analyzeDiffForStructuredFindings, buildGitHubPrReviewPayload, postGitHubPrInlineReview } from './src/main/agent/structuredCodeReview';",
          "export { executeGitOpsTool } from './src/main/agent/tools/gitOpsTool';",
          "export { runHeadlessCodexAgent, validateJsonAgainstSchema, detectHeadlessProvider, resolveCliModelProfile } from './src/main/agent/headlessAgentEngine';",
          "export { CodexAppServer, CliThreadStore, exportCliThreadTranscript } from './src/main/agent/codexAppServer';",
          "export { PetPilotMcpServer } from './src/main/agent/petpilotMcpServer';",
          "export { runEvalSuite, loadEvalSuiteFromFile, formatEvalReportMarkdown, BUILTIN_EVAL_TASKS } from './src/main/agent/evalHarness';",
          "export { runGoldenStabilitySuite } from './src/main/agent/goldenEvalSuite';",
          "export { parseSimpleToml, loadLayeredCodexConfig } from './src/main/agent/codexConfigToml';",
          "export { parseCiFailureLog, collectPrFailureContext, runPrFixWorkflow } from './src/main/agent/prCiTriage';",
          "export { scaffoldCodexProject } from './src/main/agent/projectScaffoldInit';",
          "export { colorizeUnifiedDiff, formatTurnFooterBar } from './src/main/agent/cliFormatter';",
          "export { compactConversationHistory, autoCompactIfNeeded } from './src/main/agent/autoCompactionEngine';",
          "export { CliSpinnerBar, renderInlineApprovalPrompt, parseTuiApprovalKey, fuzzyMatchWorkspaceFiles, formatStatusDashboard, formatSessionPickerList, selectSessionByIndexOrId, formatMcpStatusSummary, buildCliCompleter } from './src/main/agent/cliTui';",
          "export { renderInteractiveHtmlReplay } from './src/main/agent/htmlSessionReplay';",
          "export { discoverCustomAgents } from './src/main/agent/customAgentsLoader';",
          "export { discoverClaudeSlashCommands, expandClaudeSlashCommand } from './src/main/agent/claudeCompatLoader';",
          "export { saveProjectMemoryNote, listProjectMemoryNotes, readProjectMemoryNote, deleteProjectMemoryNote, readProjectMemoryIndex } from './src/main/agent/projectAutoMemory';",
          "export { TurnRewindManager, normalizeRewindMode, formatRewindChecklist } from './src/main/agent/turnRewindEngine';",
          "export { runPetPilotDoctor, formatDoctorReport } from './src/main/agent/doctorDiagnostics';",
          "export { queryAuditTrail, summarizeAuditTrail, exportAuditTrailMarkdown, appendAuditEntry } from './src/main/agent/auditTrailStore';",
          "export { ScheduledPatrolStore, compilePatrolSchedule, computeNextCronRun } from './src/main/agent/scheduledPatrolEngine';",
          "export { normalizeClaudePermissionMode, mapClaudePermissionModeToCodex } from './src/main/agent/execPolicy';",
          "export { getWorkspaceGitChanges, getFileGitDiff } from './src/main/agent/gitDiffWorkbench';",
          "export { discoverAgentSkills } from './src/main/agent/agentSkillsLoader';",
          "export { getCodeDiagnostics } from './src/main/agent/codeDiagnostics';",
          "export { ActionUndoLedger } from './src/main/store/undoLedger';",
          "export { pushEncryptedSyncToTarget, pullEncryptedSyncFromTarget } from './src/main/store/encryptedCloudSync';"
        ].join('\n'),
        resolveDir: repoRoot,
        loader: 'ts'
      },
      outfile: outFile,
      bundle: true,
      platform: 'node',
      external: ['electron'],
      logLevel: 'silent'
    });
    fs.writeFileSync(mtimeFile, sig, 'utf-8');
  }
  return require(outFile);
}

const BOOLEAN_FLAGS = new Set([
  'json', 'jsonl', 'dry-run', 'staged', 'no-network', 'stdio', 'last', 'continue', 'help', 'read-only', 'offline-smoke', 'force', 'repo', 'golden', 'ci'
]);

function parseCliArgs(argv) {
  const cmd = argv[0] || 'help';
  const flags = { _images: [] };
  const positional = [];
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if ((token === '-i' || token === '--image') && argv[i + 1]) {
      flags._images.push(argv[++i]);
    } else if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (BOOLEAN_FLAGS.has(key) || !next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else if (token === '-o' && argv[i + 1]) {
      flags['output-last-message'] = argv[++i];
    } else {
      positional.push(token);
    }
  }
  return { cmd, flags, positional };
}

function printOut(data, asJson) {
  if (asJson) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  } else if (typeof data === 'string') {
    process.stdout.write(data + '\n');
  } else {
    process.stdout.write((data.summary || data.report || data.finalOutput || JSON.stringify(data, null, 2)) + '\n');
  }
}

async function main() {
  const { cmd, flags, positional } = parseCliArgs(process.argv.slice(2));
  const cwd = path.resolve(typeof flags.cwd === 'string' ? flags.cwd : process.cwd());
  const asJson = Boolean(flags.json);
  const asJsonl = Boolean(flags.jsonl);

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    process.stdout.write(
      [
        'PetPilot Headless Codex CLI',
        '',
        'Commands:',
        '  petpilot context [--cwd <dir>] [--json]                              Inspect hierarchical AGENTS.md + Repo Map',
        '  petpilot init    [--cwd <dir>] [--force] [--json]                    Scaffold AGENTS.md, .petpilot/config.toml & starter reviewer agent',
        '  petpilot verify  [--cwd <dir>] [--checks a,b] [--cmd "<c>"] [--json] Run auto-detected build/test/typecheck',
        '  petpilot review  [--cwd <dir>] [--base HEAD~1] [--merge-base main] [--pr <n>] [--staged] [--json]  Run P0/P1/P2 diff audit',
        '  petpilot diagnostics <file...> [--cwd <dir>] [--json]                Run millisecond compiler/syntax diagnostics',
        '  petpilot patch   [--cwd <dir>] [--file <diff>] [--dry-run] [--json]  Apply atomic Codex/Unified patch',
        '  petpilot agent   "<prompt>" [options]                                Run full headless AI coding loop (persists session)',
        '  petpilot exec    "<prompt>" [options]                                Alias of `petpilot agent`',
        '  petpilot resume  [<id> | --last] "<prompt>" [options]                Continue a persisted CLI session with full history',
        '  petpilot sessions [--json]                                           List persisted CLI sessions',
        '  petpilot export  [<id> | --last] [--format md|json|jsonl] [-o file]  Export persisted CLI session transcript',
        '  petpilot chat    [--cwd <dir>] [--resume <id|--last>] [options]      Start interactive multi-turn terminal REPL',
        '  petpilot serve   [--stdio | --port <n>] [--token <secret>]           Start Codex-style JSON-RPC 2.0 App-Server',
        '  petpilot mcp-serve [--cwd <dir>] [--read-only] [--allow-tools a,b]   Expose PetPilot tools as a standard MCP stdio server',
        '  petpilot eval    [--suite <file>] [--offline-smoke] [--report <md>]  Run standardized Agent benchmark & cost/latency scorecard',
        '  petpilot pr-fix  [--pr <n>] [--log <file>] [--cmd "<c>"] [--dry-run] Auto-triage CI/test failures, patch root cause, and re-verify',
        '',
        'Agent Options:',
        '  --sandbox read-only|workspace-write|danger-full-access   Kernel Seatbelt sandbox tier (default: workspace-write)',
        '  --no-network                                             Deny outbound network inside sandbox',
        '  --jsonl                                                  Stream Codex-style NDJSON events line-by-line',
        '  --json                                                   Print structured JSON result summary',
        '  --output-schema <schema.json>                            Validate final JSON output against JSON Schema',
        '  --output-last-message <file> (-o)                        Write final model output to file',
        '  --image <file> (-i)                                      Attach local image(s) for multimodal vision input (repeatable)',
        '  --base-url <url> --api-key <key> --model <name>          Override PETPILOT_API_BASE / PETPILOT_API_KEY / PETPILOT_MODEL',
        '  --provider openai|anthropic|gemini|ollama                Explicitly select wire protocol (auto-detected by default)',
        '  --profile <name>                                         Load named model profile from ~/.petpilot/cli-profiles.json or PetPilot settings',
        '  --max-rounds <n>                                         Max agent tool rounds (default: 12)'
      ].join('\n') + '\n'
    );
    return;
  }

  const core = loadBundledModules();

  if (cmd === 'context') {
    const instructions = core.discoverProjectInstructions(cwd, cwd);
    const repoMap = core.buildWorkspaceRepoMap(cwd, cwd);
    const promptBlock = core.buildCodexProjectPromptBlock(cwd, cwd);
    printOut(
      asJson
        ? { ok: true, cwd, instructionFiles: instructions.files.map((f) => f.path), repoMap }
        : promptBlock || '(未检测到 AGENTS.md 或项目清单)',
      asJson
    );
    return;
  }

  if (cmd === 'init') {
    const res = core.scaffoldCodexProject(cwd, { force: Boolean(flags.force), includeCi: Boolean(flags.ci) });
    printOut(asJson ? res : res.summary, asJson);
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  if (cmd === 'verify') {
    const checks = typeof flags.checks === 'string'
      ? flags.checks.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
    const customCommand = typeof flags.cmd === 'string' ? flags.cmd : undefined;
    const res = await core.executeVerifyProject(
      { checks, customCommand },
      {
        workspaceDir: cwd,
        runCommand: async (command) => {
          const t0 = Date.now();
          const r = spawnSync(
            process.platform === 'win32' ? 'powershell.exe' : '/bin/zsh',
            process.platform === 'win32' ? ['-NoProfile', '-Command', command] : ['-lc', command],
            { cwd, encoding: 'utf-8', maxBuffer: 8 * 1024 * 1024 }
          );
          return {
            exitCode: r.status ?? 1,
            output: `${r.stdout || ''}\n${r.stderr || ''}`.trim(),
            durationMs: Date.now() - t0
          };
        }
      }
    );
    printOut(res, asJson);
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  if (cmd === 'review') {
    const postPr = typeof flags['post-pr'] === 'string' ? flags['post-pr'] : undefined;
    const res = core.inspectGitDiffForReview({
      workspaceDir: cwd,
      baseRef: typeof flags.base === 'string' ? flags.base : undefined,
      mergeBase: typeof flags['merge-base'] === 'string' ? flags['merge-base'] : undefined,
      prNumber: typeof flags.pr === 'string' ? flags.pr : postPr,
      stagedOnly: Boolean(flags.staged)
    });
    if (postPr && res.ok) {
      const posted = core.postGitHubPrInlineReview({
        workspaceDir: cwd,
        prNumber: postPr,
        report: res.structured,
        dryRun: Boolean(flags['dry-run'])
      });
      printOut(asJson ? { ok: posted.ok, posted, structured: res.structured } : `${res.structured.markdown}\n\n${posted.ok ? (posted.dryRun ? '🧪 Dry-Run: 已生成 GitHub PR 行级评审载荷（未实际发送）' : `✅ 已发布行级评审至 PR #${postPr}`) : `❌ 发布失败：${posted.error}`}`, asJson);
      process.exitCode = posted.ok ? 0 : 1;
      return;
    }
    printOut(asJson ? { ok: res.ok, ...res.audit, structured: res.structured } : res.report, asJson);
    process.exitCode = res.ok && res.structured.counts.P0 === 0 ? 0 : 1;
    return;
  }

  if (cmd === 'diagnostics') {
    if (positional.length === 0) {
      printOut({ ok: false, error: '请指定至少一个文件路径，例如：petpilot diagnostics src/app.ts' }, asJson);
      process.exitCode = 1;
      return;
    }
    const res = core.getCodeDiagnostics(cwd, positional);
    printOut(asJson ? res : res.summary, asJson);
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  if (cmd === 'patch') {
    const patchText = typeof flags.file === 'string'
      ? fs.readFileSync(path.resolve(cwd, flags.file), 'utf-8')
      : fs.readFileSync(0, 'utf-8');
    const res = core.applyCodexPatch(patchText, {
      workspaceDir: cwd,
      dryRun: Boolean(flags['dry-run'])
    });
    printOut(res, asJson);
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  if (cmd === 'export') {
    const store = new core.CliThreadStore(
      typeof flags['sessions-dir'] === 'string' ? path.resolve(cwd, flags['sessions-dir']) : undefined
    );
    const targetId = flags.last ? 'last' : (positional[0] || 'last');
    const thread = store.get(targetId);
    if (!thread) {
      printOut({ ok: false, error: `未找到可导出的 CLI 会话：${targetId}` }, asJson);
      process.exitCode = 1;
      return;
    }
    const fmt = ['md', 'json', 'jsonl', 'html'].includes(String(flags.format || ''))
      ? String(flags.format)
      : asJson
        ? 'json'
        : 'md';
    const content = fmt === 'html' ? core.renderInteractiveHtmlReplay(thread) : core.exportCliThreadTranscript(thread, fmt);
    if (typeof flags['output-last-message'] === 'string') {
      const outPath = path.resolve(cwd, flags['output-last-message']);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, content, 'utf-8');
      printOut(asJson ? { ok: true, id: thread.id, format: fmt, file: outPath } : `已导出会话 ${thread.id} (${fmt}) 至 ${outPath}`, asJson);
    } else {
      process.stdout.write(content);
    }
    return;
  }

  if (cmd === 'sessions') {
    const store = new core.CliThreadStore(
      typeof flags['sessions-dir'] === 'string' ? path.resolve(cwd, flags['sessions-dir']) : undefined
    );
    const list = store.list();
    if (asJson) {
      printOut({ ok: true, sessions: list }, true);
    } else if (list.length === 0) {
      printOut('(暂无已保存的 CLI 会话)', false);
    } else {
      const lines = list.map(
        (s) => `${s.id}  [turns:${s.turnCount} msgs:${s.messageCount} ${s.sandboxMode}]  ${s.title}  (${s.cwd})`
      );
      printOut(lines.join('\n'), false);
    }
    return;
  }

  if (cmd === 'agent' || cmd === 'exec' || cmd === 'resume') {
    const store = new core.CliThreadStore(
      typeof flags['sessions-dir'] === 'string' ? path.resolve(cwd, flags['sessions-dir']) : undefined
    );
    let resumeTarget =
      typeof flags.session === 'string'
        ? flags.session
        : flags.last || flags.continue
          ? 'last'
          : undefined;

    let goalParts = [...positional];
    if (cmd === 'resume') {
      if (!resumeTarget) {
        if (goalParts[0] && (/^thr_/.test(goalParts[0]) || goalParts[0] === 'last')) {
          resumeTarget = goalParts.shift();
        } else {
          resumeTarget = 'last';
        }
      }
    }

    const goal = goalParts.join(' ').trim();
    if (!goal) {
      printOut({ ok: false, error: '请提供任务描述，例如：petpilot agent "修复单测失败"' }, asJson);
      process.exitCode = 1;
      return;
    }

    let thread = resumeTarget ? store.get(resumeTarget) : null;
    if (cmd === 'resume' && !thread) {
      printOut({ ok: false, error: `未找到可恢复的 CLI 会话：${resumeTarget || 'last'}` }, asJson);
      process.exitCode = 1;
      return;
    }

    const effectiveCwd = thread?.cwd || cwd;
    const tomlCfg = core.loadLayeredCodexConfig(effectiveCwd, {
      profileName: typeof flags.profile === 'string' ? flags.profile : undefined
    });
    const loadedProfile = typeof flags.profile === 'string' ? core.resolveCliModelProfile(flags.profile) : null;
    const provider = core.detectHeadlessProvider(
      String(flags['base-url'] || loadedProfile?.baseUrl || tomlCfg.baseUrl || thread?.baseUrl || process.env.PETPILOT_API_BASE || process.env.OPENAI_BASE_URL || ''),
      String(flags.model || loadedProfile?.mainModel || tomlCfg.model || thread?.model || process.env.PETPILOT_MODEL || ''),
      typeof flags.provider === 'string' ? flags.provider : (loadedProfile?.provider || tomlCfg.modelProvider)
    );
    const defaultBaseForProvider =
      provider === 'anthropic'
        ? 'https://api.anthropic.com'
        : provider === 'gemini'
          ? 'https://generativelanguage.googleapis.com'
          : provider === 'ollama'
            ? 'http://127.0.0.1:11434/v1'
            : '';
    const baseUrl = String(
      flags['base-url'] || loadedProfile?.baseUrl || tomlCfg.baseUrl || thread?.baseUrl || process.env.PETPILOT_API_BASE || process.env.OPENAI_BASE_URL || defaultBaseForProvider
    ).replace(/\/+$/, '');
    const apiKey = String(
      flags['api-key'] ||
      loadedProfile?.apiKey ||
      (tomlCfg.apiKeyEnv ? process.env[tomlCfg.apiKeyEnv] : '') ||
      process.env.PETPILOT_API_KEY ||
      (provider === 'anthropic' ? process.env.ANTHROPIC_API_KEY : '') ||
      (provider === 'gemini' ? process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY : '') ||
      process.env.OPENAI_API_KEY ||
      ''
    );
    const model = String(
      flags.model ||
      loadedProfile?.mainModel ||
      tomlCfg.model ||
      thread?.model ||
      process.env.PETPILOT_MODEL ||
      (provider === 'anthropic' ? 'claude-sonnet-4-20250514' : provider === 'gemini' ? 'gemini-2.5-flash' : 'qwen-plus')
    );
    const sandboxMode = ['read-only', 'workspace-write', 'danger-full-access'].includes(String(flags.sandbox))
      ? String(flags.sandbox)
      : tomlCfg.sandboxMode || thread?.sandboxMode || 'workspace-write';
    const allowNetwork = flags['no-network']
      ? false
      : typeof tomlCfg.sandboxAllowNetwork === 'boolean'
        ? tomlCfg.sandboxAllowNetwork
        : sandboxMode !== 'read-only';
    const maxRounds = flags['max-rounds'] ? Number(flags['max-rounds']) : 12;

    if (!baseUrl) {
      printOut(
        {
          ok: false,
          error: '未配置推理接口：请传入 --base-url 或设置 PETPILOT_API_BASE / OPENAI_BASE_URL（本地 llama-server 亦可直接指向 http://127.0.0.1:<port>/v1）。',
          contextPreview: core.buildCodexProjectPromptBlock(effectiveCwd, effectiveCwd).slice(0, 600)
        },
        asJson
      );
      process.exitCode = 2;
      return;
    }

    if (!thread) {
      thread = store.create({
        cwd: effectiveCwd,
        title: goal.slice(0, 40),
        sandboxMode,
        allowNetwork,
        model,
        baseUrl
      });
    }

    let outputSchema;
    if (typeof flags['output-schema'] === 'string') {
      const schemaPath = path.resolve(effectiveCwd, flags['output-schema']);
      outputSchema = JSON.parse(fs.readFileSync(schemaPath, 'utf-8'));
    }

    const res = await core.runHeadlessCodexAgent({
      prompt: goal,
      cwd: effectiveCwd,
      provider,
      baseUrl,
      apiKey,
      model,
      images: flags._images,
      sandboxMode,
      allowNetwork,
      maxRounds,
      outputSchema,
      initialMessages: thread.messages,
      threadId: thread.id,
      onEvent: asJsonl
        ? (evt) => {
            process.stdout.write(JSON.stringify({ ...evt, threadId: thread.id }) + '\n');
          }
        : undefined
    });

    if (res.updatedMessages) {
      thread.messages = res.updatedMessages.slice(-80);
    }
    thread.turnCount += 1;
    thread.sandboxMode = sandboxMode;
    store.save(thread);

    if (typeof flags['output-last-message'] === 'string' && res.finalOutput) {
      const outPath = path.resolve(effectiveCwd, flags['output-last-message']);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, res.finalOutput, 'utf-8');
    }

    if (!asJsonl) {
      printOut(
        asJson ? { ...res, threadId: thread.id, turnCount: thread.turnCount } : (res.ok ? res.finalOutput : res.error || res.finalOutput),
        asJson
      );
    }
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  if (cmd === 'chat') {
    const store = new core.CliThreadStore(
      typeof flags['sessions-dir'] === 'string' ? path.resolve(cwd, flags['sessions-dir']) : undefined
    );
    const resumeArg = typeof flags.resume === 'string' ? flags.resume : flags.last ? 'last' : undefined;
    let thread = resumeArg ? store.get(resumeArg) : null;
    const effectiveCwd = thread?.cwd || cwd;
    const loadedProfile = typeof flags.profile === 'string' ? core.resolveCliModelProfile(flags.profile) : null;
    const provider = core.detectHeadlessProvider(
      String(flags['base-url'] || loadedProfile?.baseUrl || thread?.baseUrl || process.env.PETPILOT_API_BASE || process.env.OPENAI_BASE_URL || ''),
      String(flags.model || loadedProfile?.mainModel || thread?.model || process.env.PETPILOT_MODEL || ''),
      typeof flags.provider === 'string' ? flags.provider : loadedProfile?.provider
    );
    const defaultBaseForProvider =
      provider === 'anthropic'
        ? 'https://api.anthropic.com'
        : provider === 'gemini'
          ? 'https://generativelanguage.googleapis.com'
          : provider === 'ollama'
            ? 'http://127.0.0.1:11434/v1'
            : '';
    const baseUrl = String(
      flags['base-url'] || loadedProfile?.baseUrl || thread?.baseUrl || process.env.PETPILOT_API_BASE || process.env.OPENAI_BASE_URL || defaultBaseForProvider
    ).replace(/\/+$/, '');
    const apiKey = String(
      flags['api-key'] ||
      loadedProfile?.apiKey ||
      process.env.PETPILOT_API_KEY ||
      (provider === 'anthropic' ? process.env.ANTHROPIC_API_KEY : '') ||
      (provider === 'gemini' ? process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY : '') ||
      process.env.OPENAI_API_KEY ||
      ''
    );
    let model = String(
      flags.model ||
      loadedProfile?.mainModel ||
      thread?.model ||
      process.env.PETPILOT_MODEL ||
      (provider === 'anthropic' ? 'claude-sonnet-4-20250514' : provider === 'gemini' ? 'gemini-2.5-flash' : 'qwen-plus')
    );
    let sandboxMode = ['read-only', 'workspace-write', 'danger-full-access'].includes(String(flags.sandbox))
      ? String(flags.sandbox)
      : thread?.sandboxMode || 'workspace-write';
    let sessionTokens = 0;
    let sessionCached = 0;
    let sessionCostUsd = 0;

    if (!thread) {
      thread = store.create({
        cwd: effectiveCwd,
        title: `repl-${path.basename(effectiveCwd)}`,
        sandboxMode,
        allowNetwork: !flags['no-network'] && sandboxMode !== 'read-only',
        model,
        baseUrl
      });
    }

    const rewindMgr = new core.TurnRewindManager(effectiveCwd, thread.id);

    process.stdout.write(`🐾 PetPilot Interactive TUI [${thread.id}] (${effectiveCwd} | model=${model} | sandbox=${sandboxMode})\n`);
    process.stdout.write('支持 Tab 补全 /命令 与 @文件，Ctrl+C 中断当前轮次不退出。常用：/status /diff /review /resume /mcp /rewind /mode /doctor /compact /verify /exit\n');

    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: Boolean(process.stdin.isTTY),
      completer: core.buildCliCompleter(effectiveCwd)
    });
    let activeAbort = null;
    rl.on('SIGINT', () => {
      if (activeAbort && !activeAbort.signal.aborted) {
        activeAbort.abort();
        process.stdout.write('\n⚡ 已中断当前生成，可直接输入纠偏指令继续…\n');
      } else {
        process.stdout.write(`\n已保存会话 ${thread.id}，再见。\n`);
        rl.close();
      }
    });
    const askLine = (promptText) =>
      new Promise((resolve) => {
        rl.question(promptText, (ans) => resolve(ans));
      });
    let sessionAutoApprove = sandboxMode === 'danger-full-access';
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line === '/exit' || line === '/quit') {
        process.stdout.write(`已保存会话 ${thread.id}，再见。\n`);
        break;
      }
      if (line === '/help') {
        process.stdout.write('命令：/status /diff [file] /review /resume [idx|id] /mcp /agents /config /memory /rewind [n] [both|code|chat] /mode [default|acceptEdits|plan|bypassPermissions] /doctor /model <name> /sandbox <mode> /plan /init /export [md|json|jsonl] /cost /context /compact /verify /exit\n');
        continue;
      }
      if (line === '/status') {
        const gitSnap = core.getWorkspaceGitChanges(effectiveCwd, 'all');
        const skills = core.discoverAgentSkills(effectiveCwd);
        const agents = core.discoverCustomAgents(effectiveCwd);
        process.stdout.write(
          `${core.formatStatusDashboard({
            threadId: thread.id,
            cwd: effectiveCwd,
            model,
            provider,
            sandboxMode,
            turnCount: thread.turnCount,
            sessionTokens,
            sessionCached,
            sessionCostUsd,
            gitBranch: gitSnap.isGitRepo ? gitSnap.branch : undefined,
            dirtyFiles: gitSnap.isGitRepo ? gitSnap.files.length : undefined,
            skillsCount: skills.length,
            agentsCount: agents.length
          })}\n`
        );
        continue;
      }
      if (line === '/mcp') {
        process.stdout.write(`${core.formatMcpStatusSummary(effectiveCwd)}\n`);
        continue;
      }
      if (line === '/review') {
        const rev = core.inspectGitDiffForReview({ workspaceDir: effectiveCwd });
        process.stdout.write(`${rev.report}\n`);
        continue;
      }
      if (line === '/resume' || line.startsWith('/resume ')) {
        const sel = line.slice('/resume'.length).trim();
        const allThreads = store.list();
        if (!sel) {
          process.stdout.write(`${core.formatSessionPickerList(allThreads)}\n`);
          continue;
        }
        const picked = core.selectSessionByIndexOrId(allThreads, sel);
        if (!picked) {
          process.stdout.write(`❌ 未找到匹配的会话：${sel}\n`);
          continue;
        }
        thread = picked;
        sandboxMode = thread.sandboxMode || sandboxMode;
        process.stdout.write(`🔄 已切换至会话 ${thread.id}（${thread.turnCount} turns | ${thread.cwd}）\n`);
        continue;
      }
      if (line === '/doctor') {
        const rep = core.runPetPilotDoctor(effectiveCwd);
        process.stdout.write(`${core.formatDoctorReport(rep)}\n`);
        continue;
      }
      if (line === '/mode' || line.startsWith('/mode ')) {
        const rawMode = line.slice('/mode'.length).trim();
        if (!rawMode) {
          process.stdout.write(`🛡️ 当前沙箱档位：${sandboxMode}（可用 /mode default | acceptEdits | plan | bypassPermissions）\n`);
          continue;
        }
        const normalized = core.normalizeClaudePermissionMode(rawMode);
        if (!normalized) {
          process.stdout.write('可选权限模式：default | acceptEdits | plan | bypassPermissions\n');
          continue;
        }
        const mapped = core.mapClaudePermissionModeToCodex(normalized);
        sandboxMode = mapped.sandboxMode;
        thread.sandboxMode = sandboxMode;
        store.save(thread);
        process.stdout.write(`🛡️ 权限模式已切换为 ${mapped.label}（sandbox=${mapped.sandboxMode} | approval=${mapped.approvalPolicy}）\n`);
        continue;
      }
      if (line === '/diff' || line.startsWith('/diff ')) {
        const fileArg = line.slice('/diff'.length).trim();
        if (fileArg) {
          const fd = core.getFileGitDiff(effectiveCwd, fileArg, 'all');
          process.stdout.write(`${core.colorizeUnifiedDiff(fd.rawDiff || '(该文件无变更)')}\n`);
        } else {
          const snap = core.getWorkspaceGitChanges(effectiveCwd, 'all');
          process.stdout.write(
            snap.isGitRepo
              ? `🌿 ${snap.branch} (+${snap.totalAdditions}/-${snap.totalDeletions}, ${snap.files.length} files)\n${snap.files.map((f) => `  ${f.status} ${f.path}`).join('\n') || '  (clean)'}\n`
              : `${snap.error || '非 Git 仓库'}\n`
          );
        }
        continue;
      }
      if (line === '/agents') {
        const agents = core.discoverCustomAgents(effectiveCwd);
        process.stdout.write(
          agents.length
            ? `🤖 已发现 ${agents.length} 个自定义子代理：\n${agents.map((a) => `  - ${a.name} [${a.scope}] ${a.description} (${a.sandboxMode || 'default'})`).join('\n')}\n`
            : '暂无自定义子代理（运行 /init 可生成默认只读审阅子代理）。\n'
        );
        continue;
      }
      if (line === '/config') {
        const cfg = core.loadLayeredCodexConfig(effectiveCwd);
        process.stdout.write(
          `⚙️ 分层配置来源 (${cfg.sources.length}): ${cfg.sources.join(' -> ') || '(使用默认配置)'}\n` +
          `   model=${model} | provider=${provider} | sandbox=${sandboxMode} | shell_env=${cfg.shellEnvironmentPolicy.inherit || 'core'}\n`
        );
        continue;
      }
      if (line.startsWith('/model ')) {
        const nextModel = line.slice('/model '.length).trim();
        if (nextModel) {
          model = nextModel;
          thread.model = model;
          store.save(thread);
          process.stdout.write(`🧠 当前会话模型已切换为：${model}\n`);
        }
        continue;
      }
      if (line === '/init') {
        const res = core.scaffoldCodexProject(effectiveCwd);
        process.stdout.write(`${res.summary}\n`);
        continue;
      }
      if (line === '/memory' || line.startsWith('/memory ')) {
        const idx = core.readProjectMemoryIndex(effectiveCwd);
        const notes = core.listProjectMemoryNotes(effectiveCwd);
        process.stdout.write(
          notes.length
            ? `🧠 项目记忆（${notes.length} 条 · ${idx.memoryDir}）：\n${notes.map((n) => `  - [${n.scope}] ${n.topic}: ${n.title} (${n.category}) — ${n.summary}`).join('\n')}\n`
            : `🧠 暂无项目记忆（可用 petpilot memory add <topic> "<title>" "<content>" 写入，目录：${idx.memoryDir}）。\n`
        );
        continue;
      }
      if (line === '/export' || line.startsWith('/export ')) {
        const parts = line.split(/\s+/).slice(1);
        const fmt = ['md', 'json', 'jsonl', 'html'].includes(parts[0]) ? parts[0] : 'md';
        const outFile = parts[1] || (parts[0] && !['md', 'json', 'jsonl', 'html'].includes(parts[0]) ? parts[0] : '');
        const txt = fmt === 'html' ? core.renderInteractiveHtmlReplay(thread) : core.exportCliThreadTranscript(thread, fmt);
        if (outFile) {
          const dest = path.resolve(effectiveCwd, outFile);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, txt, 'utf-8');
          process.stdout.write(`📤 已导出当前会话 (${fmt}) 至 ${dest}\n`);
        } else {
          process.stdout.write(txt);
        }
        continue;
      }
      if (line === '/cost') {
        process.stdout.write(
          `💰 本次 REPL 累计：${sessionTokens.toLocaleString()} tokens（缓存命中 ${sessionCached.toLocaleString()}）· 预估费用 $${sessionCostUsd.toFixed(4)}\n`
        );
        continue;
      }
      if (line === '/context') {
        const skills = core.discoverAgentSkills(effectiveCwd);
        process.stdout.write(
          `${core.buildCodexProjectPromptBlock(effectiveCwd, effectiveCwd) || '(无项目指令)'}\nSkills (${skills.length}): ${skills.map((s) => s.name).join(', ') || '无'}\n`
        );
        continue;
      }
      if (line === '/plan') {
        sandboxMode = sandboxMode === 'read-only' ? 'workspace-write' : 'read-only';
        thread.sandboxMode = sandboxMode;
        store.save(thread);
        process.stdout.write(`🧭 已切换沙箱档位：${sandboxMode}\n`);
        continue;
      }
      if (line.startsWith('/sandbox ')) {
        const nextMode = line.slice('/sandbox '.length).trim();
        if (['read-only', 'workspace-write', 'danger-full-access'].includes(nextMode)) {
          sandboxMode = nextMode;
          thread.sandboxMode = sandboxMode;
          store.save(thread);
          process.stdout.write(`🛡️ 沙箱档位已切换为：${sandboxMode}\n`);
        } else {
          process.stdout.write('可选值：read-only | workspace-write | danger-full-access\n');
        }
        continue;
      }
      if (line === '/compact' || line.startsWith('/compact ')) {
        const focus = line.slice('/compact'.length).trim();
        const cmp = core.compactConversationHistory(thread.messages, {
          focus: focus || undefined,
          keepRecentCount: 6
        });
        if (cmp.compacted) {
          thread.messages = cmp.messages;
          store.save(thread);
          process.stdout.write(`🗜️ 上下文已压缩：${cmp.summary}${focus ? `（重点保留：${focus}）` : ''}\n`);
        } else {
          process.stdout.write(`🗜️ 上下文已压缩（当前仅 ${thread.messages.length} 条消息，已处于最精简状态${focus ? `；已记录保留焦点：${focus}` : ''}）\n`);
        }
        continue;
      }
      if (line === '/verify') {
        const v = await core.executeVerifyProject({}, {
          workspaceDir: effectiveCwd,
          runCommand: async (command) => {
            const t0 = Date.now();
            const r = spawnSync(process.platform === 'win32' ? 'powershell.exe' : '/bin/zsh',
              process.platform === 'win32' ? ['-NoProfile', '-Command', command] : ['-lc', command],
              { cwd: effectiveCwd, encoding: 'utf-8', maxBuffer: 8 * 1024 * 1024 }
            );
            return { exitCode: r.status ?? 1, output: `${r.stdout || ''}\n${r.stderr || ''}`.trim(), durationMs: Date.now() - t0 };
          }
        });
        process.stdout.write(`${v.summary}\n`);
        continue;
      }
      if (line === '/rewind' || line.startsWith('/rewind ')) {
        const parts = line.split(/\s+/).slice(1);
        try {
          if (parts.length === 0) {
            process.stdout.write(`${core.formatRewindChecklist(rewindMgr.listCheckpoints())}\n`);
            continue;
          }
          const turnIdx = Number(parts[0]);
          if (!Number.isSafeInteger(turnIdx) || turnIdx < 1 || parts.length > 2) {
            process.stdout.write('用法：/rewind [轮次编号] [both|code_only|chat_only]\n');
            continue;
          }
          const mode = core.normalizeRewindMode(parts[1] || 'both');
          const rw = rewindMgr.rewindToTurn(turnIdx, mode, thread.messages);
          if (rw.ok && rw.restoredChat && Array.isArray(rw.restoredMessages)) {
            thread.messages = rw.restoredMessages;
            store.save(thread);
          }
          process.stdout.write(`${rw.summary}\n`);
        } catch (error) {
          process.stdout.write(`回溯未完成。\n${error.message}\n`);
        }
        continue;
      }
      if (!baseUrl) {
        process.stdout.write('⚠️ 未配置 --base-url 或 PETPILOT_API_BASE，无法发送推理请求。\n');
        continue;
      }
      try {
        rewindMgr.recordTurnCheckpoint({ label: line.slice(0, 80), messageCount: thread.messages.length });
      } catch (error) {
        process.stdout.write(`未能保存本轮开始前的检查点。\n${error.message}\n`);
      }
      const expandedSlash = line.startsWith('/') ? core.expandClaudeSlashCommand(line, effectiveCwd) : null;
      const effectivePrompt = expandedSlash?.matched && expandedSlash.expandedPrompt ? expandedSlash.expandedPrompt : line;
      if (expandedSlash?.matched && expandedSlash.command) {
        process.stdout.write(`⚡ 已展开自定义命令 /${expandedSlash.command.name} (${expandedSlash.command.scope})\n`);
      }
      const turnStart = Date.now();
      const spinner = new core.CliSpinnerBar(process.stdout);
      activeAbort = new AbortController();
      spinner.start(`正在推理 (${model})…`);
      let res;
      try {
        res = await core.runHeadlessCodexAgent({
          prompt: effectivePrompt,
          cwd: effectiveCwd,
          provider,
          baseUrl,
          apiKey,
          model,
          sandboxMode,
          allowNetwork: !flags['no-network'] && sandboxMode !== 'read-only',
          initialMessages: thread.messages,
          threadId: thread.id,
          signal: activeAbort.signal,
          onApprovePatch:
            process.stdin.isTTY && !sessionAutoApprove
              ? async (_patchText, plan) => {
                  spinner.stop();
                  const decisions = {};
                  let autoAll = false;
                  for (const h of plan.hunks) {
                    if (autoAll) {
                      decisions[h.id] = { action: 'accept' };
                      continue;
                    }
                    process.stdout.write(
                      `\n${core.renderInlineApprovalPrompt({
                        title: h.header,
                        filePath: h.filePath,
                        rawDiff: h.rawDiff,
                        additions: h.additions,
                        deletions: h.deletions
                      })}\n`
                    );
                    const rawKey = await askLine('选择 [y/n/a/c]: ');
                    const parsed = core.parseTuiApprovalKey(rawKey);
                    if (parsed.decision === 'accept_session') {
                      autoAll = true;
                      sessionAutoApprove = true;
                      decisions[h.id] = { action: 'accept' };
                    } else if (parsed.decision === 'reject') {
                      decisions[h.id] = { action: 'reject' };
                    } else if (parsed.decision === 'comment') {
                      const note = await askLine('批注返工意见: ');
                      decisions[h.id] = { action: 'comment', comment: note.trim() || '请按上下文重新调整此块' };
                    } else {
                      decisions[h.id] = { action: 'accept' };
                    }
                  }
                  const anyAccepted = Object.values(decisions).some((d) => d.action === 'accept');
                  const anyRejected = Object.values(decisions).some((d) => d.action !== 'accept');
                  spinner.start('继续执行…');
                  if (!anyAccepted && !anyRejected) return { approved: false };
                  return { approved: true, decisions, autoApproveSession: autoAll };
                }
              : undefined,
          onEvent: (ev) => {
            if (ev.type === 'tool.call') {
              spinner.update(`🔧 ${ev.payload.name} ${JSON.stringify(ev.payload.args || {}).slice(0, 60)}`);
            } else if (ev.type === 'thinking') {
              spinner.update(`💭 思考中… (${ev.payload.blocks || 1} 段)`);
            } else if (ev.type === 'turn.round') {
              spinner.update(`🔄 第 ${ev.payload.round || 1} 轮推理…`);
            }
          }
        });
      } finally {
        spinner.stop();
        activeAbort = null;
      }
      if (res.updatedMessages) thread.messages = res.updatedMessages.slice(-80);
      thread.turnCount += 1;
      store.save(thread);
      if (res.usage) {
        sessionTokens += res.usage.totalTokens || 0;
        sessionCached += res.usage.cachedTokens || 0;
        sessionCostUsd += res.usage.costUsd || 0;
      }
      process.stdout.write(`${res.ok ? res.finalOutput : `⚠️ ${res.error}`}\n`);
      process.stdout.write(
        core.formatTurnFooterBar({
          model,
          provider: res.provider || provider,
          rounds: res.rounds,
          toolCallsCount: res.toolCallsCount,
          durationMs: Date.now() - turnStart,
          totalTokens: res.usage?.totalTokens,
          cachedTokens: res.usage?.cachedTokens,
          costUsd: res.usage?.costUsd
        }) + '\n'
      );
    }
    rl.close();
    return;
  }

  if (cmd === 'serve') {
    const server = new core.CodexAppServer({
      sessionsDir: typeof flags['sessions-dir'] === 'string' ? path.resolve(cwd, flags['sessions-dir']) : undefined,
      baseUrl: typeof flags['base-url'] === 'string' ? flags['base-url'] : process.env.PETPILOT_API_BASE || process.env.OPENAI_BASE_URL,
      apiKey: typeof flags['api-key'] === 'string' ? flags['api-key'] : process.env.PETPILOT_API_KEY || process.env.OPENAI_API_KEY,
      model: typeof flags.model === 'string' ? flags.model : process.env.PETPILOT_MODEL
    });

    if (flags.stdio || !flags.port) {
      server.attachStdio(process.stdin, process.stdout);
      process.stderr.write('PetPilot JSON-RPC 2.0 App-Server listening on stdio\n');
      return;
    }

    const port = Number(flags.port) || 48120;
    const token = typeof flags.token === 'string' ? flags.token : undefined;
    const httpSrv = await server.listenHttp({ port, token });
    printOut(
      asJson
        ? { ok: true, transport: 'http', url: httpSrv.url, rpcEndpoint: `${httpSrv.url}/rpc`, eventsEndpoint: `${httpSrv.url}/events` }
        : `PetPilot JSON-RPC 2.0 App-Server listening on ${httpSrv.url} (POST /rpc, GET /events, GET /health)`,
      asJson
    );
    return;
  }

  if (cmd === 'mcp-serve') {
    const allowTools = typeof flags['allow-tools'] === 'string'
      ? flags['allow-tools'].split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
    const mcp = new core.PetPilotMcpServer({
      cwd,
      readOnly: Boolean(flags['read-only']),
      allowTools
    });
    mcp.attachStdio(process.stdin, process.stdout);
    process.stderr.write(`PetPilot MCP stdio server ready (cwd=${cwd}, tools=${mcp.listTools().length})\n`);
    return;
  }

  if (cmd === 'eval') {
    if (flags.golden) {
      const golden = await core.runGoldenStabilitySuite();
      printOut(asJson ? golden : golden.markdownSummary, asJson);
      process.exitCode = golden.ok ? 0 : 1;
      return;
    }
    const offlineSmoke = Boolean(flags['offline-smoke']);
    const loadedProfile = typeof flags.profile === 'string' ? core.resolveCliModelProfile(flags.profile) : null;
    const provider = core.detectHeadlessProvider(
      String(flags['base-url'] || loadedProfile?.baseUrl || process.env.PETPILOT_API_BASE || process.env.OPENAI_BASE_URL || ''),
      String(flags.model || loadedProfile?.mainModel || process.env.PETPILOT_MODEL || ''),
      typeof flags.provider === 'string' ? flags.provider : loadedProfile?.provider
    );
    const defaultBase =
      provider === 'anthropic'
        ? 'https://api.anthropic.com'
        : provider === 'gemini'
          ? 'https://generativelanguage.googleapis.com'
          : provider === 'ollama'
            ? 'http://127.0.0.1:11434/v1'
            : '';
    const baseUrl = String(
      flags['base-url'] || loadedProfile?.baseUrl || process.env.PETPILOT_API_BASE || process.env.OPENAI_BASE_URL || defaultBase
    ).replace(/\/+$/, '');
    const apiKey = String(
      flags['api-key'] ||
      loadedProfile?.apiKey ||
      process.env.PETPILOT_API_KEY ||
      (provider === 'anthropic' ? process.env.ANTHROPIC_API_KEY : '') ||
      (provider === 'gemini' ? process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY : '') ||
      process.env.OPENAI_API_KEY ||
      ''
    );
    const model = String(flags.model || loadedProfile?.mainModel || process.env.PETPILOT_MODEL || 'qwen-plus');
    let suiteName;
    let tasks;
    if (typeof flags.suite === 'string') {
      const loaded = core.loadEvalSuiteFromFile(path.resolve(cwd, flags.suite));
      suiteName = loaded.suiteName;
      tasks = loaded.tasks;
    }
    const taskIds = typeof flags.tasks === 'string'
      ? flags.tasks.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;

    if (!offlineSmoke && !baseUrl) {
      printOut({ ok: false, error: '评测需要 --base-url / --profile，或传入 --offline-smoke 验证本地评测基线。' }, asJson);
      process.exitCode = 2;
      return;
    }

    const report = await core.runEvalSuite({
      suiteName,
      tasks,
      taskIds,
      offlineSmoke,
      provider,
      baseUrl,
      apiKey,
      model,
      maxRounds: flags['max-rounds'] ? Number(flags['max-rounds']) : 8
    });

    const md = core.formatEvalReportMarkdown(report);
    if (typeof flags.report === 'string') {
      const outPath = path.resolve(cwd, flags.report);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, md, 'utf-8');
    }
    printOut(asJson ? report : md, asJson);
    process.exitCode = report.ok ? 0 : 1;
    return;
  }

  if (cmd === 'pr-fix') {
    const dryRun = Boolean(flags['dry-run']);
    const tomlCfg = core.loadLayeredCodexConfig(cwd, {
      profileName: typeof flags.profile === 'string' ? flags.profile : undefined
    });
    const loadedProfile = typeof flags.profile === 'string' ? core.resolveCliModelProfile(flags.profile) : null;
    const provider = core.detectHeadlessProvider(
      String(flags['base-url'] || loadedProfile?.baseUrl || tomlCfg.baseUrl || process.env.PETPILOT_API_BASE || process.env.OPENAI_BASE_URL || ''),
      String(flags.model || loadedProfile?.mainModel || tomlCfg.model || process.env.PETPILOT_MODEL || ''),
      typeof flags.provider === 'string' ? flags.provider : (loadedProfile?.provider || tomlCfg.modelProvider)
    );
    const defaultBase =
      provider === 'anthropic'
        ? 'https://api.anthropic.com'
        : provider === 'gemini'
          ? 'https://generativelanguage.googleapis.com'
          : provider === 'ollama'
            ? 'http://127.0.0.1:11434/v1'
            : '';
    const baseUrl = String(
      flags['base-url'] || loadedProfile?.baseUrl || tomlCfg.baseUrl || process.env.PETPILOT_API_BASE || process.env.OPENAI_BASE_URL || defaultBase
    ).replace(/\/+$/, '');
    const apiKey = String(
      flags['api-key'] ||
      loadedProfile?.apiKey ||
      (tomlCfg.apiKeyEnv ? process.env[tomlCfg.apiKeyEnv] : '') ||
      process.env.PETPILOT_API_KEY ||
      (provider === 'anthropic' ? process.env.ANTHROPIC_API_KEY : '') ||
      (provider === 'gemini' ? process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY : '') ||
      process.env.OPENAI_API_KEY ||
      ''
    );
    const model = String(flags.model || loadedProfile?.mainModel || tomlCfg.model || process.env.PETPILOT_MODEL || 'qwen-plus');

    if (!dryRun && !baseUrl) {
      printOut({ ok: false, error: '自动修复需要配置 --base-url / --profile / config.toml，或加 --dry-run 仅输出 CI 诊断报告。' }, asJson);
      process.exitCode = 2;
      return;
    }

    const res = await core.runPrFixWorkflow({
      cwd,
      prNumber: typeof flags.pr === 'string' ? flags.pr : undefined,
      logFile: typeof flags.log === 'string' ? flags.log : undefined,
      verifyCmd: typeof flags.cmd === 'string' ? flags.cmd : undefined,
      baseRef: typeof flags['merge-base'] === 'string' ? flags['merge-base'] : undefined,
      dryRun,
      provider,
      baseUrl,
      apiKey,
      model
    });
    printOut(
      asJson ? res : `${res.triage.summary}\n${res.finalOutput || (dryRun ? res.prompt : res.error || '')}`,
      asJson
    );
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  if (cmd === 'sync') {
    const sub = positional[0] || 'status';
    const target = typeof flags.target === 'string' ? flags.target : process.env.PETPILOT_SYNC_TARGET || '';
    const passphrase = typeof flags.passphrase === 'string' ? flags.passphrase : process.env.PETPILOT_SYNC_PASSPHRASE || '';
    const sshKey = typeof flags['ssh-key'] === 'string' ? flags['ssh-key'] : process.env.ECS_SSH_KEY;

    if (sub === 'push') {
      if (!target || !passphrase) {
        printOut({ ok: false, error: '用法：petpilot sync push --target <目录或 ssh://user@host:/path> --passphrase <口令>（或设置 PETPILOT_SYNC_PASSPHRASE）' }, asJson);
        process.exitCode = 2;
        return;
      }
      const res = core.pushEncryptedSyncToTarget(target, passphrase, { sshKey });
      printOut(asJson ? res : `🔐 已加密推送同步包至 ${res.target}（rev=${res.revisionHash} · ${res.bytes} bytes）`, asJson);
      return;
    }
    if (sub === 'pull') {
      if (!target || !passphrase) {
        printOut({ ok: false, error: '用法：petpilot sync pull --target <目录或 ssh://user@host:/path> --passphrase <口令>' }, asJson);
        process.exitCode = 2;
        return;
      }
      const res = core.pullEncryptedSyncFromTarget(target, passphrase, { sshKey });
      printOut(
        asJson
          ? res
          : `🔓 已拉取并三路合并加密同步包（rev=${res.revisionHash} · 记忆+${res.stats.memoriesAdded}/更新${res.stats.memoriesUpdated} · 规则+${res.stats.execPolicyRulesMerged} · Hooks+${res.stats.hooksMerged} · 巡检+${res.stats.patrolsMerged}）`,
        asJson
      );
      return;
    }
    printOut({ ok: false, error: `未知 sync 子命令：${sub}（支持 push | pull）` }, asJson);
    process.exitCode = 2;
    return;
  }

  if (cmd === 'doctor') {
    const report = core.runPetPilotDoctor(cwd);
    printOut(asJson ? report : core.formatDoctorReport(report), asJson);
    process.exitCode = report.ok ? 0 : 1;
    return;
  }

  if (cmd === 'audit') {
    const limit = flags.limit ? Number(flags.limit) : 30;
    const entries = core.queryAuditTrail({
      category: typeof flags.category === 'string' ? flags.category : undefined,
      status: typeof flags.status === 'string' ? flags.status : undefined,
      limit
    });
    const summary = core.summarizeAuditTrail(entries);
    printOut(asJson ? { ok: true, summary, entries } : core.exportAuditTrailMarkdown(entries), asJson);
    return;
  }

  if (cmd === 'patrol') {
    const sub = positional[0] || 'list';
    const patrolStore = new core.ScheduledPatrolStore();
    if (sub === 'list') {
      const jobs = patrolStore.listJobs();
      printOut(
        asJson
          ? { ok: true, jobs }
          : jobs.length
            ? `⏰ 后台定时巡检任务（共 ${jobs.length} 个）：\n${jobs.map((j) => `  - [${j.id}] ${j.name} (${j.cron} · ${j.scheduleInput}) -> ${j.prompt}`).join('\n')}`
            : '⏰ 暂无定时巡检任务（用法：petpilot patrol add "<名称>" "每天早上 9 点" "<巡检指令>"）。',
        asJson
      );
      return;
    }
    if (sub === 'add') {
      const name = positional[1];
      const schedule = positional[2];
      const prompt = positional.slice(3).join(' ');
      if (!name || !schedule || !prompt) {
        printOut({ ok: false, error: '用法：petpilot patrol add "<名称>" "<排程或Cron>" "<巡检提示词>"' }, asJson);
        process.exitCode = 2;
        return;
      }
      const saved = patrolStore.upsertJob({ name, schedule, prompt, workspaceDir: cwd });
      printOut(asJson ? { ok: true, job: saved } : `✅ 已创建后台巡检任务 [${saved.id}] ${saved.name} (cron: ${saved.cron})`, asJson);
      return;
    }
    if (sub === 'rm' || sub === 'delete') {
      const id = positional[1];
      if (!id) {
        printOut({ ok: false, error: '用法：petpilot patrol rm <jobId>' }, asJson);
        process.exitCode = 2;
        return;
      }
      const ok = patrolStore.deleteJob(id);
      printOut(asJson ? { ok, id } : ok ? `🗑️ 已删除巡检任务 ${id}` : `未找到巡检任务 ${id}`, asJson);
      process.exitCode = ok ? 0 : 1;
      return;
    }
    printOut({ ok: false, error: `未知 patrol 子命令：${sub}（支持 list | add | rm）` }, asJson);
    process.exitCode = 2;
    return;
  }

  if (cmd === 'memory') {
    const sub = positional[0] || 'list';
    const scope = flags.repo ? 'repo' : undefined;
    if (sub === 'list') {
      const notes = core.listProjectMemoryNotes(cwd);
      const index = core.readProjectMemoryIndex(cwd);
      printOut(
        asJson
          ? { ok: true, notes, index }
          : notes.length
            ? `🧠 项目自动记忆（${notes.length} 条 · ${index.memoryDir}）\n${notes.map((n) => `  - [${n.scope}] ${n.topic} (${n.category}): ${n.title} — ${n.summary}`).join('\n')}`
            : `🧠 当前项目暂无持久化记忆（目录：${index.memoryDir}）`,
        asJson
      );
      return;
    }
    if (sub === 'show') {
      const topic = positional[1];
      if (!topic) {
        printOut({ ok: false, error: '用法：petpilot memory show <topic>' }, asJson);
        process.exitCode = 2;
        return;
      }
      const note = core.readProjectMemoryNote(cwd, topic, { scope });
      if (!note) {
        printOut({ ok: false, error: `未找到记忆专题：${topic}` }, asJson);
        process.exitCode = 1;
        return;
      }
      printOut(asJson ? { ok: true, note } : `# ${note.title} (${note.topic} · ${note.category})\n\n${note.content}`, asJson);
      return;
    }
    if (sub === 'add' || sub === 'save') {
      const topic = positional[1];
      const title = positional[2];
      const content = positional.slice(3).join(' ') || title || '';
      if (!topic || !title) {
        printOut({ ok: false, error: '用法：petpilot memory add <topic> "<title>" "<content>" [--category architecture|debugging|preferences|workflow|decision|general] [--repo]' }, asJson);
        process.exitCode = 2;
        return;
      }
      const saved = core.saveProjectMemoryNote(
        cwd,
        {
          topic,
          title,
          content,
          category: typeof flags.category === 'string' ? flags.category : 'general'
        },
        { scope: flags.repo ? 'repo' : 'user' }
      );
      printOut(asJson ? { ok: true, note: saved } : `✅ 已保存项目记忆：${saved.topic} -> ${saved.filePath}`, asJson);
      return;
    }
    if (sub === 'rm' || sub === 'delete') {
      const topic = positional[1];
      if (!topic) {
        printOut({ ok: false, error: '用法：petpilot memory rm <topic>' }, asJson);
        process.exitCode = 2;
        return;
      }
      const deleted = core.deleteProjectMemoryNote(cwd, topic, { scope });
      printOut(asJson ? { ok: deleted, topic } : deleted ? `🗑️ 已删除项目记忆：${topic}` : `未找到记忆专题：${topic}`, asJson);
      process.exitCode = deleted ? 0 : 1;
      return;
    }
    printOut({ ok: false, error: `未知 memory 子命令：${sub}（支持 list | show | add | rm）` }, asJson);
    process.exitCode = 2;
    return;
  }

  printOut({ ok: false, error: `未知命令：${cmd}（运行 petpilot --help 查看帮助）` }, asJson);
  process.exitCode = 1;
}

main().catch((err) => {
  process.stderr.write((err?.stack || String(err)) + '\n');
  process.exit(1);
});
