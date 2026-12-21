import type { TokenUsage } from '../../shared/types';

const FIRST_REPLY_MS = 12_000;
const MAX_HIDDEN_EVENTS = 384;
const MAX_HIDDEN_UNITS = 4096;

/** Watch only the interval between the first hidden event and a public reply.
 * Keep counts, never the contents. A stalled stream may stop sending bytes
 * entirely, so the deadline must also wake a pending read. */
export class LocalReplyBudget {
  private timer?: ReturnType<typeof setTimeout>;
  private events = 0;
  private units = 0;
  private accepted = false;
  private expired = false;

  constructor(private readonly cancel: () => void) {}

  count(value: unknown) {
    if (this.accepted || typeof value !== 'string' || !value.length) return;
    this.events++;
    this.units += value.length;
    if (this.events === 1) {
      this.timer = setTimeout(() => {
        this.expired = true;
        this.cancel();
      }, FIRST_REPLY_MS);
    }
  }

  /** Any text or tool argument, even in the last frame of this read, commits
   * this attempt. A retry must never duplicate visible output or tool calls. */
  accept() {
    this.accepted = true;
    this.close();
  }

  get exhausted() {
    return (
      !this.accepted && (this.expired || this.events >= MAX_HIDDEN_EVENTS || this.units >= MAX_HIDDEN_UNITS)
    );
  }

  close() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  usage(promptTokens: number, completionTokens?: number): TokenUsage {
    const generated = completionTokens ?? Math.max(this.events, Math.ceil(this.units / 2.8));
    return {
      promptTokens,
      completionTokens: generated,
      totalTokens: promptTokens + generated,
      estimated: true
    };
  }
}
