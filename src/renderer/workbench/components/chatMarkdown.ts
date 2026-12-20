import { marked } from 'marked';
import { markdownBody } from '../../../shared/markdownBody';
import type { SourceReference } from '../../../shared/sourceReference';

export function isPreviewableBlock(lang: string, text: string): 'html' | 'svg' | 'mermaid' | null {
  const l = (lang || '').toLowerCase().trim();
  if (l === 'html' || l === 'htm') return 'html';
  if (l === 'svg') return 'svg';
  if (l === 'mermaid') return 'mermaid';
  const trimmed = text.trim();
  if (/^<!doctype html/i.test(trimmed) || /^<html[\s>]/i.test(trimmed)) return 'html';
  if (/^<svg[\s>]/i.test(trimmed)) return 'svg';
  return null;
}

function escapeText(text: string) {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function createRenderer(references: readonly SourceReference[], tableAction: (hasRows: boolean) => string) {
  const sources = new Map(references.filter((ref) => !ref.logId).map((ref) => [ref.target, ref]));
  function button(ref: SourceReference, label: string) {
    const title = escapeText(ref.path + ':' + ref.line + (ref.endLine > ref.line ? '-' + ref.endLine : ''));
    return `<button type="button" class="source-link" data-source-id="${escapeText(ref.id)}" title="${title}" aria-haspopup="dialog">${label}</button>`;
  }
  const customRenderer = new marked.Renderer();
  const defaultTable = customRenderer.table;
  customRenderer.table = function (token) {
    const body = defaultTable.call(this, token);
    const hasData =
      token.header.some((cell) => cell.text.trim()) &&
      token.rows.some((row) => row.some((cell) => cell.text.trim()));
    return `<div class="md-table-block">
      <div class="md-table-actions">
        <button type="button" class="copy-table-btn" aria-live="polite" title="复制为可粘贴到电子表格的行和列">复制表格</button>
        ${tableAction(hasData)}
      </div>
      <div class="md-table-scroll" role="region" aria-label="表格内容" tabindex="0">${body}</div>
    </div>`;
  };
  let inLink = false;
  const defaultCodeSpan = customRenderer.codespan;
  customRenderer.codespan = function (token) {
    const ref = !inLink && sources.get(token.text);
    return ref ? button(ref, escapeText(token.text)) : defaultCodeSpan.call(this, token);
  };
  // Local image previews use the separate, validated artifact flow.
  const defaultImage = customRenderer.image;
  customRenderer.image = function (token) {
    return /^(?:https?:\/\/|data:image\/(?:png|jpe?g|webp|gif);base64,)/i.test(token.href)
      ? defaultImage.call(this, token)
      : escapeText(token.text);
  };
  customRenderer.html = ({ text }) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const defaultLinkRenderer = customRenderer.link;
  customRenderer.link = function (token) {
    inLink = true;
    try {
      const ref = sources.get(token.href);
      if (ref) return button(ref, this.parser.parseInline(token.tokens) || escapeText(ref.path));
      if (!/^(https?:\/\/|#)/i.test(token.href)) return this.parser.parseInline(token.tokens);
      return defaultLinkRenderer.call(this, token);
    } finally {
      inLink = false;
    }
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

  return customRenderer;
}

export function parseStreamingMarkdown(
  raw: string,
  references: readonly SourceReference[] = [],
  enableExcel = false
) {
  const { body, thinkText } = markdownBody(raw || '');

  // Count every rendered table, including empty ones, to preserve the Markdown
  // document order used by the exporter. Never infer a target from cell text.
  let tableCount = 0;
  let hasEmptyTable = false;
  function tableAction(hasRows: boolean) {
    const index = tableCount++;
    if (!hasRows) hasEmptyTable = true;
    if (!enableExcel || !hasRows) return '';
    return `<button type="button" class="save-table-btn" data-table-index="${index}" aria-label="保存 Excel（第 ${index + 1} 张表）" title="仅将这张表保存为 Excel 工作簿">保存 Excel</button>`;
  }
  const html = marked.parse(body, {
    async: false,
    gfm: true,
    breaks: true,
    renderer: createRenderer(references, tableAction)
  });
  return { thinkText, html, tableCount, hasEmptyTable };
}
