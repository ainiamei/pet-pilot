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
const { spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');

function loadBundledModules() {
  const { buildSync } = require('esbuild');
  const cacheDir = path.join(os.tmpdir(), 'petpilot-cli-cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const outFile = path.join(cacheDir, 'cli-core-v3.cjs');
  const mtimeFile = path.join(cacheDir, 'cli-core-v3.mtime');

  const sources = [
    path.join(repoRoot, 'src/main/agent/projectContext.ts'),
    path.join(repoRoot, 'src/main/agent/tools/codexPatchEngine.ts'),
    path.join(repoRoot, 'src/main/agent/tools/codexVerifyAndReview.ts'),
    path.join(repoRoot, 'src/main/agent/tools/gitOpsTool.ts'),
    path.join(repoRoot, 'src/main/agent/headlessAgentEngine.ts'),
    path.join(repoRoot, 'src/main/agent/codexAppServer.ts'),
    path.join(repoRoot, 'src/main/agent/agentSkillsLoader.ts'),
    path.join(repoRoot, 'src/main/agent/gitDiffWorkbench.ts'),
    path.join(repoRoot, 'src/main/agent/execPolicy.ts'),
    path.join(repoRoot, 'src/main/drivers/statefulShell.ts'),
    path.join(repoRoot, 'src/main/store/undoLedger.ts')
  ];
  const sig = sources.map((s) => `${s}:${fs.existsSync(s) ? fs.statSync(s).mtimeMs : 0}`).join('|');

  if (!fs.existsSync(outFile) || !fs.existsSync(mtimeFile) || fs.readFileSync(mtimeFile, 'utf-8') !== sig) {
    buildSync({
      stdin: {
        contents: [
          "export { discoverProjectInstructions, buildWorkspaceRepoMap, buildCodexProjectPromptBlock } from './src/main/agent/projectContext';",
          "export { applyCodexPatch, advancedGrepSearch } from './src/main/agent/tools/codexPatchEngine';",
          "export { executeVerifyProject, inspectGitDiffForReview } from './src/main/agent/tools/codexVerifyAndReview';",
          "export { executeGitOpsTool } from './src/main/agent/tools/gitOpsTool';",
          "export { runHeadlessCodexAgent, validateJsonAgainstSchema } from './src/main/agent/headlessAgentEngine';",
          "export { CodexAppServer, CliThreadStore } from './src/main/agent/codexAppServer';",
          "export { ActionUndoLedger } from './src/main/store/undoLedger';"
        ].join('\n'),
        resolveDir: repoRoot,
        loader: 'ts'
      },
      outfile: outFile,
      bundle: true,
      platform: 'node',
      logLevel: 'silent'
    });
    fs.writeFileSync(mtimeFile, sig, 'utf-8');
  }
  return require(outFile);
}

function parseCliArgs(argv) {
  const cmd = argv[0] || 'help';
  const flags = {};
  const positional = [];
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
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
        '  petpilot verify  [--cwd <dir>] [--checks a,b] [--cmd "<c>"] [--json] Run auto-detected build/test/typecheck',
        '  petpilot review  [--cwd <dir>] [--base HEAD~1] [--staged] [--json]   Run P0/P1/P2 static diff audit',
        '  petpilot patch   [--cwd <dir>] [--file <diff>] [--dry-run] [--json]  Apply atomic Codex/Unified patch',
        '  petpilot agent   "<prompt>" [options]                                Run full headless AI coding loop with tools',
        '  petpilot exec    "<prompt>" [options]                                Alias of `petpilot agent`',
        '  petpilot serve   [--stdio | --port <n>] [--token <secret>]           Start Codex-style JSON-RPC 2.0 App-Server',
        '',
        'Agent Options:',
        '  --sandbox read-only|workspace-write|danger-full-access   Kernel Seatbelt sandbox tier (default: workspace-write)',
        '  --no-network                                             Deny outbound network inside sandbox',
        '  --jsonl                                                  Stream Codex-style NDJSON events line-by-line',
        '  --json                                                   Print structured JSON result summary',
        '  --output-schema <schema.json>                            Validate final JSON output against JSON Schema',
        '  --output-last-message <file> (-o)                        Write final model output to file',
        '  --base-url <url> --api-key <key> --model <name>          Override PETPILOT_API_BASE / PETPILOT_API_KEY / PETPILOT_MODEL',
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
    const res = core.inspectGitDiffForReview({
      workspaceDir: cwd,
      baseRef: typeof flags.base === 'string' ? flags.base : undefined,
      stagedOnly: Boolean(flags.staged)
    });
    printOut(asJson ? { ok: res.ok, ...res.audit } : res.report, asJson);
    process.exitCode = res.ok && !res.audit.findings.some((f) => f.severity === 'P0') ? 0 : 1;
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

  if (cmd === 'agent' || cmd === 'exec') {
    const goal = positional.join(' ').trim();
    if (!goal) {
      printOut({ ok: false, error: '请提供任务描述，例如：petpilot agent "修复单测失败"' }, asJson);
      process.exitCode = 1;
      return;
    }

    const baseUrl = String(
      flags['base-url'] || process.env.PETPILOT_API_BASE || process.env.OPENAI_BASE_URL || ''
    ).replace(/\/+$/, '');
    const apiKey = String(flags['api-key'] || process.env.PETPILOT_API_KEY || process.env.OPENAI_API_KEY || '');
    const model = String(flags.model || process.env.PETPILOT_MODEL || 'qwen-plus');
    const sandboxMode = ['read-only', 'workspace-write', 'danger-full-access'].includes(String(flags.sandbox))
      ? String(flags.sandbox)
      : 'workspace-write';
    const allowNetwork = flags['no-network'] ? false : sandboxMode !== 'read-only';
    const maxRounds = flags['max-rounds'] ? Number(flags['max-rounds']) : 12;

    if (!baseUrl) {
      printOut(
        {
          ok: false,
          error: '未配置推理接口：请传入 --base-url 或设置 PETPILOT_API_BASE / OPENAI_BASE_URL（本地 llama-server 亦可直接指向 http://127.0.0.1:<port>/v1）。',
          contextPreview: core.buildCodexProjectPromptBlock(cwd, cwd).slice(0, 600)
        },
        asJson
      );
      process.exitCode = 2;
      return;
    }

    let outputSchema;
    if (typeof flags['output-schema'] === 'string') {
      const schemaPath = path.resolve(cwd, flags['output-schema']);
      outputSchema = JSON.parse(fs.readFileSync(schemaPath, 'utf-8'));
    }

    const res = await core.runHeadlessCodexAgent({
      prompt: goal,
      cwd,
      baseUrl,
      apiKey,
      model,
      sandboxMode,
      allowNetwork,
      maxRounds,
      outputSchema,
      onEvent: asJsonl
        ? (evt) => {
            process.stdout.write(JSON.stringify(evt) + '\n');
          }
        : undefined
    });

    if (typeof flags['output-last-message'] === 'string' && res.finalOutput) {
      const outPath = path.resolve(cwd, flags['output-last-message']);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, res.finalOutput, 'utf-8');
    }

    if (!asJsonl) {
      printOut(asJson ? res : (res.ok ? res.finalOutput : res.error || res.finalOutput), asJson);
    }
    process.exitCode = res.ok ? 0 : 1;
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

  printOut({ ok: false, error: `未知命令：${cmd}（运行 petpilot --help 查看帮助）` }, asJson);
  process.exitCode = 1;
}

main().catch((err) => {
  process.stderr.write((err?.stack || String(err)) + '\n');
  process.exit(1);
});
