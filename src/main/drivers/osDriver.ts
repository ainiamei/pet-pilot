import { setTimeout as delay } from 'node:timers/promises';
import { app, BrowserWindow, clipboard, desktopCapturer, nativeImage, NativeImage, screen, shell } from 'electron';
import { ChildProcessWithoutNullStreams, exec, execFile, spawn } from 'child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'fs';
import * as os from 'os';
import { createInterface } from 'node:readline';
import * as path from 'path';
import { promisify } from 'util';
import { DeterministicMacroStep, DisplayInfo, MacSystemPermission, SystemPermissions } from '../../shared/types';
import { recognizeOfflineText } from '../models/offlineOcr';
import { exactImageDigits, hasConflictingImageDigits } from '../models/imageDigits';
import { nativeDigitEvidence } from '../models/ocrEvidence';

const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);
const macPermissionPanes: Record<MacSystemPermission, string> = {
  accessibility: 'Privacy_Accessibility',
  'screen-recording': 'Privacy_ScreenCapture',
  'input-monitoring': 'Privacy_ListenEvent',
  'full-disk-access': 'Privacy_AllFiles'
};

export function desktopControlRef(selector: string): string | undefined {
  const match = /^(?:@?((?:u|ocr)\d+)|\[@((?:u|ocr)\d+)\])$/i.exec(selector.trim());
  return (match?.[1] ?? match?.[2])?.toLowerCase();
}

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
  source?: 'ax' | 'ocr';
  /** UI Automation runtime identity for a messaging snapshot, independent of the ref index. */
  runtimeId?: string;
  valueReadable?: boolean;
}

export interface ImWindowBinding {
  appName: string;
  windowId: string;
  windowTitle: string;
  editor: UIElementNode;
  heading?: UIElementNode;
  button?: UIElementNode;
  attachment?: UIElementNode;
}

export interface OcrTextBlock {
  text: string;
  confidence: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface WindowDraftEvidence {
  left: number;
  right: number;
  top: number;
  bottom: number;
  texts: string[];
}

export interface WindowText {
  windowId: number;
  primaryWindowId?: number;
  x: number;
  y: number;
  width: number;
  height: number;
  blocks: OcrTextBlock[];
  searchFocused?: boolean;
  searchValue?: string;
}

export interface CapturedScreen {
  dataUrl: string;
  base64Jpeg: string;
  displayId: number;
  displayBounds: { x: number; y: number; width: number; height: number };
  thumbnailWidth: number;
  thumbnailHeight: number;
  ocrBlocks?: OcrTextBlock[];
  zeroFlicker?: boolean;
}

export interface ObservedDesktopContext {
  trusted: boolean;
  isSelf: boolean;
  appName?: string;
  windowTitle?: string;
  windowId?: string;
  modalRole?: string;
  focusedId?: string;
  focusedRole?: string;
  focusedLabel?: string;
  focusedSensitive?: boolean;
  selectedText?: string;
  mouseDown?: boolean;
  mouseX?: number;
  mouseY?: number;
}

export interface HitTestedElement {
  ok: boolean;
  trusted: boolean;
  isSelf?: boolean;
  app?: string;
  role?: string;
  label?: string;
  value?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

interface ClipboardSnapshot {
  formats: Array<{ format: string; data: Buffer }>;
  text: string;
  html: string;
  rtf: string;
  image: NativeImage | null;
}

export type MouseClickMode = 'left' | 'right' | 'middle' | 'double' | 'triple';

export class OSDriver {
  private daemon?: {
    process: ChildProcessWithoutNullStreams;
    pending: Map<number, { resolve: (val: string) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>;
    close: (error: Error) => void;
  };
  private nextReqId = 1;
  private restartAt = 0;
  private restartDelay = 150;
  private consecutiveTimeouts = 0;
  private destroyed = false;
  private reusableFrame?: { key: string; until: number; frame: CapturedScreen };

  private getBinDir(): string {
    const wsRoot = process.env.PETPILOT_WORKSPACE_ROOT;
    if (wsRoot && fs.existsSync(path.join(wsRoot, 'resources', 'bin'))) {
      return path.join(wsRoot, 'resources', 'bin');
    }
    if (app.isPackaged) {
      return path.join(process.resourcesPath, 'bin');
    }
    return path.join(app.getAppPath(), 'resources', 'bin');
  }

  private ensureDaemon(): NonNullable<OSDriver['daemon']> {
    if (this.destroyed) throw new Error('原生驱动已关闭');
    if (this.daemon) return this.daemon;
    if (Date.now() < this.restartAt) throw new Error('原生驱动正在快速重连，请稍候重试');

    const binDir = this.getBinDir();
    const proc = process.platform === 'darwin'
      ? spawn(path.join(binDir, 'mac-driver'), ['daemon'])
      : spawn(
          'powershell.exe',
          ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path.join(binDir, 'win-driver.ps1'), 'daemon'],
          { windowsHide: true }
        );
    const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    const daemon: NonNullable<OSDriver['daemon']> = {
      process: proc,
      pending: new Map(),
      close: (error) => {
        if (this.daemon !== daemon) return;
        this.daemon = undefined;
        this.restartAt = Date.now() + this.restartDelay;
        this.restartDelay = Math.min(3000, this.restartDelay * 2);
        lines.close();
        for (const item of daemon.pending.values()) {
          clearTimeout(item.timer);
          item.reject(error);
        }
        daemon.pending.clear();
        proc.kill();
      }
    };
    this.daemon = daemon;
    proc.stderr.resume();
    proc.on('error', daemon.close);
    proc.stdin.on('error', daemon.close);
    proc.stdout.on('error', daemon.close);
    proc.once('close', () => daemon.close(new Error('原生驱动连接已关闭')));
    lines.on('line', (line) => {
      try {
        const response = JSON.parse(line);
        const item = daemon.pending.get(response.id);
        if (!item || typeof response.raw !== 'string') return;
        this.restartDelay = 150;
        this.consecutiveTimeouts = 0;
        daemon.pending.delete(response.id);
        clearTimeout(item.timer);
        item.resolve(response.raw);
      } catch {}
    });
    return daemon;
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
        ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', winScript, ...args],
        { timeout: timeoutMs, windowsHide: true }
      );
      return stdout.trim();
    }
    return '{}';
  }

