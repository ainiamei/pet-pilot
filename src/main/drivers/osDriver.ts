import { app, BrowserWindow, clipboard, desktopCapturer, nativeImage, screen, shell } from 'electron';
import { ChildProcessWithoutNullStreams, exec, execFile, spawn } from 'child_process';
import * as path from 'path';
import { promisify } from 'util';
import { DisplayInfo, SystemPermissions } from '../../shared/types';

const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);

export interface UIElementNode {
  ref: string;
  app: string;
  role: string;
  label: string;
  value: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CapturedScreen {
  dataUrl: string;
  base64Jpeg: string;
  displayBounds: { x: number; y: number; width: number; height: number };
  thumbnailWidth: number;
  thumbnailHeight: number;
}

export interface ObservedDesktopContext {
  trusted: boolean;
  isSelf: boolean;
  appName?: string;
  windowTitle?: string;
  focusedRole?: string;
  focusedLabel?: string;
  selectedText?: string;
  mouseDown?: boolean;
  mouseX?: number;
  mouseY?: number;
}

export class OSDriver {
  private daemonProc: ChildProcessWithoutNullStreams | null = null;
  private daemonBuf = '';
  private nextReqId = 1;
  private pendingDaemonReqs = new Map<
    number,
    { resolve: (val: string) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();

  private getBinDir(): string {
    if (app.isPackaged) {
      return path.join(process.resourcesPath, 'bin');
    }
    return path.join(app.getAppPath(), 'resources', 'bin');
  }

  private ensureDaemon(): ChildProcessWithoutNullStreams | null {
    if (this.daemonProc && !this.daemonProc.killed && this.daemonProc.exitCode === null) {
      return this.daemonProc;
    }

    const binDir = this.getBinDir();
    let proc: ChildProcessWithoutNullStreams | null = null;

    try {
      if (process.platform === 'darwin') {
        proc = spawn(path.join(binDir, 'mac-driver'), ['daemon'], {
          stdio: ['pipe', 'pipe', 'pipe']
        });
      } else if (process.platform === 'win32') {
        proc = spawn(
          'powershell.exe',
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(binDir, 'win-driver.ps1'), 'daemon'],
          { stdio: ['pipe', 'pipe', 'pipe'] }
        );
      }
    } catch {
      return null;
    }

    if (!proc) return null;
    this.daemonProc = proc;
    this.daemonBuf = '';

    proc.stdout.on('data', (chunk: Buffer) => {
      this.daemonBuf += chunk.toString('utf-8');
      const lines = this.daemonBuf.split('\n');
      this.daemonBuf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          const item = this.pendingDaemonReqs.get(parsed.id);
          if (item) {
            clearTimeout(item.timer);
            this.pendingDaemonReqs.delete(parsed.id);
            item.resolve(String(parsed.raw ?? '{}'));
          }
        } catch {}
      }
    });

    const cleanupAll = () => {
      for (const [, item] of this.pendingDaemonReqs) {
        clearTimeout(item.timer);
        item.reject(new Error('native daemon exited'));
      }
      this.pendingDaemonReqs.clear();
      if (this.daemonProc === proc) this.daemonProc = null;
    };

