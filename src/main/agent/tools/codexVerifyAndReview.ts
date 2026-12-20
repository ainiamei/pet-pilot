import type { TestSummary } from '../../../shared/types';
import { testCounts, testIssue } from '../../../shared/testEvidence';
import { summarizeTests } from '../testSummary';
import { execFileSync } from 'node:child_process';
import { buildWorkspaceRepoMap } from '../projectContext';
import { analyzeDiffForStructuredFindings, type StructuredReviewReport } from '../structuredCodeReview';
import { smartHeadTailTruncate } from './toolResilience';

export type VerifyCheckKind = 'typecheck' | 'build' | 'test' | 'lint';

export type VerificationDisposition = (
  cwd: string,
  command: string
) => 'run' | 'passed' | 'failed' | 'uncertain';

export interface VerifyStepResult {
  kind: VerifyCheckKind | 'custom';
  command: string;
  ok: boolean;
  exitCode: number;
  durationMs: number;
  diagnostics: string;
  tests?: TestSummary;
}

export interface DiffReviewFinding {
  severity: 'P0' | 'P1' | 'P2';
  file: string;
  line: number;
  rule: string;
  snippet: string;
}

const STATIC_DIFF_RULES: Array<{
  severity: DiffReviewFinding['severity'];
  rule: string;
  re: RegExp;
}> = [
  {
    severity: 'P0',
    rule: '疑似硬编码密钥/私钥泄露',
    re: /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})/
  },
  {
    severity: 'P0',
    rule: '高危动态代码执行或命令注入面 (eval / new Function / exec 模板拼接)',
    re: /\b(?:eval\s*\(|new\s+Function\s*\(|exec(?:Sync)?\s*\(\s*`[^`]*\$\{)/
  },
  {
    severity: 'P1',
    rule: '潜在 XSS 风险 (dangerouslySetInnerHTML / innerHTML 赋值)',
    re: /(?:dangerouslySetInnerHTML|\.innerHTML\s*=)/
  },
  {
    severity: 'P1',
    rule: '疑似 SQL 拼接注入风险',
    re: /(?:SELECT|INSERT|UPDATE|DELETE)\s+[^`'"\n]{0,60}\$\{/i
  },
  {
    severity: 'P2',
    rule: '残留调试断点 (debugger)',
    re: /^\s*debugger\s*;?\s*$/
  }
];

/**
 * Extract high-signal compiler/test failure lines from raw command output so the model
 * immediately sees the exact file, line, and assertion message on failure.
 */
export function extractErrorDiagnostics(output: string, maxChars = 3200): string {
  if (output && output.length <= maxChars) return output;
  const lines = (output || '').split(/\r?\n/);
  // TAP puts the assertion message below "error: |-" and the location above it.
  // Keeping only matching lines can drop the only text explaining the failure.
  let contextEnd = -1;
  const errorLines = lines.filter((line, index) => {
    if (/^\s*(?:error:|location:|not ok \d+\b)/i.test(line)) contextEnd = index + 5;
    return (
      index <= contextEnd ||
      /(?:error TS\d+|SyntaxError|TypeError|ReferenceError|AssertionError|FAIL\b|FAILED|panic:|Traceback|Expected|Received|exit code|ERR_)/i.test(
        line
      )
    );
  });
  if (errorLines.length > 0) {
    const picked = errorLines.slice(-30).join('\n');
    const tail = lines.slice(-20).join('\n');
    const merged = `【关键报错定位】\n${picked}\n\n【末尾日志】\n${tail}`;
    return smartHeadTailTruncate(merged, maxChars);
  }
  return smartHeadTailTruncate(output || '(无输出)', maxChars);
}

/**
 * Run deterministic static P0/P1/P2 audit checks over every added (`+`) line in a Unified Git Diff,
 * tracking exact file paths and new-file line numbers.
 */
export function runStaticDiffAudit(rawDiff: string): {
  changedFiles: string[];
  additions: number;
  deletions: number;
  findings: DiffReviewFinding[];
} {
  const changedFiles: string[] = [];
  const findings: DiffReviewFinding[] = [];
  let additions = 0;
  let deletions = 0;
  let currentFile = '';
  let currentLine = 0;

  for (const line of (rawDiff || '').split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
      if (currentFile && !changedFiles.includes(currentFile)) {
        changedFiles.push(currentFile);
      }
      continue;
    }
    if (line.startsWith('@@ ')) {
      const m = line.match(/\+(\d+)/);
      currentLine = m ? Number(m[1]) : 1;
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      additions++;
      const code = line.slice(1);
      for (const r of STATIC_DIFF_RULES) {
        if (r.re.test(code)) {
          findings.push({
            severity: r.severity,
            file: currentFile || '(unknown)',
            line: currentLine,
            rule: r.rule,
            snippet: code.trim().slice(0, 140)
          });
        }
      }
      currentLine++;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      deletions++;
    } else if (!line.startsWith('\\')) {
      currentLine++;
    }
  }

  return { changedFiles, additions, deletions, findings };
}

export async function executeVerifyProject(
  args: {
    checks?: VerifyCheckKind[];
    customCommand?: string;
    stopOnFailure?: boolean;
  },
  deps: {
    workspaceDir: string;
    verificationDisposition?: VerificationDisposition;
    runCommand: (
      command: string,
      kind: VerifyStepResult['kind']
    ) => Promise<{ ok?: boolean; exitCode: number; output: string; durationMs: number; tests?: TestSummary }>;
    onUnavailable?: (kind: VerifyStepResult['kind']) => void;
    onPlanned?: (kind: VerifyStepResult['kind'], command: string) => void;
  }
): Promise<{ ok: boolean; steps: VerifyStepResult[]; summary: string }> {
  const map = buildWorkspaceRepoMap(deps.workspaceDir);
  const queue: Array<{ kind: VerifyCheckKind | 'custom'; command: string }> = [];

  const missing: VerifyCheckKind[] = [];
  if (args.customCommand?.trim() && args.checks?.length) {
    throw new Error('自定义命令与项目检查请分别运行，以便独立核验。');
  }
  if (args.customCommand?.trim()) {
    queue.push({ kind: 'custom', command: args.customCommand.trim() });
  } else {
    const requested: VerifyCheckKind[] =
      Array.isArray(args.checks) && args.checks.length > 0 ? args.checks : ['typecheck', 'build', 'test'];
    const commands = {
      typecheck: map.typecheckCmd,
      build: map.buildCmd,
      test: map.testCmd,
      lint: map.lintCmd
    };
    for (const kind of new Set(requested)) {
      const command = Object.hasOwn(commands, kind) && commands[kind];
      if (command) queue.push({ kind, command });
      else if (args.checks?.length) missing.push(kind);
    }
  }

  // Planning emits durable records. Check the whole batch before any callback can
  // replace a pending or completed receipt, even for a different kind of check.
  const runnable: typeof queue = [];
  const reused: typeof queue = [];
  const seen = new Set<string>();
  const failed: string[] = [];
  for (const item of queue) {
    if (seen.has(item.command)) continue;
    seen.add(item.command);
    const disposition = deps.verificationDisposition
      ? deps.verificationDisposition(deps.workspaceDir, item.command)
      : 'run';
    if (disposition === 'run') runnable.push(item);
    else if (disposition === 'passed') reused.push(item);
    else if (disposition === 'failed') failed.push(item.kind);
    else {
      return {
        ok: false,
        steps: [],
        summary: `上次 [${item.kind}] 验收结果尚未确认，本批未执行任何命令。请先核对原执行记录。`
      };
    }
  }
  if (failed.length) {
    return {
      ok: false,
      steps: [],
      summary: `上次 [${failed.join(', ')}] 验收失败，代码尚未修改，本批未重复执行。请根据上次报错修正后再复验。`
    };
  }

  for (const kind of missing) deps.onUnavailable?.(kind);
  if (queue.length === 0) {
    if (!missing.length) deps.onUnavailable?.('custom');
    return {
      ok: false,
      steps: [],
      summary: `⚠️ 未在工作区（${deps.workspaceDir}）自动探测到可运行的 typecheck/build/test 命令，请通过 customCommand 指定验证命令。`
    };
  }

  const steps: VerifyStepResult[] = [];
  for (const { kind, command } of runnable) deps.onPlanned?.(kind, command);
  let allOk = missing.length === 0;
  const stopOnFailure = args.stopOnFailure !== false;

  for (const item of runnable) {
    const res = await deps.runCommand(item.command, item.kind);
    const tests =
      item.kind === 'test' || item.kind === 'custom' ? (res.tests ?? summarizeTests(res.output)) : undefined;
    const issue = testIssue(tests);
    const ok = res.exitCode === 0 && res.ok !== false && !issue;
    if (!ok) allOk = false;
    steps.push({
      kind: item.kind,
      command: item.command,
      ok,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      tests,
      diagnostics: ok
        ? 'PASS'
        : [
            issue && !res.output.includes(issue) ? issue : undefined,
            extractErrorDiagnostics(res.output, 2600)
          ]
            .filter(Boolean)
            .join('\n')
    });
    if (!ok && stopOnFailure) break;
  }

  const lines = [
    allOk
      ? `✅ 工程检查通过，共 ${steps.length + reused.length} 项检查（${map.stacks.join('/') || '通用'}）。`
      : '❌ 项目工程验收未通过。请核对未完成项，修复后重新验收。',
    ...reused.map(({ kind, command }) => `- [${kind}] \`${command}\` 已通过，沿用原验收记录，未重复执行。`),
    ...missing.map((kind) => `- [${kind}] 未找到可用命令，该项尚未验收。`),
    ...runnable.slice(steps.length).map(({ kind }) => `- [${kind}] 前一项检查失败，该项尚未执行。`),
    ...steps.map(
      (s) =>
        `- ${s.ok ? '✅' : '❌'} [${s.kind}] \`${s.command}\` (${(s.durationMs / 1000).toFixed(2)}s, exit=${s.exitCode})${s.tests ? ' · ' + testCounts(s.tests) : ''}${
          s.ok ? '' : `\n${s.diagnostics}`
        }`
    )
  ];

  return { ok: allOk, steps, summary: lines.join('\n') };
}

export function inspectGitDiffForReview(opts: {
  workspaceDir: string;
  baseRef?: string;
  mergeBase?: string;
  prNumber?: number | string;
  stagedOnly?: boolean;
}): {
  ok: boolean;
  diff: string;
  audit: ReturnType<typeof runStaticDiffAudit>;
  structured: StructuredReviewReport;
  report: string;
} {
  try {
    let diff = '';
    let scopeLabel = '工作区 vs HEAD';

    if (opts.prNumber !== undefined && String(opts.prNumber).trim()) {
      const pr = String(opts.prNumber).trim().replace(/^#/, '');
      if (!/^\d+$/.test(pr)) {
        return {
          ok: false,
          diff: '',
          audit: { changedFiles: [], additions: 0, deletions: 0, findings: [] },
          structured: analyzeDiffForStructuredFindings(''),
          report: `无效的 PR 编号：${opts.prNumber}`
        };
      }
      scopeLabel = `GitHub PR #${pr}`;
      diff = execFileSync('gh', ['pr', 'diff', pr], {
        cwd: opts.workspaceDir,
        encoding: 'utf-8',
        timeout: 15_000,
        maxBuffer: 4 * 1024 * 1024
      });
    } else if (opts.mergeBase?.trim()) {
      const baseBranch = opts.mergeBase.trim();
      const mb = execFileSync('git', ['merge-base', baseBranch, 'HEAD'], {
        cwd: opts.workspaceDir,
        encoding: 'utf-8',
        timeout: 8000
      }).trim();
      scopeLabel = `merge-base(${baseBranch}) [${mb.slice(0, 8)}] → 当前工作区`;
      diff = execFileSync('git', ['diff', mb, '--unified=3'], {
        cwd: opts.workspaceDir,
        encoding: 'utf-8',
        timeout: 8000,
        maxBuffer: 4 * 1024 * 1024
      });
    } else {
      const gitArgs = opts.stagedOnly
        ? ['diff', '--cached', '--unified=3']
        : opts.baseRef?.trim()
          ? ['diff', `${opts.baseRef.trim()}...HEAD`, '--unified=3']
          : ['diff', 'HEAD', '--unified=3'];
      scopeLabel = opts.stagedOnly
        ? '已暂存改动 (staged)'
        : opts.baseRef?.trim()
          ? `${opts.baseRef.trim()}...HEAD`
          : '工作区 vs HEAD';

      try {
        diff = execFileSync('git', gitArgs, {
          cwd: opts.workspaceDir,
          encoding: 'utf-8',
          timeout: 8000,
          maxBuffer: 4 * 1024 * 1024
        });
      } catch {
        // Fresh repo without HEAD yet -> fallback to plain git diff
        diff = execFileSync('git', ['diff', '--unified=3'], {
          cwd: opts.workspaceDir,
          encoding: 'utf-8',
          timeout: 8000,
          maxBuffer: 4 * 1024 * 1024
        });
      }
    }

    const audit = runStaticDiffAudit(diff);
    const structured = analyzeDiffForStructuredFindings(diff);
    if (!diff.trim()) {
      return {
        ok: true,
        diff: '',
        audit,
        structured,
        report: `🔍 [${scopeLabel}] 没有检测到 Git 代码改动（工作区干净）。如需审查最近一次提交，可传 baseRef: "HEAD~1" 或 mergeBase: "main"。`
      };
    }

    const report = [
      `🔍 Diff 审查范围（${scopeLabel}）：涉及 ${audit.changedFiles.length} 个文件（+${audit.additions} / -${audit.deletions} 行）`,
      `文件清单：${audit.changedFiles.join(', ')}`,
      structured.markdown,
      '',
      '【完整 Diff 片段（供深度逻辑/并发/边界代码审查）】',
      smartHeadTailTruncate(diff, 8500)
    ].join('\n');

    return { ok: true, diff, audit, structured, report };
  } catch (err: any) {
    return {
      ok: false,
      diff: '',
      audit: { changedFiles: [], additions: 0, deletions: 0, findings: [] },
      structured: analyzeDiffForStructuredFindings(''),
      report: `读取 Git Diff 失败（请确认工作区为 Git 仓库）：${err?.message || String(err)}`
    };
  }
}
