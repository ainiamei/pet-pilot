import type { ReportChart } from '../export/documentExporter';

const escape = (value: string | number) => String(value).replace(/[&<>"']/g, (character) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);

export function researchDashboard(title: string, question: string,
  findings: Array<{ text: string; proofs: Array<{ quote: string; citation: string }> }>, charts: ReportChart[]) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escape(title)}</title><style>
  :root{font:16px/1.65 system-ui,sans-serif;color:#17213a;background:#f5f8fb}body{max-width:70rem;margin:3rem auto;padding:0 1.3rem}
  article,section{background:white;border:1px solid #dce4ea;border-radius:.8rem;margin:1rem 0;padding:1rem 1.5rem}summary{cursor:pointer;font-weight:650}
  blockquote{margin:1rem 0;padding-left:1rem;border-left:.2rem solid #0b7970}small{display:block;color:#46586b}
  table{width:100%;border-collapse:collapse}td,th{padding:.45rem;text-align:left;border-bottom:1px solid #e3e9ee}meter{width:min(100%,24rem);height:1.1rem}
  </style><main><h1>${escape(title)}</h1><p>${escape(question)}</p><h2>结论与证据</h2>
  ${findings.map(({ text, proofs }) => `<article><details><summary>${escape(text)}</summary>${proofs.map(({ quote, citation }) =>
    `<blockquote>${escape(quote)}<small>${escape(citation)}</small></blockquote>`).join('')}</details></article>`).join('')}
  ${charts.length ? '<h2>数据图表</h2>' : ''}${charts.map((chart) => {
    const max = Math.max(1, ...chart.points.map((point) => Math.abs(point.value)));
    return `<section><h3>${escape(chart.title)}</h3><table><thead><tr><th>项目</th><th>数值（${escape(chart.unit)}）</th><th>绝对值比例</th></tr></thead><tbody>
      ${chart.points.map((point) => `<tr><td>${escape(point.label)}</td><td>${escape(point.value)}</td><td><meter min="0" max="${max}" value="${Math.abs(point.value)}" aria-label="绝对值比例"></meter></td></tr>`).join('')}
      </tbody></table></section>`;
  }).join('')}</main></html>`;
}
