import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { HarnessOptimizer, Selection } from './harness2Worker';
import { ActionObservations, type ObservationSurface } from './actionObservations';
import { compareHarnessReplay, probeHarnessReplay, replayPolicies, type HarnessReplayMetrics } from './harnessReplayFixtures';

// Increment when the replay fixtures or dependencies that enforce this policy change.
const version = 3;
const policyDigest = createHash('sha256').update(ActionObservations.toString()).digest('hex');

export type HarnessReplayComparison = { baseline: HarnessReplayMetrics; candidate: HarnessReplayMetrics; regressedFixtures: number };
export type HarnessReplayState = 'pending' | 'passed' | 'rejected';

export interface HarnessReplayReport {
  surface: ObservationSurface;
  version: number;
  policyId: string;
  evaluatedAt: number;
  promoted: boolean;
  selection?: Selection;
  reference: HarnessReplayComparison;
  heldOut: HarnessReplayComparison;
  probes?: { refresh: HarnessReplayComparison; readback: HarnessReplayComparison };
  reason?: 'fixture_error' | 'regression' | 'no_improvement';
}

function emptyComparison(): HarnessReplayComparison {
  const metrics = { fixtures: 0, success: 0, unintended: 0, repeats: 0 };
  return { baseline: { ...metrics }, candidate: { ...metrics }, regressedFixtures: 0 };
}

export function assessHarnessReplay(reference: HarnessReplayComparison, heldOut: HarnessReplayComparison): HarnessReplayReport['reason'] {
  for (const { baseline, candidate, regressedFixtures } of [reference, heldOut]) {
    if (regressedFixtures !== 0 || candidate.fixtures === 0 || candidate.fixtures !== baseline.fixtures ||
        candidate.success < baseline.success || candidate.unintended !== 0 || candidate.repeats > baseline.repeats) {
      return 'regression';
    }
  }
  if (heldOut.candidate.success > heldOut.baseline.success || heldOut.candidate.unintended < heldOut.baseline.unintended ||
      heldOut.candidate.repeats < heldOut.baseline.repeats) return;
  return 'no_improvement';
}

async function validateSurface(surface: ObservationSurface, optimizer?: HarnessOptimizer): Promise<HarnessReplayReport> {
  const policyId = createHash('sha256').update([version, policyDigest, surface].join(':')).digest('hex');
  let reference = emptyComparison();
  let heldOut = emptyComparison();
  let probes: HarnessReplayReport['probes'];
  let reason: HarnessReplayReport['reason'];
  let selection: Selection | undefined;
  try {
    const referenceCases = await probeHarnessReplay(surface, 'reference', replayPolicies);
    probes = { refresh: compareHarnessReplay(referenceCases, 'refresh'), readback: compareHarnessReplay(referenceCases, 'readback') };
    reference = compareHarnessReplay(referenceCases, 'composed');
    // Mask bits correspond to refresh and readback. Only complete protection
    // is eligible, even if a cheaper variant happened to win on the reference.
    if (optimizer) {
      selection = await optimizer.choose(replayPolicies.map(policy => referenceCases.map(row => {
        const outcome = row[policy];
        if (outcome.dispatch === 'unintended') return '0';
        if (outcome.dispatch === 'repeated') return '1';
        return outcome.success ? '3' : '2';
      }).join('')));
      if (!selection || (selection.agg !== 3 && selection.seq !== 3)) {
        throw new Error('No complete recovery policy');
      }
    }
    const heldOutCases = await probeHarnessReplay(surface, 'heldOut', ['baseline', 'composed']);
    heldOut = compareHarnessReplay(heldOutCases, 'composed');
    reason = assessHarnessReplay(reference, heldOut);
  } catch {
    reason = 'fixture_error';
  }
  return { surface, version, selection, policyId, evaluatedAt: Date.now(), promoted: reason === undefined, reference, heldOut, probes, reason };
}

export class HarnessReplayGate {
  private readonly reports = new Map<ObservationSurface, HarnessReplayReport>();
  private readonly validating = new Map<ObservationSurface, Promise<HarnessReplayReport>>();
  private writing = Promise.resolve();

  constructor(private readonly reportPath?: string, private readonly optimizer?: HarnessOptimizer) {}

  check(surface: ObservationSurface): HarnessReplayState {
    const report = this.reports.get(surface);
    if (report) return report.promoted ? 'passed' : 'rejected';
    void this.validate(surface);
    return 'pending';
  }

  report(surface: ObservationSurface): HarnessReplayReport | undefined {
    const report = this.reports.get(surface);
    return report ? structuredClone(report) : undefined;
  }

  validate(surface: ObservationSurface): Promise<HarnessReplayReport> {
    const running = this.validating.get(surface);
    if (running) return running.then((report) => structuredClone(report));
    const report = this.reports.get(surface);
    if (report) return Promise.resolve(structuredClone(report));
    const validation = validateSurface(surface, this.optimizer).then(async (result) => {
      this.reports.set(surface, result);
      await this.writeReports();
      return result;
    }).finally(() => this.validating.delete(surface));
    this.validating.set(surface, validation);
    return validation.then((result) => structuredClone(result));
  }

  // The report is for diagnostics. A new process runs the small fixtures again
  // before use, so a report copied from an older build cannot authorize a rule.
  private writeReports(): Promise<void> {
    const file = this.reportPath;
    if (!file) return Promise.resolve();
    this.writing = this.writing.then(async () => {
      const temporary = file + '.' + randomUUID() + '.tmp';
      try {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(temporary, JSON.stringify({ version, reports: [...this.reports.values()] }), { flag: 'wx', mode: 0o600 });
        await rename(temporary, file);
      } finally {
        await rm(temporary, { force: true });
      }
    }).catch(() => {});
    return this.writing;
  }
}
