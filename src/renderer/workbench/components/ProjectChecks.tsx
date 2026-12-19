import type { ProjectCheck } from '../../../shared/types';
import { WorkbenchIcon } from '../WorkbenchIcon';

const labels = {
  passed: '已通过',
  failed: '失败',
  stale: '需重跑',
  missing: '结果缺失',
  pending: '等待结果'
} satisfies Record<ProjectCheck['status'], string>;

function measurements({ exitCode, durationMs }: ProjectCheck) {
  const values: string[] = [];
  if (Number.isSafeInteger(exitCode)) values.push(`退出码 ${exitCode}`);
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0) {
    values.push(
      durationMs < 1000 ? `${Math.round(durationMs)} 毫秒` : `${(durationMs / 1000).toFixed(1)} 秒`
    );
  }
  return values.join(' · ');
}

export function ProjectChecks({ checks }: { checks?: readonly ProjectCheck[] }) {
  if (!checks?.length) return null;
  const passed = checks.filter((item) => item.status === 'passed').length;
  const unresolved = (['failed', 'missing', 'stale', 'pending'] as const).flatMap((status) => {
    const count = checks.filter((item) => item.status === status).length;
    return count ? [`${count} 项${labels[status]}`] : [];
  });
  const state =
    passed === checks.length
      ? 'passed'
      : checks.every((item) => item.status === 'pending' || item.status === 'passed')
        ? 'pending'
        : 'failed';
  return (
    <details className="turn-activity project-checks">
      <summary data-state={state}>
        <WorkbenchIcon name={state === 'passed' ? 'check' : state === 'pending' ? 'activity' : 'alert'} />
        <span role="status" aria-atomic="true">
          工程核验 {passed}/{checks.length} 通过{unresolved.length > 0 && ' · ' + unresolved.join(' · ')}
        </span>
        <WorkbenchIcon name="down" />
      </summary>
      <ul aria-label="工程核验明细">
        {checks.map((item, index) => (
          <li key={index}>
            <span>{item.label}</span>
            <span data-state={item.status}>{labels[item.status]}</span>
            <span className="check-measurements">{measurements(item)}</span>
            {item.detail && <p>{item.detail}</p>}
          </li>
        ))}
      </ul>
    </details>
  );
}
