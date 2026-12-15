import type { TokenUsage } from '../../shared/types';
import type { HeadlessAgentEvent } from './headlessAgentEngine';

export interface ReplayThreadInput {
  id: string;
  title?: string;
  cwd?: string;
  model?: string;
  sandboxMode?: string;
  createdAt?: number | string;
  updatedAt?: number | string;
  messages: Array<Record<string, any>>;
  usage?: Partial<TokenUsage>;
  events?: HeadlessAgentEvent[];
}

function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderDiffOrPre(text: string): string {
  const lines = String(text || '').split(/\r?\n/);
  const looksLikeDiff = lines.some((l) => l.startsWith('@@ ') || l.startsWith('+++ ') || l.startsWith('*** Update File:'));
  if (!looksLikeDiff) {
    return `<pre class="code-block">${escapeHtml(text)}</pre>`;
  }
  const rendered = lines
    .map((line) => {
      const esc = escapeHtml(line);
      if (line.startsWith('+') && !line.startsWith('+++')) return `<span class="diff-add">${esc}</span>`;
      if (line.startsWith('-') && !line.startsWith('---')) return `<span class="diff-del">${esc}</span>`;
      if (line.startsWith('@@') || line.startsWith('*** ')) return `<span class="diff-hunk">${esc}</span>`;
      return `<span>${esc}</span>`;
    })
    .join('\n');
  return `<pre class="code-block diff-block">${rendered}</pre>`;
}

/**
 * Generates a self-contained, zero-external-dependency, offline-openable HTML replay report
 * with collapsible thinking blocks, tool call traces, colored diffs, and token/USD cost attribution.
 */
