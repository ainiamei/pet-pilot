import { addAbortListener } from 'node:events';
import type { ChatMessage } from '../../shared/types';

export type LocalTextStage = NonNullable<ChatMessage['latency']>['localStage'];
export type LocalTextProgress = (stage: LocalTextStage) => void;

/** One slot per --parallel 1 process. Cancellation removes only this request. */
export class TextSlot {
  private occupied = false;
  private readonly queue = new Set<() => void>();

  async run<T>(request: () => Promise<T>, signal?: AbortSignal, progress?: LocalTextProgress): Promise<T> {
    signal?.throwIfAborted();
    if (this.occupied) {
      progress?.('queued');
      signal?.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const grant = () => {
          abort?.[Symbol.dispose]();
          resolve();
        };
        this.queue.add(grant);
        const abort =
          signal &&
          addAbortListener(signal, () => {
            this.queue.delete(grant);
            reject(signal.reason);
          });
      });
    }
    this.occupied = true;
    try {
      signal?.throwIfAborted();
      progress?.('inference');
      signal?.throwIfAborted();
      return await request();
    } finally {
      const next = this.queue.values().next().value;
      if (next) {
        this.queue.delete(next);
        next();
      } else this.occupied = false;
    }
  }
}

/** Wait for a shared server without cancelling another caller's startup. */
export async function waitForTextServer<T>(startup: Promise<T>, signal?: AbortSignal) {
  if (!signal) return startup;
  signal.throwIfAborted();
  let abort: ReturnType<typeof addAbortListener> | undefined;
  try {
    return await Promise.race([
      startup,
      new Promise<never>((_, reject) => {
        abort = addAbortListener(signal, () => reject(signal.reason));
      })
    ]);
  } finally {
    abort?.[Symbol.dispose]();
  }
}
