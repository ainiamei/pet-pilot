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
