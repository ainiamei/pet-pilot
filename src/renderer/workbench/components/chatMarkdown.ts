import { marked } from 'marked';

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

export function parseStreamingMarkdown(raw: string): { thinkText: string; html: string } {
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

  const html = marked.parse(body, { async: false });
  return { thinkText, html };
}
