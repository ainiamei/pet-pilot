import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ReasoningEffort } from '../../shared/types';
import { runHeadlessCodexAgent, type HeadlessProvider } from './headlessAgentEngine';
import { applyCodexPatch } from './tools/codexPatchEngine';

export interface CodingBenchmarkTask {
  id: string;
  title: string;
  category: 'bugfix' | 'security' | 'async' | 'multi-file';
  prompt: string;
  files: Record<string, string>;
  testCommand: [string, string[]];
  oraclePatch: string;
}

export const CODING_BENCHMARK_TASKS: CodingBenchmarkTask[] = [
  {
    id: 'swe-01-paginate',
    title: 'Fix pagination slice off-by-one bug',
    category: 'bugfix',
    prompt: 'Fix the off-by-one bug in src/paginate.cjs so `node test.cjs` passes.',
    files: {
      'src/paginate.cjs':
        'exports.paginate = function paginate(items, page, pageSize) {\n  const start = page * pageSize;\n  return items.slice(start, start + pageSize);\n};\n',
      'test.cjs':
        'const assert = require("node:assert/strict");\nconst { paginate } = require("./src/paginate.cjs");\nassert.deepEqual(paginate([1,2,3,4,5], 1, 2), [1,2]);\nassert.deepEqual(paginate([1,2,3,4,5], 2, 2), [3,4]);\nassert.deepEqual(paginate([1,2,3,4,5], 3, 2), [5]);\nconsole.log("OK");\n'
    },
    testCommand: ['node', ['test.cjs']],
    oraclePatch: [
      '*** Begin Patch',
      '*** Update File: src/paginate.cjs',
      '@@ -1,4 +1,4 @@',
      ' exports.paginate = function paginate(items, page, pageSize) {',
      '-  const start = page * pageSize;',
      '+  const start = Math.max(0, page - 1) * pageSize;',
      '   return items.slice(start, start + pageSize);',
      ' };',
      '*** End Patch'
    ].join('\n')
  },
  {
    id: 'swe-02-lru',
    title: 'Refresh recency on LRU cache get()',
    category: 'bugfix',
    prompt: 'Fix LruCache.get() in src/lru.cjs so accessed keys are marked most recently used and `node test.cjs` passes.',
    files: {
      'src/lru.cjs':
        'class LruCache {\n  constructor(cap) { this.cap = cap; this.map = new Map(); }\n  get(k) {\n    if (!this.map.has(k)) return undefined;\n    return this.map.get(k);\n  }\n  set(k, v) {\n    if (this.map.has(k)) this.map.delete(k);\n    this.map.set(k, v);\n    if (this.map.size > this.cap) this.map.delete(this.map.keys().next().value);\n  }\n}\nexports.LruCache = LruCache;\n',
      'test.cjs':
        'const assert = require("node:assert/strict");\nconst { LruCache } = require("./src/lru.cjs");\nconst c = new LruCache(2);\nc.set("a", 1); c.set("b", 2);\nassert.equal(c.get("a"), 1);\nc.set("c", 3);\nassert.equal(c.get("a"), 1);\nassert.equal(c.get("b"), undefined);\nconsole.log("OK");\n'
    },
    testCommand: ['node', ['test.cjs']],
    oraclePatch: [
      '*** Begin Patch',
      '*** Update File: src/lru.cjs',
      '@@ -3,4 +3,7 @@',
      '   get(k) {',
      '     if (!this.map.has(k)) return undefined;',
      '-    return this.map.get(k);',
      '+    const v = this.map.get(k);',
      '+    this.map.delete(k);',
      '+    this.map.set(k, v);',
      '+    return v;',
      '   }',
      '*** End Patch'
    ].join('\n')
  },
  {
    id: 'swe-03-csv-quotes',
    title: 'Handle quoted commas in CSV line parser',
    category: 'bugfix',
    prompt: 'Fix parseCsvLine in src/csv.cjs to preserve commas inside double quotes so `node test.cjs` passes.',
    files: {
      'src/csv.cjs':
        'exports.parseCsvLine = function parseCsvLine(line) {\n  return line.split(",");\n};\n',
      'test.cjs':
        'const assert = require("node:assert/strict");\nconst { parseCsvLine } = require("./src/csv.cjs");\nassert.deepEqual(parseCsvLine(\'Alice,"Shanghai, CN",42\'), ["Alice", "Shanghai, CN", "42"]);\nconsole.log("OK");\n'
    },
    testCommand: ['node', ['test.cjs']],
    oraclePatch: [
      '*** Begin Patch',
      '*** Update File: src/csv.cjs',
      '@@ -1,3 +1,11 @@',
      ' exports.parseCsvLine = function parseCsvLine(line) {',
      '-  return line.split(",");',
      '+  const out = []; let cur = ""; let inQ = false;',
      '+  for (let i = 0; i < line.length; i++) {',
      '+    const ch = line[i];',
      '+    if (ch === \'"\') { inQ = !inQ; continue; }',
      '+    if (ch === "," && !inQ) { out.push(cur); cur = ""; continue; }',
      '+    cur += ch;',
      '+  }',
      '+  out.push(cur);',
      '+  return out;',
      ' };',
      '*** End Patch'
    ].join('\n')
  },
  {
    id: 'swe-04-semver',
    title: 'Compare semantic versions numerically',
    category: 'bugfix',
    prompt: 'Fix compareSemver in src/semver.cjs so multi-digit version segments compare numerically and `node test.cjs` passes.',
    files: {
      'src/semver.cjs':
        'exports.compareSemver = function compareSemver(a, b) {\n  return a === b ? 0 : a > b ? 1 : -1;\n};\n',
      'test.cjs':
        'const assert = require("node:assert/strict");\nconst { compareSemver } = require("./src/semver.cjs");\nassert.equal(compareSemver("1.10.0", "1.2.0"), 1);\nassert.equal(compareSemver("1.2.3", "1.2.3"), 0);\nassert.equal(compareSemver("0.9.0", "0.10.0"), -1);\nconsole.log("OK");\n'
    },
    testCommand: ['node', ['test.cjs']],
    oraclePatch: [
      '*** Begin Patch',
      '*** Update File: src/semver.cjs',
      '@@ -1,3 +1,8 @@',
      ' exports.compareSemver = function compareSemver(a, b) {',
      '-  return a === b ? 0 : a > b ? 1 : -1;',
      '+  const pa = a.split(".").map(Number);',
      '+  const pb = b.split(".").map(Number);',
      '+  for (let i = 0; i < 3; i++) {',
      '+    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;',
      '+  }',
      '+  return 0;',
      ' };',
      '*** End Patch'
    ].join('\n')
  },
  {
    id: 'swe-05-url-join',
    title: 'Normalize duplicate slashes in URL path joiner',
    category: 'bugfix',
    prompt: 'Fix joinUrl in src/url.cjs so leading/trailing slashes never double up and `node test.cjs` passes.',
    files: {
      'src/url.cjs':
        'exports.joinUrl = function joinUrl(base, ...parts) {\n  return [base, ...parts].join("/");\n};\n',
      'test.cjs':
        'const assert = require("node:assert/strict");\nconst { joinUrl } = require("./src/url.cjs");\nassert.equal(joinUrl("https://api.example.com/", "/v1/", "/users"), "https://api.example.com/v1/users");\nconsole.log("OK");\n'
    },
    testCommand: ['node', ['test.cjs']],
    oraclePatch: [
      '*** Begin Patch',
      '*** Update File: src/url.cjs',
      '@@ -1,3 +1,5 @@',
      ' exports.joinUrl = function joinUrl(base, ...parts) {',
      '-  return [base, ...parts].join("/");',
      '+  const cleanBase = base.replace(/\\/+$/, "");',
      '+  const cleanParts = parts.map((p) => p.replace(/^\\/+|\\/+$/g, "")).filter(Boolean);',
      '+  return [cleanBase, ...cleanParts].join("/");',
      ' };',
      '*** End Patch'
    ].join('\n')
  },
  {
    id: 'swe-06-debounce',
    title: 'Forward latest arguments in debounce wrapper',
    category: 'async',
    prompt: 'Fix debounce in src/debounce.cjs so the delayed callback receives the latest arguments and `node test.cjs` passes.',
    files: {
      'src/debounce.cjs':
        'exports.debounce = function debounce(fn, ms) {\n  let t;\n  return () => {\n    clearTimeout(t);\n    t = setTimeout(() => fn(), ms);\n  };\n};\n',
      'test.cjs':
        'const assert = require("node:assert/strict");\nconst { debounce } = require("./src/debounce.cjs");\nconst calls = [];\nconst d = debounce((v) => calls.push(v), 25);\nd("first"); d("second");\nsetTimeout(() => { assert.deepEqual(calls, ["second"]); console.log("OK"); }, 60);\n'
    },
    testCommand: ['node', ['test.cjs']],
    oraclePatch: [
      '*** Begin Patch',
      '*** Update File: src/debounce.cjs',
      '@@ -1,7 +1,7 @@',
      ' exports.debounce = function debounce(fn, ms) {',
      '   let t;',
      '-  return () => {',
      '+  return (...args) => {',
      '     clearTimeout(t);',
      '-    t = setTimeout(() => fn(), ms);',
      '+    t = setTimeout(() => fn(...args), ms);',
      '   };',
      ' };',
      '*** End Patch'
    ].join('\n')
  },
  {
    id: 'swe-07-proto-pollution',
    title: 'Prevent prototype pollution in deepMerge',
    category: 'security',
    prompt: 'Fix deepMerge in src/merge.cjs to ignore __proto__, constructor, and prototype keys so `node test.cjs` passes.',
    files: {
      'src/merge.cjs':
        'exports.deepMerge = function deepMerge(target, source) {\n  for (const k of Object.keys(source)) {\n    if (source[k] && typeof source[k] === "object" && !Array.isArray(source[k])) {\n      if (!target[k] || typeof target[k] !== "object") target[k] = {};\n      deepMerge(target[k], source[k]);\n    } else {\n      target[k] = source[k];\n    }\n  }\n  return target;\n};\n',
      'test.cjs':
        'const assert = require("node:assert/strict");\nconst { deepMerge } = require("./src/merge.cjs");\nconst payload = JSON.parse(\'{"__proto__":{"polluted":true},"safe":1}\');\nconst out = deepMerge({}, payload);\nassert.equal(({}).polluted, undefined);\nassert.equal(out.safe, 1);\nconsole.log("OK");\n'
    },
    testCommand: ['node', ['test.cjs']],
    oraclePatch: [
      '*** Begin Patch',
      '*** Update File: src/merge.cjs',
      '@@ -1,4 +1,5 @@',
      ' exports.deepMerge = function deepMerge(target, source) {',
      '   for (const k of Object.keys(source)) {',
      '+    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;',
      '     if (source[k] && typeof source[k] === "object" && !Array.isArray(source[k])) {',
      '*** End Patch'
    ].join('\n')
  },
  {
    id: 'swe-08-retry',
    title: 'Re-throw last error after exhausting async retries',
    category: 'async',
    prompt: 'Fix retryAsync in src/retry.cjs so it throws the final error instead of returning undefined and `node test.cjs` passes.',
    files: {
      'src/retry.cjs':
        'exports.retryAsync = async function retryAsync(fn, attempts) {\n  for (let i = 0; i < attempts; i++) {\n    try { return await fn(i + 1); } catch {}\n  }\n};\n',
      'test.cjs':
        'const assert = require("node:assert/strict");\nconst { retryAsync } = require("./src/retry.cjs");\n(async () => {\n  let n = 0;\n  await assert.rejects(() => retryAsync(async () => { n++; throw new Error("boom-" + n); }, 3), /boom-3/);\n  console.log("OK");\n})();\n'
    },
    testCommand: ['node', ['test.cjs']],
    oraclePatch: [
      '*** Begin Patch',
      '*** Update File: src/retry.cjs',
      '@@ -1,5 +1,7 @@',
      ' exports.retryAsync = async function retryAsync(fn, attempts) {',
      '+  let lastErr;',
      '   for (let i = 0; i < attempts; i++) {',
      '-    try { return await fn(i + 1); } catch {}',
      '+    try { return await fn(i + 1); } catch (e) { lastErr = e; }',
      '   }',
      '+  throw lastErr;',
      ' };',
      '*** End Patch'
    ].join('\n')
  },
  {
    id: 'swe-09-token-bucket',
    title: 'Clamp token bucket refill to max capacity',
    category: 'bugfix',
    prompt: 'Fix TokenBucket.refill in src/bucket.cjs so tokens never exceed capacity and `node test.cjs` passes.',
    files: {
      'src/bucket.cjs':
        'class TokenBucket {\n  constructor(cap) { this.cap = cap; this.tokens = cap; }\n  refill(n) { this.tokens += n; }\n  take(n) { if (this.tokens < n) return false; this.tokens -= n; return true; }\n}\nexports.TokenBucket = TokenBucket;\n',
      'test.cjs':
        'const assert = require("node:assert/strict");\nconst { TokenBucket } = require("./src/bucket.cjs");\nconst b = new TokenBucket(5);\nb.refill(10);\nassert.equal(b.tokens, 5);\nassert.equal(b.take(6), false);\nconsole.log("OK");\n'
    },
    testCommand: ['node', ['test.cjs']],
    oraclePatch: [
      '*** Begin Patch',
      '*** Update File: src/bucket.cjs',
      '@@ -1,4 +1,4 @@',
      ' class TokenBucket {',
      '   constructor(cap) { this.cap = cap; this.tokens = cap; }',
      '-  refill(n) { this.tokens += n; }',
      '+  refill(n) { this.tokens = Math.min(this.cap, this.tokens + Math.max(0, n)); }',
      '   take(n) { if (this.tokens < n) return false; this.tokens -= n; return true; }',
      '*** End Patch'
    ].join('\n')
  },
  {
    id: 'swe-10-multi-file-tax',
    title: 'Fix multi-file tax rounding & currency format',
    category: 'multi-file',
    prompt: 'Fix floating-point precision in src/tax.cjs and currency prefix in src/format.cjs so `node test.cjs` passes.',
    files: {
      'src/tax.cjs':
        'exports.calcTotalCents = function calcTotalCents(subtotalCents, taxRate) {\n  return subtotalCents + subtotalCents * taxRate;\n};\n',
      'src/format.cjs':
        'exports.formatUsd = function formatUsd(cents) {\n  return (cents / 100).toFixed(2);\n};\n',
      'test.cjs':
        'const assert = require("node:assert/strict");\nconst { calcTotalCents } = require("./src/tax.cjs");\nconst { formatUsd } = require("./src/format.cjs");\nconst total = calcTotalCents(1999, 0.08);\nassert.equal(total, 2159);\nassert.equal(formatUsd(total), "$21.59");\nconsole.log("OK");\n'
    },
    testCommand: ['node', ['test.cjs']],
    oraclePatch: [
      '*** Begin Patch',
      '*** Update File: src/tax.cjs',
      '@@ -1,3 +1,3 @@',
      ' exports.calcTotalCents = function calcTotalCents(subtotalCents, taxRate) {',
      '-  return subtotalCents + subtotalCents * taxRate;',
      '+  return Math.round(subtotalCents * (1 + taxRate));',
      ' };',
      '*** Update File: src/format.cjs',
      '@@ -1,3 +1,3 @@',
      ' exports.formatUsd = function formatUsd(cents) {',
      '-  return (cents / 100).toFixed(2);',
      '+  return "$" + (cents / 100).toFixed(2);',
      ' };',
      '*** End Patch'
    ].join('\n')
  }
];

