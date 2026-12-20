import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ReasoningEffort, SandboxMode } from '../../shared/types';
import { StatefulWorkspaceTools } from '../drivers/statefulShell';
import {
  detectHeadlessProvider,
  runHeadlessCodexAgent,
  type HeadlessProvider
} from './headlessAgentEngine';
import { executeVerifyProject, inspectGitDiffForReview } from './tools/codexVerifyAndReview';

export interface CiFailureFrame {
  source: 'typescript' | 'jest_vitest' | 'pytest' | 'go' | 'rust' | 'generic';
  file?: string;
  line?: number;
  column?: number;
  message: string;
}

export interface PrFailureTriageContext {
  ok: boolean;
  source: 'log_file' | 'github_pr' | 'local_verify';
  hasFailures: boolean;
  frames: CiFailureFrame[];
  affectedFiles: string[];
  rawLogExcerpt: string;
  diffSummary: string;
  summary: string;
}

export interface PrFixWorkflowResult {
  ok: boolean;
  dryRun: boolean;
  triage: PrFailureTriageContext;
  prompt: string;
  agentOk?: boolean;
  verifiedAfterFix?: boolean;
  finalOutput?: string;
  rounds?: number;
  toolCallsCount?: number;
  error?: string;
}

/**
 * Extracts structured file/line/message failure frames from CI logs across
 * TypeScript, Jest/Vitest/Node, Pytest, Go test, and Rust cargo.
 */
export function parseCiFailureLog(rawLog: string): {
  frames: CiFailureFrame[];
  affectedFiles: string[];
} {
  const frames: CiFailureFrame[] = [];
  const files = new Set<string>();
  const seenKey = new Set<string>();
  const lines = rawLog.replace(/\r\n/g, '\n').split('\n');

  const pushFrame = (frame: CiFailureFrame) => {
    const k = `${frame.source}|${frame.file || ''}|${frame.line || 0}|${frame.message.slice(0, 80)}`;
    if (seenKey.has(k)) return;
    seenKey.add(k);
    if (frame.file) files.add(frame.file);
    frames.push(frame);
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // TypeScript: src/app.ts(42,10): error TS2339: ... or src/app.ts:42:10 - error TS2339: ...
    const tsMatch =
      /^([^\s():]+?\.[cm]?[jt]sx?)(?:\((\d+),(\d+)\)|:(\d+):(\d+))[\s:-]+error\s+(TS\d+:\s*.+)$/i.exec(line);
    if (tsMatch) {
      pushFrame({
        source: 'typescript',
        file: tsMatch[1],
        line: Number(tsMatch[2] || tsMatch[4]),
        column: Number(tsMatch[3] || tsMatch[5]),
        message: tsMatch[6].trim()
      });
      continue;
    }

    // Pytest: FAILED tests/test_auth.py::test_login - AssertionError: ...
    const pyFail = /^FAILED\s+([^\s:]+?\.py)::([^\s]+)(?:\s*-\s*(.+))?$/.exec(line);
    if (pyFail) {
      pushFrame({
        source: 'pytest',
        file: pyFail[1],
        message: `${pyFail[2]}${pyFail[3] ? `: ${pyFail[3].trim()}` : ''}`
      });
      continue;
    }

    // Python traceback: File "src/calc.py", line 18, in compute
    const pyTrace = /^File\s+"([^"]+?\.py)",\s+line\s+(\d+),\s+in\s+(.+)$/.exec(line);
    if (pyTrace) {
      pushFrame({
        source: 'pytest',
        file: pyTrace[1],
        line: Number(pyTrace[2]),
        message: `in ${pyTrace[3]}`
      });
      continue;
    }

    // Rust: --> src/lib.rs:14:9
    const rustMatch = /^-->\s+([^\s:]+\.rs):(\d+):(\d+)$/.exec(line);
    if (rustMatch) {
      pushFrame({
        source: 'rust',
        file: rustMatch[1],
        line: Number(rustMatch[2]),
        column: Number(rustMatch[3]),
        message: 'Rust compiler error'
      });
      continue;
    }

    // Go: server_test.go:27: expected 200, got 500
    const goMatch = /^([^\s:]+\.go):(\d+)(?::(\d+))?:\s*(.+)$/.exec(line);
    if (goMatch) {
      pushFrame({
        source: 'go',
        file: goMatch[1],
        line: Number(goMatch[2]),
        column: goMatch[3] ? Number(goMatch[3]) : undefined,
        message: goMatch[4].trim()
      });
      continue;
    }

    // Jest / Vitest / Node stack: FAIL src/foo.test.ts OR at fn (src/foo.ts:12:5)
    const jestFail = /^FAIL\s+([^\s]+\.[cm]?[jt]sx?)\b(.*)$/.exec(line);
    if (jestFail) {
      pushFrame({
        source: 'jest_vitest',
        file: jestFail[1],
        message: jestFail[2].trim() || 'Test suite failed'
      });
      continue;
    }

    const nodeStack = /\(([^()\s]+\.[cm]?[jt]sx?):(\d+):(\d+)\)$/.exec(line);
    if (nodeStack && !nodeStack[1].includes('node_modules') && !nodeStack[1].startsWith('node:')) {
      pushFrame({
        source: 'jest_vitest',
        file: nodeStack[1],
        line: Number(nodeStack[2]),
        column: Number(nodeStack[3]),
        message: line.slice(0, 140)
      });
      continue;
    }

    if (/^(?:AssertionError|TypeError|ReferenceError|SyntaxError|Error):/i.test(line)) {
      pushFrame({
        source: 'generic',
        message: line.slice(0, 200)
      });
    }
  }

  return {
    frames: frames.slice(0, 24),
    affectedFiles: Array.from(files).slice(0, 12)
  };
}

