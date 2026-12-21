import { COMPACT_DIAGNOSTIC_CHARS, MAX_DIAGNOSTIC_CHARS } from './terminalDetail';

const MAX_LINES = 24;

// Score distinct kinds of evidence, so a long stack cannot outweigh a concrete mismatch.
const weights = {
  heading: 0,
  metadata: 0,
  literal: 0,
  failure: 5,
  cause: 6,
  expected: 4,
  actual: 4,
  diff: 3,
  location: 3,
  pythonFrame: 3,
  source: 2,
  explanation: 3
};
type Kind = keyof typeof weights;
interface Line {
  start: number;
  end: number;
  kind: Kind;
  known: boolean;
}

function classify(line: string, previous: Kind | undefined, indented: boolean): Kind | undefined {
  if (line.includes('node:internal')) return;
  if (/^(?:warning\b|warn\b|npm warn\b|警告|提示|info\b|debug\b|pass\b|ok\b)/i.test(line)) return;
  if (/^(?:traceback \(|not ok \d+\b|(?:--- )?fail(?:ed)?[: ]\s*\S|● |thread .+ panicked at )/i.test(line))
    return 'heading';
  if (/^(?:caused by:|(?:错误|根本)?原因[:：])\s*\S/i.test(line)) return 'cause';
  if (/^file ".+", line \d+/i.test(line)) return 'pythonFrame';
  if (/^(?:expected|want|left|预期值?|期望值?)\s*[:：=]\s*\S/i.test(line)) return 'expected';
  if (/^(?:received|actual|got|right|实际值?|收到)\s*[:：=]\s*\S/i.test(line)) return 'actual';
  if (/^error:\s*[|>]-?$/i.test(line)) return 'literal';
  if (/^(?:error|stack|expected|actual):\s*(?:[|>]-?)?$/i.test(line)) return 'metadata';
  if (/^>\s+assert\s/.test(line)) return 'source';
  if (/^\S+\.py:\d+:\s+[\w.]+Error\b/.test(line)) return 'location';
  if (
    /^(?:error|fatal|npm err!|npm error)[: ]\s*(?:\d+\b|code \d+|command failed|build failed|could not compile|process completed with exit code)/i.test(
      line
    )
  )
    return;
  if (
    /\b(?:[a-z_]\w{0,80}(?:Error|Exception)(?: \[ERR_\w+\])?|error(?: \[ERR_\w+\]| TS\d+|\[E\d+\])?|fatal|panic)[:：]\s*\S/i.test(
      line
    ) ||
    /^(?:\S+\.go:\d+:(?:\d+:)?\s+\S|E\s+(?:assert |[\w.]+Error\b)|\d+:\d+\s+error\s+|npm (?:err!|error) (?:missing script|enoent)|(?:[\w./-]+: )?(?:command not found|permission denied)\b)/i.test(
      line
    ) ||
    /^(?:[\u4e00-\u9fff]{0,12}(?:失败|错误|异常)|报错)[:：]\s*[^0\s]/u.test(line)
  )
    return 'failure';
  if (previous === 'literal' && indented) return 'failure';
  if (/^(?:location:|(?:文件|错误)?位置[:：]|-->\s+\S|at .+:\d+|[^\s]+:\d+(?::\d+)?$)/i.test(line))
    return 'location';
  if (!previous) return;
  if (/^(?:---|(?:duration_ms|type|failureType|operator|name|code): .+|[|^~ ]+)$/i.test(line))
    return 'metadata';
  if (/^(?:[-+]\s|\S+ [!=]==? )/.test(line)) return 'diff';
  if (
    /^(?:\d+\s*\||\|\s*[^ ]|>\s*\d+\s*\||expect\(|assert |Expected values |Type .+ is |Types of property |Property .+ does not |= note:)/i.test(
      line
    )
  )
    return 'explanation';
  if (indented && /^\S+ \([^()]+:\d+\)$/.test(line)) return 'location';
  if (indented && previous === 'pythonFrame') return 'source';
}

/** Return offsets into the original sanitized text only for evidence missing from the short log. */
export function detailDiagnostic(text: string, summary: string): { start: number; end: number } | undefined {
  return selectDiagnostic(text, summary, MAX_DIAGNOSTIC_CHARS);
}

/** Rank only lines that belong to the selected diagnostic. Re-scanning the
 * entire log with a smaller budget could return a different error. */
export function compactDiagnostic(text: string, range: { start: number; end: number }) {
  const { start, end } = range;
  if (end - start <= COMPACT_DIAGNOSTIC_CHARS) return;
  const selected = text.slice(start, end);
  const shorter = selectDiagnostic(selected, '', COMPACT_DIAGNOSTIC_CHARS);
  if (shorter) return { start: start + shorter.start, end: start + shorter.end };
  // A single large block may no longer contain a complete assertion pair.
  let limit = start + COMPACT_DIAGNOSTIC_CHARS;
  if (/[\uD800-\uDBFF]/.test(text.charAt(limit - 1))) limit--;
  return { start, end: limit };
}

function selectDiagnostic(text: string, summary: string, limit: number) {
  const known = new Set(summary.split('\n').map((line) => line.trim()));
  let best: { start: number; end: number } | undefined;
  let score = 0;
  let block: Line[] = [];

  function finish() {
    if (!block.length) return;
    const lines = block;
    block = [];
    // Drop trailing TAP fields. They may bridge related evidence, never add evidence on their own.
    while (lines.at(-1)?.kind === 'metadata' || lines.at(-1)?.kind === 'literal') lines.pop();
    const kinds = new Set(lines.map((line) => line.kind));
    const paired = kinds.has('expected') && kinds.has('actual');
    if (!kinds.has('failure') && !kinds.has('cause') && !paired && !kinds.has('heading')) return;
    const novel = new Set(lines.filter((line) => !line.known).map((line) => line.kind));
    const added = [...novel].reduce((sum, kind) => sum + weights[kind], 0);
    if (!added) return;
    const hasLocation = kinds.has('location') || kinds.has('pythonFrame');
    // A bare Node assertion footer can say only "false" vs "true". Keep
    // the assertion message and its source frame ahead of that detached pair.
    const rank =
      added + (paired ? 6 : 0) + (hasLocation ? 2 : 0) + (kinds.has('failure') && hasLocation ? 5 : 0);
    if (rank > score) {
      score = rank;
      best = { start: lines[0].start, end: lines[lines.length - 1].end };
    }
  }

  for (let offset = 0; offset < text.length; ) {
    const newline = text.indexOf('\n', offset);
    const next = newline === -1 ? text.length : newline;
    let start = offset;
    offset = next + 1;
    const raw = text.slice(start, next);
    const body = raw.trim();
    if (!body) {
      if (block.length && next - block[block.length - 1].end > 1) finish();
      continue;
    }
    if (body.includes('[REDACTED') || /^(?:…|\.\.\.)/.test(body)) {
      finish();
      continue;
    }
    // Never split a line to squeeze it into the preceding block. Only a single
    // oversized line can need clipping. Drop its indentation before clipping.
    if (block.length === MAX_LINES || (block.length && next - block[0].start > limit)) {
      // Only the compact pass operates within a single known diagnostic.
      // Keep fitting lines so a long heading cannot separate expected and actual.
      const pending =
        limit === COMPACT_DIAGNOSTIC_CHARS ? block.filter((line) => next - line.start <= limit) : [];
      finish();
      block = pending;
    }
    const kind = classify(body.slice(0, 600), block.at(-1)?.kind, /^\s/.test(raw));
    if (!kind || kind === 'heading' || (kind === 'failure' && block.some((line) => line.kind === 'failure')))
      finish();
    if (!kind || (kind === 'metadata' && !block.length)) continue;
    let end = next;
    if (raw.length > limit) {
      start += raw.indexOf(body);
      end = start + Math.min(body.length, limit);
      if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
    }
    block.push({
      start,
      end,
      kind,
      known: known.has(body) || (end < next && known.has(text.slice(start, end)))
    });
  }
  finish();
  return best;
}
