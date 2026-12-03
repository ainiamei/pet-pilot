import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export type PetMaskMethod = 'matte' | 'segment' | 'tight';
const validMethods: PetMaskMethod[] = ['matte', 'segment', 'tight'];
export type PetMotionStrength = 'standard' | 'gentle';
const version = 1;
interface Trial { image: string; won: boolean }
type History = Record<string, Trial[]>;

export class PetQualityMemory {
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly file: string) {}

  private async read(): Promise<History> {
    try {
      const data = JSON.parse(await readFile(this.file, 'utf8'));
      if (data.version === version && data.trials && typeof data.trials === 'object') return data.trials;
    } catch { /* No compatible observations yet. */ }
    return {};
  }

  preferred(scope: string, baseline: PetMaskMethod): Promise<PetMaskMethod> {
    return this.preference(scope, baseline, validMethods);
  }

  preferredMotion(scope: string): Promise<PetMotionStrength> {
    return this.preference<PetMotionStrength>(scope, 'standard', ['gentle']);
  }

  private async preference<T extends string>(scope: string, baseline: T, alternatives: T[]): Promise<T> {
    const trials = await this.read();
    for (const candidate of alternatives) {
      if (candidate === baseline) continue;
      const results = trials[`${scope}:${baseline}:${candidate}`] ?? [];
      // Consecutive wins on independent images. The last two are confirmation cases.
      if (Array.isArray(results) && results.length >= 4 && results.slice(-4).every((trial) => trial.won) &&
          new Set(results.slice(-4).map((trial) => trial.image)).size === 4) return candidate;
    }
    return baseline;
  }

  observe(scope: string, baseline: PetMaskMethod | PetMotionStrength, alternative: PetMaskMethod | PetMotionStrength, source: Buffer, improved: boolean): Promise<void> {
    if (baseline === alternative) return Promise.resolve();
    const image = createHash('sha256').update(source).digest('hex');
    this.writing = this.writing.then(async () => {
      const history = await this.read();
      const key = `${scope}:${baseline}:${alternative}`;
      const trials = Array.isArray(history[key]) ? history[key] : [];
      // Reprocessing one picture must not add evidence; a regression revokes its former win.
      const existing = trials.findIndex((trial) => trial.image === image);
      if (existing >= 0 && improved) return;
      if (existing >= 0) trials.splice(existing, 1);
      history[key] = [...trials, { image, won: improved }].slice(-12);
      await mkdir(path.dirname(this.file), { recursive: true });
      const temp = this.file + '.' + randomUUID() + '.tmp';
      try {
        await writeFile(temp, JSON.stringify({ version, trials: history }), { flag: 'wx', mode: 0o600 });
        await rename(temp, this.file);
      } finally {
        await rm(temp, { force: true });
      }
    }).catch(() => {});
    return this.writing;
  }
}
