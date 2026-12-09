import * as fs from 'node:fs';
import * as path from 'node:path';

export interface InteractiveCanvasArgs {
  title: string;
  html: string;
  summary?: string;
  fileName?: string;
}

export interface InteractiveCanvasResult {
  ok: boolean;
  filePath?: string;
  title: string;
  text: string;
}

const DISALLOWED_CANVAS_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /<script[^>]+src\s*=/i, reason: '禁止加载外部脚本链接（必须 100% 离线自包含）' },
  { re: /<iframe\b/i, reason: '禁止嵌套 iframe' },
  { re: /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|navigator\.sendBeacon)\s*\(/i, reason: '禁止发起网络请求' },
  { re: /\b(?:document\.cookie|localStorage|sessionStorage|indexedDB)\b/i, reason: '禁止访问浏览器持久化存储或 Cookie' },
  { re: /\b(?:window\.open|window\.top|window\.parent\.pilotAPI)\b/i, reason: '禁止弹窗或访问宿主窗口 API' },
  { re: /\beval\s*\(|new\s+Function\s*\(/i, reason: '禁止动态 eval 执行' }
];

export function validateInteractiveCanvasHtml(rawHtml: string): { safe: boolean; reason?: string } {
  const html = String(rawHtml || '').trim();
  if (!html) return { safe: false, reason: 'HTML 内容为空。' };
  if (html.length > 120_000) return { safe: false, reason: '交互画布内容超过 120KB 限制。' };
  for (const rule of DISALLOWED_CANVAS_PATTERNS) {
    if (rule.re.test(html)) {
      return { safe: false, reason: `交互画布安全策略拦截：${rule.reason}。` };
    }
  }
  return { safe: true };
}

function escapeHtmlAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Wraps an agent-generated interactive HTML snippet in a strict CSP sandbox document
 * with modern dark/light adaptive styling and zero external network permissions.
 */
export function wrapSandboxedCanvasDocument(title: string, rawHtml: string): string {
  const cleanTitle = escapeHtmlAttr(title.trim() || 'PetPilot 交互画布');
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:;">`;
  const trimmed = rawHtml.trim();

  if (/<!doctype\s+html/i.test(trimmed) || /<html[\s>]/i.test(trimmed)) {
    // Inject strict CSP meta right after <head> (or prepend if no <head>)
    if (/<head[\s>]/i.test(trimmed)) {
      return trimmed.replace(/<head([^>]*)>/i, `<head$1>\n  ${cspMeta}\n  <title>${cleanTitle}</title>`);
    }
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">${cspMeta}<title>${cleanTitle}</title></head><body>${trimmed}</body></html>`;
  }

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  ${cspMeta}
  <title>${cleanTitle}</title>
  <style>
    :root {
      color-scheme: dark light;
      --bg: #0f172a;
      --card: #1e293b;
      --text: #f1f5f9;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --border: rgba(148, 163, 184, 0.22);
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f8fafc;
        --card: #ffffff;
        --text: #0f172a;
        --muted: #64748b;
        --accent: #0284c7;
        --border: rgba(15, 23, 42, 0.12);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 16px;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 14px 16px;
      margin-bottom: 12px;
    }
    button, input, select {
      font: inherit;
      color: var(--text);
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 6px 10px;
    }
    button { cursor: pointer; }
    button.primary { background: var(--accent); color: #fff; border-color: transparent; font-weight: 600; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
    th { color: var(--muted); font-weight: 600; }
  </style>
</head>
<body>
${trimmed}
</body>
</html>`;
}

export async function executeInteractiveCanvasTool(
  args: InteractiveCanvasArgs,
  workspaceDir: string
): Promise<InteractiveCanvasResult> {
  const title = String(args.title || '交互式分析看板').trim();
  const check = validateInteractiveCanvasHtml(args.html);
  if (!check.safe) {
    return { ok: false, title, text: check.reason || '交互画布安全校验未通过。' };
  }

  const slug = String(args.fileName || title)
    .replace(/\.petpilot-app\.html$/i, '')
    .replace(/\.html?$/i, '')
    .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32) || `canvas_${Date.now().toString(36)}`;

  const targetDir = workspaceDir && fs.existsSync(workspaceDir) ? workspaceDir : process.cwd();
  fs.mkdirSync(targetDir, { recursive: true });
  const filePath = path.join(targetDir, `${slug}.petpilot-app.html`);
  const documentHtml = wrapSandboxedCanvasDocument(title, args.html);
  fs.writeFileSync(filePath, documentHtml, 'utf-8');

  return {
    ok: true,
    filePath,
    title,
    text: `✨ 已在对话内渲染安全沙箱交互画布「${title}」（已保存至 \`${filePath}\`）。用户可直接在对话卡片中交互操作、调参试算或点击全屏展开。${args.summary ? `\n摘要：${args.summary}` : ''}`
  };
}
