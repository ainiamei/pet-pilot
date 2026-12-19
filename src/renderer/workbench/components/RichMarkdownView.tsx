import React, { useMemo, useRef } from 'react';
import { parseStreamingMarkdown, isPreviewableBlock } from './chatMarkdown';
import { copyText } from '../../shared/copyText';
import { useSelectableText } from './textSelection';

export interface PreviewArtifact {
  title: string;
  lang: 'html' | 'svg' | 'mermaid';
  code: string;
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
  onOpenPreview?: (artifact: PreviewArtifact) => void;
}> = ({ text, onOpenPreview }) => {
  const container = useRef<HTMLDivElement>(null);
  const visible = useSelectableText(container, text);
  const { thinkText, html } = useMemo(() => parseStreamingMarkdown(visible), [visible]);
  const markup = useMemo(() => ({ __html: html }), [html]);

  const handleContainerClick = async (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;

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
      {html && <div className="md-content" onClick={handleContainerClick} dangerouslySetInnerHTML={markup} />}
      {visible !== text && (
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
