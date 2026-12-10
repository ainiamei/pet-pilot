#!/usr/bin/env node
/**
 * PetPilot Headless Codex CLI (`petpilot`)
 *
 * Usage:
 *   petpilot context [--cwd <dir>] [--json]
 *   petpilot verify  [--cwd <dir>] [--checks typecheck,build,test] [--cmd "<cmd>"] [--json]
 *   petpilot review  [--cwd <dir>] [--base HEAD~1] [--staged] [--json]
 *   petpilot patch   [--cwd <dir>] [--file <patch.diff>] [--dry-run] [--json]
 *   petpilot exec "<goal>" [--cwd <dir>] [--json]
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');

function loadBundledModules() {
  const { buildSync } = require('esbuild');
  const cacheDir = path.join(os.tmpdir(), 'petpilot-cli-cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const outFile = path.join(cacheDir, 'cli-core.cjs');
  const mtimeFile = path.join(cacheDir, 'cli-core.mtime');

  const sources = [
    path.join(repoRoot, 'src/main/agent/projectContext.ts'),
    path.join(repoRoot, 'src/main/agent/tools/codexPatchEngine.ts'),
    path.join(repoRoot, 'src/main/agent/tools/codexVerifyAndReview.ts'),
    path.join(repoRoot, 'src/main/agent/tools/gitOpsTool.ts'),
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
    process.stdout.write((data.summary || data.report || JSON.stringify(data, null, 2)) + '\n');
  }
}

async function main() {
  const { cmd, flags, positional } = parseCliArgs(process.argv.slice(2));
  const cwd = path.resolve(typeof flags.cwd === 'string' ? flags.cwd : process.cwd());
  const asJson = Boolean(flags.json);

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    process.stdout.write(
      [
        'PetPilot Headless Codex CLI',
        '',
        'Commands:',
        '  petpilot context [--cwd <dir>] [--json]              Inspect hierarchical AGENTS.md + Repo Map',
        '  petpilot verify  [--cwd <dir>] [--checks a,b] [--cmd "<c>"] [--json]  Run auto-detected build/test/typecheck',
        '  petpilot review  [--cwd <dir>] [--base HEAD~1] [--staged] [--json]    Run P0/P1/P2 static diff audit',
        '  petpilot patch   [--cwd <dir>] [--file <diff>] [--dry-run] [--json]   Apply atomic Codex/Unified patch',
        '  petpilot exec "<prompt>" [--cwd <dir>] [--json]      Run headless agentic coding turn via OpenAI-compatible API'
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
          const r = spawnSync(process.platform === 'win32' ? 'powershell.exe' : '/bin/zsh',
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

  if (cmd === 'exec') {
    const goal = positional.join(' ').trim();
    if (!goal) {
      printOut({ ok: false, error: '请提供任务描述，例如：petpilot exec "修复单测失败"' }, asJson);
      process.exitCode = 1;
      return;
    }
    const baseUrl = (process.env.PETPILOT_API_BASE || process.env.OPENAI_BASE_URL || '').replace(/\/+$/, '');
    const apiKey = process.env.PETPILOT_API_KEY || process.env.OPENAI_API_KEY || '';
    const model = process.env.PETPILOT_MODEL || 'qwen-plus';
    if (!baseUrl || !apiKey) {
      printOut(
        {
          ok: false,
          error: '未配置无头推理接口：请设置环境变量 PETPILOT_API_BASE、PETPILOT_API_KEY（及可选 PETPILOT_MODEL）。',
          contextPreview: core.buildCodexProjectPromptBlock(cwd, cwd).slice(0, 600)
        },
        asJson
      );
      process.exitCode = 2;
      return;
    }
    const sys = [
      '你是 PetPilot 无头代码工程助手（Headless Codex CLI）。请简洁准确回答或给出可执行补丁。',
      core.buildCodexProjectPromptBlock(cwd, cwd)
    ].filter(Boolean).join('\n\n');
    const resp = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        temperature: 0.1,
        messages: [
          { role: 'system', content: sys },
          { role: 'user', content: goal }
        ]
      })
    });
    const data = await resp.json();
    const reply = data?.choices?.[0]?.message?.content || '';
    printOut(asJson ? { ok: resp.ok, model, cwd, reply } : reply, asJson);
    process.exitCode = resp.ok ? 0 : 1;
    return;
  }

  printOut({ ok: false, error: `未知命令：${cmd}（运行 petpilot --help 查看帮助）` }, asJson);
  process.exitCode = 1;
}

main().catch((err) => {
  process.stderr.write((err?.stack || String(err)) + '\n');
  process.exit(1);
});
