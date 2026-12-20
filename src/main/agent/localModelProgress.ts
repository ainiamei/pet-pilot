import type { ChatMessage } from '../../shared/types';
import type { LocalTextProgress } from '../models/textSlot';

/** Per-turn timing, including multiple tool rounds. No workbench-wide polling. */
export function localModelProgress(
  message: ChatMessage,
  publish: () => void,
  now = Date.now
): LocalTextProgress {
  let since = 0;
  return (stage) => {
    const timing = message.latency;
    if (!timing || timing.localStage === stage) return;
    const at = now();
    const elapsed = Math.max(0, at - since);
    if (timing.localStage === 'loading') timing.modelLoadMs = (timing.modelLoadMs ?? 0) + elapsed;
    if (timing.localStage === 'queued') timing.modelQueueMs = (timing.modelQueueMs ?? 0) + elapsed;
    if (stage === undefined) delete timing.localStage;
    else if (message.runStatus === 'running') timing.localStage = stage;
    else return;
    since = at;
    if (message.runStatus === 'running') publish();
  };
}
