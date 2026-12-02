import { BrowserWindow } from 'electron';
import { OcrTextBlock, UIElementNode } from './osDriver';

export interface SoMMark {
  id: number;
  label: string;
  role: string;
  x: number; // logical screen X
  y: number; // logical screen Y
  w: number;
  h: number;
  source: 'ax' | 'ocr';
}

export interface SoMAnnotatedResult {
  annotatedDataUrl: string;
  marks: SoMMark[];
  marksLegend: string;
}

/**
 * Zero-Distortion 1:1 Set-of-Mark (SoM) + AX & Native OCR Fusion Annotator:
 * - Preserves exact 1:1 image dimensions (0px outer border padding!) so native VLM [0..1000] grounding has ZERO shift.
 * - Fuses Accessibility (@u) interactive controls with on-device Vision OCR text blocks so self-drawn apps
 *   (WeChat, Feishu, WPS, Figma, Canvas) get pixel-accurate #1..#N clickable anchors!
 */
export class SoMAnnotator {
  private helperWin: BrowserWindow | null = null;
  private isReady = false;
  private lastMarks: SoMMark[] = [];

  getLastMark(id: number): SoMMark | undefined {
    return this.lastMarks.find((m) => m.id === id);
  }

  private async ensureHelper(): Promise<BrowserWindow> {
    if (this.helperWin && !this.helperWin.isDestroyed() && this.isReady) {
      return this.helperWin;
    }
    this.helperWin = new BrowserWindow({
      width: 400,
      height: 300,
      show: false,
      webPreferences: {
        offscreen: true,
        contextIsolation: true
      }
    });
    await this.helperWin.loadURL('data:text/html,<html><body><canvas id="c"></canvas></body></html>');
    this.isReady = true;
    return this.helperWin;
  }

  private mergeCandidates(
    displayBounds: { x: number; y: number; width: number; height: number },
    axCandidates: UIElementNode[],
    ocrBlocks: OcrTextBlock[]
  ): SoMMark[] {
    const marks: SoMMark[] = [];
    const inDisplay = (x: number, y: number) =>
      x >= displayBounds.x &&
      x <= displayBounds.x + displayBounds.width &&
      y >= displayBounds.y &&
      y <= displayBounds.y + displayBounds.height;

    const tooClose = (x: number, y: number, minDist = 18) =>
      marks.some((m) => Math.hypot(m.x - x, m.y - y) < minDist);

    // 1. Prioritize interactive AX controls first
    for (const c of axCandidates) {
      if (marks.length >= 42) break;
      if (c.w < 8 || c.h < 8 || c.role === 'StaticText') continue;
      if (!inDisplay(c.x, c.y) || tooClose(c.x, c.y, 14)) continue;
      marks.push({
        id: marks.length + 1,
        label: (c.label || c.value || c.role).slice(0, 48),
        role: c.role,
        x: c.x,
        y: c.y,
        w: c.w,
        h: c.h,
        source: 'ax'
      });
    }

    // 2. Fuse non-overlapping on-device Vision OCR text anchors (vital for WeChat / Feishu / Canvas / custom UIs!)
    for (const o of ocrBlocks) {
      if (marks.length >= 60) break;
      if (!o.text || o.w < 8 || o.h < 8 || o.w > displayBounds.width * 0.75) continue;
      if (!inDisplay(o.x, o.y) || tooClose(o.x, o.y, 20)) continue;
      marks.push({
        id: marks.length + 1,
        label: o.text.slice(0, 48),
        role: 'OCRText',
        x: o.x,
        y: o.y,
        w: o.w,
        h: o.h,
        source: 'ocr'
      });
    }

    return marks;
  }

