import * as fs from 'node:fs';
import type { OcrTextBlock, WindowText } from '../drivers/osDriver';

export function attachmentVersion(filePath: string): string | undefined {
  try {
    const info = fs.statSync(filePath, { bigint: true });
    if (info.isFile()) {
      return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
    }
  } catch {
    return;
  }
}

export interface DraftRegion {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export function inDraftRegion(block: OcrTextBlock, region: DraftRegion): boolean {
  return block.x >= region.left && block.x < region.right && block.y >= region.top && block.y < region.bottom;
}

// Include even ignored toolbar glyphs so the native driver can detect an added
// line between the last observation and the actual click or keystroke.
export function draftEvidence(frame: WindowText, region: DraftRegion) {
  return {
    ...region,
    texts: frame.blocks.filter((block) => inDraftRegion(block, region)).map((block) => block.text)
  };
}

function readingOrder(blocks: OcrTextBlock[]): OcrTextBlock[] {
  return [...blocks].sort((a, b) => (Math.abs(a.y - b.y) < Math.min(a.h, b.h) / 2 ? a.x - b.x : a.y - b.y));
}

function comparableText(value: string): string {
  return value.normalize('NFC').trim().replace(/\s+/gu, ' ');
}

// OCR may split a wrapped word or omit a space at a line boundary. Never infer
// the rest from a prefix, or strip punctuation, signs, or case from the body.
function matchesContent(ordered: OcrTextBlock[], text: string): boolean {
  const expected = comparableText(text);
  if (!expected || !ordered.length) return false;
  let offset = 0;
  for (const block of ordered) {
    if (!(block.confidence >= 0.72)) return false;
    const part = comparableText(block.text);
    if (expected[offset] === ' ') offset++;
    if (!part || !expected.startsWith(part, offset)) return false;
    offset += part.length;
  }
  return offset === expected.length;
}

export function exactDraft(blocks: OcrTextBlock[], text: string): boolean {
  return matchesContent(readingOrder(blocks), text);
}

export function exactFileDraft(blocks: OcrTextBlock[], name: string): boolean {
  const ordered = readingOrder(blocks);
  const last = ordered.at(-1);
  if (
    ordered.length > 1 &&
    last &&
    last.confidence >= 0.8 &&
    /^\d+(?:\.\d+)?\s*(?:[KMGT]?i?B|字节)$/iu.test(last.text.trim())
  ) {
    ordered.pop();
  }
  return matchesContent(ordered, name);
}

const failureStatus =
  /^(?:[!！]|发送失败|发送中[.…。]*|未发送|重新发送|重发|上传失败|上传中[.…。]*|failed to send|not sent|sending[. …]*|retry)$/iu;

// A prior matching bubble may still be visible. Callers compare the number in
// the same conversation before and after dispatch, including on recovery.
export function countOutgoing(
  frame: WindowText,
  editorTop: number,
  text: string,
  attachment = false
): number {
  const visible = frame.blocks.filter(
    (block) => block.y > frame.y + 72 && block.y < editorTop && block.x > frame.x + frame.width * 0.4
  );
  const statuses = visible.filter((block) => failureStatus.test(block.text.trim()));
  const lines = readingOrder(visible.filter((block) => !statuses.includes(block)));
  const expected = comparableText(text);
  let count = 0;
  for (let start = 0; start < lines.length; start++) {
    const first = lines[start];
    if (first.x + first.w / 2 < frame.x + frame.width * 0.7) continue;
    if (!expected.startsWith(comparableText(first.text))) continue;
    const group = [first];
    for (let i = start + 1; i < lines.length && group.length < 32; i++) {
      const last = group[group.length - 1];
      const next = lines[i];
      const gap = next.y - last.y;
      if (
        gap < Math.min(next.h, last.h) / 2 ||
        gap > Math.max(next.h, last.h) * 1.45 ||
        Math.abs(next.x - next.w / 2 - (first.x - first.w / 2)) > 12
      )
        break;
      group.push(next);
    }
    if (!(attachment ? exactFileDraft(group, expected) : matchesContent(group, expected))) continue;
    const last = group[group.length - 1];
    if (statuses.some((block) => block.y >= first.y - 28 && block.y <= last.y + 28)) continue;
    count++;
    start += group.length - 1;
  }
  return count;
}
