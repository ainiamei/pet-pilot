import { BrowserWindow } from 'electron';
import { renderToStaticMarkup } from 'react-dom/server';
import { SlidePage } from '../../shared/SlidePage';
import { readPresentation } from './officeFile';

// Measure actual local font metrics before printing. Only text boxes may
// shrink, never the chart, slide size or following pages.
const fitText = `(async () => {
  await document.fonts.ready;
  for (const box of document.querySelectorAll('.slide-canvas span')) {
    if (!box.textContent) continue;
    const range = document.createRange();
    range.selectNodeContents(box);
    const bounds = box.getBoundingClientRect();
    const initial = parseFloat(getComputedStyle(box).fontSize);
    for (let n = 0; ; n++) {
      const text = range.getBoundingClientRect();
      if (text.width && text.left >= bounds.left - 1 && text.right <= bounds.right + 1 &&
          text.top >= bounds.top - 1 && text.bottom <= bounds.bottom + 1) break;
      if (n === 10) return false;
      box.style.fontSize = initial * (1 - (n + 1) * 0.03) + 'px';
    }
  }
  await document.fonts.ready;
  return document.querySelectorAll('.slide-canvas').length;
})()`;

export async function printSlidePdf(file: string, bytes: Buffer, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { slides, aspect } = await readPresentation(file, bytes);
  if (slides.some((s) => s.textOnly || !s.editing?.native || !s.blocks.length)) {
    throw Error('有页面无法按原版式显示，已停止导出 PDF。');
  }
  const pages = slides
    .map((slide) => renderToStaticMarkup(<SlidePage slide={slide} aspect={aspect} />))
    .join('');
  const height = Math.round(1280 / aspect);
  const html = `<!DOCTYPE html><html lang="zh-CN"><head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline'">
    <title>Intovo</title>
    <style>
    @page {size:1280px ${height}px;margin:0}
    html,body {margin:0;padding:0;print-color-adjust:exact;-webkit-print-color-adjust:exact}
    .slide-canvas {position:relative;container-type:inline-size;overflow:hidden;isolation:isolate;
      width:1280px;height:${height}px;white-space:pre-wrap;line-height:1.22;
      font-family:"Hiragino Sans GB","Microsoft YaHei",sans-serif;break-inside:avoid}
    .slide-canvas + .slide-canvas {break-before:page}
    .slide-chart {position:absolute}
    .slide-canvas span {position:absolute;display:flex;flex-direction:column;overflow-wrap:anywhere}
    </style></head><body>${pages}</body></html>`;
  signal?.throwIfAborted();
  const url = 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
  if (url.length > 2_000_000) throw Error('幻灯片过大，无法安全导出 PDF。');
  const window = new BrowserWindow({
    show: false,
    width: 1280,
    height,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });
  const close = () => {
    if (!window.isDestroyed()) window.destroy();
  };
  const timer = setTimeout(close, 45_000);
  signal?.addEventListener('abort', close, { once: true });
  try {
    const view = window.webContents;
    view.setWindowOpenHandler(() => ({ action: 'deny' }));
    view.on('will-navigate', (event) => event.preventDefault());
    await window.loadURL(url);
    if ((await view.executeJavaScript(fitText)) !== slides.length)
      throw Error('部分文字超出幻灯片，已停止导出 PDF。');
    const pdf = await view.printToPDF({
      printBackground: true,
      preferCSSPageSize: true,
      margins: { top: 0, left: 0, bottom: 0, right: 0 }
    });
    signal?.throwIfAborted();
    const data = pdf.toString('latin1');
    if (
      !data.startsWith('%PDF-') ||
      !data.trimEnd().endsWith('%%EOF') ||
      data.match(/\/Type\s*\/Page\b/g)?.length !== slides.length
    )
      throw Error('PDF 页数或文件结构与原稿不符。');
    return { pdf, pages: slides.length };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', close);
    close();
  }
}
