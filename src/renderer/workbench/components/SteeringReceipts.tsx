import type { WorkbenchState } from '../useWorkbenchState';
import './steeringReceipts.css';

export function SteeringReceipts({ model }: { model: WorkbenchState }) {
  const { pendingSteering, latestTurn, missingReceipts, steeringPending, checkingDraft } = model;
  if (!pendingSteering?.length || (steeringPending && pendingSteering.length === 1)) return null;
  const busy =
    steeringPending || checkingDraft || Boolean(model.pendingTurn && !model.pendingTurn.executionId);
  return (
    <ul className="steering-receipts" aria-label="待核对的补充" aria-live="polite">
      {pendingSteering.map((note) => {
        const { requestId, assistantMessageId, instruction } = note.request;
        const missing = missingReceipts?.includes(requestId);
        const canRetry =
          missing &&
          latestTurn?.id === assistantMessageId &&
          latestTurn.runStatus === 'running' &&
          latestTurn.acceptsSteering;
        return (
          <li key={requestId}>
            <div>
              <strong>
                {checkingDraft ? '正在核对补充' : missing ? '原任务未查到这条补充' : '补充待核对'}
              </strong>
              <span>{instruction}</span>
            </div>
            <div className="steering-receipt-actions">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                title="只查原任务，不会重发"
                onClick={() => void model.reviewSteering(note)}
              >
                核对送达
              </button>
              {canRetry && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={busy}
                  onClick={() => void model.retrySteering(note)}
                >
                  重试原补充
                </button>
              )}
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={() => {
                  if (window.confirm('移除这条补充的核对记录？输入框中的文字会保留，已送达的要求仍会执行。'))
                    model.dismissSteering(requestId);
                }}
              >
                移除记录
              </button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