export async function collectPrFailureContext(opts: {
  cwd: string;
  prNumber?: string | number;
  logFile?: string;
  verifyCmd?: string;
  baseRef?: string;
}): Promise<PrFailureTriageContext> {
  const cwd = path.resolve(opts.cwd);
  let source: PrFailureTriageContext['source'] = 'local_verify';
  let rawLog = '';
  let hasFailures = false;

  if (opts.logFile) {
    source = 'log_file';
    const full = path.isAbsolute(opts.logFile) ? opts.logFile : path.resolve(cwd, opts.logFile);
    if (!fs.existsSync(full)) {
      return {
        ok: false,
        source,
        hasFailures: false,
        frames: [],
        affectedFiles: [],
        rawLogExcerpt: '',
        diffSummary: '',
        summary: `指定的 CI 日志文件不存在：${full}`
      };
    }
    rawLog = fs.readFileSync(full, 'utf-8');
    hasFailures = true;
  } else if (opts.prNumber !== undefined && String(opts.prNumber).trim()) {
    source = 'github_pr';
    const pr = String(opts.prNumber).trim();
    try {
      const checks = execFileSync('gh', ['pr', 'checks', pr], {
        cwd,
        encoding: 'utf-8',
        timeout: 15_000
      });
      rawLog += `=== gh pr checks #${pr} ===\n${checks}\n`;
      hasFailures = /\bfail\b|\berror\b/i.test(checks);
    } catch (err: any) {
      rawLog += String(err?.stdout || '') + '\n' + String(err?.stderr || err?.message || '');
      hasFailures = true;
    }
    try {
      const failedRun = execFileSync('gh', ['run', 'list', '--limit', '1', '--status', 'failure', '--json', 'databaseId', '-q', '.[0].databaseId'], {
        cwd,
        encoding: 'utf-8',
        timeout: 10_000
      }).trim();
      if (failedRun) {
        const failedLog = execFileSync('gh', ['run', 'view', failedRun, '--log-failed'], {
          cwd,
          encoding: 'utf-8',
          timeout: 20_000,
          maxBuffer: 4 * 1024 * 1024
        });
        rawLog += `\n=== gh run view ${failedRun} --log-failed ===\n${failedLog}`;
        hasFailures = true;
      }
    } catch {
      // gh run log optional
    }
  } else {
    source = 'local_verify';
    const sh = new StatefulWorkspaceTools();
    const ver = await executeVerifyProject(
      { customCommand: opts.verifyCmd },
      {
        workspaceDir: cwd,
        runCommand: async (command) => {
          const r = await sh.runCommand(command, cwd, cwd, { mode: 'workspace-write', allowNetwork: false, collectTests: true });
          return { exitCode: r.exitCode, output: r.output, durationMs: r.durationMs, tests: r.tests };
        }
      }
    );
    hasFailures = !ver.ok;
    rawLog = ver.steps.map((s) => `$ ${s.command} (exit=${s.exitCode})\n${s.diagnostics}`).join('\n\n') || ver.summary;
  }

  const { frames, affectedFiles } = parseCiFailureLog(rawLog);
  const diffRes = inspectGitDiffForReview({
    workspaceDir: cwd,
    mergeBase: opts.baseRef,
    prNumber: opts.prNumber
  });
  const diffSummary = diffRes.ok ? diffRes.report.slice(0, 2200) : '';
  const excerpt = rawLog.length > 4500 ? `${rawLog.slice(0, 1500)}\n... [日志已省略] ...\n${rawLog.slice(-2800)}` : rawLog;

  const summary = hasFailures
    ? `🔍 CI/测试失败诊断完成（来源：${source}）：检出 ${frames.length} 条报错定位，涉及 ${affectedFiles.length} 个文件${affectedFiles.length ? `（${affectedFiles.join(', ')}）` : ''}。`
    : `✅ 当前分支验证全部通过，无需修复。`;

  return {
    ok: true,
    source,
    hasFailures,
    frames,
    affectedFiles,
    rawLogExcerpt: excerpt,
    diffSummary,
    summary
  };
}

