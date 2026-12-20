import { lstat, opendir, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import { allowedMentionFile } from '../../shared/contextMention';

const MAX_ENTRIES = 65536;
const MAX_DIRECTORIES = 4096;
const MAX_DEPTH = 32;
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'out',
  'build',
  'release',
  'offline-assets',
  'coverage',
  '__pycache__',
  'venv',
  'target',
  'vendor',
  'pods',
  'deriveddata',
  'obj'
]);

function folded(text: string) {
  return text.normalize('NFC').toLowerCase();
}

function subsequence(candidate: string, query: string) {
  let start = 0;
  for (const letter of query) {
    const index = candidate.indexOf(letter, start);
    if (index < 0) return false;
    start = index + letter.length;
  }
  return true;
}

function rank(relative: string, query: string) {
  const candidate = folded(relative);
  const base = candidate.slice(candidate.lastIndexOf('/') + 1);
  if (candidate === query) return 0;
  if (base === query) return 1;
  if (base.startsWith(query)) return 2;
  if (base.includes(query)) return 3;
  if (candidate.startsWith(query)) return 4;
  if (candidate.includes(query)) return 5;
  if (subsequence(base, query)) return 6;
  if (subsequence(candidate, query)) return 7;
  return -1;
}

interface Match {
  relative: string;
  score: number;
}

function compare(a: Match, b: Match) {
  return (
    a.score - b.score ||
    a.relative.length - b.relative.length ||
    (a.relative < b.relative ? -1 : a.relative === b.relative ? 0 : 1)
  );
}

/** Search names only. Selection and submission still have to verify the actual file. */
export async function searchMentionFiles(
  workspace: string,
  query: string,
  limit = 12,
  signal?: AbortSignal
): Promise<string[]> {
  signal?.throwIfAborted();
  if (
    typeof workspace !== 'string' ||
    !path.isAbsolute(workspace) ||
    typeof query !== 'string' ||
    query.length > 1024 ||
    !Number.isSafeInteger(limit) ||
    limit < 1
  )
    return [];

  const capacity = Math.min(limit, 64);
  const needle = folded(query.trim())
    .replace(/^file:/, '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
  const base = path.resolve(workspace);
  const root = (await lstat(base).catch(() => undefined))?.isDirectory()
    ? await realpath(base).catch(() => undefined)
    : undefined;
  signal?.throwIfAborted();
  if (!root) return [];

  // Breadth first, with a bounded frontier and only the best matches in memory.
  // Never build a filesystem path from the user's query.
  const matches: Match[] = [];
  const queue = [{ relative: '', depth: 0 }];
  let visited = 0;
  for (const dir of queue) {
    signal?.throwIfAborted();
    if (visited >= MAX_ENTRIES) break;
    if (!needle && matches.length === capacity && matches[capacity - 1].score < dir.depth) break;
    const absolute = path.join(root, dir.relative);
    try {
      // An ancestor may have been replaced since the directory was enqueued.
      if ((await realpath(absolute)) !== absolute) continue;
      signal?.throwIfAborted();
      const directory = await opendir(absolute, { bufferSize: 128 });
      for await (const entry of directory) {
        signal?.throwIfAborted();
        if (++visited > MAX_ENTRIES) break;
        if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
        const relative = dir.relative ? dir.relative + '/' + entry.name : entry.name;
        if (!allowedMentionFile(relative)) continue;
        if (entry.isDirectory()) {
          if (
            dir.depth < MAX_DEPTH &&
            queue.length < MAX_DIRECTORIES &&
            !SKIP_DIRS.has(entry.name.toLowerCase()) &&
            !/\.app$/i.test(entry.name)
          ) {
            queue.push({ relative, depth: dir.depth + 1 });
          }
          continue;
        }
        if (!entry.isFile()) continue;
        const score = needle ? rank(relative, needle) : dir.depth;
        if (score < 0) continue;
        const match = { relative, score };
        if (matches.length === capacity && compare(match, matches[capacity - 1]) >= 0) continue;
        matches.push(match);
        matches.sort(compare);
        if (matches.length > capacity) matches.pop();
      }
    } catch {
      // An inaccessible or disappearing subdirectory must not hide its siblings.
      signal?.throwIfAborted();
    }
  }
  signal?.throwIfAborted();
  return matches.map((match) => match.relative);
}
