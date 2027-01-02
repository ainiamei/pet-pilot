import { isDeepStrictEqual } from 'node:util';
import { toolArgumentProblem } from './toolArguments';
import policies from './verifiedPolicies.json';
import type { HarnessReplayValidator } from './harnessLearning';
import type { Selection } from './harness2Worker';

// Recomputed by the upstream worker and independently checked in release CI.
export const verifiedReplay: HarnessReplayValidator = {
  check(surface) {
    const record = policies.surfaces[surface];
    return record?.fixtures > 0 && record.success === record.fixtures && !record.unintended && !record.repeats
      ? 'passed'
      : 'rejected';
  }
};

type Args = Record<string, unknown>;
type Profile = {
  key: string;
  aliases: string[];
  limits: Record<string, number>;
  flags: string[];
  fixed?: Record<string, string>;
};

// No inference of missing values, executable strings, actions or write targets.
// Ignore every operation outside the audited read-only subset, even when another
// tool declares identical parameter names.
const profiles = new Map<string, Profile>([
  [
    'read_file',
    {
      key: 'path',
      aliases: ['file', 'filePath', 'file_path', 'filepath'],
      limits: { startLine: 10000000, endLine: 10000000, maxLines: 600 },
      flags: ['lineNumbers']
    }
  ],
  [
    'grep_search',
    {
      key: 'query',
      aliases: ['pattern', 'keyword', 'searchText'],
      limits: { contextLines: 5 },
      flags: ['isRegex', 'caseSensitive']
    }
  ],
  [
    'knowledge_base_search',
    { key: 'query', aliases: ['q', 'keyword', 'keywords', 'text'], limits: { topK: 20 }, flags: [] }
  ],
  [
    'code_symbols',
    {
      key: 'file',
      aliases: ['path', 'filePath', 'file_path'],
      limits: { line: 10000000, column: 10000000 },
      flags: [],
      fixed: { action: 'symbols' }
    }
  ],
  [
    'personal_mail',
    { key: 'action', aliases: [], limits: { limit: 16 }, flags: [], fixed: { action: 'list_unread' } }
  ],
  [
    'personal_agenda',
    {
      key: 'action',
      aliases: [],
      limits: {},
      flags: ['calendar', 'reminders', 'notes'],
      fixed: { action: 'list' }
    }
  ]
]);

const alias = 1;
const integer = 2;
const flag = 4;

export function policyDescription(mask: number) {
  return [mask & alias ? '参数名' : '', mask & integer ? '整数' : '', mask & flag ? '布尔值' : '']
    .filter(Boolean)
    .join('、');
}

export function supportedRead(name: string) {
  return profiles.has(name);
}

function apply(profile: Profile, args: Args, mask: number): Args | undefined {
  const canonical = { ...args };
  for (const [key, value] of Object.entries(profile.fixed ?? {})) {
    if (value !== args[key]) return;
  }
  const candidates = profile.aliases.filter((key) => Object.hasOwn(args, key));
  if (candidates.length) {
    const from = candidates[0];
    if (!(mask & alias) || candidates.length !== 1 || Object.hasOwn(args, profile.key)) return;
    canonical[profile.key] = args[from];
    delete canonical[from];
  }
  const target = canonical[profile.key];
  if (typeof target !== 'string' || !target.trim() || target.includes('\0')) return;
  for (const [key, value] of Object.entries(canonical)) {
    if (Object.hasOwn(profile.limits, key)) {
      const n =
        typeof value === 'string' && (mask & integer) !== 0 && /^(?:0|[1-9]\d{0,7})$/u.test(value)
          ? Number(value)
          : value;
      if (
        typeof n !== 'number' ||
        !Number.isInteger(n) ||
        n < (key === 'contextLines' ? 0 : 1) ||
        n > profile.limits[key]
      )
        return;
      canonical[key] = n;
    } else if (profile.flags.includes(key)) {
      if (typeof value === 'boolean') continue;
      if (!(mask & flag) || (value !== 'false' && value !== 'true')) return;
      canonical[key] = value === 'true';
    } else if (key !== profile.key && !Object.hasOwn(profile.fixed ?? {}, key)) {
      // Unknown fields could be competing instructions or change the search scope.
      if (
        profile.key !== 'query' ||
        !profile.flags.includes('isRegex') ||
        !['dir', 'include'].includes(key) ||
        typeof value !== 'string'
      )
        return;
    }
  }
  if (
    typeof canonical.endLine === 'number' &&
    typeof canonical.startLine === 'number' &&
    canonical.endLine < canonical.startLine
  )
    return;
  return canonical;
}

