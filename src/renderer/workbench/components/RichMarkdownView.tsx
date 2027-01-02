import type { DeliveryLink } from '../../../shared/deliveryLinks';
import React, { useLayoutEffect, useMemo, useRef } from 'react';
import { parseStreamingMarkdown, isPreviewableBlock } from '../../../shared/chatMarkdown';
import { copyText } from '../../shared/copyText';
import { hasTextSelection, useSelectableText } from './textSelection';
import type { SourceReference } from '../../../shared/sourceReference';
import './chatTable.css';

// Read the displayed table (which may be paused during streaming), preserving
// its column boundaries. Spreadsheet programs should treat formulas as text.
function cellText(cell: HTMLTableCellElement) {
  const value = cell.innerText.replace(/[\t\r\n]+/g, ' ').trim();
  return /^[=+@-]/.test(value) && !/^[+-]?\d+(?:\.\d+)?$/.test(value) ? "'" + value : value;
}

export interface PreviewArtifact {
  title: string;
  lang: 'html' | 'svg' | 'mermaid';
  code: string;
}

export interface TableExport {
  save: (tableIndex: number) => Promise<void>;
  onWorkbookSize: (tableCount: number) => void;
}

export function extractLatestArtifact(raw: string): PreviewArtifact | null {
  if (!raw) return null;
  const regex = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  let found: PreviewArtifact | null = null;
  while ((match = regex.exec(raw)) !== null) {
    const kind = isPreviewableBlock(match[1], match[2]);
    if (kind && match[2].trim().length > 16) {
      found = {
        title: `${kind.toUpperCase()} 交互作品`,
        lang: kind,
        code: match[2].trim()
      };
    }
  }
  return found;
}

export const RichMarkdownView: React.FC<{
  text: string;
  files?: readonly string[];
  onFile?: (link: DeliveryLink) => void;
  references?: SourceReference[];
  onSource?: (ref: SourceReference) => void;
  onOpenPreview?: (artifact: PreviewArtifact) => void;
  tableExport?: TableExport;
}> = ({ text, references, files, onFile, onSource, onOpenPreview, tableExport }) => {
  const container = useRef<HTMLDivElement>(null);
  const enableExcel = Boolean(tableExport);
  const rendered = useMemo(
    () => ({ text, ...parseStreamingMarkdown(text, references, enableExcel, files) }),
    [text, references, enableExcel, files]
  );
  // A selection can pin the old DOM past the last streaming update. Keep its
  // exact source with it, even if two versions produce the same HTML.
  const { visible } = useSelectableText(container, rendered);
  const { html, thinkText } = visible;
  const paused = visible.text !== text || html !== rendered.html || thinkText !== rendered.thinkText;
  const markup = useMemo(() => ({ __html: html }), [html]);
  const onWorkbookSize = tableExport?.onWorkbookSize;
  const workbookSize = paused || visible.hasEmptyTable ? 0 : visible.tableCount;
  useLayoutEffect(() => {
    onWorkbookSize?.(workbookSize);
  }, [onWorkbookSize, workbookSize]);

  const handleContainerClick = async (e: React.MouseEvent<HTMLDivElement>) => {
    if (!(e.target instanceof Element)) return;
    const target = e.target;
    const delivery = target.closest<HTMLAnchorElement>('a.delivery-link');
    if (delivery) {
      e.preventDefault();
      const link = visible.links[Number(delivery.dataset.delivery)];
      if (link && (!e.detail || !hasTextSelection(e.currentTarget))) onFile?.(link);
      return;
    }
    const source = target.closest<HTMLButtonElement>('button.source-link');
    if (source) {
      const ref = references?.find((item) => !item.logId && item.id === source.dataset.sourceId);
      if (ref && (e.detail === 0 || !hasTextSelection(e.currentTarget))) onSource?.(ref);
      return;
    }

    const previewBtn = target.closest('.preview-code-btn') as HTMLButtonElement | null;
    if (previewBtn && onOpenPreview) {
      const code = decodeURIComponent(previewBtn.dataset.code || '');
      const kind = (previewBtn.dataset.kind as 'html' | 'svg' | 'mermaid') || 'html';
      onOpenPreview({
        title: `${kind.toUpperCase()} 实时预览`,
        lang: kind,
        code
      });
      return;
    }

    const saveTable = target.closest<HTMLButtonElement>('button.save-table-btn');
    if (saveTable) {
      if (paused || !tableExport || saveTable.ariaBusy === 'true') return;
      const index = Number(saveTable.dataset.tableIndex);
      if (!Number.isInteger(index) || index < 0 || index >= visible.tableCount) return;
      saveTable.ariaBusy = 'true';
      try {
        await tableExport.save(index);
      } finally {
        saveTable.ariaBusy = null;
      }
      return;
    }

    const tableButton = target.closest<HTMLButtonElement>('.copy-table-btn');
    if (tableButton) {
      const table = tableButton.closest('.md-table-block')?.querySelector('table');
      if (!table) return;
      const rows = Array.from(table.rows, (row) => Array.from(row.cells, cellText).join('\t'));
      try {
        await copyText(rows.join('\n'));
        tableButton.textContent = '已复制';
      } catch {
        tableButton.textContent = '复制失败';
      }
      setTimeout(() => {
        tableButton.textContent = '复制表格';
      }, 1500);
      return;
    }

    const copyBtn = target.closest('.copy-code-btn') as HTMLButtonElement | null;
    if (copyBtn) {
      const code = decodeURIComponent(copyBtn.dataset.code || '');
      try {
        await copyText(code);
        copyBtn.textContent = '✅ 已复制';
      } catch {
        copyBtn.textContent = '复制失败';
      }
      setTimeout(() => {
        copyBtn.textContent = '📋 复制代码';
      }, 1500);
      return;
    }

    const anchor = target.closest('a') as HTMLAnchorElement | null;
    if (anchor && e.detail > 0 && hasTextSelection(anchor)) {
      e.preventDefault();
      return;
    }
    if (anchor && anchor.href && /^https?:\/\//i.test(anchor.href)) {
      e.preventDefault();
      window.pilotAPI?.openExternalUrl(anchor.href);
    }
  };

  return (
    <div ref={container}>
      {thinkText && (
        <details className="think-details">
          <summary>💭 模型思考推理过程（点击展开）</summary>
          <div style={{ marginTop: 6, whiteSpace: 'pre-wrap' }}>{thinkText}</div>
        </details>
      )}
      {html && (
        <div
          className="md-content"
          data-paused={paused || undefined}
          onClick={handleContainerClick}
          dangerouslySetInnerHTML={markup}
        />
      )}
      {paused && (
        <button
          type="button"
          className="link-btn resume-markdown"
          onClick={() => {
            container.current?.ownerDocument.getSelection()?.removeAllRanges();
          }}
        >
          取消选区，显示最新内容
        </button>
      )}
    </div>
  );
};
