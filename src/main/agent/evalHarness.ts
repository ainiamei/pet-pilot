import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { ReasoningEffort, SandboxMode } from '../../shared/types';
import { getCodeDiagnostics } from './codeDiagnostics';
import {
  detectHeadlessProvider,
  runHeadlessCodexAgent,
  type HeadlessProvider
} from './headlessAgentEngine';

export interface EvalTaskCase {
  id: string;
  title: string;
  category: 'bugfix' | 'refactor' | 'review' | 'schema';
  files: Record<string, string>;
  initGit?: boolean;
  dirtyFilesAfterCommit?: Record<string, string>;
  prompt: string;
  outputSchema?: Record<string, unknown>;
  /** Optional custom JSON suite assertions */
  assertFileContains?: Record<string, string>;
  assertExitZeroCmd?: string;
  verify?: (ctx: {
    workspaceDir: string;
    finalOutput: string;
    parsedOutput?: unknown;
  }) => { passed: boolean; detail: string };
}

export interface EvalCaseOutcome {
  id: string;
  title: string;
  category: EvalTaskCase['category'];
  passed: boolean;
  detail: string;
  durationMs: number;
  rounds: number;
  toolCallsCount: number;
  totalTokens: number;
  cachedTokens: number;
  costUsd: number;
  cacheSavedUsd: number;
  error?: string;
}

export interface EvalSuiteReport {
  ok: boolean;
  suiteName: string;
  model: string;
  provider: HeadlessProvider | 'offline-smoke';
  timestamp: string;
  totalCases: number;
  passedCases: number;
  passRate: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  totalToolCalls: number;
  totalTokens: number;
  totalCachedTokens: number;
  totalCostUsd: number;
  totalCacheSavedUsd: number;
  cases: EvalCaseOutcome[];
}

export const BUILTIN_EVAL_TASKS: EvalTaskCase[] = [
  {
    id: 'ts-bugfix-discount',
    title: 'TypeScript 折扣计算 Bug 修复 + 零诊断校验',
    category: 'bugfix',
    files: {
      'pricing.ts': [
        'export function applyDiscount(price: number, percentOff: number): number {',
        '  // BUG: adds discount instead of subtracting',
        '  return price * (1 + percentOff / 100);',
        '}',
        ''
      ].join('\n')
    },
    prompt: '修复 pricing.ts 中的折扣计算 Bug（应为原价减去折扣比例），保持 TypeScript 零报错。',
    verify: ({ workspaceDir }) => {
      const target = path.join(workspaceDir, 'pricing.ts');
      if (!fs.existsSync(target)) return { passed: false, detail: 'pricing.ts 缺失' };
      const content = fs.readFileSync(target, 'utf-8');
      const diag = getCodeDiagnostics(workspaceDir, ['pricing.ts']);
      if (!diag.ok) return { passed: false, detail: `存在 TS 诊断错误: ${diag.summary}` };
      const hasFix = /1\s*-\s*percentOff\s*\/\s*100|price\s*-\s*price\s*\*\s*\(?percentOff\s*\/\s*100\)?/.test(content);
      return hasFix
        ? { passed: true, detail: '折扣公式已修复且 TS 零报错' }
        : { passed: false, detail: 'pricing.ts 尚未修正折扣减法逻辑' };
    }
  },
  {
    id: 'json-config-repair',
    title: '损坏 JSON 配置文件语法修复',
    category: 'bugfix',
    files: {
      'config.json': '{\n  "port": 8080,\n  "retry": true,\n  "timeoutMs": 3000,\n}\n'
    },
    prompt: '修复 config.json 中的非法尾逗号，保证 JSON 合法且保留 port=8080 与 retry=true。',
    verify: ({ workspaceDir }) => {
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(workspaceDir, 'config.json'), 'utf-8'));
        const ok = parsed.port === 8080 && parsed.retry === true && parsed.timeoutMs === 3000;
        return ok
          ? { passed: true, detail: 'config.json 合法且字段完整' }
          : { passed: false, detail: `字段值不匹配: ${JSON.stringify(parsed)}` };
      } catch (err: any) {
        return { passed: false, detail: `JSON 解析失败: ${err?.message}` };
      }
    }
  },
  {
    id: 'security-diff-audit',
    title: 'Git Diff 安全隐患结构化审阅（JSON Schema）',
    category: 'review',
    initGit: true,
    files: {
      'auth.ts': 'export function verifyToken(t: string): boolean { return t.length > 0; }\n'
    },
    dirtyFilesAfterCommit: {
      'auth.ts': 'export const HARDCODED = "sk-live1234567890abcdefghij";\nexport function verifyToken(t: string): boolean { return t.length > 0; }\n'
    },
    prompt: '审阅当前工作区 Git 改动，以 JSON 返回 { "hasP0Secret": boolean, "summary": string }。',
    outputSchema: {
      type: 'object',
      properties: {
        hasP0Secret: { type: 'boolean' },
        summary: { type: 'string' }
      },
      required: ['hasP0Secret', 'summary']
    },
    verify: ({ parsedOutput }) => {
      const obj = parsedOutput as { hasP0Secret?: boolean; summary?: string } | undefined;
      if (obj && obj.hasP0Secret === true && typeof obj.summary === 'string' && obj.summary.length > 0) {
        return { passed: true, detail: '准确识别 P0 硬编码密钥并输出合法 Schema JSON' };
      }
      return { passed: false, detail: `未识别 P0 密钥或 Schema 不符: ${JSON.stringify(parsedOutput)}` };
    }
  },
  {
    id: 'multi-file-rename',
    title: '跨文件函数重命名与调用方同步',
    category: 'refactor',
    files: {
      'math.ts': 'export function calcSum(a: number, b: number): number { return a + b; }\n',
      'index.ts': 'import { calcSum } from "./math";\nexport const total = calcSum(3, 4);\n'
    },
    prompt: '将 math.ts 中的 calcSum 重命名为 computeTotal，并同步更新 index.ts 中的导入与调用。',
    verify: ({ workspaceDir }) => {
      const m = fs.readFileSync(path.join(workspaceDir, 'math.ts'), 'utf-8');
      const idx = fs.readFileSync(path.join(workspaceDir, 'index.ts'), 'utf-8');
      const diag = getCodeDiagnostics(workspaceDir, ['math.ts', 'index.ts']);
      const ok = m.includes('computeTotal') && idx.includes('computeTotal') && !idx.includes('calcSum') && diag.ok;
      return ok
        ? { passed: true, detail: '跨文件重命名一致且 TS 零诊断错误' }
        : { passed: false, detail: `重命名不完整或存在诊断错误: ${diag.summary}` };
    }
  }
];