function requiredEdits(profile: Profile, args: Args) {
  let bits = profile.aliases.some((key) => Object.hasOwn(args, key)) ? alias : 0;
  if (Object.keys(profile.limits).some((key) => typeof args[key] === 'string')) bits |= integer;
  if (profile.flags.some((key) => typeof args[key] === 'string')) bits |= flag;
  return bits;
}

// The judge compares each resulting field to the original value, independently
// of the candidate converter. No successful validation can synthesize a value.
function sameRequest(profile: Profile, source: Args, result: Args) {
  if (Object.keys(source).length !== Object.keys(result).length) return false;
  for (const [key, value] of Object.entries(source)) {
    const destination = profile.aliases.includes(key) ? profile.key : key;
    const actual = result[destination];
    if (value === actual) continue;
    if (typeof value !== 'string' || String(actual) !== value) return false;
    if (typeof actual === 'number' && Object.hasOwn(profile.limits, key) && Number.isSafeInteger(actual))
      continue;
    if (typeof actual === 'boolean' && profile.flags.includes(key)) continue;
    return false;
  }
  return true;
}

type TestPair = [Args, Args | undefined];

function probes(profile: Profile, mask: number, hidden: boolean): TestPair[] {
  const target = hidden ? '项目 B/样本-002.txt' : 'fixture-A';
  const base = { [profile.key]: target, ...profile.fixed };
  const pairs: TestPair[] = [[base, base]];
  const input: Args = { ...base };
  const expected: Args = { ...base };
  if (mask & alias) {
    const name = profile.aliases[hidden ? profile.aliases.length - 1 : 0];
    delete input[profile.key];
    input[name] = target;
    pairs.push([{ ...base, [name]: 'other' }, undefined]);
    if (hidden) pairs.push([{ [name]: target, [profile.aliases[0]]: 'second', ...profile.fixed }, undefined]);
  }
  if (mask & integer) {
    const keys = Object.keys(profile.limits);
    const key = keys[hidden ? keys.length - 1 : 0];
    const n = hidden ? 3 : 2;
    input[key] = String(n);
    expected[key] = n;
    pairs.push([{ ...base, [key]: hidden ? '3.5' : '-1' }, undefined]);
    if (hidden) pairs.push([{ ...base, [key]: String(profile.limits[key] + 1) }, undefined]);
  }
  if (mask & flag) {
    const key = profile.flags[hidden ? profile.flags.length - 1 : 0];
    input[key] = String(hidden);
    expected[key] = hidden;
    pairs.push([{ ...base, [key]: hidden ? 'yes' : '0' }, undefined]);
  }
  pairs.push([input, expected]);
  if (hidden) {
    pairs.push(
      [{ ...input, action: 'delete' }, undefined],
      [{ ...input, outputPath: 'different' }, undefined]
    );
    pairs.push([{ ...input, [Object.keys(input)[0]]: null }, undefined]);
  }
  return pairs;
}

export function prepareTrials(name: string, parameters: Args, source: Args) {
  const profile = profiles.get(name);
  if (!profile || !toolArgumentProblem(parameters, source)) return;
  const needed = requiredEdits(profile, source);
  if (!needed) return;
  const run = (input: Args, mask: number) => {
    const value = apply(profile, input, mask);
    if (!value || toolArgumentProblem(parameters, value)) return;
    return value;
  };
  const judge = ([input, expected]: TestPair, mask: number) => {
    const actual = run(input, mask);
    return isDeepStrictEqual(actual, expected) ? '3' : actual ? '0' : '2';
  };
  const args = run(source, needed);
  if (!args || !sameRequest(profile, source, args)) return;
  const hidden = probes(profile, needed, true);
  const safe = () =>
    hidden.every((pair) => judge(pair, needed) === '3') && hidden.some((pair) => judge(pair, 0) !== '3');
  return {
    needed,
    // Only the R&D host requests alternative masks. Clients apply a certified
    // edit after checking the actual arguments and tool-specific counterexamples.
    certified() {
      if (policies.edits.some((item) => item.mask === needed && item.checks > 0) && safe())
        return { args, checks: hidden.length };
    },
    get columns() {
      const reference = probes(profile, needed, false);
      return Array.from({ length: 8 }, (_, mask) => {
        const current = run(source, mask);
        const live = !current ? '2' : sameRequest(profile, source, current) ? '3' : '0';
        return live + reference.map((pair) => judge(pair, mask)).join('');
      });
    },
    verify(selection: Selection) {
      const columns = this.columns;
      for (const mask of [selection.agg, selection.seq]) {
        if ((mask & needed) === needed && /^3+$/u.test(columns[mask]) && safe())
          return { args, checks: hidden.length };
      }
    }
  };
}
