const lineWidth = 76;
let segmenter: Intl.Segmenter | undefined;

function wordsOf(text: string) {
  segmenter ??= new Intl.Segmenter('zh-Hans', { granularity: 'word' });
  return segmenter.segment(text);
}

function unitsOf(char: string) {
  return char.codePointAt(0)! > 0x2e7f ? 2 : 1;
}

/** The outline needs only the minimum line count, not the actual breakpoints. */
export function presentationLineCount(text: string) {
  let lines = 0;
  let width = 0;
  for (const char of text.trim()) {
    const units = unitsOf(char);
    if (width + units > lineWidth) {
      lines++;
      width = 0;
    }
    width += units;
  }
  return lines + Number(width > 0);
}

function breakCosts(text: string, chars: string[]) {
  const costs = new Uint32Array(chars.length + 1);
  costs.fill(20000);
  let offset = 0;
  for (const { segment } of wordsOf(text)) {
    // Word boundaries are UTF-16 offsets. Count code points instead, like the
    // width budget, so a supplementary character never offsets later cuts.
    const start = offset;
    offset += Array.from(segment).length;
    if (start === 0) continue;
    const previous = chars[start - 1];
    const next = chars[start];
    if (/^[，。、；：！？”’）】》,.;:!?%)\]]$/u.test(next) || /[“‘（【《(\[]/u.test(previous))
      costs[start] = 40000;
    else if (/\s/u.test(next)) costs[start] = 400;
    else if (/\s|[。！？；.!?]/u.test(previous)) costs[start] = 0;
    else if (/[，、,：:]/u.test(previous)) costs[start] = 20;
    else if (
      (/[\dA-Za-z]/u.test(previous) && /[-/.]/u.test(next)) ||
      (/[-/.]/u.test(previous) && /[\dA-Za-z]/u.test(next))
    )
      costs[start] = 12000;
    else costs[start] = 150;
  }
  costs[chars.length] = 0;
  return costs;
}

/** Among all wraps with the fewest lines choose the most even one, preferring
 * whole words and keeping punctuation with its sentence. Each candidate spans
 * at most one line. The page budget always takes precedence. */
export function presentationLines(text: string): string[] {
  const value = text.trim();
  if (!value) return [];
  if (presentationLineCount(value) === 1) return [value];
  const chars = Array.from(value);
  const breaks = breakCosts(value, chars);
  const lines = new Uint32Array(chars.length + 1);
  const next = new Uint32Array(chars.length);
  const cost = new Float64Array(chars.length + 1);
  for (let start = chars.length - 1; start >= 0; start--) {
    let width = 0;
    for (let end = start + 1; end <= chars.length; end++) {
      width += unitsOf(chars[end - 1]);
      if (width > lineWidth) break;
      const count = 1 + lines[end];
      const penalty = cost[end] + breaks[end] + (lineWidth - width) ** 2;
      if (!next[start] || count < lines[start] || (count === lines[start] && penalty < cost[start])) {
        lines[start] = count;
        cost[start] = penalty;
        next[start] = end;
      }
    }
  }
  const result: string[] = [];
  for (let start = 0; start < chars.length; start = next[start])
    result.push(chars.slice(start, next[start]).join('').trim());
  return result;
}

/** Prefer breakpoints between words. A single Han modifier or particle can
 * be a separate dictionary token, but reads awkwardly stranded at the edge.
 * Keep each text box a single editable paragraph, including after revisions. */
function balancedHanSize(text: string, w: number, h: number, preferred: number) {
  if (preferred < 20 || !/^\p{Script=Han}{7,42}[。！？]?$/u.test(text)) return;
  const chars = Array.from(text);
  const length = chars.length;
  if (length + 0.18 <= (w * 72) / preferred || (preferred * 2 * 1.42 > h * 72 && preferred < 34)) return;
  const words = wordsOf(text);
  let end = 0;
  const boundaries = new Set<number>([0]);
  for (const word of words) {
    end += Array.from(word.segment).length;
    boundaries.add(end);
  }
  let best: number | undefined;
  let cost = Infinity;
  const maximum = preferred >= 34 ? Math.min(64, Math.round(preferred * 1.25)) : Math.round(preferred * 1.08);
  for (let size = maximum; size >= Math.ceil(preferred * 0.8); size--) {
    const capacity = (w * 72) / size;
    const columns = Math.floor(capacity);
    const lines = Math.ceil(length / columns);
    if (lines * size * 1.42 > h * 72 || lines > 4) continue;
    // Leave room for rounding and small differences between text engines.
    const fraction = capacity - columns;
    if (lines > 1 && (fraction < 0.24 || fraction > 0.8)) continue;
    if (lines === 1 && length > capacity - 0.18) continue;
    let score = Math.abs(preferred - size) / preferred + lines * 0.3;
    for (let i = columns; i < length; i += columns) {
      if (!boundaries.has(i)) score += 1;
      if (boundaries.has(i - 1) && /[全各每与和及从将把用为对在至再新]/u.test(chars[i - 1])) score += 0.85;
      if (/[的了着过。！？]/u.test(chars[i])) score += 1;
      if (boundaries.has(i - 1) && boundaries.has(i + 1)) score += 0.18;
    }
    const last = length - (lines - 1) * columns;
    if (lines > 1) score += 0.26 * (1 - last / columns) + (last < 3 ? 0.6 : 0);
    if (score < cost) {
      cost = score;
      best = size;
    }
  }
  return best;
}

/** Estimate a safe point size for a single editable paragraph. Keep short
 * trailing fragments with the previous line where a modest size change fits. */
export function slideTextSize(text: string, w: number, h: number, preferred: number) {
  const balanced = balancedHanSize(text, w, h, preferred);
  if (balanced) return balanced;
  const units = Array.from(text).reduce(
    (sum, c) => sum + (/[A-ZMW]/.test(c) ? 0.8 : /[\x20-\x7e]/.test(c) ? 0.56 : 1.02),
    0
  );
  let best: number | undefined;
  for (let size = preferred; size >= Math.min(14, preferred); size--) {
    const capacity = Math.floor((w * 72) / size);
    const lines = Math.floor((h * 72) / (size * 1.42));
    if (capacity < 1 || lines < 1 || units > capacity * lines - (lines > 1 ? lines : 0)) continue;
    if (best === undefined) best = size;
    if (size < 0.8 * best) break;
    const rest = units % capacity;
    if (units <= capacity || rest === 0 || rest > Math.min(4, capacity * 0.32)) return size;
  }
  return best;
}