export function buildPrFixPrompt(triage: PrFailureTriageContext, verifyCmd?: string): string {
  const frameLines = triage.frames
    .slice(0, 12)
    .map(
      (f, i) =>
        `${i + 1}. [${f.source}] ${f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '(global)'} — ${f.message}`
    )
    .join('\n');

  return [
    '你正在执行 PetPilot PR/CI 失败自动诊断与修复闭环。',
    '请以最小、精准的改动修复下方失败用例或编译报错，切勿破坏无关逻辑：',
    '',
    '【1. 提取到的报错定位】',
    frameLines || '(请阅读下方原始失败日志定位具体文件与行号)',
    '',
    '【2. 失败日志摘录】',
    '```text',
    triage.rawLogExcerpt.slice(0, 3500),
    '```',
    triage.diffSummary ? `\n【3. 当前分支改动摘要】\n${triage.diffSummary.slice(0, 1400)}` : '',
    '',
    '【4. 必须遵守的交付步骤】',
    '1. 先用 `read_file` 阅读相关报错文件，确认真实根因。',
    '2. 使用 `apply_patch` 做最小化修复。',
    `3. 修复后调用 \`verify_project\`${verifyCmd ? `（customCommand="${verifyCmd}"）` : ''} 验证全部通过，再给出简明中文修复总结。`
  ]
    .filter(Boolean)
    .join('\n');
}

export async function runPrFixWorkflow(opts: {
  cwd: string;
  prNumber?: string | number;
  logFile?: string;
  verifyCmd?: string;
  baseRef?: string;
  dryRun?: boolean;
  provider?: HeadlessProvider;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  sandboxMode?: SandboxMode;
  maxRounds?: number;
  fetchImpl?: typeof fetch;
}): Promise<PrFixWorkflowResult> {
  const triage = await collectPrFailureContext({
    cwd: opts.cwd,
    prNumber: opts.prNumber,
    logFile: opts.logFile,
    verifyCmd: opts.verifyCmd,
    baseRef: opts.baseRef
  });
  const prompt = buildPrFixPrompt(triage, opts.verifyCmd);

  if (!triage.ok) {
    return { ok: false, dryRun: Boolean(opts.dryRun), triage, prompt, error: triage.summary };
  }
  if (!triage.hasFailures || opts.dryRun) {
    return {
      ok: true,
      dryRun: Boolean(opts.dryRun),
      triage,
      prompt,
      verifiedAfterFix: !triage.hasFailures
    };
  }

  const provider = detectHeadlessProvider(opts.baseUrl || '', opts.model || '', opts.provider);
  const agentRes = await runHeadlessCodexAgent({
    prompt,
    cwd: opts.cwd,
    provider,
    baseUrl: opts.baseUrl || '',
    apiKey: opts.apiKey,
    model: opts.model || 'qwen-plus',
    reasoningEffort: opts.reasoningEffort,
    sandboxMode: opts.sandboxMode || 'workspace-write',
    allowNetwork: false,
    maxRounds: opts.maxRounds ?? 10,
    fetchImpl: opts.fetchImpl
  });

  // Independent post-fix verification when a local verify command or project check exists
  let verifiedAfterFix = agentRes.ok;
  if (agentRes.ok && (opts.verifyCmd || triage.source === 'local_verify')) {
    const sh = new StatefulWorkspaceTools();
    const recheck = await executeVerifyProject(
      { customCommand: opts.verifyCmd },
      {
        workspaceDir: path.resolve(opts.cwd),
        runCommand: async (command) => {
          const r = await sh.runCommand(command, opts.cwd, opts.cwd, { mode: 'workspace-write', allowNetwork: false, collectTests: true });
          return { exitCode: r.exitCode, output: r.output, durationMs: r.durationMs, tests: r.tests };
        }
      }
    );
    verifiedAfterFix = recheck.ok;
  }

  return {
    ok: agentRes.ok && verifiedAfterFix,
    dryRun: false,
    triage,
    prompt,
    agentOk: agentRes.ok,
    verifiedAfterFix,
    finalOutput: agentRes.finalOutput,
    rounds: agentRes.rounds,
    toolCallsCount: agentRes.toolCallsCount,
    error: agentRes.error || (!verifiedAfterFix ? 'Agent 已输出修复，但复跑验证仍未通过。' : undefined)
  };
}
