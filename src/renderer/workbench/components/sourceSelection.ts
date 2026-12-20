import type { SourceQuote } from '../../../shared/sourceQuote';
import type { SourcePreviewResult } from '../../../shared/sourceReference';

type Page = Extract<SourcePreviewResult, { ok: true }>;
export type CodeSpan = Pick<SourceQuote, 'line' | 'endLine' | 'startColumn' | 'endColumn'>;

function position(pane: HTMLElement, page: Page, node: Node, offset: number) {
  const rows = pane.firstElementChild;
  if (!rows || !pane.contains(node)) return;
  // Select All and selections ending between blocks provide child indexes.
  if (node === pane || node === rows) {
    const index = node === pane && offset ? page.lines.length : offset;
    return index === page.lines.length
      ? { line: page.firstLine + index - 1, column: page.lines[index - 1].length + 1 }
      : { line: page.firstLine + index, column: 1 };
  }
  const element = node instanceof Element ? node : node.parentElement;
  const row = element?.closest<HTMLElement>('.source-line');
  if (!row || row.parentElement !== rows) return;
  const line = Number(row.dataset.line);
  const text = page.lines[line - page.firstLine];
  if (text === undefined || row.textContent !== text) return;

  // Measure only the row's text, excluding the CSS line number and the BR used for empty rows.
  const prefix = pane.ownerDocument.createRange();
  prefix.selectNodeContents(row);
  prefix.setEnd(node, offset);
  return { line, column: prefix.toString().length + 1 };
}

/** Undefined means no selection. A mixed or invalid selection must never fall back to more code. */
export function sourceSelection(pane: HTMLElement, page: Page): CodeSpan | null | undefined {
  const selection = pane.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return;
  const range = selection.getRangeAt(0);
  if (!range.intersectsNode(pane)) {
    return pane.closest('dialog')?.contains(range.commonAncestorContainer) ? null : undefined;
  }
  if (selection.rangeCount !== 1) return null;
  const start = position(pane, page, range.startContainer, range.startOffset);
  const end = position(pane, page, range.endContainer, range.endOffset);
  if (!start || !end || (start.line === end.line && start.column >= end.column)) return null;
  return { line: start.line, endLine: end.line, startColumn: start.column, endColumn: end.column };
}
