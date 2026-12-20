import type { ReviewQuote } from '../../shared/sourceQuote';
import type { CapturedEdit } from '../store/reviewLines';
import { type reviewRange, touches } from './reviewRecovery';

export interface ReviewRule {
  quote: ReviewQuote;
  range: ReturnType<typeof reviewRange>;
  /** null is an explicit value without a unique target, undefined is a general comment. */
  expected?: string | null;
}

type Match = 'verified' | 'untouched' | 'mismatch';
type Outcomes = Map<string, Match>;

// Deliberately small grammar. A number in an explanation, a limit or an
// example is not an instruction to change a literal in the selected line.
const literal = /(?<![\p{L}\p{N}_$.-])-?(?:\d+(?:\.\d+)?|true|false|null)(?![\p{L}\p{N}_$.])/gu;
const direct =
  /^(?:请\s*)?(?:这里|本行|这一行)?(?:应当|应该|应)?(?:把返回值|将返回值|返回值)?(?:改成|改为|换成|替换为|设为|返回|设置为|(?:change|set|replace)\s+(?:this\s+)?(?:to|with)\s+)\s*(.+)$/iu;
const separator = /改成|改为|替换为|换成|\swith\s|\sto\s/iu;
const scalar = /^(?:-?\d+(?:\.\d+)?|true|false|null)$/;

function unquote(value: string) {
  if (value.length < 3) return;
  const pair = value[0] + value.at(-1);
  if (['``', '“”', '「」', '""', "''"].includes(pair)) return value.slice(1, -1);
}

function explicitChange(comment: string) {
  const text = comment
    .trim()
    .replace(/[。！!]$/, '')
    .trimEnd();
  if (text.includes('\n')) return;
  const directValue = text.match(direct)?.[1];
  if (directValue) return { value: directValue };
  const pair = text.replace(/^(?:请\s*)?(?:把|将|replace\s+|change\s+)/iu, '');
  const split = separator.exec(pair);
  if (!split) return;
  const from = pair.slice(0, split.index).trim();
  const value = pair.slice(split.index + split[0].length).trim();
  if (from && value) return { from, value };
}

export function expectedReviewLine(quote: ReviewQuote, selected: string) {
  if (quote.replacement !== undefined) return quote.replacement;
  const change = explicitChange(quote.comment);
  if (!change) return;
  const { from, value } = change;
  const source = selected.trim();
  const old = from ? unquote(from) : undefined;
  const next = unquote(value);
  const token = next ?? value;
  if (old && next && !scalar.test(old)) {
    if (!source.includes(old) || source.indexOf(old) !== source.lastIndexOf(old)) return null;
    return source.replace(old, () => next);
  }
  if (!scalar.test(token)) {
    // Backticks denote the complete requested line, not a fuzzy substring.
    if (!from && value.startsWith('`') && next) return next.trim();
    return;
  }
  if (from && !scalar.test(old ?? from)) return;
  const tokens = [...source.matchAll(literal)].filter((match) => !from || (old ?? from) === match[0]);
  if (tokens.length !== 1) return null;
  const [{ index, 0: text }] = tokens;
  return source.slice(0, index) + token + source.slice(index + text.length);
}

