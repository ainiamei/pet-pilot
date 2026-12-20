import { combineTests, isTestSummary, testCounts, testIssue } from '../../shared/testEvidence';
import type { ProjectCheck, ProjectReceipt, TerminalLogRecord, TestSummary } from '../../shared/types';
import { summarizeTests } from './testSummary';

/** Apply the stronger constraint only when the user explicitly forbids omissions. */
export function requiresEveryTest(request: string): boolean {
  const text = request.replace(/\x60{3}[\s\S]*?(?:\x60{3}|$)|\x60[^\x60\n]*\x60|“[^”]*”|「[^」]*」/gu, '');
  return text.split(/[，。；！\n,;!]/u).some((part) => {
    if (/[？?]|例如|示例|解释|是否|如何|如果|\b(?:if|example|explain|how)\b/iu.test(part)) return false;
    const clause = part.replace(/\s/g, '');
    return (
      /(?:不要|不得|不能|不允许|不准|禁止|不可|不许|请勿)(?:有|任何|再)?(?:跳过|漏跑)(?:任何|任意|一[个条]|任何一[个条]|的)?(?:用例|测试|单测)/u.test(
        clause
      ) ||
      /(?:测试|单测|用例)(?:一个|一条|任何一个)?(?:也|都|均)?(?:不得|不能|不许|不可|不允许)(?:被)?(?:跳过|漏跑)/u.test(
        clause
      ) ||
      /(?:所有|全部|每个|每条|每一个)(?:测试用例|测试|单测|用例)(?:都)?必须(?:执行|运行|通过)/u.test(
        clause
      ) ||
      /\b(?:(?:do not|don't|never) skip (?:any )?tests?|no (?:skipped tests?|tests? (?:may be )?skipped)|all tests must (?:run|pass))\b/iu.test(
        part
      )
    );
  });
}

/** A real assertion failure can justify a normal repair. A cancelled,
 * absent or contradictory run cannot, regardless of the process exit. */
export function failedTests(tests?: TestSummary): boolean {
  return (
    isTestSummary(tests) &&
    tests.failed > 0 &&
    !tests.cancelled &&
    !tests.incomplete &&
    tests.total === tests.passed + tests.failed + tests.skipped + tests.todo
  );
}

export function maskedTestFailure(check: Pick<ProjectCheck, 'exitCode' | 'tests'>) {
  return check.exitCode === 0 && failedTests(check.tests);
}

/** For old checkpoints the only available evidence is the original, linked
 * terminal text. Never reconstruct statistics from an abbreviated transcript. */
export function restoreTestReport(receipt: ProjectReceipt, log: TerminalLogRecord): boolean {
  if (
    receipt.kind !== 'test' &&
    receipt.kind !== 'custom' &&
    log.tests === undefined &&
    receipt.tests === undefined
  )
    return true;
  if (log.tests !== undefined) {
    return (
      isTestSummary(receipt.tests) &&
      isTestSummary(log.tests) &&
      JSON.stringify(receipt.tests) === JSON.stringify(log.tests)
    );
  }
  if (receipt.kind === 'test' && log.output.includes('…（已省略中间输出）…')) return false;
  const parsed = summarizeTests(log.output);
  if (receipt.tests !== undefined && JSON.stringify(receipt.tests) !== JSON.stringify(parsed)) return false;
  if (parsed) receipt.tests = parsed;
  return true;
}

/** Protect code examples and unrelated summaries when qualifying a blanket verdict. */
export function qualifyTestClaims(content: string, replacement: string) {
  const segments = content.split(
    /(^[ \t]*(?:\x60{3}|~~~)[^\n]*\n[\s\S]*?(?:^[ \t]*(?:\x60{3}|~~~)[ \t]*$|(?![\s\S]))|\x60[^\x60\n]*\x60)/gm
  );
  return segments
    .map((part, i) =>
      i % 2
        ? part
        : part
            .replace(
              /(?:(?:所有|全部)(?:的)?(?:测试用例|测试|单测|用例)(?:都|均|已|已经|均已|全部)?|(?:测试用例|测试|单测|用例)(?:已经|已)?(?:均|全部|全都|全))(?:已|成功)?通过|\ball (?:the )?(?:tests?|test cases) (?:have )?pass(?:ed)?\b/giu,
              replacement
            )
            .replace(
              /(^|[，。！：,:\n])([ \t]*)(?:已经|已)?全部通过(?=[。！\s,.，!]|$)/gu,
              '$1$2' + replacement
            )
    )
    .join('');
}

/** Keep unrelated explanations when a withdrawn command left no passing result. */
export function withdrawnCheckReply(content: string): string {
  const notice = '已按要求停止原检查，停止前发生的操作不会自动撤销。';
  if (!content.trim()) return notice;
  const verdict =
    /(?:已经|已|均|全部|都|全数|成功)\s*(?:通过|成功|完成)|(?:测试|检查|构建|用例|执行)\s*(?:通过(?=[\s。，！,.!]|$)|成功|完成)|(?:^|[，,：:])\s*(?:通过|成功)(?=[\s。，！,.!]|$)|退出码\s*[:：]?\s*0|\b(?:passed|succeeded|exit(?: code)?\s*[:=]?\s*0)\b/iu;
  const parts = content.split(/(?<=[。！\n])|(?<=\.)(?=\s+[A-Z])/u);
  const remaining = parts.filter((part) => !verdict.test(part));
  if (parts.length === remaining.length) return content;
  const explanation = remaining.join('').trim();
  return explanation ? notice + '\n\n' + explanation : notice;
}

/** Preserve the work description and display the measured results once. */
export function verifiedTestReply(content: string, checks: readonly ProjectCheck[]) {
  let summary: TestSummary | undefined;
  for (const row of checks) {
    if (row.status === 'passed' && row.tests && !testIssue(row.tests))
      summary = combineTests(summary, row.tests);
  }
  if (!summary || (!summary.skipped && !summary.todo)) return content;
  const corrected = qualifyTestClaims(content, '已执行的用例通过');
  const stats = '测试统计：' + testCounts(summary) + '。';
  if (corrected.trimEnd().endsWith(stats)) return corrected;
  return corrected.trimEnd() + (corrected.trim() ? '\n\n' : '') + stats;
}
