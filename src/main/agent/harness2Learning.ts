import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { writeJsonAtomicSync } from '../store/atomicPersistence';
import { policyDescription, prepareTrials, supportedRead } from './harness2Repairs';
import type { HarnessOptimizer } from './harness2Worker';

const version = 1;
const digest = (input: string) => createHash('sha256').update(input).digest('hex');
const hex = /^[a-f0-9]{64}$/u;
const capacity = 256;

type Rule = {
  scope: string;
  tool: string;
  mask: number;
  revision: number;
  source: string;
  checks: number;
  uses: number;
  suspended: boolean;
  review?: 'passed' | 'rejected';
};

function valid(value: unknown): value is Rule {
  if (!value || typeof value !== 'object') return false;
  const record: Record<string, unknown> = { ...value };
  return (
    (record.review === undefined
      ? Object.keys(record).length === 8
      : Object.keys(record).length === 9 && (record.review === 'passed' || record.review === 'rejected')) &&
    typeof record.revision === 'number' &&
    Number.isSafeInteger(record.revision) &&
    record.revision > 0 &&
    typeof record.scope === 'string' &&
    hex.test(record.scope) &&
    typeof record.source === 'string' &&
    hex.test(record.source) &&
    typeof record.tool === 'string' &&
    supportedRead(record.tool) &&
    typeof record.mask === 'number' &&
    Number.isInteger(record.mask) &&
    record.mask > 0 &&
    record.mask <= 7 &&
    typeof record.uses === 'number' &&
    Number.isSafeInteger(record.uses) &&
    record.uses > 0 &&
    typeof record.checks === 'number' &&
    Number.isInteger(record.checks) &&
    record.checks > 0 &&
    record.checks <= 32 &&
    typeof record.suspended === 'boolean'
  );
}

function scopeKey(workspace: string, tool: string, parameters: Record<string, unknown>) {
  return digest(JSON.stringify([version, workspace, tool, parameters]));
}

export type Repair = {
  args: Record<string, unknown>;
  policyId: string;
  reused: boolean;
  checks: number;
  finish: (outcome: 'success' | 'failure' | 'discard') => boolean;
};

const policyId = (rule: Rule) => digest(JSON.stringify([rule.scope, rule.mask, rule.source]));

export class Harness2Learning {
  private rules: Rule[] = [];
  private generation = 0;
  private revision = 0;
  private writable = true;
  private readonly pending = new Map<string, { stop: AbortController; done: Promise<void> }>();

  constructor(
    private readonly file: string,
    private readonly optimizer: HarnessOptimizer | undefined,
    private readonly enabled: () => boolean
  ) {
    try {
      const data: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (
        data &&
        typeof data === 'object' &&
        'version' in data &&
        data.version === version &&
        'rules' in data &&
        Array.isArray(data.rules)
      ) {
        this.rules = data.rules.filter(valid).slice(0, capacity);
        this.revision = Math.max(0, ...this.rules.map((r) => r.revision));
        if ('revision' in data && typeof data.revision === 'number' && Number.isSafeInteger(data.revision)) {
          this.revision = Math.max(this.revision, data.revision);
        }
      }
    } catch {
      // Missing or corrupt evidence can never authorize a repair.
    }
  }

  private save(rules: Rule[]) {
    try {
      writeJsonAtomicSync(
        this.file,
        { version, revision: this.revision, rules },
        { backup: false, pretty: false }
      );
      this.rules = rules;
      this.writable = true;
      return true;
    } catch {
      this.writable = false;
      return false;
    }
  }

  status() {
    return {
      version: this.revision,
      writable: this.writable,
      active: this.rules.filter((r) => !r.suspended).length,
      promoted: this.rules.filter((r) => !r.suspended && r.review === 'passed').length,
      pending: this.pending.size,
      suspended: this.rules.filter((r) => r.suspended).length,
      reuses: this.rules.reduce((total, r) => total + r.uses - 1, 0),
      recent: this.rules.slice(0, 8).map((rule) => ({
        id: policyId(rule),
        revision: rule.revision,
        review: rule.review ?? (this.pending.has(policyId(rule)) ? ('pending' as const) : ('local' as const)),
        tool: rule.tool,
        edits: policyDescription(rule.mask),
        uses: rule.uses,
        checks: rule.checks,
        suspended: rule.suspended
      }))
    };
  }

  revoke(messageId: string) {
    this.generation++;
    const source = digest(messageId);
    for (const rule of this.rules) if (rule.source === source) this.pending.get(policyId(rule))?.stop.abort();
    const rules = this.rules.filter((rule) => rule.source !== source);
    return rules.length === this.rules.length || this.save(rules);
  }

  suspend(id: string) {
    const index = this.rules.findIndex((rule) => policyId(rule) === id);
    if (index < 0) return false;
    this.generation++;
    this.pending.get(id)?.stop.abort();
    return this.save(this.rules.map((rule, i) => (index === i ? { ...rule, suspended: true } : rule)));
  }

  forgetAll() {
    this.generation++;
    this.cancelReviews();
    return this.save([]);
  }