  async annotate(
    rawDataUrl: string,
    displayBounds: { x: number; y: number; width: number; height: number },
    axCandidates: UIElementNode[] = [],
    ocrBlocks: OcrTextBlock[] = []
  ): Promise<SoMAnnotatedResult> {
    const win = await this.ensureHelper();
    const marks = this.mergeCandidates(displayBounds, axCandidates, ocrBlocks);
    this.lastMarks = marks;

    const boxesPayload = marks.map((m) => ({
      id: m.id,
      isOcr: m.source === 'ocr',
      nx: (m.x - displayBounds.x) / Math.max(1, displayBounds.width),
      ny: (m.y - displayBounds.y) / Math.max(1, displayBounds.height),
      nw: m.w / Math.max(1, displayBounds.width),
      nh: m.h / Math.max(1, displayBounds.height)
    }));

    const annotatedDataUrl: string = await win.webContents.executeJavaScript(`
      new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
          const iw = img.naturalWidth;
          const ih = img.naturalHeight;

          // Strict 1:1 geometry: canvas dimensions match raw screenshot with ZERO outer padding!
          const cv = document.getElementById('c');
          cv.width = iw;
          cv.height = ih;
          const ctx = cv.getContext('2d');

          // 1. Original screenshot at (0, 0)
          ctx.drawImage(img, 0, 0, iw, ih);

          // 2. Subtle 10x10 interior [0..1000] grid lines
          ctx.lineWidth = 1;
          for (let step = 100; step <= 900; step += 100) {
            const gx = (step / 1000) * iw;
            const gy = (step / 1000) * ih;

            ctx.strokeStyle = step === 500 ? 'rgba(250, 204, 21, 0.45)' : 'rgba(56, 189, 248, 0.25)';
            ctx.setLineDash(step === 500 ? [6, 4] : [3, 5]);

            ctx.beginPath();
            ctx.moveTo(gx, 0);
            ctx.lineTo(gx, ih);
            ctx.stroke();

            ctx.beginPath();
            ctx.moveTo(0, gy);
            ctx.lineTo(iw, gy);
            ctx.stroke();
          }
          ctx.setLineDash([]);

          // 3. Translucent inner-edge [0..1000] micro-rulers (zero occlusion of top menu bar text!)
          ctx.font = 'bold 10px monospace';
          for (let u = 100; u <= 900; u += 100) {
            const px = (u / 1000) * iw;
            ctx.fillStyle = 'rgba(15, 23, 42, 0.65)';
            ctx.fillRect(px - 14, 2, 28, 13);
            ctx.fillStyle = '#FACC15';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(String(u), px, 8.5);
          }

          for (let v = 100; v <= 900; v += 100) {
            const py = (v / 1000) * ih;
            ctx.fillStyle = 'rgba(15, 23, 42, 0.65)';
            ctx.fillRect(2, py - 6.5, 26, 13);
            ctx.fillStyle = '#38BDF8';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(String(v), 15, py);
          }

          // 4. Set-of-Mark (#1..#N) Anchor Boxes (Rose for AX controls, Emerald for Vision OCR text!)
          const boxes = ${JSON.stringify(boxesPayload)};
          ctx.font = 'bold 11px sans-serif';
          boxes.forEach((b) => {
            const cx = b.nx * iw;
            const cy = b.ny * ih;
            const bw = Math.max(14, b.nw * iw);
            const bh = Math.max(14, b.nh * ih);
            const x0 = cx - bw / 2;
            const y0 = cy - bh / 2;

            ctx.strokeStyle = b.isOcr ? 'rgba(16, 185, 129, 0.88)' : 'rgba(244, 63, 94, 0.92)';
            ctx.lineWidth = 1.6;
            ctx.strokeRect(x0, y0, bw, bh);

            const tag = '#' + b.id;
            const tw = ctx.measureText(tag).width + 7;
            const tx = Math.max(0, Math.min(iw - tw, x0));
            const ty = y0 >= 15 ? y0 - 15 : Math.min(ih - 15, y0 + bh);
            ctx.fillStyle = b.isOcr ? '#059669' : '#E11D48';
            ctx.fillRect(tx, ty, tw, 15);
            ctx.fillStyle = '#FFFFFF';
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.fillText(tag, tx + 3.5, ty + 7.5);
          });

          resolve(cv.toDataURL('image/jpeg', 0.84));
        };
        img.onerror = () => resolve(${JSON.stringify(rawDataUrl)});
        img.src = ${JSON.stringify(rawDataUrl)};
      });
    `);

    const marksLegend = marks
      .slice(0, 50)
      .map((m) => `[#${m.id}] (${m.source === 'ocr' ? 'OCR' : m.role}) "${m.label}" @(${m.x},${m.y})`)
      .join('\n');

    return { annotatedDataUrl, marks, marksLegend };
  }

  destroy(): void {
    if (this.helperWin && !this.helperWin.isDestroyed()) {
      this.helperWin.destroy();
    }
    this.helperWin = null;
    this.isReady = false;
  }
}
