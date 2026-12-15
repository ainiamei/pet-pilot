import { execFileSync } from 'node:child_process';

export type ReviewSeverity = 'P0' | 'P1' | 'P2' | 'P3';

export interface StructuredReviewFinding {
  id: string;
  severity: ReviewSeverity;
  category: 'security' | 'correctness' | 'reliability' | 'maintainability' | 'style';
  title: string;
  file: string;
  startLine: number;
  endLine: number;
  evidence: string;
  suggestion: string;
  suggestedPatch?: string;
}

export interface StructuredReviewReport {
  ok: boolean;
  verdict: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES';
  summary: string;
  counts: Record<ReviewSeverity, number>;
  findings: StructuredReviewFinding[];
  markdown: string;
}

interface DiffRule {
  severity: ReviewSeverity;
  category: StructuredReviewFinding['category'];
  title: string;
  pattern: RegExp;
  suggestion: string;
  onlySrc?: boolean;
}

const STRUCTURED_DIFF_RULES: DiffRule[] = [
  {
    severity: 'P0',
    category: 'security',
    title: '检测到疑似硬编码密钥或私钥泄露',
    pattern: /(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{18,}\b|\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bAKIA[0-9A-Z]{16}\b)/,
    suggestion: '立即移除明文密钥，改由环境变量或密钥管理服务注入并轮换泄露凭证。'
  },
  {
    severity: 'P0',
    category: 'security',
    title: '检测到 TLS 证书校验被禁用（中间人攻击高危）',
    pattern: /(?:NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0['"]?|rejectUnauthorized\s*:\s*false)/,
    suggestion: '请勿全局关闭 TLS 校验；如需信任自签证书，请配置 CA 证书路径。'
  },
  {
    severity: 'P0',
    category: 'security',
    title: '检测到高危动态执行或命令拼接注入风险',
    pattern: /(?:\beval\s*\(|new\s+Function\s*\(|execSync\s*\(\s*`[^`]*\$\{)/,
    suggestion: '请改用 execFileSync 参数数组或白名单解析，杜绝命令/代码注入。'
  },
  {
    severity: 'P1',
    category: 'correctness',
    title: '检测到未解决的 Git 合并冲突标记',
    pattern: /^(?:<<<<<<<|=======|>>>>>>>)/,
    suggestion: '请完整解决冲突并删除所有 Git 冲突分隔标记后再提交。'
  },
  {
    severity: 'P1',
    category: 'security',
    title: '检测到未转义的 dangerouslySetInnerHTML / innerHTML 写入',
    pattern: /(?:dangerouslySetInnerHTML\s*=|\.innerHTML\s*=)/,
    suggestion: '确保输入经过严格白名单消毒（如 DOMPurify），或改用安全的文本节点渲染。'
  },
  {
    severity: 'P1',
    category: 'reliability',
    title: '检测到 debugger 调试断点遗留',
    pattern: /^\s*debugger\s*;?\s*$/,
    suggestion: '提交生产代码前请删除遗留的 debugger 语句。'
  },
  {
    severity: 'P2',
    category: 'maintainability',
    title: '生产源码中新增裸 console.log 调试输出',
    pattern: /\bconsole\.log\s*\(/,
    suggestion: '建议使用统一日志器或在合并前移除临时调试日志。',
    onlySrc: true
  },
  {
    severity: 'P2',
    category: 'maintainability',
    title: '新增未跟踪的 TODO/FIXME/HACK 债务标记',
    pattern: /\b(?:TODO|FIXME|HACK|XXX)\b/,
    suggestion: '建议关联明确 Issue 编号或在本轮直接补齐边界处理。'
  },
  {
    severity: 'P3',
    category: 'style',
    title: '单行代码过长（> 180 字符）降低可读性',
    pattern: /^.{181,}$/,
    suggestion: '建议拆分为多行或提取具名变量/辅助函数提升可读性。'
  }
];

/**
 * Parses a unified diff with exact target line tracking and emits structured Codex-grade
 * P0–P3 findings, verdict (`APPROVE` | `COMMENT` | `REQUEST_CHANGES`), and formatted Markdown.
 */
export function analyzeDiffForStructuredFindings(rawDiff: string): StructuredReviewReport {
  const lines = String(rawDiff || '').split(/\r?\n/);
  const findings: StructuredReviewFinding[] = [];
  let currentFile = '';
  let newLineNum = 0;
  let seq = 1;

  for (const line of lines) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
      continue;
    }
    if (line.startsWith('+++ ') && !line.includes('/dev/null')) {
      currentFile = line.slice(4).trim().replace(/^b\//, '');
      continue;
    }
    const hunkMatch = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunkMatch) {
      newLineNum = Number(hunkMatch[1]) - 1;
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      newLineNum += 1;
      const code = line.slice(1);
      if (!currentFile) continue;
      const isTestFile = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:spec|test)\./i.test(currentFile);
      for (const rule of STRUCTURED_DIFF_RULES) {
        if (rule.onlySrc && (isTestFile || !currentFile.startsWith('src/'))) continue;
        if (rule.pattern.test(code)) {
          findings.push({
            id: `rev_${seq++}`,
            severity: rule.severity,
            category: rule.category,
            title: rule.title,
            file: currentFile,
            startLine: newLineNum,
            endLine: newLineNum,
            evidence: code.trim().slice(0, 140),
            suggestion: rule.suggestion
          });
          break; // one primary finding per line to avoid noise
        }
      }
      continue;
    }
    if (!line.startsWith('-') && !line.startsWith('\\')) {
      newLineNum += 1;
    }
  }

  const counts: Record<ReviewSeverity, number> = { P0: 0, P1: 0, P2: 0, P3: 0 };
  for (const f of findings) counts[f.severity] += 1;

  const verdict: StructuredReviewReport['verdict'] =
    counts.P0 > 0 || counts.P1 > 0
      ? 'REQUEST_CHANGES'
      : counts.P2 > 0
        ? 'COMMENT'
        : 'APPROVE';

  const summary =
    findings.length === 0
      ? '✅ 结构化评审通过（0 条问题，结论：APPROVE）。'
      : `🔍 结构化评审发现 ${findings.length} 项（P0:${counts.P0} · P1:${counts.P1} · P2:${counts.P2} · P3:${counts.P3}，结论：${verdict}）`;

  const mdLines = [
    `### ${summary}`,
    '',
    ...findings.map(
      (f) =>
        `- **[${f.severity}] ${f.file}:${f.startLine}** — ${f.title}\n  - 证据：\`${f.evidence}\`\n  - 建议：${f.suggestion}`
    )
  ];

  return {
    ok: counts.P0 === 0,
    verdict,
    summary,
    counts,
    findings,
    markdown: mdLines.join('\n')
  };
}

export interface GitHubPrReviewPayload {
  event: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES';
  body: string;
  commit_id?: string;
  comments: Array<{
    path: string;
    line: number;
    side: 'RIGHT';
    body: string;
  }>;
}

export function buildGitHubPrReviewPayload(
  report: StructuredReviewReport,
  commitSha?: string
): GitHubPrReviewPayload {
  return {
    event: report.verdict,
    body: report.summary,
    ...(commitSha ? { commit_id: commitSha } : {}),
    comments: report.findings.slice(0, 40).map((f) => ({
      path: f.file,
      line: f.startLine,
      side: 'RIGHT',
      body: `**[${f.severity} · ${f.category}] ${f.title}**\n\n> ${f.suggestion}${
        f.suggestedPatch ? `\n\n\`\`\`suggestion\n${f.suggestedPatch}\n\`\`\`` : ''
      }`
    }))
  };
}

/**
 * Posts structured P0–P3 inline review comments to a GitHub Pull Request via `gh api`.
 */
export function postGitHubPrInlineReview(opts: {
  workspaceDir: string;
  prNumber: number | string;
  report: StructuredReviewReport;
  commitSha?: string;
  dryRun?: boolean;
  execImpl?: (cmd: string, args: string[], input?: string) => string;
}): { ok: boolean; dryRun: boolean; payload: GitHubPrReviewPayload; response?: string; error?: string } {
  const pr = String(opts.prNumber).trim().replace(/^#/, '');
  const payload = buildGitHubPrReviewPayload(opts.report, opts.commitSha);
  if (!/^\d+$/.test(pr)) {
    return { ok: false, dryRun: Boolean(opts.dryRun), payload, error: `无效 PR 编号：${opts.prNumber}` };
  }
  if (opts.dryRun) {
    return { ok: true, dryRun: true, payload };
  }
  try {
    const endpoint = `repos/{owner}/{repo}/pulls/${pr}/reviews`;
    const ghArgs = ['api', endpoint, '--method', 'POST', '--input', '-'];
    const rawJson = JSON.stringify(payload);
    const out = opts.execImpl
      ? opts.execImpl('gh', ghArgs, rawJson)
      : execFileSync('gh', ghArgs, {
          cwd: opts.workspaceDir,
          input: rawJson,
          encoding: 'utf-8',
          timeout: 15_000
        });
    return { ok: true, dryRun: false, payload, response: out };
  } catch (err: any) {
    return { ok: false, dryRun: false, payload, error: err?.message || String(err) };
  }
}