  private async runNative(args: string[], timeoutMs = 8000): Promise<string> {
    if (args[0] === 'transcribe-wav' || args[0] === 'request-permissions' || args[0] === 'personal-agenda') {
      return this.runNativeOneShot(args, timeoutMs);
    }
    if (!['darwin', 'win32'].includes(process.platform)) throw new Error('当前平台不支持原生桌面驱动');
    const daemon = this.ensureDaemon();
    return new Promise<string>((resolve, reject) => {
      const id = this.nextReqId++;
      const timer = setTimeout(() => {
        daemon.pending.delete(id);
        this.consecutiveTimeouts += 1;
        const err = new Error(`原生驱动指令超时（${args[0]}）`);
        reject(err);
        if (this.consecutiveTimeouts >= 2) {
          daemon.close(err);
        }
      }, timeoutMs);
      daemon.pending.set(id, { resolve, reject, timer });
      daemon.process.stdin.write(JSON.stringify({ id, args }) + '\n', (error) => {
        if (error) daemon.close(error);
      });
    });
  }

  destroy(): void {
    this.destroyed = true;
    this.daemon?.close(new Error('应用正在退出'));
  }

  async startMacroCapture(appId?: string): Promise<void> {
    if (appId && process.platform !== 'darwin') throw new Error('当前平台不支持限定应用的宏录制。');
    const result = JSON.parse(await this.runNative(appId ? ['macro-start', appId] : ['macro-start']));
    if (!result.ok) throw new Error(result.error || '无法启动宏录制。');
  }

  async stopMacroCapture(): Promise<{ steps: DeterministicMacroStep[]; incomplete: boolean }> {
    const result = JSON.parse(await this.runNative(['macro-stop']));
    if (!result.ok || !Array.isArray(result.steps)) throw new Error(result.error || '无法读取宏录制结果。');
    return result;
  }

  async focusMacroApp(appId: string): Promise<void> {
    const result = JSON.parse(await this.runNative(['macro-focus', appId]));
    if (!result.ok) throw new Error(result.error || '无法切换到录制的应用。');
  }

  async playMacroStep(step: DeterministicMacroStep): Promise<{ ok: boolean; code?: string; error?: string }> {
    return JSON.parse(await this.runNative(['macro-step', JSON.stringify(step)]));
  }