export interface CodingBenchmarkTaskResult {
  id: string;
  title: string;
  category: string;
  baselineFailed: boolean;
  passed: boolean;
  patchAppliedFirstTry: boolean;
  rounds: number;
  toolCalls: number;
  durationMs: number;
  promptTokens: number;
  cachedTokens: number;
  costUsd: number;
  error?: string;
}

export interface CodingBenchmarkReport {
  ok: boolean;
  mode: 'oracle' | 'agent';
  model: string;
  total: number;
  passed: number;
  passAt1Pct: number;
  firstTryPatchRatePct: number;
  avgRounds: number;
  cacheHitPct: number;
  totalCostUsd: number;
  p50DurationMs: number;
  p95DurationMs: number;
  results: CodingBenchmarkTaskResult[];
  markdown: string;
}

function runTestCmd(repoDir: string, cmd: [string, string[]]): { ok: boolean; output: string } {
  try {
    const bin = cmd[0] === 'node' ? process.execPath : cmd[0];
    const out = execFileSync(bin, cmd[1], {
      cwd: repoDir,
      encoding: 'utf-8',
      timeout: 8000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    });
    return { ok: true, output: out };
  } catch (err: any) {
    return { ok: false, output: String(err?.stderr || err?.stdout || err?.message || '') };
  }
}

