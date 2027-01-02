import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type Selection = { agg: number; seq: number };
export interface HarnessOptimizer {
  choose(columns: string[], prior?: number[], signal?: AbortSignal): Promise<Selection | undefined>;
}

// 0 = unintended effect, 1 = duplicate, 2 = unfinished, 3 = verified.
// Neither the trial runner nor the optimizer receives model credentials.
export function decodeSelection(value: unknown, count: number): Selection | undefined {
  if (!value || typeof value !== 'object' || !('agg' in value) || !('seq' in value)) return;
  const valid = (mask: unknown): mask is number =>
    typeof mask === 'number' && Number.isInteger(mask) && mask >= 0 && mask < count;
  if (valid(value.agg) && valid(value.seq)) return { agg: value.agg, seq: value.seq };
}

export class Harness2Worker implements HarnessOptimizer {
  private readonly binary: string;
  private readonly shutdown = new AbortController();
  private queue = Promise.resolve();
  private pending = 0;
  private failed = false;

  constructor(resources: string) {
    this.binary = path.join(
      resources,
      'harness2',
      process.platform === 'win32' ? 'IntovoHarness.exe' : 'IntovoHarness'
    );
  }

  get state() {
    if (!existsSync(this.binary)) return 'missing';
    return this.pending ? 'running' : this.failed ? 'error' : 'ready';
  }

  close() {
    this.shutdown.abort();
  }

  async choose(columns: string[], prior: number[] = [], signal?: AbortSignal) {
    if (this.pending >= 6 || this.state === 'missing' || this.shutdown.signal.aborted || signal?.aborted)
      return;
    if (
      ![2, 4, 8, 16].includes(columns.length) ||
      columns.some(
        (col) => typeof col !== 'string' || !/^[0-3]{1,32}$/.test(col) || col.length !== columns[0].length
      ) ||
      prior.length > 8 ||
      prior.some((mask) => !Number.isInteger(mask) || mask <= 0 || mask >= columns.length)
    )
      return;
    const input = JSON.stringify({ columns, prior });
    // Serialize desktop jobs. Each isolated run already parallelizes the upstream probes.
    const limit = AbortSignal.timeout(12000);
    const stop = AbortSignal.any([this.shutdown.signal, limit, ...(signal ? [signal] : [])]);
    this.pending++;
    const job = this.queue
      .then(async () => {
        if (stop.aborted) return;
        const root = await mkdtemp(path.join(os.tmpdir(), 'ih2-'));
        try {
          if (stop.aborted) return;
          const env: NodeJS.ProcessEnv = {
            TMPDIR: root,
            TEMP: root,
            TMP: root,
            HOME: root,
            USERPROFILE: root
          };
          for (const name of ['SystemRoot', 'WINDIR', 'COMSPEC', 'SystemDrive']) {
            if (process.env[name]) env[name] = process.env[name];
          }
          const output = await new Promise<string>((resolve, reject) => {
            const child = execFile(
              this.binary,
              [],
              {
                env,
                cwd: path.dirname(this.binary),
                encoding: 'utf8',
                windowsHide: true,
                signal: stop,
                maxBuffer: 8192
              },
              (err, stdout) => (err ? reject(err) : resolve(stdout))
            );
            child.stdin?.on('error', reject);
            child.stdin?.end(input);
          });
          return decodeSelection(JSON.parse(output), columns.length);
        } finally {
          await rm(root, { force: true, recursive: true, maxRetries: 3 }).catch(() => {});
        }
      })
      .catch(() => undefined);
    this.queue = job.then(() => {});
    const result = await job;
    this.pending--;
    if (!signal?.aborted) this.failed = !result;
    return result;
  }
}
