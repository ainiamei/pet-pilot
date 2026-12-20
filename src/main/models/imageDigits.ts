// Convert only full-width digits. Unicode compatibility normalization can turn
// unrelated symbols (superscripts, circled list numbers) into valid identifiers.
function normalizeDigits(text: string) {
  return text.replace(/[０-９]/gu, (digit) => String(digit.charCodeAt(0) - 0xff10));
}

export function hasConflictingImageDigits(count: number | undefined, recognized: string): boolean {
  if (!count) return false;
  const groups = normalizeDigits(recognized).match(/[0-9]+/g) ?? [];
  return new Set(groups.filter((group) => group.length === count)).size > 1;
}

const uncertain =
  /[?？�…]|无法|不(?:确定|清|明|能|一定)|未(?:能|知|确认)|可能|疑似|也许|大概|似乎|猜|模糊|请核对|\b(?:possibly|probably|maybe|might|could|unclear|unsure|uncertain|cannot|not|guess|illegible|ambiguous)\b/iu;

/** A single independent identifier, never digits carved out of a longer value. */
export function exactImageDigits(count: number | undefined, recognized: string): string | undefined {
  if (!count || recognized.length >= 12000 || uncertain.test(recognized)) return;
  const text = normalizeDigits(recognized);
  const groups = text.match(/[0-9]+/g) ?? [];
  const [value] = groups;
  if (!value || value.length !== count || groups.some((group) => group !== value)) return;
  // A date, time, amount or composite code may contain an otherwise correct-width part.
  if (
    /[\p{Script=Latin}\p{N}_+/$￥¥€£%-]\d|\d[\p{Script=Latin}\p{N}_/%‰年月日元-]|\d\s*[:.,，/–-]\s*\d/u.test(
      text.replace(/[0-9]+/g, '0')
    )
  )
    return;
  if (/(?:日期|年份|金额|总价|时间|\b(?:date|year|amount|price|time))\s*[:：=]?\s*\d/iu.test(text)) return;
  return value;
}
