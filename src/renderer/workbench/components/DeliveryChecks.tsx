import type { RequirementResult } from '../../../shared/types';
import { WorkbenchIcon } from '../WorkbenchIcon';
import './deliveryChecks.css';

interface DeliveryChecksProps {
  checks?: readonly RequirementResult[];
  running: boolean;
  awaitingApproval: boolean;
}

function PageEvidence({
  label,
  evidence
}: {
  label: string;
  evidence: NonNullable<RequirementResult['pageSource']>;
}) {
  return (
    <div className="delivery-page-receipt" role="group" aria-label={label}>
      <bdi>{evidence.origin}</bdi>
      <bdi style={{ whiteSpace: 'pre-wrap' }}>{evidence.text}</bdi>
    </div>
  );
}

// One file can have several requirements. Never count a single passing rule as
// a completed repair while another rule for the same file still fails.
function summarizeRepairs(checks: readonly RequirementResult[], running: boolean) {
  const files = new Map<string, RequirementResult[]>();
  for (const check of checks) {
    if (!check.contentPath) continue;
    const group = files.get(check.contentPath) ?? [];
    group.push(check);
    files.set(check.contentPath, group);
  }
  const counts = { pending: 0, verified: 0, incomplete: 0 };
  for (const group of files.values()) {
    const repairs = group.filter((item) => item.repair);
    if (!repairs.length) continue;
    if (group.every((item) => item.passed) && repairs.every((item) => item.repair === 'verified')) {
      counts.verified++;
    } else if (
      running &&
      repairs.some((item) => item.repair === 'pending') &&
      !repairs.some((item) => item.repair === 'incomplete')
    ) {
      counts.pending++;
    } else {
      counts.incomplete++;
    }
  }
  return counts;
}

export function DeliveryChecks({ checks, running, awaitingApproval }: DeliveryChecksProps) {
  if (!checks?.length) return null;
  const passed = checks.filter((item) => item.passed).length;
  const hasReceipt = checks.some((item) => item.passed && item.pageReceipt);
  const hasSource = checks.some((item) => item.passed && item.pageSource);
  const { pending, verified, incomplete } = summarizeRepairs(checks, running);
  const unresolved = passed !== checks.length || pending > 0 || incomplete > 0;
  return (
    <details className="turn-activity delivery-checks" open={unresolved}>
      <summary>
        <WorkbenchIcon name={pending ? 'activity' : unresolved ? 'alert' : 'check'} />
        <span role="status" aria-atomic="true">
          <span>
            交付核验 {passed}/{checks.length}
          </span>
          {pending > 0 && (
            <strong data-state="pending">
              {awaitingApproval ? `需补齐 ${pending} 份文件，等待审批` : `正在补齐 ${pending} 份文件`}
            </strong>
          )}
          {verified > 0 && <strong data-state="passed">已补齐 {verified} 份文件</strong>}
          {hasReceipt && <strong data-state="passed">已核对网页回执</strong>}
          {hasSource && <strong data-state="passed">已核对网页原文</strong>}
          {incomplete > 0 && <strong data-state="incomplete">{incomplete} 份文件仍待处理</strong>}
        </span>
        <WorkbenchIcon name="down" />
      </summary>
      <ul aria-label="用户原始要求">
        {checks.map((item, index) => {
          const active = item.repair === 'pending' && running;
          const state = item.passed ? 'passed' : active ? 'pending' : 'incomplete';
          const pendingLabel = awaitingApproval ? '待审批' : '补齐中';
          return (
            <li key={index}>
              <span>{item.label}</span>
              <span data-state={state}>
                {item.passed ? '已核验' : active ? pendingLabel : item.repair ? '待处理' : '待核验'}
              </span>
              {!item.passed && item.detail && <p>{item.detail}</p>}
              {item.passed && item.pageReceipt && (
                <PageEvidence label="网页回执" evidence={item.pageReceipt} />
              )}
              {item.passed && item.pageSource && <PageEvidence label="网页原文" evidence={item.pageSource} />}
            </li>
          );
        })}
      </ul>
    </details>
  );
}