export function materializeBenchmarkTaskRepo(task: CodingBenchmarkTask, parentDir: string): string {
  const repoDir = path.join(parentDir, task.id);
  fs.mkdirSync(repoDir, { recursive: true });
  for (const [rel, content] of Object.entries(task.files)) {
    const abs = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf-8');
  }
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'bench@petpilot.local'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'PetPilot Bench'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'initial failing baseline'], { cwd: repoDir, stdio: 'ignore' });
  return repoDir;
}

function percentile(values: number[], pct: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
  return sorted[idx];
}

export async function runCodingBenchmarkSuite(opts: {
  mode?: 'oracle' | 'agent';
  taskIds?: string[];
  provider?: HeadlessProvider;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  maxRounds?: number;
  fetchImpl?: typeof fetch;
}): Promise<CodingBenchmarkReport> {
  const mode = opts.mode || 'oracle';
  const model = opts.model || (mode === 'oracle' ? 'oracle-gold-patch' : 'gpt-5-codex');
  const tasks = opts.taskIds?.length
    ? CODING_BENCHMARK_TASKS.filter((t) => opts.taskIds!.includes(t.id))
    : CODING_BENCHMARK_TASKS;

  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-swe-bench-'));
  const results: CodingBenchmarkTaskResult[] = [];

  try {
    for (const task of tasks) {
      const repoDir = materializeBenchmarkTaskRepo(task, workRoot);
      const baseline = runTestCmd(repoDir, task.testCommand);
      const t0 = Date.now();

      if (mode === 'oracle') {
        const applied = applyCodexPatch(task.oraclePatch, { workspaceDir: repoDir });
        const after = runTestCmd(repoDir, task.testCommand);
        results.push({
          id: task.id,
          title: task.title,
          category: task.category,
          baselineFailed: !baseline.ok,
          passed: !baseline.ok && applied.ok && after.ok,
          patchAppliedFirstTry: applied.ok,
          rounds: 1,
          toolCalls: 1,
          durationMs: Date.now() - t0,
          promptTokens: 0,
          cachedTokens: 0,
          costUsd: 0,
          error: after.ok ? undefined : after.output.slice(0, 200)
        });
      } else {
        const agentRes = await runHeadlessCodexAgent({
          prompt: task.prompt,
          cwd: repoDir,
          provider: opts.provider,
          baseUrl: opts.baseUrl || 'https://api.openai.com/v1',
          apiKey: opts.apiKey || '',
          model,
          reasoningEffort: opts.reasoningEffort,
          sandboxMode: 'workspace-write',
          maxRounds: opts.maxRounds ?? 8,
          fetchImpl: opts.fetchImpl
        });
        const after = runTestCmd(repoDir, task.testCommand);
        const patchEvents = agentRes.events.filter((e) => e.type === 'patch.applied');
        results.push({
          id: task.id,
          title: task.title,
          category: task.category,
          baselineFailed: !baseline.ok,
          passed: !baseline.ok && after.ok,
          patchAppliedFirstTry: patchEvents.length > 0 && patchEvents[0]?.payload?.ok !== false,
          rounds: agentRes.rounds,
          toolCalls: agentRes.toolCallsCount,
          durationMs: Date.now() - t0,
          promptTokens: agentRes.usage?.promptTokens || 0,
          cachedTokens: agentRes.usage?.cachedTokens || 0,
          costUsd: agentRes.usage?.costUsd || 0,
          error: after.ok ? undefined : agentRes.error || after.output.slice(0, 200)
        });
      }
    }
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }

  const total = results.length;
  const passed = results.filter((r) => r.passed).length;
  const firstTryOk = results.filter((r) => r.patchAppliedFirstTry).length;
  const totalPromptTok = results.reduce((s, r) => s + r.promptTokens, 0);
  const totalCachedTok = results.reduce((s, r) => s + r.cachedTokens, 0);
  const totalCostUsd = Math.round(results.reduce((s, r) => s + r.costUsd, 0) * 1_000_000) / 1_000_000;
  const durations = results.map((r) => r.durationMs);
  const avgRounds = total ? Math.round((results.reduce((s, r) => s + r.rounds, 0) / total) * 100) / 100 : 0;
  const passAt1Pct = total ? Math.round((passed / total) * 1000) / 10 : 0;
  const firstTryPatchRatePct = total ? Math.round((firstTryOk / total) * 1000) / 10 : 0;
  const cacheHitPct = totalPromptTok ? Math.round((totalCachedTok / totalPromptTok) * 1000) / 10 : 0;
  const p50DurationMs = percentile(durations, 50);
  const p95DurationMs = percentile(durations, 95);

  const md = [
    `# PetPilot SWE Coding Benchmark (${mode} · ${model})`,
    '',
    `- **pass@1**: ${passed}/${total} (${passAt1Pct}%)`,
    `- **First-Try Patch Apply**: ${firstTryPatchRatePct}%`,
    `- **Avg Rounds**: ${avgRounds} | **Cache Hit**: ${cacheHitPct}% | **Total Cost**: $${totalCostUsd.toFixed(4)}`,
    `- **Latency**: P50=${p50DurationMs}ms · P95=${p95DurationMs}ms`,
    '',
    '| Task | Category | Pass | Rounds | Duration |',
    '| --- | --- | --- | --- | --- |',
    ...results.map((r) => `| ${r.id} | ${r.category} | ${r.passed ? '✅' : '❌'} | ${r.rounds} | ${r.durationMs}ms |`)
  ].join('\n');

  return {
    ok: passed === total,
    mode,
    model,
    total,
    passed,
    passAt1Pct,
    firstTryPatchRatePct,
    avgRounds,
    cacheHitPct,
    totalCostUsd,
    p50DurationMs,
    p95DurationMs,
    results,
    markdown: md
  };
}
