import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';

export interface AtomicWriteOptions {
  durable?: boolean;
  backup?: boolean;
  mode?: number;
  pretty?: boolean;
}

/**
 * Crash-safe synchronous atomic JSON writer:
 * 1. Writes JSON into a sibling `.tmp` file (0o600 by default)
 * 2. Optionally fsyncs the descriptor for durable checkpoints
 * 3. Rotates the previous valid file to `.bak` before atomic rename
 */
export function writeJsonAtomicSync(filePath: string, data: unknown, opts?: AtomicWriteOptions): void {
  const mode = opts?.mode ?? 0o600;
  const serialized = opts?.pretty === false ? JSON.stringify(data) : JSON.stringify(data, null, 2);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });

  const tmpPath = `${filePath}.tmp.${process.pid}`;
  try {
    const fd = fs.openSync(tmpPath, 'w', mode);
    try {
      fs.writeFileSync(fd, serialized, 'utf-8');
      if (opts?.durable) fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (opts?.backup !== false && fs.existsSync(filePath)) {
      try {
        fs.copyFileSync(filePath, `${filePath}.bak`);
      } catch {}
    }
    fs.renameSync(tmpPath, filePath);
  } finally {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
  }
}

/**
 * Non-blocking asynchronous atomic JSON writer with `.bak` rotation.
 */
export async function writeJsonAtomicAsync(
  filePath: string,
  data: unknown,
  opts?: AtomicWriteOptions,
  isCurrent = () => true
): Promise<void> {
  const mode = opts?.mode ?? 0o600;
  const serialized = opts?.pretty === false ? JSON.stringify(data) : JSON.stringify(data, null, 2);
  await fsp.mkdir(path.dirname(filePath), { recursive: true });

  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  try {
    await fsp.writeFile(tmpPath, serialized, { encoding: 'utf-8', mode });
    if (opts?.backup !== false && fs.existsSync(filePath)) {
      try {
        await fsp.copyFile(filePath, tmpPath + '.bak');
        if (isCurrent()) fs.renameSync(tmpPath + '.bak', filePath + '.bak');
      } catch {
        // A missing backup must not prevent the primary write.
      }
    }
    // A synchronous checkpoint can interrupt any await. Keep the generation
    // check and the final rename on the same event-loop turn.
    if (isCurrent()) fs.renameSync(tmpPath, filePath);
  } finally {
    await fsp.rm(tmpPath + '.bak', { force: true }).catch(() => {});
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
  }
}

/**
 * Reads JSON with automatic self-healing recovery from `${filePath}.bak`
 * whenever the primary file is missing, truncated, or corrupted.
 */
export function readJsonWithBackupRecovery<T>(
  filePath: string,
  validate?: (value: unknown) => boolean
): { data?: T; recoveredFromBackup: boolean } {
  const tryRead = (target: string): T | undefined => {
    if (!fs.existsSync(target)) return undefined;
    try {
      const parsed = JSON.parse(fs.readFileSync(target, 'utf-8'));
      if (validate && !validate(parsed)) return undefined;
      return parsed as T;
    } catch {
      return undefined;
    }
  };

  const primary = tryRead(filePath);
  if (primary !== undefined) {
    return { data: primary, recoveredFromBackup: false };
  }

  const backupPath = `${filePath}.bak`;
  const backup = tryRead(backupPath);
  if (backup !== undefined) {
    try {
      fs.copyFileSync(backupPath, filePath);
    } catch {}
    return { data: backup, recoveredFromBackup: true };
  }

  return { data: undefined, recoveredFromBackup: false };
}

/**
 * Coalesces rapid non-durable state updates into debounced async atomic writes
 * while supporting immediate durable synchronous flushes for checkpoints & shutdown.
 */
export class DebouncedJsonWriter {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pendingSupplier: (() => unknown) | null = null;
  private generation = 0;
  private inFlight: Promise<void> = Promise.resolve();

  constructor(
    private readonly filePath: string,
    private readonly delayMs = 160
  ) {}

  schedule(supplyData: () => unknown): void {
    this.pendingSupplier = supplyData;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const supplier = this.pendingSupplier;
      this.pendingSupplier = null;
      if (!supplier) return;
      let payload: unknown;
      try {
        payload = supplier();
      } catch {
        return;
      }
      const generation = this.generation;
      this.inFlight = this.inFlight
        .then(() =>
          generation === this.generation
            ? writeJsonAtomicAsync(
                this.filePath,
                payload,
                { backup: true },
                () => generation === this.generation
              )
            : undefined
        )
        .catch(() => {});
    }, this.delayMs);
  }

  flushSync(data?: unknown, durable = true): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const payload = data !== undefined ? data : this.pendingSupplier?.();
    this.pendingSupplier = null;
    if (payload === undefined) return;
    this.generation++;
    writeJsonAtomicSync(this.filePath, payload, { durable, backup: true });
  }
}