export function renderInteractiveHtmlReplay(input: ReplayThreadInput): string {
  const title = input.title || input.id || 'PetPilot Session Replay';
  const promptTok = Number(input.usage?.promptTokens || 0);
  const compTok = Number(input.usage?.completionTokens || 0);
  const totalTok = Number(input.usage?.totalTokens || promptTok + compTok);
  const cachedTok = Number(input.usage?.cachedTokens || 0);
  const cacheHitPct = promptTok > 0 ? Math.min(100, Math.round((cachedTok / promptTok) * 100)) : 0;
  const costUsd = Number(input.usage?.costUsd || 0);
  const savedUsd = Number(input.usage?.cacheSavedUsd || 0);

  const msgHtml = (input.messages || [])
    .map((m, idx) => {
      const role = String(m?.role || 'unknown');
      const roleLabel =
        role === 'user' ? '👤 User' : role === 'assistant' ? '🐾 Assistant' : role === 'tool' ? '🔧 Tool Output' : role;
      const contentStr =
        typeof m?.content === 'string'
          ? m.content
          : Array.isArray(m?.content)
            ? m.content.map((p: any) => (p?.type === 'text' ? p.text : `[${p?.type || 'part'}]`)).join('\n')
            : m?.content
              ? JSON.stringify(m.content, null, 2)
              : '';

      const thinkingHtml = Array.isArray(m?.thinkingBlocks) && m.thinkingBlocks.length > 0
        ? `<details class="thinking-box"><summary>💭 Extended Thinking (${m.thinkingBlocks.length} 块)</summary><pre class="code-block">${escapeHtml(
            m.thinkingBlocks.map((b: any) => b?.thinking || '[redacted]').join('\n---\n')
          )}</pre></details>`
        : '';

      const toolCallsHtml = Array.isArray(m?.tool_calls) && m.tool_calls.length > 0
        ? m.tool_calls
            .map(
              (tc: any) =>
                `<details class="tool-box"><summary>⚙️ Tool Call: <code>${escapeHtml(tc?.function?.name || tc?.name || 'tool')}</code></summary>${renderDiffOrPre(
                  String(tc?.function?.arguments || JSON.stringify(tc?.args || {}, null, 2))
                )}</details>`
            )
            .join('\n')
        : '';

      const bodyHtml = contentStr ? renderDiffOrPre(contentStr) : '';

      return `
      <article class="msg msg-${escapeHtml(role)}">
        <header class="msg-head">
          <span class="role">${escapeHtml(roleLabel)}</span>
          <span class="idx">#${idx + 1}</span>
        </header>
        ${thinkingHtml}
        ${bodyHtml}
        ${toolCallsHtml}
      </article>`;
    })
    .join('\n');

  const events = Array.isArray(input.events) ? input.events : [];
  const t0 = events.length > 0 ? events[0].ts : 0;
  const totalSpan = events.length > 1 ? Math.max(1, events[events.length - 1].ts - t0) : 1;
  const timelineHtml =
    events.length > 0
      ? `<section class="panel"><h2>⏱️ 事件时间线瀑布图 (${events.length} events)</h2><div class="timeline">${events
          .map((ev) => {
            const offsetPct = Math.min(96, Math.round(((ev.ts - t0) / totalSpan) * 100));
            return `<div class="tl-row"><span class="tl-type">${escapeHtml(ev.type)}</span><div class="tl-track"><div class="tl-dot" style="left:${offsetPct}%"></div></div><span class="tl-ms">+${ev.ts - t0}ms</span></div>`;
          })
          .join('')}</div></section>`
      : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(title)} · PetPilot Session Replay</title>
  <style>
    :root { --bg: #0b1120; --panel: #111827; --border: #1f2937; --text: #f1f5f9; --muted: #94a3b8; }
    * { box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); max-width: 960px; margin: 0 auto; padding: 28px 20px 64px; line-height: 1.6; }
    h1 { margin: 0 0 6px; font-size: 22px; }
    h2 { margin: 0 0 12px; font-size: 16px; }
    .meta { color: var(--muted); font-size: 13px; margin-bottom: 18px; }
    .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 10px; margin-bottom: 22px; }
    .stat { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; }
    .stat label { display: block; font-size: 11.5px; color: var(--muted); }
    .stat strong { font-size: 18px; }
    .panel { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 16px; margin-bottom: 18px; }
    .msg { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; margin-bottom: 12px; }
    .msg-user { border-left: 3px solid #3b82f6; }
    .msg-assistant { border-left: 3px solid #10b981; }
    .msg-tool { border-left: 3px solid #f59e0b; }
    .msg-head { display: flex; justify-content: space-between; font-size: 12.5px; color: var(--muted); margin-bottom: 8px; }
    .code-block { background: #020617; border: 1px solid #1e293b; border-radius: 8px; padding: 10px 12px; overflow-x: auto; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; white-space: pre-wrap; word-break: break-word; margin: 6px 0 0; }
    .diff-add { color: #4ade80; }
    .diff-del { color: #f87171; }
    .diff-hunk { color: #38bdf8; font-weight: 600; }
    details { margin-top: 8px; border: 1px solid #1e293b; border-radius: 8px; padding: 8px 10px; background: rgba(15,23,42,0.6); }
    summary { cursor: pointer; font-size: 12.5px; font-weight: 600; }
    .tl-row { display: grid; grid-template-columns: 140px 1fr 76px; align-items: center; gap: 10px; font-size: 12px; margin-bottom: 6px; }
    .tl-track { position: relative; height: 6px; background: #1e293b; border-radius: 999px; }
    .tl-dot { position: absolute; top: -3px; width: 12px; height: 12px; border-radius: 50%; background: #38bdf8; }
    .tl-ms { text-align: right; color: var(--muted); font-family: ui-monospace, monospace; }
  </style>
</head>
<body>
  <header>
    <h1>🐾 ${escapeHtml(title)}</h1>
    <div class="meta">Thread: <code>${escapeHtml(input.id)}</code> · Model: <code>${escapeHtml(input.model || 'default')}</code> · CWD: <code>${escapeHtml(input.cwd || '')}</code></div>
  </header>

  <section class="stats">
    <div class="stat"><label>消息总计</label><strong>${(input.messages || []).length}</strong></div>
    <div class="stat"><label>Token 总计</label><strong>${totalTok.toLocaleString()}</strong></div>
    <div class="stat"><label>Prompt 缓存命中</label><strong>${cacheHitPct}% (${cachedTok.toLocaleString()})</strong></div>
    <div class="stat"><label>预估费用 / 缓存节省</label><strong>$${costUsd.toFixed(4)} / 省 $${savedUsd.toFixed(4)}</strong></div>
  </section>

  ${timelineHtml}

  <main>
    ${msgHtml || '<div class="panel">暂无对话记录。</div>'}
  </main>
</body>
</html>
`;
}
