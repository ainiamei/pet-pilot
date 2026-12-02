import { BrowserWindow } from 'electron';
import { UIElementNode } from './osDriver';

export interface SoMMark {
  id: number;
  label: string;
  x: number; // logical screen X
  y: number; // logical screen Y
}

export interface SoMAnnotatedResult {
  annotatedDataUrl: string;
  marks: SoMMark[];
}

// Renders high-precision [0..1000] outer decimal rulers + interior 10x10 reference grid + #1..#N Set-of-Mark badges
// onto screenshots using an offscreen GPU-accelerated Chromium canvas!
export class SoMAnnotator {
  private helperWin: BrowserWindow | null = null;
  private isReady = false;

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

  async annotate(
    rawDataUrl: string,
    displayBounds: { x: number; y: number; width: number; height: number },
    axCandidates: UIElementNode[] = []
  ): Promise<SoMAnnotatedResult> {
    const win = await this.ensureHelper();

    // Select up to 36 distinct interactive boxes to avoid visual clutter
    const filtered = axCandidates
      .filter((c) => c.w >= 8 && c.h >= 8 && c.role !== 'StaticText')
      .slice(0, 36);

    const marks: SoMMark[] = filtered.map((c, idx) => ({
      id: idx + 1,
      label: c.label || c.role,
      x: c.x,
      y: c.y
    }));

    const boxesPayload = filtered.map((c, idx) => ({
      id: idx + 1,
      nx: (c.x - displayBounds.x) / Math.max(1, displayBounds.width),
      ny: (c.y - displayBounds.y) / Math.max(1, displayBounds.height),
      nw: c.w / Math.max(1, displayBounds.width),
      nh: c.h / Math.max(1, displayBounds.height)
    }));

    const annotatedDataUrl: string = await win.webContents.executeJavaScript(`
      new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
          const PAD = 28; // Outer ruler frame so top menu bar & bottom taskbar are 0% occluded!
          const iw = img.naturalWidth;
          const ih = img.naturalHeight;
          const cw = iw + PAD * 2;
          const ch = ih + PAD * 2;

          const cv = document.getElementById('c');
          cv.width = cw;
          cv.height = ch;
          const ctx = cv.getContext('2d');

          // 1. Dark ruler border frame
          ctx.fillStyle = '#0B1120';
          ctx.fillRect(0, 0, cw, ch);

          // 2. Original screenshot in center
          ctx.drawImage(img, PAD, PAD, iw, ih);

          // 3. Subtle 10x10 interior dashed grid + intersection coordinate pills
          ctx.lineWidth = 1;
          for (let step = 100; step <= 900; step += 100) {
            const gx = PAD + (step / 1000) * iw;
            const gy = PAD + (step / 1000) * ih;

            ctx.strokeStyle = step === 500 ? 'rgba(250, 204, 21, 0.55)' : 'rgba(56, 189, 248, 0.34)';
            ctx.setLineDash(step === 500 ? [6, 4] : [3, 4]);

            ctx.beginPath();
            ctx.moveTo(gx, PAD);
            ctx.lineTo(gx, PAD + ih);
            ctx.stroke();

            ctx.beginPath();
            ctx.moveTo(PAD, gy);
            ctx.lineTo(PAD + iw, gy);
            ctx.stroke();
          }
          ctx.setLineDash([]);

          // Sparse interior intersection coordinate hints every 200 units
          ctx.font = 'bold 10px monospace';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          for (let u = 200; u <= 800; u += 200) {
            for (let v = 200; v <= 800; v += 200) {
              const px = PAD + (u / 1000) * iw;
              const py = PAD + (v / 1000) * ih;
              const lbl = u + ',' + v;
              ctx.fillStyle = 'rgba(15, 23, 42, 0.68)';
              ctx.fillRect(px - 22, py - 7, 44, 14);
              ctx.fillStyle = '#E2E8F0';
              ctx.fillText(lbl, px, py);
            }
          }

          // 4. Precision [0..1000] Top/Bottom X Rulers (Yellow) & Left/Right Y Rulers (Cyan)
          ctx.font = 'bold 11px monospace';
          for (let u = 0; u <= 1000; u += 50) {
            const px = PAD + (u / 1000) * iw;
            const isMajor = (u % 100 === 0);
            ctx.strokeStyle = '#FACC15';
            ctx.lineWidth = isMajor ? 2 : 1;
            // Top ticks
            ctx.beginPath();
            ctx.moveTo(px, PAD - (isMajor ? 7 : 4));
            ctx.lineTo(px, PAD);
            // Bottom ticks
            ctx.moveTo(px, PAD + ih);
            ctx.lineTo(px, PAD + ih + (isMajor ? 7 : 4));
            ctx.stroke();

            if (isMajor) {
              ctx.fillStyle = '#FACC15';
              ctx.textAlign = u === 0 ? 'left' : (u === 1000 ? 'right' : 'center');
              ctx.fillText(String(u), px, 12);
              ctx.fillText(String(u), px, PAD + ih + 16);
            }
          }

          for (let v = 0; v <= 1000; v += 50) {
            const py = PAD + (v / 1000) * ih;
            const isMajor = (v % 100 === 0);
            ctx.strokeStyle = '#38BDF8';
            ctx.lineWidth = isMajor ? 2 : 1;
            // Left ticks
            ctx.beginPath();
            ctx.moveTo(PAD - (isMajor ? 7 : 4), py);
            ctx.lineTo(PAD, py);
            // Right ticks
            ctx.moveTo(PAD + iw, py);
            ctx.lineTo(PAD + iw + (isMajor ? 7 : 4), py);
            ctx.stroke();

            if (isMajor && v > 0 && v < 1000) {
              ctx.fillStyle = '#38BDF8';
              ctx.textAlign = 'center';
              ctx.fillText(String(v), 13, py);
              ctx.fillText(String(v), PAD + iw + 15, py);
            }
          }

          // 5. Set-of-Mark (#1..#N) Magenta Anchor Boxes & Numbered Badges
          const boxes = ${JSON.stringify(boxesPayload)};
          ctx.font = 'bold 11px sans-serif';
          boxes.forEach((b) => {
            const cx = PAD + b.nx * iw;
            const cy = PAD + b.ny * ih;
            const bw = Math.max(14, b.nw * iw);
            const bh = Math.max(14, b.nh * ih);
            const x0 = cx - bw / 2;
            const y0 = cy - bh / 2;

            ctx.strokeStyle = '#F43F5E';
            ctx.lineWidth = 1.8;
            ctx.strokeRect(x0, y0, bw, bh);

            const tag = '#' + b.id;
            const tw = ctx.measureText(tag).width + 8;
            const tx = Math.max(PAD, Math.min(PAD + iw - tw, x0));
            const ty = Math.max(PAD, y0 - 15);
            ctx.fillStyle = '#E11D48';
            ctx.fillRect(tx, ty, tw, 15);
            ctx.fillStyle = '#FFFFFF';
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.fillText(tag, tx + 4, ty + 7.5);
          });

          resolve(cv.toDataURL('image/jpeg', 0.84));
        };
        img.onerror = () => resolve(${JSON.stringify(rawDataUrl)});
        img.src = ${JSON.stringify(rawDataUrl)};
      });
    `);

    return { annotatedDataUrl, marks };
  }

  destroy(): void {
    if (this.helperWin && !this.helperWin.isDestroyed()) {
      this.helperWin.destroy();
    }
    this.helperWin = null;
    this.isReady = false;
  }
}