    proc.on('exit', cleanupAll);
    proc.on('error', cleanupAll);
    return proc;
  }

  private async runNativeOneShot(args: string[], timeoutMs = 8000): Promise<string> {
    const binDir = this.getBinDir();
    if (process.platform === 'darwin') {
      const macBin = path.join(binDir, 'mac-driver');
      const { stdout } = await execFileAsync(macBin, args, { timeout: timeoutMs });
      return stdout.trim();
    } else if (process.platform === 'win32') {
      const winScript = path.join(binDir, 'win-driver.ps1');
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', winScript, ...args],
        { timeout: timeoutMs }
      );
      return stdout.trim();
    }
    return '{}';
  }

  // Zero-spawn persistent daemon execution (<1ms latency!) with automatic one-shot fallback
  private async runNative(args: string[], timeoutMs = 8000): Promise<string> {
    if (args[0] === 'transcribe-wav' || args[0] === 'request-permissions') {
      return await this.runNativeOneShot(args, timeoutMs);
    }

    const daemon = this.ensureDaemon();
    if (daemon && daemon.stdin.writable) {
      try {
        return await new Promise<string>((resolve, reject) => {
          const id = this.nextReqId++;
          const timer = setTimeout(() => {
            this.pendingDaemonReqs.delete(id);
            reject(new Error('daemon timeout'));
          }, timeoutMs);
          this.pendingDaemonReqs.set(id, { resolve, reject, timer });
          daemon.stdin.write(JSON.stringify({ id, args }) + '\n');
        });
      } catch {
        // Fallback to one-shot if pipe ever hiccups
      }
    }
    return await this.runNativeOneShot(args, timeoutMs);
  }

  destroy(): void {
    if (this.daemonProc) {
      try {
        this.daemonProc.kill();
      } catch {}
      this.daemonProc = null;
    }
  }

  async checkPermissions(): Promise<SystemPermissions> {
    const platform = process.platform as 'darwin' | 'win32' | 'linux';
    if (platform !== 'darwin') {
      return { platform, accessibility: true, screenRecording: true };
    }
    try {
      const out = await this.runNative(['permissions']);
      const parsed = JSON.parse(out);
      return {
        platform,
        accessibility: Boolean(parsed.accessibility),
        screenRecording: Boolean(parsed.screenRecording)
      };
    } catch {
      return { platform, accessibility: false, screenRecording: false };
    }
  }

  async requestPermissions(): Promise<void> {
    if (process.platform === 'darwin') {
      await this.runNative(['request-permissions']).catch(() => {});
      shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
    }
  }

  async listRunningApps(): Promise<string[]> {
    try {
      if (process.platform === 'darwin') {
        const { stdout } = await execAsync(
          `osascript -e 'tell application "System Events" to get name of every application process whose background only is false'`,
          { timeout: 4000 }
        );
        return stdout
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s && s !== 'Electron' && !s.includes('PetPilot'));
      } else if (process.platform === 'win32') {
        const { stdout } = await execAsync(
          `powershell -NoProfile -Command "Get-Process | Where-Object {$_.MainWindowTitle} | Select-Object -ExpandProperty ProcessName -Unique"`,
          { timeout: 4000 }
        );
        return stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
      }
    } catch {}
    return [];
  }

  async focusApp(appName: string): Promise<void> {
    const clean = appName.replace(/["'`]/g, '').trim();
    if (!clean) return;
    if (process.platform === 'darwin') {
      await execAsync(`osascript -e 'tell application "${clean}" to activate'`, { timeout: 5000 });
    } else if (process.platform === 'win32') {
      await execAsync(
        `powershell -NoProfile -Command "(New-Object -ComObject WScript.Shell).AppActivate('${clean}')"`,
        { timeout: 5000 }
      );
    }
    await new Promise((r) => setTimeout(r, 260));
  }

  readClipboard(): string {
    return clipboard.readText() || '';
  }

  writeClipboard(text: string): void {
    clipboard.writeText(text);
  }

  // Layer 3: Target-specific Semantic UI Tree (@u1..@uN) — automatically excludes PetPilot/Electron!
  async inspectAppSemanticTree(appQuery = 'auto'): Promise<{ trusted: boolean; elements: UIElementNode[] }> {
    try {
      const out = await this.runNative(['ax-tree', appQuery || 'auto'], 6000);
      const parsed = JSON.parse(out);
      return {
        trusted: Boolean(parsed.trusted),
        elements: Array.isArray(parsed.elements) ? parsed.elements : []
      };
    } catch {
      return { trusted: false, elements: [] };
    }
  }

  // Layer 3: Direct mouse-free native AXPress / AXSetValue!
  async performSemanticAction(
    appQuery: string,
    selector: string,
    actionKind: 'press' | 'set_value',
    valueText = ''
  ): Promise<{ ok: boolean; method?: string; label?: string; x?: number; y?: number; error?: string }> {
    try {
      const args =
        actionKind === 'set_value'
          ? [
              'ax-act',
              appQuery || 'auto',
              selector,
              'set-value-b64',
              Buffer.from(valueText, 'utf-8').toString('base64')
            ]
          : ['ax-act', appQuery || 'auto', selector, 'press'];
      const out = await this.runNative(args, 6000);
      return JSON.parse(out);
    } catch (e: any) {
      return { ok: false, error: e?.message || 'ax-act error' };
    }
  }

  async getMousePosition(): Promise<{ x: number; y: number }> {
    try {
      const pt = screen.getCursorScreenPoint();
      return { x: pt.x, y: pt.y };
    } catch {
      const out = await this.runNative(['mouse-pos']);
      return JSON.parse(out);
    }
  }

  listDisplays(): DisplayInfo[] {
    const primaryId = screen.getPrimaryDisplay().id;
    return screen.getAllDisplays().map((d, idx) => ({
      index: idx,
      id: d.id,
      label: d.label || `显示器 #${idx}`,
      isPrimary: d.id === primaryId,
      bounds: d.bounds,
      scaleFactor: d.scaleFactor || 1
    }));
  }

  async hover(x: number, y: number, holdMs = 650): Promise<void> {
    await this.moveMouse(x, y);
    await new Promise((r) => setTimeout(r, holdMs));
  }

  async moveMouse(x: number, y: number): Promise<void> {
    await this.runNative(['move', String(Math.round(x)), String(Math.round(y))]);
  }

  async click(x: number, y: number, mode: 'left' | 'right' | 'double' = 'left'): Promise<void> {
    await this.runNative(['click', String(Math.round(x)), String(Math.round(y)), mode]);
  }

  async drag(x1: number, y1: number, x2: number, y2: number): Promise<void> {
    if (process.platform === 'darwin') {
      await this.runNative([
        'drag',
        String(Math.round(x1)),
        String(Math.round(y1)),
        String(Math.round(x2)),
        String(Math.round(y2))
      ]);
    } else {
      await this.moveMouse(x1, y1);
      await this.moveMouse(x2, y2);
    }
  }

  async scroll(x: number, y: number, deltaY: number): Promise<void> {
    await this.runNative(['scroll', String(Math.round(x)), String(Math.round(y)), String(Math.round(deltaY))]);
  }

  async typeText(text: string): Promise<void> {
    const b64 = Buffer.from(text, 'utf-8').toString('base64');
    await this.runNative(['type-b64', b64]);
  }

  async pressKey(combo: string): Promise<void> {
    await this.runNative(['key', combo]);
  }

  async observeDesktopContext(): Promise<ObservedDesktopContext> {
    try {
      const out = await this.runNative(['observe-context'], 2500);
      return JSON.parse(out);
    } catch {
      return { trusted: false, isSelf: true };
    }
  }

  async transcribeWavNative(
    wavPath: string
  ): Promise<{ ok: boolean; text?: string; engine?: string; error?: string }> {
    try {
      const out = await this.runNative(['transcribe-wav', wavPath], 12000);
      return JSON.parse(out);
    } catch (e: any) {
      return { ok: false, error: e?.message || 'native transcribe failed' };
    }
  }

  // Layer 4 (Fallback): Multi-Monitor aware + Evades BOTH PetWindow & WorkbenchWindow!
  async captureScreenClean(
    windowsToEvade: Array<BrowserWindow | null | undefined> = [],
    highRes = false,
    displayIndex = 0
  ): Promise<CapturedScreen> {
    const allDisplays = screen.getAllDisplays();
    const primary = screen.getPrimaryDisplay();
    const targetDisplay = allDisplays[displayIndex] || primary;
    const bounds = targetDisplay.bounds;
    const aspect = bounds.height / Math.max(1, bounds.width);
    const thumbW = highRes ? Math.min(2560, bounds.width * (targetDisplay.scaleFactor || 1)) : 1280;
    const thumbH = Math.round(thumbW * aspect);

    const visibleWins = windowsToEvade.filter(
      (w): w is BrowserWindow => Boolean(w && !w.isDestroyed() && w.isVisible())
    );

    for (const w of visibleWins) {
      w.setOpacity(0);
    }
    if (visibleWins.length > 0) {
      await new Promise((r) => setTimeout(r, 25));
    }

    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: thumbW, height: thumbH }
      });

      const matchedSource =
        sources.find((s) => s.display_id === String(targetDisplay.id)) ||
        sources[displayIndex] ||
        sources[0];

      if (!matchedSource) {
        throw new Error('无法获取屏幕画面（请在系统设置 -> 隐私与安全性 -> 录屏权限中授权）');
      }

      const img = matchedSource.thumbnail;
      const sz = img.getSize();
      if (sz.width === 0 || sz.height === 0) {
        throw new Error('截屏画面为空，请确认已开启系统屏幕录制权限');
      }

      const jpegBuf = img.toJPEG(80);
      const base64Jpeg = jpegBuf.toString('base64');
      return {
        dataUrl: `data:image/jpeg;base64,${base64Jpeg}`,
        base64Jpeg,
        displayBounds: bounds,
        thumbnailWidth: sz.width,
        thumbnailHeight: sz.height
      };
    } finally {
      for (const w of visibleWins) {
        if (!w.isDestroyed()) w.setOpacity(1);
      }
    }
  }

  async captureZoomCrop(
    cx: number,
    cy: number,
    cropLogicalW = 420,
    cropLogicalH = 300,
    windowsToEvade: Array<BrowserWindow | null | undefined> = []
  ): Promise<{
    dataUrl: string;
    regionLogical: { x: number; y: number; width: number; height: number };
  }> {
    const full = await this.captureScreenClean(windowsToEvade, true);
    const img = nativeImage.createFromDataURL(full.dataUrl);
    const sz = img.getSize();
    const scaleX = sz.width / full.displayBounds.width;
    const scaleY = sz.height / full.displayBounds.height;

    const rx = Math.max(
      0,
      Math.min(full.displayBounds.width - cropLogicalW, cx - full.displayBounds.x - cropLogicalW / 2)
    );
    const ry = Math.max(
      0,
      Math.min(full.displayBounds.height - cropLogicalH, cy - full.displayBounds.y - cropLogicalH / 2)
    );
    const rw = Math.min(cropLogicalW, full.displayBounds.width - rx);
    const rh = Math.min(cropLogicalH, full.displayBounds.height - ry);

    const cropped = img.crop({
      x: Math.round(rx * scaleX),
      y: Math.round(ry * scaleY),
      width: Math.max(10, Math.round(rw * scaleX)),
      height: Math.max(10, Math.round(rh * scaleY))
    });

    const b64 = cropped.toJPEG(88).toString('base64');
    return {
      dataUrl: `data:image/jpeg;base64,${b64}`,
      regionLogical: {
        x: full.displayBounds.x + rx,
        y: full.displayBounds.y + ry,
        width: rw,
        height: rh
      }
    };
  }
}
