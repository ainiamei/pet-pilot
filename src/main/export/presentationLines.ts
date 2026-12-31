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

/** Estimate a safe point size for a single editable paragraph. Keep short
 * trailing fragments with the previous line where a modest size change fits. */
export function slideTextSize(text: string, w: number, h: number, preferred: number) {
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