  cancelReviews() {
    for (const job of this.pending.values()) job.stop.abort();
  }

  async settled() {
    await Promise.all([...this.pending.values()].map((job) => job.done));
  }

  // Review only numeric traces after a successful, verified task. The selector
  // can grant a prompt hint, never permission to dispatch another operation.
  private review(rule: Rule, columns: string[], prior: number[]) {
    const worker = this.optimizer;
    const id = policyId(rule);
    if (!worker || this.pending.has(id) || this.pending.size >= 4) return;
    const stop = new AbortController();
    const done = new Promise<void>((resolve) => setImmediate(resolve))
      .then(async () => {
        if (stop.signal.aborted || !this.enabled()) return;
        const winner = await worker.choose(columns, prior, stop.signal);
        if (!winner || stop.signal.aborted || !this.enabled() || !this.writable) return;
        const current = this.rules.find(
          (entry) => policyId(entry) === id && entry.revision === rule.revision
        );
        if (!current || current.suspended) return;
        // Never expand to unused edits. Only the actual, independently tested
        // correction can become a hint. A tie still requires a full passing column.
        const passed = [winner.agg, winner.seq].some(
          (mask) => (mask & current.mask) === current.mask && /^3+$/u.test(columns[mask] ?? '')
        );
        this.save(
          this.rules.map((entry) =>
            entry === current ? { ...entry, review: passed ? 'passed' : 'rejected' } : entry
          )
        );
      })
      .catch(() => {
        /* Unavailable optimizer leaves a local rule without prompt privileges. */
      })
      .finally(() => this.pending.delete(id));
    this.pending.set(id, { stop, done });
  }

  guidance(
    workspace: string,
    specs: Map<string, { parameters: Record<string, unknown> }>,
    tools: readonly string[]
  ) {
    if (!this.writable || !this.enabled()) return '';
    const hints: string[] = [];
    for (const tool of new Set(tools)) {
      const spec = specs.get(tool);
      if (!spec || !supportedRead(tool)) continue;
      const scope = scopeKey(workspace, tool, spec.parameters);
      const mask = this.rules
        .filter((r) => r.scope === scope && !r.suspended && r.review === 'passed')
        .reduce((m, r) => m | r.mask, 0);
      if (!mask) continue;
      const fields = Array.isArray(spec.parameters.required) ? spec.parameters.required.join('、') : '';
      hints.push(
        tool +
          ' 使用定义中的必填字段 ' +
          fields +
          '，严格匹配' +
          policyDescription(mask) +
          '，数字和布尔值不加引号。'
      );
    }
    return hints.slice(0, 2).join('');
  }

  async prepare(
    workspace: string,
    tool: string,
    parameters: Record<string, unknown>,
    args: Record<string, unknown>,
    messageId: string,
    signal: AbortSignal
  ): Promise<Repair | undefined> {
    if (!this.writable || !this.enabled() || signal.aborted) return;
    const trials = prepareTrials(tool, parameters, args);
    if (!trials) return;
    const scope = scopeKey(workspace, tool, parameters);
    const history = this.rules.filter((r) => r.scope === scope && r.tool === tool);
    const mask = trials.needed;
    const prior = history.find((r) => r.mask === mask);
    if (prior?.suspended) return;
    const generation = this.generation;
    const eligible = () =>
      this.writable && generation === this.generation && !signal.aborted && this.enabled();
    // Never block the user on an experiment. Only an already certified edit
    // that preserves this target and passes fresh negative checks may execute.
    const result = trials.certified();
    await Promise.resolve();
    if (!eligible()) return;
    if (!result) {
      if (prior) this.suspend(policyId(prior));
      return;
    }
    const rule = prior ?? {
      scope,
      mask,
      tool,
      source: digest(messageId),
      checks: result.checks,
      uses: 0,
      revision: 0,
      suspended: false
    };
    const id = policyId(rule);
    let finished = false;
    return {
      args: result.args,
      policyId: id,
      reused: !!prior,
      checks: result.checks,
      finish: (outcome) => {
        if (finished || !eligible()) return false;
        finished = true;
        if (outcome === 'failure' && prior) this.suspend(id);
        if (outcome !== 'success') return false;
        const existing = this.rules.find((r) => r.scope === scope && r.mask === mask);
        if (existing && (existing.suspended || policyId(existing) !== id)) return false;
        const accepted = {
          // A concurrent turn can finish its review between prepare and finish.
          // Preserve the latest verdict and count each successful use once.
          ...(existing ?? rule),
          revision: existing?.revision ?? ++this.revision,
          uses: (existing?.uses ?? 0) + 1,
          checks: result.checks
        };
        const saved = this.save([accepted, ...this.rules.filter((r) => r !== existing)].slice(0, capacity));
        if (saved && this.optimizer && !accepted.review && !this.pending.has(id)) {
          const priors = history.filter((r) => !r.suspended && r.review === 'passed').map((r) => r.mask);
          this.review(accepted, trials.columns, priors);
        }
        return saved;
      }
    };
  }
}
