import { isTestSummary, testCounts, testIssue } from '../../../shared/testEvidence';
import type { ProjectCheck, TestSummary } from '../../../shared/types';
import { WorkbenchIcon } from '../WorkbenchIcon';
import './projectChecks.css';

const labels = {
  passed: '已通过',
  failed: '失败',
  stale: '需重跑',
  missing: '结果缺失',
  pending: '等待结果'
} satisfies Record<ProjectCheck['status'], string>;

function measurements({ exitCode, durationMs }: Pick<ProjectCheck, 'exitCode' | 'durationMs'>) {
  const values: string[] = [];
  if (Number.isSafeInteger(exitCode)) values.push(`退出码 ${exitCode}`);
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0) {
    values.push(
      durationMs < 1000 ? `${Math.round(durationMs)} 毫秒` : `${(durationMs / 1000).toFixed(1)} 秒`
    );
  }
  return values.join(' · ');
}

// Each check reports a separate run. An empty suite must stay visible even
// alongside a successful suite. Totals are counts of cases, not exit codes.
function caseCounts(results: readonly TestSummary[]) {
  if (!results.length) return;
  const totals = { total: 0, passed: 0, failed: 0, skipped: 0, todo: 0, cancelled: 0 };
  let emptyRuns = 0;
  for (const item of results) {
    if (!isTestSummary(item)) return '用例统计不可用';
    const reported = item.passed + item.failed + item.skipped + item.todo + item.cancelled;
    if (item.incomplete || reported !== item.total) return '用例统计不完整';
    if (!reported) emptyRuns++;
    for (const field of ['total', 'passed', 'failed', 'skipped', 'todo', 'cancelled'] as const) {
      totals[field] += item[field];
    }
  }
  if (!Number.isSafeInteger(totals.total)) return '用例统计不可用';
  if (!totals.total) return '未发现测试用例';
  const label = totals.passed || totals.failed || totals.cancelled ? totals.total + ' 个用例' : '未运行用例';
  return label + ' · ' + testCounts(totals) + (emptyRuns ? `，另有 ${emptyRuns} 项检查未发现用例` : '');
}

// Older entries can have an exit code without a count. Never infer test
// counts from that code, or include a previously invalidated result.
function displayStatus({ status, tests, recheck, exitCode }: ProjectCheck): ProjectCheck['status'] {
  if (status !== 'passed') return status;
  if (recheck && !Number.isSafeInteger(exitCode)) return 'missing';
  return testIssue(tests) || (recheck && exitCode !== 0) ? 'failed' : status;
}

function CheckResult({ item }: { item: ProjectCheck }) {
  const { status, tests, recheck } = item;
  const current = status === 'passed' || status === 'failed';
  const result = (
    <>
      <span data-state={status}>{labels[status]}</span>
      {(current || !recheck) && <span className="check-measurements">{measurements(item)}</span>}
      {tests !== undefined && (current || (!recheck && status === 'stale')) && (
        <span className="check-case-detail">
          {status === 'stale' && '上次记录 · '}
          {caseCounts([tests])}
        </span>
      )}
    </>
  );
  if (!recheck) return result;
  return (
    <dl className="check-comparison" aria-label={item.label + '复验对比'}>
      <dt>{recheck.source === 'initial' ? '首次检查' : '引用记录'}</dt>
      <dd>
        <span>{(typeof recheck.outcome === 'string' && recheck.outcome.trim()) || '状态未知'}</span>
        <span className="check-measurements">{measurements(recheck)}</span>
        {recheck.tests !== undefined && (
          <span className="check-case-detail">{caseCounts([recheck.tests])}</span>
        )}
      </dd>
      <dt>本次复验</dt>
      <dd>{result}</dd>
    </dl>
  );
}

export function ProjectChecks({ checks }: { checks?: readonly ProjectCheck[] }) {
  if (!checks?.length) return null;
  const rows = checks.map((item) => ({ ...item, status: displayStatus(item) }));
  const current = rows.flatMap(({ status, tests }) =>
    (status === 'passed' || status === 'failed') && tests !== undefined ? [tests] : []
  );
  const counts = caseCounts(current);
  const passed = rows.filter((item) => item.status === 'passed').length;
  const unresolved = (['failed', 'missing', 'stale', 'pending'] as const).flatMap((status) => {
    const count = rows.filter((item) => item.status === status).length;
    return count ? [`${count} 项${labels[status]}`] : [];
  });
  const state =
    passed === checks.length
      ? 'passed'
      : rows.every((item) => item.status === 'pending' || item.status === 'passed')
        ? 'pending'
        : 'failed';
  return (
    <details className="turn-activity project-checks">
      <summary data-state={state}>
        <WorkbenchIcon name={state === 'passed' ? 'check' : state === 'pending' ? 'activity' : 'alert'} />
        <span role="status" aria-atomic="true">
          <span>
            工程核验 {passed}/{checks.length} 通过{unresolved.length > 0 && ' · ' + unresolved.join(' · ')}
            {rows.some((item) => item.recheck) && ' · 复验对比'}
          </span>
          {counts && <span className="check-case-summary">{counts}</span>}
        </span>
        <WorkbenchIcon name="down" />
      </summary>
      <ul aria-label="工程核验明细">
        {rows.map((item, index) => (
          <li key={index}>
            <span>{item.label}</span>
            <CheckResult item={item} />
            {item.detail && <p>{item.detail}</p>}
          </li>
        ))}
      </ul>
    </details>
  );
}
