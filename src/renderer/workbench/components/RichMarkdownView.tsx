import React, { useMemo, useRef } from 'react';
import { marked } from 'marked';
import { copyText } from '../../shared/copyText';
import { useSelectableText } from './textSelection';

export interface PreviewArtifact {
  title: string;
  lang: 'html' | 'svg' | 'mermaid';
  code: string;
}

function isPreviewableBlock(lang: string, text: string): 'html' | 'svg' | 'mermaid' | null {
  const l = (lang || '').toLowerCase().trim();
  if (l === 'html' || l === 'htm') return 'html';
  if (l === 'svg') return 'svg';
  if (l === 'mermaid') return 'mermaid';
  const trimmed = text.trim();
  if (/^<!doctype html/i.test(trimmed) || /^<html[\s>]/i.test(trimmed)) return 'html';
  if (/^<svg[\s>]/i.test(trimmed)) return 'svg';
  return null;
}

const customRenderer = new marked.Renderer();
customRenderer.html = ({ text }) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const defaultLinkRenderer = customRenderer.link;
customRenderer.link = function (token) {
  if (!/^(https?:\/\/|#)/i.test(token.href)) return this.parser.parseInline(token.tokens);
  return defaultLinkRenderer.call(this, token);
};
customRenderer.code = ({ text, lang }) => {
  const safeLang = (lang || 'text').replace(/[^a-zA-Z0-9_+-]/g, '');
  const escaped = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const encodedRaw = encodeURIComponent(text);
  const previewKind = isPreviewableBlock(safeLang, text);
  const previewBtn = previewKind
    ? `<button type="button" class="link-btn preview-code-btn" data-kind="${previewKind}" data-code="${encodedRaw}" style="margin-right:10px;color:#34d399;font-weight:700">🎨 在预览舱运行</button>`
    : '';

  return `
    <div class="md-code-block">
      <div class="md-code-top">
        <span>${safeLang || 'code'}</span>
        <div>
          ${previewBtn}
          <button type="button" class="link-btn copy-code-btn" data-code="${encodedRaw}">📋 复制代码</button>
        </div>
      </div>
      <pre class="md-code-pre"><code>${escaped}</code></pre>
    </div>
  `;
};

marked.use({
  gfm: true,
  breaks: true,
  renderer: customRenderer
});

function parseStreamingMarkdown(raw: string): { thinkText: string; html: string } {
  let body = raw || '';
  let thinkText = '';

  const closedThink = body.match(/<think>([\s\S]*?)<\/think>/i);
  if (closedThink) {
    thinkText = closedThink[1].trim();
    body = body.replace(closedThink[0], '').trim();
  } else if (body.includes('<think>')) {
    const idx = body.indexOf('<think>');
    thinkText = body.slice(idx + 7).trim();
    body = body.slice(0, idx).trim();
  }

  const fenceMatches = body.match(/```/g);
  if (fenceMatches && fenceMatches.length % 2 === 1) {
    body += '\n```';
  }

  const html = marked.parse(body, { async: false }) as string;
  return { thinkText, html };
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