  async macroWindow(): Promise<DeterministicMacroStep['window'] | undefined> {
    const result = JSON.parse(await this.runNative(['macro-current']));
    return result.ok ? result.window : undefined;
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
        screenRecording: Boolean(parsed.screenRecording),
        inputMonitoring: Boolean(parsed.inputMonitoring)
      };
    } catch {
      return { platform, accessibility: false, screenRecording: false };
    }
  }

  async requestPermissions(target: unknown = 'accessibility'): Promise<void> {
    if (typeof target !== 'string' || !Object.hasOwn(macPermissionPanes, target)) throw new Error('未知的系统授权。');
    if (process.platform !== 'darwin') return;
    if (target !== 'full-disk-access') await this.runNative(['request-permissions', target]).catch(() => {});
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?' + macPermissionPanes[target as MacSystemPermission]);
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

  async focusApp(appName: string, launchIfMissing = false): Promise<void> {
    const name = appName.trim();
    if (!name) throw new Error('请提供应用名称。');
    if (process.platform === 'darwin') {
      await execFileAsync('/usr/bin/open', ['-a', name], { timeout: 5000 });
    } else if (process.platform === 'win32') {
      const fallback = launchIfMissing ? 'Start-Process -FilePath $name -ErrorAction Stop' : 'throw "未找到运行中的应用"';
      await execFileAsync('powershell.exe', ['-NoProfile', '-Command',
        `$name = $env:PETPILOT_TARGET_APP; if (!(New-Object -ComObject WScript.Shell).AppActivate($name)) { ${fallback} }`],
      { timeout: 5000, windowsHide: true, env: { ...process.env, PETPILOT_TARGET_APP: name } });
    } else {
      throw new Error('当前平台不支持激活桌面应用。');
    }
    await delay(220);
  }

  async focusMacBundle(bundleId: string): Promise<void> {
    await execFileAsync('/usr/bin/open', ['-b', bundleId], { timeout: 5000 });
    await delay(250);
  }

  async readWindowText(bundleId: string, floating = false): Promise<WindowText | undefined> {
    const args = floating ? ['window-text', bundleId, 'floating'] : ['window-text', bundleId];
    const raw = await this.runNative(args, 7000).catch(() => undefined);
    if (!raw) return;
    const result = JSON.parse(raw) as WindowText & { ok: boolean };
    if (result.ok && Number.isInteger(result.windowId) && result.width > 0 && result.height > 0 && Array.isArray(result.blocks)) return result;
  }

  async clickWindowText(bundleId: string, windowId: number, x: number, y: number): Promise<boolean> {
    return this.windowInput(bundleId, windowId, ['click', String(x), String(y)]);
  }

  async clickVerifiedWindowText(
    bundleId: string,
    windowId: number,
    anchors: Array<Pick<OcrTextBlock, 'text' | 'x' | 'y'>>,
    draft?: WindowDraftEvidence
  ): Promise<boolean> {
    return this.verifiedWindowInput('verified-click', bundleId, windowId, anchors, draft);
  }

  async pressVerifiedWindowEnter(
    bundleId: string,
    windowId: number,
    anchors: Array<Pick<OcrTextBlock, 'text' | 'x' | 'y'>>,
    draft?: WindowDraftEvidence
  ): Promise<boolean> {
    return this.verifiedWindowInput('verified-enter', bundleId, windowId, anchors, draft);
  }

  async pasteVerifiedWindow(
    bundleId: string,
    windowId: number,
    heading: OcrTextBlock,
    draft: WindowDraftEvidence,
    payload: { filePath: string } | { text: string }
  ): Promise<boolean> {
    const { text, x, y } = heading;
    return this.windowInput(
      bundleId,
      windowId,
      ['verified-paste', JSON.stringify([{ text, x, y }]), JSON.stringify(draft), JSON.stringify(payload)],
      7000
    );
  }

  private verifiedWindowInput(
    action: 'verified-click' | 'verified-enter',
    bundleId: string,
    windowId: number,
    anchors: Array<Pick<OcrTextBlock, 'text' | 'x' | 'y'>>,
    draft?: WindowDraftEvidence
  ): Promise<boolean> {
    const args = [action, JSON.stringify(anchors.map(({ text, x, y }) => ({ text, x, y })))];
    if (draft) args.push(JSON.stringify(draft));
    return this.windowInput(bundleId, windowId, args, 7000);
  }

  async keyInWindow(
    bundleId: string,
    windowId: number,
    key: 'cmd+f' | 'cmd+k' | 'cmd+v' | 'cmd+a' | 'ctrl+g' | 'cmd+shift+a' | 'space' | 'cmd+right' | 'cmd+left' | 'escape' | 'enter' | 'cmd+enter'
  ): Promise<boolean> {
    return this.windowInput(bundleId, windowId, ['key', key]);
  }

  async pasteFilesNonDestructive(
    filePaths: string[],
    signal?: AbortSignal,
    dispatchPaste?: () => Promise<void>
  ): Promise<void> {
    const valid = filePaths.map((p) => path.resolve(p)).filter((p) => fs.existsSync(p));
    if (valid.length === 0) throw new Error('要发送的本地文件不存在。');

    const mac = process.platform === 'darwin';
    const previous = mac ? await this.macClipboardVersion() : undefined;
    const snap = this.captureClipboardSnapshot();
    let temporary: number | undefined;
    const stillOwned = async () =>
      !mac || (temporary !== undefined && (await this.macClipboardVersion()) === temporary);
    try {
      signal?.throwIfAborted();
      if (mac) {
        const raw = await this.runNative(['clipboard-write-files', JSON.stringify(valid), String(previous)], 5000);
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || !('version' in parsed) ||
            typeof parsed.version !== 'number' || !Number.isSafeInteger(parsed.version)) {
          throw new Error('剪贴板内容已变化或写入失败，已停止粘贴。');
        }
        temporary = parsed.version;
        if (!('ok' in parsed) || parsed.ok !== true) throw new Error('无法将文件写入系统剪贴板。');
      } else if (process.platform === 'win32') {
        const quoted = valid.map((p) => `'${p.replace(/'/g, "''")}'`).join(', ');
        await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-STA', '-Command', `Set-Clipboard -LiteralPath @(${quoted})`],
          { timeout: 5000, windowsHide: true }
        );
      } else {
        throw new Error('当前平台暂不支持剪贴板文件粘贴。');
      }

      await delay(60, undefined, { signal });
      if (!(await stillOwned())) throw new Error('剪贴板已变化，已停止粘贴。');
      signal?.throwIfAborted();
      if (dispatchPaste) {
        await dispatchPaste();
      } else {
        await this.pressKey(process.platform === 'darwin' ? 'cmd+v' : 'ctrl+v');
      }
      await delay(280, undefined, { signal });
    } finally {
      if (await stillOwned().catch(() => false)) this.restoreClipboardSnapshot(snap);
    }
  }

  private async macClipboardVersion(): Promise<number> {
    const result: unknown = JSON.parse(await this.runNative(['clipboard-version'], 2500));
    if (result && typeof result === 'object' && 'version' in result &&
        typeof result.version === 'number' && Number.isSafeInteger(result.version)) {
      return result.version;
    }
    throw new Error('无法确认当前剪贴板版本。');
  }

  private async windowInput(bundleId: string, windowId: number, args: string[], timeout = 2500): Promise<boolean> {
    const result = await this.runNative(['window-input', bundleId, String(windowId), ...args], timeout);
    return JSON.parse(result).ok === true;
  }

  readClipboard(): string {
    return clipboard.readText() || '';
  }

  writeClipboard(text: string): void {
    clipboard.writeText(text);
  }

  private captureClipboardSnapshot(): ClipboardSnapshot {
    const formats: Array<{ format: string; data: Buffer }> = [];
    try {
      for (const fmt of clipboard.availableFormats()) {
        try {
          const buf = clipboard.readBuffer(fmt);
          if (buf && buf.length > 0 && buf.length <= 16 * 1024 * 1024) {
            formats.push({ format: fmt, data: Buffer.from(buf) });
          }
        } catch {}
      }
    } catch {}
    let img: NativeImage | null = null;
    try {
      const readImg = clipboard.readImage();
      if (readImg && !readImg.isEmpty()) img = readImg;
    } catch {}
    return {
      formats,
      text: clipboard.readText() || '',
      html: clipboard.readHTML() || '',
      rtf: clipboard.readRTF() || '',
      image: img
    };
  }

  private restoreClipboardSnapshot(snap: ClipboardSnapshot): void {
    try {
      clipboard.clear();
      if (snap.formats.length > 0) {
        for (const item of snap.formats) {
          try {
            clipboard.writeBuffer(item.format, item.data);
          } catch {}
        }
        return;
      }
      if (snap.image && !snap.image.isEmpty()) {
        clipboard.writeImage(snap.image);
      } else if (snap.text || snap.html || snap.rtf) {
        clipboard.write({
          text: snap.text || undefined,
          html: snap.html || undefined,
          rtf: snap.rtf || undefined
        });
      }
    } catch {}
  }

  /**
   * Pastes text via Cmd/Ctrl+V while losslessly preserving and restoring the user's prior clipboard!
   */
  async pasteTextNonDestructive(text: string, signal?: AbortSignal, validateFocus?: () => Promise<boolean>,
    paste?: () => Promise<void>): Promise<void> {
    signal?.throwIfAborted();
    const snap = this.captureClipboardSnapshot();
    const pasteShortcut = process.platform === 'darwin' ? 'cmd+v' : 'ctrl+v';
    const stillOwned = () => process.platform !== 'darwin' || this.readClipboard() === text;
    try {
      this.writeClipboard(text);
      await delay(45, undefined, { signal });
      if (validateFocus && !(await validateFocus())) throw new Error('粘贴前输入焦点已改变。');
      signal?.throwIfAborted();
      if (!stillOwned()) throw new Error('剪贴板已变化，已停止粘贴。');
      if (paste) await paste();
      else await this.pressKey(pasteShortcut);
      // Allow target app runloop to read NSPasteboard / Win32 Clipboard before restoring
      await new Promise((r) => setTimeout(r, 135));
    } finally {
      if (stillOwned()) this.restoreClipboardSnapshot(snap);
    }
  }

  // Layer 3: Target-specific Semantic UI Tree (@u1..@uN) — stateful handle cache in daemon!
  async inspectAppSemanticTree(
    appQuery = 'auto',
    messaging = false
  ): Promise<{ trusted: boolean; elements: UIElementNode[] }> {
    try {
      const args = ['ax-tree', appQuery || 'auto'];
      if (messaging && process.platform === 'win32') args.push('messaging');
      const out = await this.runNative(args, 6000);
      const parsed = JSON.parse(out);
      return {
        trusted: Boolean(parsed.trusted),
        elements: Array.isArray(parsed.elements) ? parsed.elements : []
      };
    } catch {
      return { trusted: false, elements: [] };
    }
  }

  async performVerifiedImAction(
    target: ImWindowBinding,
    action: 'fill' | 'focus' | 'paste_file' | 'send',
    value = ''
  ): Promise<boolean> {
    if (process.platform !== 'win32') return false;
    const payload = Buffer.from(JSON.stringify({ ...target, action, value }), 'utf8').toString('base64');
    const result = JSON.parse(await this.runNative(['im-act', payload], 3500));
    return result?.ok === true;
  }

  async inspectBackgroundApp(appName: string): Promise<{ windowId: string; windowTitle: string; elements: UIElementNode[] } | undefined> {
    if (process.platform !== 'darwin') return;
    const result = JSON.parse(await this.runNative(['ax-background-tree', appName], 5500));
    if (result.trusted && typeof result.windowId === 'string' && Array.isArray(result.elements)) return result;
  }

  async pressBackgroundElement(appName: string, windowId: string, ref: string, label: string): Promise<boolean> {
    if (process.platform !== 'darwin') return false;
    const encoded = Buffer.from(label, 'utf8').toString('base64');
    const result = JSON.parse(await this.runNative(['ax-background-press', appName, windowId, ref, encoded], 2500));
    return result.ok === true;
  }

  // Pre-click hit-testing: inspects what native control sits under global coordinate (x, y)
  async inspectElementAtPoint(x: number, y: number): Promise<HitTestedElement> {
    try {
      const out = await this.runNative(['element-at', String(Math.round(x)), String(Math.round(y))], 2000);
      return JSON.parse(out);
    } catch {
      return { ok: false, trusted: false };
    }
  }

  // Layer 3: Direct mouse-free native AXPress / AXShowMenu / AXFocus / AXSetValue!
  async performSemanticAction(
    appQuery: string,
    selector: string,
    actionKind: 'press' | 'right_click' | 'focus' | 'set_value',
    valueText = ''
  ): Promise<{ ok: boolean; method?: string; label?: string; x?: number; y?: number; error?: string }> {
    try {
      let args: string[];
      if (actionKind === 'set_value') {
        args = [
          'ax-act',
          appQuery || 'auto',
          selector,
          'set-value-b64',
          Buffer.from(valueText, 'utf-8').toString('base64')
        ];
      } else if (actionKind === 'right_click') {
        args = ['ax-act', appQuery || 'auto', selector, 'right-click'];
      } else if (actionKind === 'focus') {
        args = ['ax-act', appQuery || 'auto', selector, 'focus'];
      } else {
        args = ['ax-act', appQuery || 'auto', selector, 'press'];
      }
      const out = await this.runNative(args, 6000);
      return JSON.parse(out);
    } catch (e: any) {
      return { ok: false, error: e?.message || 'ax-act error' };
    }
  }

  async pressVerifiedElement(app: string, ref: string, expected: string, windowId?: string): Promise<boolean> {
    if (!/^@?u[0-9]+$/i.test(ref) || !expected.trim()) return false;
    const args = ['ax-act', app, ref, 'press-verified', Buffer.from(expected, 'utf8').toString('base64')];
    if (windowId) args.push(windowId);
    try {
      const out = JSON.parse(await this.runNative(args, 2500));
      return out.ok === true && ['AXPress', 'UIAInvoke', 'UIASelect'].includes(out.method);
    } catch { return false; }
  }

  async performVerifiedSemanticAction(node: UIElementNode, windowId: string | undefined,
    kind: 'set_value' | 'focus' | 'right_click', value = ''): Promise<{ ok: boolean; method?: string; error?: string }> {
    if (!windowId || !/^@?u\d+$/i.test(node.ref) || !node.label.trim()) return { ok: false, error: '缺少可信目标窗口。' };
    const target = Buffer.from(JSON.stringify({ windowId, kind, value, label: node.label, role: node.role })).toString('base64');
    try { return JSON.parse(await this.runNative(['ax-act', node.app, node.ref, 'target-verified', target], 3500)); }
    catch { return { ok: false, error: '原生动作结果未知。请重新读取目标窗口。' }; }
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

  resolveDisplayIndexForPoint(x: number, y: number, fallbackIndex = 0): number {
    const all = screen.getAllDisplays();
    const sx = Number.isFinite(x) ? (Object.is(Math.round(x), -0) ? 0 : Math.round(x) | 0) : 0;
    const sy = Number.isFinite(y) ? (Object.is(Math.round(y), -0) ? 0 : Math.round(y) | 0) : 0;
    const nearest = screen.getDisplayNearestPoint({ x: sx, y: sy });
    const found = all.findIndex((d) => d.id === nearest.id);
    return found >= 0 ? found : fallbackIndex;
  }

  async hover(x: number, y: number, holdMs = 650): Promise<void> {
    await this.moveMouse(x, y);
    await new Promise((r) => setTimeout(r, holdMs));
  }

  async moveMouse(x: number, y: number): Promise<void> {
    await this.runNative(['move', String(Math.round(x)), String(Math.round(y))]);
  }

  async click(
    x: number,
    y: number,
    mode: MouseClickMode = 'left',
    modifiers = ''
  ): Promise<void> {
    const args = ['click', String(Math.round(x)), String(Math.round(y)), mode];
    if (modifiers.trim()) args.push(modifiers.trim());
    await this.runNative(args);
  }

  async drag(x1: number, y1: number, x2: number, y2: number, modifiers = ''): Promise<void> {
    const args = [
      'drag',
      String(Math.round(x1)),
      String(Math.round(y1)),
      String(Math.round(x2)),
      String(Math.round(y2))
    ];
    if (modifiers.trim()) args.push(modifiers.trim());
    await this.runNative(args);
  }

  async dragPath(points: Array<{ x: number; y: number }>, durationMs: number, modifiers = ''): Promise<void> {
    const path = points.map(({ x, y }) => [Math.round(x), Math.round(y)]);
    const result = JSON.parse(await this.runNative(['drag-path', JSON.stringify(path), String(durationMs), modifiers]));
    if (!result.ok) throw new Error('原生驱动无法执行该拖拽路径。');
  }

  async scroll(x: number, y: number, deltaY: number, deltaX = 0): Promise<void> {
    const args = [
      'scroll',
      String(Math.round(x)),
      String(Math.round(y)),
      String(Math.round(deltaY)),
      String(Math.round(deltaX))
    ];
    await this.runNative(args);
  }

  async typeText(text: string): Promise<void> {
    const b64 = Buffer.from(text, 'utf-8').toString('base64');
    await this.runNative(['type-b64', b64]);
  }

  async pressKey(combo: string): Promise<void> {
    const raw = await this.runNative(['key', combo]);
    try {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.ok === false) {
        throw new Error(parsed.error || `不支持的按键组合: ${combo}`);
      }
    } catch (e) {
      if (e instanceof Error && e.message.includes('按键') || (e instanceof Error && e.message.includes('key'))) {
        throw e;
      }
    }
  }

  async observeDesktopContext(): Promise<ObservedDesktopContext> {
    try {
      const out = await this.runNative(['observe-context'], 2500);
      return JSON.parse(out);
    } catch {
      return { trusted: false, isSelf: true };
    }
  }

  async personalAgenda(input: Record<string, unknown>): Promise<{
    ok: boolean; error?: string; errors?: string[]; id?: string; title?: string;
  }> {
    const encoded = Buffer.from(JSON.stringify(input), 'utf8').toString('base64');
    return JSON.parse(await this.runNative(['personal-agenda', encoded], input.ask ? 115000 : 10000));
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

  // Layer 4: Multi-Monitor aware + Zero-Flicker Native ScreenCaptureKit (macOS 14+) + On-Device Vision OCR!
  async captureScreenClean(
    windowsToEvade: Array<BrowserWindow | null | undefined> = [],
    highRes = false,
    displayIndex = 0,
    withOcr = false,
    reuseRecentFrame = !withOcr
  ): Promise<CapturedScreen> {
    const allDisplays = screen.getAllDisplays();
    const targetDisplay = allDisplays[displayIndex];
    if (!targetDisplay) throw new Error('目标显示器已断开，请重新列出显示器。');
    const bounds = targetDisplay.bounds;
    const aspect = bounds.height / Math.max(1, bounds.width);
    const thumbW = highRes ? Math.min(2560, Math.round(bounds.width * (targetDisplay.scaleFactor || 1))) : 1440;
    const thumbH = Math.round(thumbW * aspect);

    if (process.platform === 'darwin') {
      const key = JSON.stringify([targetDisplay.id, bounds, thumbW, withOcr]);
      const cached = this.reusableFrame;
      if (reuseRecentFrame && cached?.key === key && performance.now() < cached.until) return cached.frame;
      const frame = await this.captureMacScreen(targetDisplay.id, bounds, thumbW, withOcr).catch(() => undefined);
      if (frame) {
        this.reusableFrame = { key, frame, until: performance.now() + 120 };
        return frame;
      }
    }

    // Fallback Path (Windows or macOS 13): Evade PetPilot windows cleanly via desktopCapturer
    const visibleWins = windowsToEvade.filter(
      (w): w is BrowserWindow => Boolean(w && !w.isDestroyed() && w.isVisible())
    );

    for (const w of visibleWins) {
      w.setOpacity(0);
    }
    if (visibleWins.length > 0) {
      // Wait 2 compositor frames (~42ms) so fading windows never leave ghost trails
      await new Promise((r) => setTimeout(r, 42));
    }

    let base64Jpeg = '';
    let width = thumbW;
    let height = thumbH;
    try {
      let sources: Electron.DesktopCapturerSource[];
      try {
        sources = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: thumbW, height: thumbH }
        });
      } catch (err: any) {
        const rawMsg = String(err?.message || err || '');
        if (process.platform === 'darwin' && /failed to get sources/i.test(rawMsg)) {
          throw new Error(
            '无法获取屏幕画面：当前正在运行的 PetPilot 实例尚未获得 macOS「屏幕录制」权限（若本机存在多个 PetPilot.app 副本，系统设置里的开关可能授权给了旧路径副本）。请点击工作台顶部的「📂 定位当前应用」，将其拖入「系统设置 -> 隐私与安全性 -> 屏幕录制」并点击「🔄 授权后重启生效」。'
          );
        }
        throw err;
      }

      const matchedSource =
        sources.find((s) => s.display_id === String(targetDisplay.id)) ||
        (allDisplays.length === 1 && sources.length === 1 && !sources[0].display_id ? sources[0] : undefined);

      if (!matchedSource) {
        throw new Error('无法获取屏幕画面（请在系统设置 -> 隐私与安全性 -> 录屏权限中授权）');
      }

      const img = matchedSource.thumbnail;
      const sz = img.getSize();
      if (sz.width === 0 || sz.height === 0) {
        throw new Error('截屏画面为空，请确认已开启系统屏幕录制权限');
      }
      width = sz.width;
      height = sz.height;
      const jpegBuf = img.toJPEG(82);
      base64Jpeg = jpegBuf.toString('base64');
    } finally {
      for (const w of visibleWins) {
        if (!w.isDestroyed()) w.setOpacity(1);
      }
    }

    let ocrBlocks: OcrTextBlock[] | undefined;
    if (withOcr && process.platform === 'darwin' && base64Jpeg) {
      const tmpOcrFile = path.join(os.tmpdir(), `pilot_ocr_${process.pid}_${Date.now()}.jpg`);
      try {
        await fs.promises.writeFile(tmpOcrFile, Buffer.from(base64Jpeg, 'base64'));
        ocrBlocks = await this.ocrImageFile(tmpOcrFile, bounds);
      } catch {} finally {
        fs.promises.unlink(tmpOcrFile).catch(() => {});
      }
    }

    return {
      dataUrl: `data:image/jpeg;base64,${base64Jpeg}`,
      base64Jpeg,
      displayId: targetDisplay.id,
      displayBounds: bounds,
      thumbnailWidth: width,
      thumbnailHeight: height,
      ocrBlocks,
      zeroFlicker: false
    };
  }

  private async ocrImageFile(file: string, bounds: { x: number; y: number; width: number; height: number }): Promise<OcrTextBlock[]> {
    const data = JSON.parse(await this.runNative(
      ['ocr-file', file, String(bounds.x), String(bounds.y), String(bounds.width), String(bounds.height)], 4500
    )) as { ocr?: OcrTextBlock[] };
    return Array.isArray(data.ocr) ? data.ocr : [];
  }

  async recognizeImageText(
    file: string,
    digitCount?: number,
    signal?: AbortSignal,
    languageHint?: string
  ): Promise<string> {
    signal?.throwIfAborted();
    // Do not retry a clear conflict: a second engine missing one of the
    // readings would make the remaining value appear unique.
    const decisive = (text: string) =>
      hasConflictingImageDigits(digitCount, text) || exactImageDigits(digitCount, text) !== undefined;
    if (process.platform !== 'darwin' || digitCount) {
      const text = await recognizeOfflineText(file, digitCount ?? false, signal, languageHint);
      if (!digitCount || decisive(text)) return text;
      if (process.platform !== 'darwin') return '';
    }
    // Keep attachment OCR separate from the interactive driver queue and any GPU inference.
    const read = async (mode: 'cpu' | 'digits', timeout: number) => {
      signal?.throwIfAborted();
      const data = await this.runNativeOneShot(['ocr-file', file, '0', '0', '1000', '1000', mode], timeout)
        .then((raw) => JSON.parse(raw) as { ocr?: OcrTextBlock[] })
        .catch(() => undefined);
      signal?.throwIfAborted();
      if (digitCount) return nativeDigitEvidence(data?.ocr, digitCount);
      return data?.ocr?.map((entry) => entry.text).join('\n').slice(0, 12_000) || '';
    };
    if (digitCount) {
      const fast = await read('digits', 8000);
      if (decisive(fast)) return fast;
    }
    const text = await read('cpu', 24000);
    if (digitCount) return decisive(text) ? text : '';
    return text || recognizeOfflineText(file, false, signal, languageHint);
  }

  private async captureMacScreen(displayId: number, bounds: CapturedScreen['displayBounds'], width: number, withOcr: boolean) {
    const nativeArgs = [String(displayId), String(width)];
    const ocr = withOcr ? '1' : '0';
    const response = JSON.parse(await this.runNative(['capture-memory', ...nativeArgs, ocr], 5500));
    if (response.error === 'unknown command') {
      const tmpJpeg = path.join(os.tmpdir(), `pilot_cap_${process.pid}_${randomUUID()}.jpg`);
      try {
        const legacy = JSON.parse(await this.runNative(['capture-clean', ...nativeArgs, tmpJpeg, ocr], 5500));
        if (!legacy.ok) return;
        Object.assign(response, legacy, { jpegBase64: (await fs.promises.readFile(tmpJpeg)).toString('base64') });
      } finally {
        await fs.promises.unlink(tmpJpeg).catch(() => {});
      }
    }
    if (!response.ok || typeof response.jpegBase64 !== 'string' || !response.jpegBase64.startsWith('/9j/') ||
        !Number.isInteger(response.width) || response.width < 1 || !Number.isInteger(response.height) || response.height < 1) return;
    return {
      dataUrl: `data:image/jpeg;base64,${response.jpegBase64}`,
      base64Jpeg: response.jpegBase64,
      displayId,
      displayBounds: bounds,
      thumbnailWidth: response.width as number,
      thumbnailHeight: response.height as number,
      ocrBlocks: Array.isArray(response.ocr) ? response.ocr as OcrTextBlock[] : undefined,
      zeroFlicker: true
    } satisfies CapturedScreen;
  }

  cropScreen(full: CapturedScreen, cx: number, cy: number, cropLogicalW: number, cropLogicalH: number) {
    const img = nativeImage.createFromDataURL(full.dataUrl);
    const sz = img.getSize();
    const scaleX = sz.width / Math.max(1, full.displayBounds.width);
    const scaleY = sz.height / Math.max(1, full.displayBounds.height);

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
      width: Math.min(sz.width - Math.round(rx * scaleX), Math.max(1, Math.round(rw * scaleX))),
      height: Math.min(sz.height - Math.round(ry * scaleY), Math.max(1, Math.round(rh * scaleY)))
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

  /**
   * Ultra-fast C++ Skia thumbnail pixel difference percentage (0..100) in <1.5ms.
   * Used to detect no-op clicks (0% change) and adaptive UI settling!
   */
  computeVisualDiffPercent(beforeDataUrl?: string, afterDataUrl?: string): number {
    if (!beforeDataUrl || !afterDataUrl) return 100;
    try {
      const w = 96;
      const h = 54;
      const bufA = nativeImage.createFromDataURL(beforeDataUrl).resize({ width: w, height: h }).toBitmap();
      const bufB = nativeImage.createFromDataURL(afterDataUrl).resize({ width: w, height: h }).toBitmap();
      const len = Math.min(bufA.length, bufB.length);
      if (len < 4) return 100;
      let changedPixels = 0;
      const totalPixels = Math.floor(len / 4);
      for (let i = 0; i <= len - 4; i += 4) {
        const delta =
          Math.abs(bufA[i] - bufB[i]) +
          Math.abs(bufA[i + 1] - bufB[i + 1]) +
          Math.abs(bufA[i + 2] - bufB[i + 2]);
        if (delta > 32) changedPixels += 1;
      }
      return Math.round((changedPixels / Math.max(1, totalPixels)) * 1000) / 10;
    } catch {
      return 100;
    }
  }

  /**
   * Event/diff-driven adaptive UI settle wait:
   * Returns fast (~150ms) when instant native UI updates finish, or waits up to maxWaitMs while loading animations settle,
   * then performs a final OCR-enriched clean capture.
   */
  async captureAfterUiSettle(
    beforeDataUrl: string | undefined,
    windowsToEvade: Array<BrowserWindow | null | undefined> = [],
    displayIndex = 0,
    withOcr = true,
    opts?: { initialWaitMs?: number; maxWaitMs?: number; signal?: AbortSignal }
  ): Promise<{ shot: CapturedScreen; diffPercent: number }> {
    const initialWait = opts?.initialWaitMs ?? 150;
    const maxWait = opts?.maxWaitMs ?? 820;
    const started = Date.now();

    await delay(initialWait, undefined, { signal: opts?.signal });

    let prevProbe = await this.captureScreenClean(windowsToEvade, false, displayIndex, false, false).catch(() => null);
    if (!prevProbe) {
      throw new Error('无法获取动作后屏幕画面');
    }

    while (Date.now() - started < maxWait) {
      const diffFromBefore = beforeDataUrl
        ? this.computeVisualDiffPercent(beforeDataUrl, prevProbe.dataUrl)
        : 1.0;

      await delay(110, undefined, { signal: opts?.signal });
      const nextProbe = await this.captureScreenClean(windowsToEvade, false, displayIndex, false, false).catch(() => null);
      if (!nextProbe) break;

      const interFrameDiff = this.computeVisualDiffPercent(prevProbe.dataUrl, nextProbe.dataUrl);
      prevProbe = nextProbe;

      // UI has visibly responded AND animations/transitions have settled (<0.35% inter-frame motion)
      if (diffFromBefore >= 0.2 && interFrameDiff < 0.35) {
        break;
      }
      // If nothing changed after 420ms, stop waiting for a non-existent transition
      if (diffFromBefore < 0.15 && Date.now() - started >= 420) {
        break;
      }
    }

    // Perform final OCR pass if requested
    const finalShot = withOcr
      ? await this.captureScreenClean(windowsToEvade, false, displayIndex, true).catch(() => prevProbe!)
      : prevProbe;

    const diffPercent = beforeDataUrl
      ? this.computeVisualDiffPercent(beforeDataUrl, finalShot.dataUrl)
      : 100;

    return { shot: finalShot, diffPercent };
  }
}
