import type { TestSummary } from './types';

const counts = ['total', 'passed', 'failed', 'skipped', 'todo', 'cancelled'] as const;

export function isTestSummary(value: unknown): value is TestSummary {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if ('incomplete' in value && value.incomplete !== undefined && typeof value.incomplete !== 'boolean')
    return false;
  return counts.every((field) => {
    const n: unknown = Object.getOwnPropertyDescriptor(value, field)?.value;
    return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  });
}

function consistent(summary: TestSummary) {
  return (
    summary.total === summary.passed + summary.failed + summary.cancelled + summary.skipped + summary.todo
  );
}

/** Keep the two output pipes independent, including when the runner writes its footer to stderr. */
export function combineTests(stdout?: TestSummary, stderr?: TestSummary): TestSummary | undefined {
  if (!stdout) return stderr;
  if (!stderr) return stdout;
  const combined = { ...stdout };
  for (const field of counts) combined[field] += stderr[field];
  const empty = (run: TestSummary) => run.passed + run.failed + run.cancelled === 0;
  if (
    stdout.incomplete ||
    stderr.incomplete ||
    empty(stdout) !== empty(stderr) ||
    !consistent(stdout) ||
    !consistent(stderr) ||
    !isTestSummary(combined)
  )
    combined.incomplete = true;
  return combined;
}

export function testIssue(summary?: TestSummary, requireEvery = false): string | undefined {
  if (summary === undefined)
    return requireEvery ? '没有可核验的用例统计，无法确认每一项都已执行。' : undefined;
  if (!isTestSummary(summary) || summary.incomplete || !consistent(summary))
    return '测试统计不完整或相互矛盾，请核对原始输出。';
  if (summary.failed > 0) return summary.failed + ' 项测试失败。';
  if (summary.cancelled > 0) return summary.cancelled + ' 项测试被取消。';
  if (summary.total === 0) return '没有找到可执行的测试。';
  if (!summary.passed) return '没有实际通过的测试，所有用例均已跳过或标为待办。';
  if (requireEvery && (summary.skipped || summary.todo)) return '仍有跳过或待办用例，未满足逐项执行要求。';
}

export function testCounts(summary: TestSummary): string {
  if (!isTestSummary(summary)) return '测试统计不可用';
  return [
    summary.passed + ' 项通过',
    summary.failed && summary.failed + ' 项失败',
    summary.skipped && summary.skipped + ' 项跳过',
    summary.todo && summary.todo + ' 项待办',
    summary.cancelled && summary.cancelled + ' 项取消',
    (summary.incomplete || !consistent(summary)) && '统计不完整'
  ]
    .filter(Boolean)
    .join('，');
}
