import type { ExecutionMode } from './types';

/** The workbench requests these entries for one local chat only, in dispatch order. */
export interface QueuedTurn {
  id: string;
  sessionId: string;
  version: string;
  prompt: string;
  mode: ExecutionMode;
  attachmentNames: string[];
  editable: boolean;
  canSteer?: boolean;
  steeringPending?: boolean;
  hold?: 'manual' | 'predecessor';
  replacesCheckpoint?: boolean;
  predecessorFailed?: boolean;
  detail?: string;
}

export type QueueChange = { sessionId: string; id: string; version: string } & (
  | { action: 'pause' | 'release' | 'cancel' }
  | { action: 'steer'; assistantMessageId: string; executionId: string }
  | { action: 'checkSteering' }
  | { action: 'edit'; prompt: string; release: boolean }
  | { action: 'move'; otherId: string }
);

export type QueueResult = { ok: true; turns: QueuedTurn[] } | { ok: false; error: string };

/** A resumed run keeps its task ID. Stop only the attempt shown by the workbench. */
export type TaskStopTarget = { sessionId: string } & (
  | { queueVersion: string }
  | { assistantMessageId: string }
);
