import type { ObservationSurface } from './actionObservations';
import type { HarnessReplayValidator } from './harnessLearning';
import type { HarnessOptimizer } from './harness2Worker';
import { verifiedReplay } from './harness2Repairs';
import { HarnessReplayGate } from './harnessReplay';

// Failures trigger isolated synthetic experiments. No control, account, path,
// argument or document from the failed task is replayed.
export class HarnessFeedback implements HarnessReplayValidator {
  private readonly surfaces = new Set<ObservationSurface>();
  private gate: HarnessReplayGate;
  private stop = new AbortController();

  constructor(
    private readonly worker: HarnessOptimizer,
    private readonly enabled: () => boolean
  ) {
    this.gate = this.newGate();
  }

  private newGate() {
    const signal = this.stop.signal;
    return new HarnessReplayGate(undefined, {
      choose: (columns, prior) => this.worker.choose(columns, prior, signal)
    });
  }

  check(surface: ObservationSurface) {
    if (!this.surfaces.has(surface) || !this.enabled()) return verifiedReplay.check(surface);
    const report = this.gate.report(surface);
    if (!report) return 'pending';
    return report.promoted ? 'passed' : 'rejected';
  }

  review(surface: ObservationSurface) {
    if (!this.enabled() || this.surfaces.has(surface)) return;
    this.surfaces.add(surface);
    const gate = this.gate;
    setImmediate(() => {
      if (this.gate === gate && this.enabled()) void gate.validate(surface);
    });
  }

  reset() {
    this.stop.abort();
    this.stop = new AbortController();
    this.surfaces.clear();
    this.gate = this.newGate();
  }

  status() {
    return [...this.surfaces].map((surface) => ({ surface, state: this.check(surface) }));
  }
}
