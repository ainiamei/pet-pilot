import { stripVTControlCharacters } from 'node:util';
import { combineTests, isTestSummary } from '../../shared/testEvidence';
import type { TestSummary } from '../../shared/types';

const MAX_LINE = 4096;
const empty: TestSummary = { passed: 0, failed: 0, skipped: 0, todo: 0, cancelled: 0, total: 0 };
const incomplete: TestSummary = { ...empty, incomplete: true };

function count(summary: TestSummary) {
  return summary.passed + summary.failed + summary.skipped + summary.todo + summary.cancelled;
}

// Jest and Vitest report an explicit total. pytest's footer instead lists
// disjoint outcomes plus warnings, which must not count as executed tests.
function outcomes(terms: string[], total?: number): TestSummary {
  const summary = { ...empty };
  const seen = new Set<string>();
  for (const term of terms) {
    const match = /^(\d+) ([a-z]+)$/.exec(term.trim());
    if (!match || seen.has(match[2])) return incomplete;
    const [, text, key] = match;
    const n = Number(text);
    seen.add(key);
    switch (key) {
      case 'passed':
      case 'failed':
      case 'skipped':
      case 'todo':
      case 'cancelled':
        summary[key] += n;
        break;
      case 'error':
      case 'errors':
        summary.failed += n;
        break;
      case 'deselected':
      case 'xfailed':
        summary.skipped += n;
        break;
      case 'warning':
      case 'warnings':
        break;
      default:
        return incomplete;
    }
  }
  summary.total = total ?? count(summary);
  if (summary.total !== count(summary)) summary.incomplete = true;
  return summary;
}

function unitResult(total: number, line: string): TestSummary {
  const result = /^(OK|FAILED)(?: \(([^)]+)\))?$/.exec(line);
  if (!result) return total === 0 && line === 'NO TESTS RAN' ? empty : incomplete;
  const summary = { ...empty, total };
  for (const term of result[2]?.split(', ') ?? []) {
    const match = /^([a-z ]+)=(\d+)$/.exec(term);
    if (!match) return incomplete;
    if (match[1] === 'skipped' || match[1] === 'expected failures') summary.skipped += Number(match[2]);
    else if (['errors', 'failures', 'unexpected successes'].includes(match[1]))
      summary.failed += Number(match[2]);
    else return incomplete;
  }
  const failed = summary.failed > 0;
  if ((result[1] === 'FAILED') !== failed || count(summary) > total) return incomplete;
  summary.passed = total - count(summary);
  return summary;
}

const counters = new Map<string, Exclude<keyof TestSummary, 'incomplete'>>([
  ['tests', 'total'],
  ['pass', 'passed'],
  ['fail', 'failed'],
  ['skipped', 'skipped'],
  ['todo', 'todo'],
  ['cancelled', 'cancelled']
]);
interface TapReport {
  prefix: string;
  values: TestSummary;
  seen: Set<string>;
}

/** Read one output stream before head/tail clipping. Retain only a bounded
 * line and numeric state, even when a command emits megabytes without a newline. */
export class TestSummaryReader {
  private line = '';
  private clipped = false;
  private result?: TestSummary;
  private tap?: TapReport;
  private tapFailure?: boolean;
  private emptyPlan = 0;
  private wrappers = 0;
  private unitTotal?: number;
  private suiteFailed?: boolean;

