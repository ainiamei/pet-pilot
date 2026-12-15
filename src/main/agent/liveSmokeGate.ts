import * as crypto from 'node:crypto';
import { runPetPilotDoctor } from './doctorDiagnostics';
import { runGoldenStabilitySuite } from './goldenEvalSuite';
import {
  PETPILOT_LICENSE_PUBLIC_KEY_PEM,
  signOfflineActivationCode,
  verifyOfflineActivationCode
} from '../security/offlineLicense';
import { CODEX_DISPATCHED_TOOL_NAMES } from './tools/codexToolDispatch';

export interface SmokeCheckResult {
  id: string;
  name: string;
  status: 'pass' | 'fail' | 'skip';
  durationMs: number;
  detail: string;
}

export interface PreReleaseSmokeGateOptions {
  cwd?: string;
  live?: boolean;
  liveEndpoint?: string;
  liveModel?: string;
  liveApiKey?: string;
  liveTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface PreReleaseSmokeGateReport {
  ok: boolean;
  timestamp: string;
  totalDurationMs: number;
  summary: { pass: number; fail: number; skip: number; total: number };
  checks: SmokeCheckResult[];
}

const REQUIRED_CORE_TOOLS = [
  'apply_patch',
  'verify_project',
  'code_diagnostics',
  'lsp_query',
  'background_agent',
  'background_process',
  'git_ops',
  'load_skill'
];

/**
 * Unified Pre-Release Smoke Acceptance Gate (`npm run eval:smoke`).
 * Verifies:
 *  1. 20/20 Golden Stability Eval suite (fast-lanes, SSRF, micro-router, WeChat noise guard)
 *  2. PetPilot Doctor environment & engineering health checks
 *  3. Ed25519 offline activation crypto & embedded public key self-check
 *  4. Core Codex/Claude-Code tool surface integrity
 *  5. Optional live OpenAI-compatible LLM ping (`--live`) for zero HTTP 400/500 & latency sanity
 */
export async function runPreReleaseSmokeGate(
  opts: PreReleaseSmokeGateOptions = {}
): Promise<PreReleaseSmokeGateReport> {
  const startedAll = Date.now();
  const cwd = opts.cwd || process.cwd();
  const checks: SmokeCheckResult[] = [];

  // 1. Golden Stability Eval (20 cases)
  {
    const t0 = Date.now();
    try {
      const golden = await runGoldenStabilitySuite();
      const failedNames = golden.failures.map((r) => `${r.id}: ${r.error || r.title}`);
      checks.push({
        id: 'golden-eval',
        name: 'Golden Stability Eval (20/20)',
        status: golden.ok ? 'pass' : 'fail',
        durationMs: Date.now() - t0,
        detail: golden.ok
          ? `${golden.passed}/${golden.total} passed`
          : `${golden.passed}/${golden.total} passed; failures: ${failedNames.join('; ')}`
      });
    } catch (err: any) {
      checks.push({
        id: 'golden-eval',
        name: 'Golden Stability Eval (20/20)',
        status: 'fail',
        durationMs: Date.now() - t0,
        detail: err?.message || String(err)
      });
    }
  }

  // 2. PetPilot Doctor diagnostics
  {
    const t0 = Date.now();
    try {
      const doc = runPetPilotDoctor(cwd);
      const failed = doc.checks.filter((c) => c.status === 'fail');
      checks.push({
        id: 'doctor',
        name: 'PetPilot Environment Doctor',
        status: failed.length === 0 ? 'pass' : 'fail',
        durationMs: Date.now() - t0,
        detail:
          failed.length === 0
            ? `${doc.summary.pass} pass, ${doc.summary.warn} warn, 0 fail`
            : `${failed.length} failed: ${failed.map((f) => `${f.name} (${f.detail})`).join('; ')}`
      });
    } catch (err: any) {
      checks.push({
        id: 'doctor',
        name: 'PetPilot Environment Doctor',
        status: 'fail',
        durationMs: Date.now() - t0,
        detail: err?.message || String(err)
      });
    }
  }

  // 3. Ed25519 Offline License Verifier Self-Check
  {
    const t0 = Date.now();
    try {
      const embeddedKey = crypto.createPublicKey(PETPILOT_LICENSE_PUBLIC_KEY_PEM);
      if (embeddedKey.asymmetricKeyType !== 'ed25519') {
        throw new Error(`Unexpected embedded key type: ${embeddedKey.asymmetricKeyType}`);
      }
      const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
      const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
      const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

      const validCode = signOfflineActivationCode(
        { v: 1, id: 'SMOKE-001', tier: 'pro', holder: 'SmokeGate', issuedAt: new Date().toISOString() },
        privPem
      );
      const validRes = verifyOfflineActivationCode(validCode, { publicKeyPem: pubPem });
      const tamperedCode = validCode.slice(0, -2) + (validCode.endsWith('AA') ? 'BB' : 'AA');
      const tamperRes = verifyOfflineActivationCode(tamperedCode, { publicKeyPem: pubPem });
      const expiredCode = signOfflineActivationCode(
        { v: 1, id: 'SMOKE-EXP', tier: 'personal', issuedAt: '2025-01-01T00:00:00Z', expiresAt: '2025-01-02T00:00:00Z' },
        privPem
      );
      const expRes = verifyOfflineActivationCode(expiredCode, { publicKeyPem: pubPem });

      const allOk = validRes.valid && !tamperRes.valid && !expRes.valid;
      checks.push({
        id: 'offline-license',
        name: 'Ed25519 Offline License Gate',
        status: allOk ? 'pass' : 'fail',
        durationMs: Date.now() - t0,
        detail: allOk
          ? 'Embedded Ed25519 SPKI valid; valid/tamper/expired checks all passed'
          : `Unexpected verification outcome: valid=${validRes.valid}, tamper=${tamperRes.valid}, expired=${expRes.valid}`
      });
    } catch (err: any) {
      checks.push({
        id: 'offline-license',
        name: 'Ed25519 Offline License Gate',
        status: 'fail',
        durationMs: Date.now() - t0,
        detail: err?.message || String(err)
      });
    }
  }

  // 4. Core Tool Surface Integrity
  {
    const t0 = Date.now();
    const missing = REQUIRED_CORE_TOOLS.filter((name) => !CODEX_DISPATCHED_TOOL_NAMES.has(name));
    checks.push({
      id: 'tool-surface',
      name: 'Core Engineering Tool Dispatch',
      status: missing.length === 0 ? 'pass' : 'fail',
      durationMs: Date.now() - t0,
      detail:
        missing.length === 0
          ? `${CODEX_DISPATCHED_TOOL_NAMES.size} Codex/Claude-Code engineering tools active (${REQUIRED_CORE_TOOLS.join(', ')})`
          : `Missing tools: ${missing.join(', ')}`
    });
  }

  // 5. Optional Live LLM Ping (--live)
  if (!opts.live) {
    checks.push({
      id: 'live-llm-ping',
      name: 'Live LLM Smoke Ping',
      status: 'skip',
      durationMs: 0,
      detail: 'Skipped (pass --live --endpoint=<url> --model=<name> to enable)'
    });
  } else {
    const t0 = Date.now();
    const endpoint = (opts.liveEndpoint || process.env.OPENAI_BASE_URL || 'http://127.0.0.1:11434/v1').replace(/\/+$/, '');
    const model = opts.liveModel || process.env.OPENAI_MODEL || 'Qwen3.5-4B';
    const apiKey = opts.liveApiKey || process.env.OPENAI_API_KEY || '';
    const fetchFn = opts.fetchImpl || fetch;
    const timeoutMs = opts.liveTimeoutMs ?? 15_000;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      const res = await fetchFn(`${endpoint}/chat/completions`, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model,
          max_tokens: 32,
          temperature: 0,
          messages: [{ role: 'user', content: 'Reply with exactly: SMOKE_OK' }]
        })
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        checks.push({
          id: 'live-llm-ping',
          name: 'Live LLM Smoke Ping',
          status: 'fail',
          durationMs: Date.now() - t0,
          detail: `HTTP ${res.status} from ${endpoint} (${model}): ${body.slice(0, 160)}`
        });
      } else {
        const json: any = await res.json();
        const text = String(json?.choices?.[0]?.message?.content || '').trim();
        checks.push({
          id: 'live-llm-ping',
          name: 'Live LLM Smoke Ping',
          status: text.length > 0 ? 'pass' : 'fail',
          durationMs: Date.now() - t0,
          detail: text.length > 0 ? `${model} replied in ${Date.now() - t0}ms: "${text.slice(0, 60)}"` : 'Empty reply from model'
        });
      }
    } catch (err: any) {
      checks.push({
        id: 'live-llm-ping',
        name: 'Live LLM Smoke Ping',
        status: 'fail',
        durationMs: Date.now() - t0,
        detail: `Request failed (${endpoint}): ${err?.message || String(err)}`
      });
    } finally {
      clearTimeout(timer);
    }
  }

  const summary = {
    pass: checks.filter((c) => c.status === 'pass').length,
    fail: checks.filter((c) => c.status === 'fail').length,
    skip: checks.filter((c) => c.status === 'skip').length,
    total: checks.length
  };

  return {
    ok: summary.fail === 0,
    timestamp: new Date().toISOString(),
    totalDurationMs: Date.now() - startedAll,
    summary,
    checks
  };
}

export function formatSmokeGateReport(report: PreReleaseSmokeGateReport): string {
  const icon = (s: SmokeCheckResult['status']) => (s === 'pass' ? '✅' : s === 'fail' ? '❌' : '⏭️');
  const lines = [
    `=== PetPilot Pre-Release Smoke Acceptance Gate (${report.ok ? 'PASS' : 'FAIL'}) ===`,
    `Summary: ${report.summary.pass} pass · ${report.summary.fail} fail · ${report.summary.skip} skip (${report.totalDurationMs}ms)`,
    ''
  ];
  for (const c of report.checks) {
    lines.push(`${icon(c.status)} [${c.id}] ${c.name} (${c.durationMs}ms) — ${c.detail}`);
  }
  return lines.join('\n');
}
