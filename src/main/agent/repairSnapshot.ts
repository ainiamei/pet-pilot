import { createHash } from 'node:crypto';
import { lstatSync, opendirSync, realpathSync } from 'node:fs';
import * as path from 'node:path';
import type { FileOutputCheck } from '../../shared/types';
import { guardedTextVersion } from './taskChecks';

const MAX_ENTRIES = 32768;
const MAX_DIRECTORIES = 4096;
const MAX_DEPTH = 32;
const MAX_HASH_BYTES = 64n * 1024n * 1024n;
const tooLarge = '项目过大，无法完整核对源码版本，请切换到需要修复的子项目。';
const invalidSource = '源码路径已变化或包含链接，无法确认所有检查针对同一版本。';
const invalidBaseline = '无法确认修复前的文件版本，请重新开始检查。';

const ignored = new Set([
  '.git',
  '.svn',
  '.hg',
  'node_modules',
  '.pnpm-store',
  'vendor',
  'pods',
  '.venv',
  'venv',
  '.gradle',
  '.build',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '.vite',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '__pycache__',
  '.tox',
  'target',
  'build',
  'dist',
  'out',
  'obj',
  'deriveddata',
  'coverage',
  '.nyc_output',
  'test-results',
  'playwright-report',
  'release',
  'offline-assets',
  '.local-app'
]);

function sourceInput(name: string, relative: string) {
  return (
    /\.(?:[cm]?[jt]sx?|vue|svelte|astro|css|scss|sass|less|html?|pyi?|pyw|rs|go|swift|cs|java|kts?|rb|php|c|cpp|cc|cxx|h|hpp|m|mm|sh|bash|zsh|ps1|cmd|bat|sql|graphql|proto)$/iu.test(
      name
    ) ||
    /\.(?:jsonc?|json5|ya?ml|toml|xml|plist|cfg|conf|ini|properties|gradle|lockb?|mod|sum|resolved|snap|config|csproj|sln)$/iu.test(
      name
    ) ||
    /^(?:\.env(?:\..*)?|\.[\w-]+rc|\.editorconfig|\.gitignore|makefile|dockerfile|gemfile|cmakelists\.txt|requirements[^/]*\.txt)$/iu.test(
      name
    ) ||
    /(?:^|\/)(?:__tests__|__snapshots__|tests?|specs?|fixtures?|testdata)\//iu.test(relative)
  );
}

/** A combined repair must never write a file outside the version inventory. */
export function trackedRepairSource(relative: string) {
  const parts = relative.split(path.sep);
  const file = parts.pop();
  return (
    !!file &&
    !parts.some((dir) => ignored.has(dir.toLowerCase())) &&
    sourceInput(file, relative.split(path.sep).join('/'))
  );
}

function coarseClock(mtime: bigint, ctime: bigint) {
  return mtime % 1_000_000n === 0n && ctime % 1_000_000n === 0n;
}

// Reproduce guardedTextVersion from the original write proof. The repair
// revision separately authenticates the current contents of each edited file.
function originalVersion({ baseline, baselineContent }: FileOutputCheck) {
  if (typeof baseline !== 'string' || !/^(?:\d{1,20}\/){3}-?\d{1,20}\/-?\d{1,20}$/u.test(baseline))
    throw new Error(invalidBaseline);
  const [, , , mtime, ctime] = baseline.split('/');
  if (!coarseClock(BigInt(mtime), BigInt(ctime))) return baseline;
  if (baselineContent?.version !== baseline || !/^[a-f0-9]{64}$/u.test(baselineContent.sha256))
    throw new Error(invalidBaseline);
  return baseline + '/' + baselineContent.sha256;
}

/** Compare a complete set of source inputs between checks, including untracked
 * files. A partial listing must never produce a reusable stamp. */
export function repairSourceStamp(cwd: string, outputs: readonly FileOutputCheck[] = []): string {
  const workspace = path.resolve(cwd);
  const directory = lstatSync(workspace, { bigint: true });
  if (!directory.isDirectory()) throw new Error(invalidSource);
  const root = realpathSync.native(workspace);
  const pending = new Map<string, string>();
  for (const output of outputs) {
    if (!path.isAbsolute(output.path)) throw new Error(invalidBaseline);
    // /var may refer to /private/var on macOS. Resolve only the parent so a
    // linked leaf cannot masquerade as an ordinary file in the inventory.
    const parent = realpathSync.native(path.dirname(output.path));
    const target = path.join(parent, path.basename(output.path));
    const relative = path.relative(root, target).split(path.sep).join('/');
    if (pending.has(relative)) throw new Error(invalidBaseline);
    pending.set(relative, originalVersion(output));
  }

  let visited = 0;
  let directories = 0;
  let bytes = 0n;
  const records: string[] = [];
  function walk(dir: string, prefix: string, depth: number) {
    if (depth > MAX_DEPTH || ++directories > MAX_DIRECTORIES) throw new Error(tooLarge);
    if (realpathSync.native(dir) !== dir) throw new Error(invalidSource);
    const handle = opendirSync(dir);
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        if (++visited > MAX_ENTRIES) throw new Error(tooLarge);
        if ((entry.isDirectory() || entry.isSymbolicLink()) && ignored.has(entry.name.toLowerCase()))
          continue;
        if (entry.isSymbolicLink()) throw new Error(invalidSource);
        const relative = prefix + entry.name;
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(file, relative + '/', depth + 1);
          continue;
        }
        if (!sourceInput(entry.name, relative)) continue;
        const info = lstatSync(file, { bigint: true });
        if (!info.isFile() || info.nlink !== 1n) throw new Error(invalidSource);
        const original = pending.get(relative);
        if (!original && coarseClock(info.mtimeNs, info.ctimeNs)) {
          bytes += info.size;
          if (bytes > MAX_HASH_BYTES) throw new Error(tooLarge);
        }
        records.push(JSON.stringify([relative, original ?? guardedTextVersion(file, info)]));
        pending.delete(relative);
      }
    } finally {
      handle.closeSync();
    }
  }

  walk(root, '', 0);
  if (pending.size) throw new Error(invalidSource);
  return createHash('sha256')
    .update(JSON.stringify([root, String(directory.dev), String(directory.ino)]))
    .update(records.sort().join('\n'))
    .digest('hex');
}