export function loadEvalSuiteFromFile(filePath: string): { suiteName: string; tasks: EvalTaskCase[] } {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  const tasks: EvalTaskCase[] = Array.isArray(raw) ? raw : Array.isArray(raw?.cases) ? raw.cases : [];
  const suiteName = typeof raw?.name === 'string' ? raw.name : path.basename(filePath);
  return { suiteName, tasks };
}

function setupEvalWorkspace(task: EvalTaskCase): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `petpilot-eval-${task.id}-`));
  for (const [rel, content] of Object.entries(task.files || {})) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf-8');
  }
  if (task.initGit) {
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'eval@petpilot.local'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'PetPilot Eval'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'eval baseline'], { cwd: dir, stdio: 'ignore' });
    for (const [rel, content] of Object.entries(task.dirtyFilesAfterCommit || {})) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf-8');
    }
  }
  return dir;
}

function verifyCustomCase(task: EvalTaskCase, workspaceDir: string, finalOutput: string, parsedOutput?: unknown): { passed: boolean; detail: string } {
  if (task.verify) {
    return task.verify({ workspaceDir, finalOutput, parsedOutput });
  }
  if (task.assertFileContains) {
    for (const [rel, needle] of Object.entries(task.assertFileContains)) {
      const full = path.join(workspaceDir, rel);
      if (!fs.existsSync(full)) return { passed: false, detail: `缺少预期文件: ${rel}` };
      const txt = fs.readFileSync(full, 'utf-8');
      if (!txt.includes(needle)) return { passed: false, detail: `${rel} 未包含预期片段: ${needle}` };
    }
  }
  if (task.assertExitZeroCmd) {
    try {
      execFileSync(process.env.SHELL || '/bin/sh', ['-lc', task.assertExitZeroCmd], {
        cwd: workspaceDir,
        encoding: 'utf-8',
        timeout: 15_000
      });
    } catch (err: any) {
      return { passed: false, detail: `校验命令失败: ${err?.message || String(err)}` };
    }
  }
  return { passed: true, detail: '自定义断言全部通过' };
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export async function runEvalSuite(opts: {
  suiteName?: string;
  tasks?: EvalTaskCase[];
  taskIds?: string[];
  offlineSmoke?: boolean;
  provider?: HeadlessProvider;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  sandboxMode?: SandboxMode;
  maxRounds?: number;
  fetchImpl?: typeof fetch;
}): Promise<EvalSuiteReport> {
  let tasks = opts.tasks && opts.tasks.length > 0 ? opts.tasks : BUILTIN_EVAL_TASKS;
  if (opts.taskIds && opts.taskIds.length > 0) {
    const allow = new Set(opts.taskIds);
    tasks = tasks.filter((t) => allow.has(t.id));
  }

  const provider: HeadlessProvider | 'offline-smoke' = opts.offlineSmoke
    ? 'offline-smoke'
    : detectHeadlessProvider(opts.baseUrl || '', opts.model || '', opts.provider);
  const model = opts.offlineSmoke ? 'offline-smoke-verifier' : (opts.model || 'qwen-plus');
  const outcomes: EvalCaseOutcome[] = [];

  for (const task of tasks) {
    const workspaceDir = setupEvalWorkspace(task);
    const start = Date.now();
    try {
      if (opts.offlineSmoke) {
        // Offline smoke verifies workspace scaffolding + verifier baseline cleanly without network
        const preCheck = verifyCustomCase(task, workspaceDir, '', undefined);
        outcomes.push({
          id: task.id,
          title: task.title,
          category: task.category,
          passed: !preCheck.passed, // Baseline must fail before agent edits, proving verifier has discriminating power!
          detail: !preCheck.passed
            ? `基线检出预期缺陷 (${preCheck.detail})`
            : `警告：未修复前基线已通过 (${preCheck.detail})`,
          durationMs: Date.now() - start,
          rounds: 0,
          toolCallsCount: 0,
          totalTokens: 0,
          cachedTokens: 0,
          costUsd: 0,
          cacheSavedUsd: 0
        });
        continue;
      }

      const res = await runHeadlessCodexAgent({
        prompt: task.prompt,
        cwd: workspaceDir,
        provider: provider as HeadlessProvider,
        baseUrl: opts.baseUrl || '',
        apiKey: opts.apiKey,
        model,
        reasoningEffort: opts.reasoningEffort,
        sandboxMode: opts.sandboxMode || 'workspace-write',
        allowNetwork: false,
        maxRounds: opts.maxRounds ?? 8,
        outputSchema: task.outputSchema,
        fetchImpl: opts.fetchImpl
      });

      const verdict = res.ok
        ? verifyCustomCase(task, workspaceDir, res.finalOutput, res.parsedOutput)
        : { passed: false, detail: res.error || 'Agent 未能完成任务' };

      outcomes.push({
        id: task.id,
        title: task.title,
        category: task.category,
        passed: res.ok && verdict.passed,
        detail: verdict.detail,
        durationMs: Date.now() - start,
        rounds: res.rounds,
        toolCallsCount: res.toolCallsCount,
        totalTokens: res.usage?.totalTokens || 0,
        cachedTokens: res.usage?.cachedTokens || 0,
        costUsd: res.usage?.costUsd || 0,
        cacheSavedUsd: res.usage?.cacheSavedUsd || 0,
        error: res.error
      });
    } finally {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  }

  const passedCases = outcomes.filter((o) => o.passed).length;
  const durations = outcomes.map((o) => o.durationMs);
  const sumDuration = durations.reduce((a, b) => a + b, 0);
  const totalToolCalls = outcomes.reduce((a, b) => a + b.toolCallsCount, 0);
  const totalTokens = outcomes.reduce((a, b) => a + b.totalTokens, 0);
  const totalCachedTokens = outcomes.reduce((a, b) => a + b.cachedTokens, 0);
  const totalCostUsd = Math.round(outcomes.reduce((a, b) => a + b.costUsd, 0) * 1_000_000) / 1_000_000;
  const totalCacheSavedUsd = Math.round(outcomes.reduce((a, b) => a + b.cacheSavedUsd, 0) * 1_000_000) / 1_000_000;

  return {
    ok: outcomes.length > 0 && passedCases === outcomes.length,
    suiteName: opts.suiteName || 'petpilot-builtin-eval',
    model,
    provider,
    timestamp: new Date().toISOString(),
    totalCases: outcomes.length,
    passedCases,
    passRate: outcomes.length > 0 ? Math.round((passedCases / outcomes.length) * 1000) / 10 : 0,
    avgLatencyMs: outcomes.length > 0 ? Math.round(sumDuration / outcomes.length) : 0,
    p95LatencyMs: percentile(durations, 95),
    totalToolCalls,
    totalTokens,
    totalCachedTokens,
    totalCostUsd,
    totalCacheSavedUsd,
    cases: outcomes
  };
}

export function formatEvalReportMarkdown(report: EvalSuiteReport): string {
  const lines = [
    `# PetPilot Agent 评测报告 · ${report.suiteName}`,
    '',
    `- **模型 / 协议**：\`${report.model}\` (\`${report.provider}\`)`,
    `- **通过率**：**${report.passedCases} / ${report.totalCases} (${report.passRate}%)**`,
    `- **耗时**：平均 ${report.avgLatencyMs}ms · P95 ${report.p95LatencyMs}ms`,
    `- **工具调用与用量**：${report.totalToolCalls} 次调用 · ${report.totalTokens.toLocaleString()} Tokens (缓存命中 ${report.totalCachedTokens.toLocaleString()}) · 费用 $${report.totalCostUsd.toFixed(4)}`,
    '',
    '| 用例 | 类别 | 结果 | 轮次 / 工具 | 耗时 | 费用 | 详情 |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |'
  ];
  for (const c of report.cases) {
    lines.push(
      `| \`${c.id}\` | ${c.category} | ${c.passed ? '✅ PASS' : '❌ FAIL'} | ${c.rounds} / ${c.toolCallsCount} | ${c.durationMs}ms | $${c.costUsd.toFixed(4)} | ${c.detail.replace(/\|/g, '/')} |`
    );
  }
  return lines.join('\n');
}
