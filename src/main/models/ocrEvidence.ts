import type { Page } from 'tesseract.js';
import { hasConflictingImageDigits } from './imageDigits';

const limit = 12_000;
function confident(value: unknown, scale: number) {
  return typeof value === 'number' && Number.isFinite(value) && value >= scale * 0.8 && value <= scale;
}
const groups = (text: string) => (text.match(/[0-9０-９]+/gu) ?? []).join('\n');

function evidence(text: string, trusted: string[], complete: boolean, count?: number) {
  const numbers = groups(text);
  const reliable = trusted.filter((value) => /[0-9０-９]/u.test(value)).join('\n');
  // Keep the source boundaries. Removing weak words could turn 72 49 into
  // 7249 or leave a different number looking like the only candidate.
  if (complete && text.length < limit && numbers && numbers === groups(reliable)) return text;
  // Clear contradictory readings must survive even a weak page average.
  if (!hasConflictingImageDigits(count, reliable)) return '';
  if (reliable.length < limit) return reliable;
  // A long report can be shortened only at whole, distinct candidate boundaries.
  const candidates = groups(reliable)
    .split('\n')
    .filter((group) => group.length === count);
  const first = candidates[0];
  const other = candidates.find((group) => hasConflictingImageDigits(count, first + '\n' + group));
  return other ? first + '\n' + other : '';
}

export function offlineDigitEvidence(page: Pick<Page, 'blocks' | 'confidence' | 'text'>, count?: number) {
  const trusted: string[] = [];
  for (const block of page.blocks ?? []) {
    for (const paragraph of block.paragraphs) {
      for (const line of paragraph.lines) {
        for (const word of line.words) {
          if (!confident(word.confidence, 100)) continue;
          if (word.symbols?.some((symbol) => !confident(symbol.confidence, 100))) continue;
          trusted.push(word.text);
        }
      }
    }
  }
  return evidence(page.text.trim(), trusted, confident(page.confidence, 100), count);
}

export function nativeDigitEvidence(blocks: unknown, count: number) {
  if (!Array.isArray(blocks)) return '';
  const text: string[] = [];
  const trusted: string[] = [];
  // The native driver caps each result at 90 items and each item at 80
  // characters without reporting truncation. Exact matches must stay below both.
  let complete = blocks.length < 90;
  for (const block of blocks) {
    if (typeof block?.text !== 'string') return '';
    text.push(block.text);
    if (block.text.length >= 80) complete = false;
    else if (confident(block.confidence, 1)) trusted.push(block.text);
  }
  return evidence(text.join('\n'), trusted, complete, count);
}