function insertedRows(edit: CapturedEdit) {
  if (!edit.insert) return [];
  const lines = edit.insert.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

// One hunk can contain adjacent comments. Map by offset, never by searching
// the file or accepting a value from a neighboring line or a new comment.
function matchesLines(rule: ReviewRule, edit: CapturedEdit, rules: readonly ReviewRule[]) {
  const { range, expected, quote } = rule;
  if (expected === undefined) return true;
  if (expected === null) return false;
  if (!edit.removed && range.start !== range.end) return false;
  const rows = insertedRows(edit);
  const start = Math.max(range.start, edit.offset);
  let offset = start - edit.offset;
  let count = edit.removed || 1;
  for (const other of rules) {
    if (
      other.quote.replacement === undefined ||
      other.range.start < edit.offset ||
      other.range.start >= edit.offset + edit.removed
    )
      continue;
    const extra = other.quote.replacement.split('\n').length - 1;
    count += extra;
    if (other.range.start < start) offset += extra;
  }
  if (quote.replacement !== undefined) {
    const size = quote.replacement.split('\n').length;
    return rows.length === count && rows.slice(offset, offset + size).join('\n') === expected;
  }
  if (rows.length === count) return rows[offset]?.trim() === expected;
  if (edit.removed !== 1) return false;
  const statements = rows.filter((line) => !/^\s*(?:$|\/\/|#)/.test(line));
  return statements.length === 1 && statements[0].trim() === expected;
}

/** A file with only explicit suggestions has at most four replaceable
 * lines. Match exactly one subset, so partial approvals work without giving
 * the model permission to change any other bytes. This also handles repeated
 * lines and replacements that keep an original line as one of several. */
function explicitSubset(
  rules: readonly ReviewRule[],
  original: Buffer,
  candidate: Buffer
): Outcomes | undefined {
  const before = original.toString('utf8');
  const after = candidate.toString('utf8');
  const sorted = [...rules].sort((a, b) => a.range.start - b.range.start);
  let line = 0;
  let cursor = 0;
  const parts: Array<{ prefix: string; old: string; updated: string }> = [];
  for (const rule of sorted) {
    const previous = cursor;
    while (line < rule.range.start) {
      const end = before.indexOf('\n', cursor);
      if (end < 0) return;
      cursor = end + 1;
      line++;
    }
    const newline = before.indexOf('\n', cursor);
    const end = newline < 0 ? before.length : newline + 1;
    const ending = newline < 0 ? '' : before[newline - 1] === '\r' ? '\r\n' : '\n';
    const replacement = rule.quote.replacement;
    if (replacement === undefined || line !== rule.range.start) return;
    const updated =
      replacement.replaceAll('\n', ending || (before.includes('\r\n') ? '\r\n' : '\n')) + ending;
    parts.push({ prefix: before.slice(previous, cursor), old: before.slice(cursor, end), updated });
    line++;
    cursor = end;
  }
  const suffix = before.slice(cursor);
  let match: Outcomes | undefined;
  for (let mask = 0; mask < 1 << sorted.length; mask++) {
    let pos = 0;
    const subset: Outcomes = new Map();
    for (const [i, part] of parts.entries()) {
      const use = Boolean(mask & (1 << i));
      if ((use && part.old === part.updated) || !after.startsWith(part.prefix, pos)) break;
      pos += part.prefix.length;
      const content = use ? part.updated : part.old;
      if (!after.startsWith(content, pos)) break;
      pos += content.length;
      subset.set(sorted[i].quote.id, use ? 'verified' : 'untouched');
    }
    if (
      subset.size !== sorted.length ||
      after.length !== pos + suffix.length ||
      !after.startsWith(suffix, pos)
    )
      continue;
    if (match) return;
    match = subset;
  }
  return match;
}

export function reviewOutcomes(
  rules: readonly ReviewRule[],
  original: Buffer,
  current: Buffer,
  edits?: readonly CapturedEdit[]
): Outcomes {
  const outcomes: Outcomes = new Map();
  if (!edits) return outcomes;
  if (rules.every(({ quote }) => quote.replacement !== undefined)) {
    return (
      explicitSubset(rules, original, current) ?? new Map(rules.map(({ quote }) => [quote.id, 'mismatch']))
    );
  }
  for (const rule of rules) {
    const relevant = edits.filter((edit) => touches(edit, rule.range));
    if (!relevant.length) outcomes.set(rule.quote.id, 'untouched');
    else
      outcomes.set(
        rule.quote.id,
        relevant.some((edit) => matchesLines(rule, edit, rules)) ? 'verified' : 'mismatch'
      );
  }
  return outcomes;
}