  write(chunk: string) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf('\n', start);
      const end = newline < 0 ? chunk.length : newline;
      const limit = Math.min(end, start + MAX_LINE - this.line.length);
      this.line += chunk.slice(start, limit);
      if (limit < end) this.clipped = true;
      if (newline < 0) break;
      this.readLine();
      start = newline + 1;
    }
  }

  finish(): TestSummary | undefined {
    if (this.line) this.readLine();
    this.finishTap();
    if (this.unitTotal !== undefined || this.suiteFailed !== undefined || this.tapFailure)
      this.add(incomplete);
    return this.result && { ...this.result };
  }

  private add(summary: TestSummary) {
    const merged = combineTests(this.result, summary);
    this.result = isTestSummary(summary) && isTestSummary(merged) ? merged : incomplete;
  }

  private finishTap() {
    const tap = this.tap;
    if (!tap) return;
    this.tap = undefined;
    const { values, seen } = tap;
    if (!seen.has('tests')) {
      if (seen.size > 1) this.add(incomplete);
      return;
    }
    // Node 22 can report files with no matching cases as passing subtests.
    // Only remove these when the empty TAP plan directly precedes the file.
    if (this.wrappers <= values.passed && this.wrappers <= values.total) {
      values.passed -= this.wrappers;
      values.total -= this.wrappers;
    } else values.incomplete = true;
    this.wrappers = 0;
    if (
      values.total !== count(values) ||
      (values.total && (!seen.has('pass') || !seen.has('fail'))) ||
      (this.tapFailure && !values.failed && !values.cancelled)
    )
      values.incomplete = true;
    this.tapFailure = undefined;
    this.add(values);
  }

  private readTap(line: string) {
    if (line === 'TAP version 13') {
      this.finishTap();
      if (this.tapFailure) this.add(incomplete);
      this.tapFailure = false;
      this.wrappers = 0;
      return true;
    }
    if (this.tapFailure === false && /^not ok \d+\b/.test(line) && !/ # (TODO|SKIP)\b/i.test(line)) {
      this.tapFailure = true;
    }
    if (this.emptyPlan === 2 && /^ok \d+ - /.test(line)) this.wrappers++;
    this.emptyPlan = line === '1..0' ? 1 : this.emptyPlan === 1 && line.startsWith('# Subtest: ') ? 2 : 0;
    const tap = /^([#ℹ]) +(tests|suites|pass|fail|skipped|todo|cancelled) +(\d+)$/.exec(line);
    if (!tap) {
      this.finishTap();
      return false;
    }
    const [, prefix, key, n] = tap;
    if (key === 'tests' || this.tap?.prefix !== prefix) {
      this.finishTap();
      this.tap = { prefix, values: { ...empty }, seen: new Set() };
    }
    if (this.tap.seen.has(key)) this.tap.values.incomplete = true;
    this.tap.seen.add(key);
    const metric = counters.get(key);
    if (metric) this.tap.values[metric] = Number(n);
    return true;
  }

  private readLine() {
    const text = stripVTControlCharacters(this.line).replace(/\r$/, '');
    const line = text.slice(text.lastIndexOf('\r') + 1).trimEnd();
    this.line = '';
    const clipped = this.clipped;
    this.clipped = false;
    if (clipped) {
      this.finishTap();
      this.emptyPlan = 0;
      if (
        /^(?:[#ℹ] tests |Tests: +\d| *Tests +\d+ (?:passed|failed)|Ran \d+ tests? in |No test(?: file)?s found)/.test(
          line
        )
      )
        this.add(incomplete);
      return;
    }
    if (this.readTap(line) || !line) return;
    if (this.unitTotal !== undefined) {
      this.add(unitResult(this.unitTotal, line));
      this.unitTotal = undefined;
      if (/^(OK|FAILED|NO TESTS RAN)\b/.test(line)) return;
    }
    const ran = /^Ran (\d+) tests? in [\d.]+s$/.exec(line);
    if (ran) {
      this.unitTotal = Number(ran[1]);
      return;
    }

    const suite = /^(?:Test Suites: +\d+ .* total| *Test Files +\d+ .* \(\d+\))$/.test(line);
    if (suite) {
      if (this.suiteFailed !== undefined) this.add(incomplete);
      this.suiteFailed = /\b[1-9]\d* failed\b/.test(line);
      return;
    }
    const jest = /^Tests: +(?:(\d+ .+), )?(\d+) total$/.exec(line);
    const vitest = /^ *Tests +(\d+ .+) \((\d+)\)$/.exec(line);
    if (jest || vitest) {
      const terms = jest ? jest[1]?.split(', ') : vitest?.[1].split('|');
      const summary = outcomes(terms ?? [], Number((jest ?? vitest)?.[2]));
      this.add(this.suiteFailed && !summary.failed ? { ...summary, incomplete: true } : summary);
      this.suiteFailed = undefined;
      return;
    }
    if (/^(?:Tests: *| *Tests +)\d+ (?:passed|failed|skipped|todo)\b/.test(line)) {
      this.add(incomplete);
      this.suiteFailed = undefined;
      return;
    }
    // Vitest may report every test as passed while a worker had an unhandled rejection.
    if (this.result && !this.result.failed && /^ *Errors +[1-9]\d* errors?$/.test(line)) {
      this.add(incomplete);
      return;
    }
    if (/^(?:No tests found|No test files found|no tests ran|collected 0 items)\b/i.test(line)) {
      if (this.result?.total === 0) return;
      this.add(empty);
      return;
    }
    const pytest =
      /^(?:=+ )?(no tests ran|\d+ [a-z]+(?:, \d+ [a-z]+)*) in [\d.]+s(?: \([\d:]+\))?(?: =+)?$/.exec(line);
    if (
      pytest &&
      /\b(?:passed|failed|skipped|xfailed|xpassed|deselected|errors?|no tests ran)\b/.test(pytest[1])
    ) {
      if (pytest[1] !== 'no tests ran') this.add(outcomes(pytest[1].split(', ')));
      else if (this.result?.total !== 0) this.add(empty);
    }
  }
}

export function summarizeTests(output: string): TestSummary | undefined {
  const reader = new TestSummaryReader();
  reader.write(output);
  return reader.finish();
}
