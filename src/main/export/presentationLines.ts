/** The outline and the PowerPoint writer must budget the same number of physical lines. */
export function presentationLines(text: string): string[] {
  const lines: string[] = [];
  let line = '';
  let used = 0;
  for (const char of text) {
    const units = char.codePointAt(0)! > 0x2e7f ? 2 : 1;
    if (used + units > 76) {
      lines.push(line.trimEnd());
      line = '';
      used = 0;
    }
    line += char;
    used += units;
  }
  if (line.trim()) lines.push(line.trim());
  return lines;
}

/** Prefer breakpoints between words. A single Han modifier or particle can
 * be a separate dictionary token, but reads awkwardly stranded at the edge.
 * Keep each text box a single editable paragraph, including after revisions. */
function balancedHanSize(text: string, w: number, h: number, preferred: number) {
  if (preferred < 20 || !/^\p{Script=Han}{7,42}[。！？]?$/u.test(text)) return;
  const chars = Array.from(text);
  const length = chars.length;
  if (length + 0.18 <= (w * 72) / preferred || (preferred * 2 * 1.42 > h * 72 && preferred < 34)) return;
  const words = new Intl.Segmenter('zh-Hans', { granularity: 'word' }).segment(text);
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
