import { BROWSER_PROFILES, type BrowserProfile } from '../../shared/types';
import { app, BrowserWindow, type BrowserWindowConstructorOptions, type DownloadItem, Rectangle, screen, shell, type WebContents, WebFrameMain } from 'electron';
import * as crypto from 'node:crypto';
import * as fs from 'fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserCheck, BrowserDownload, BrowserLayout, ControlledBrowserCommand, ControlledBrowserState } from '../../shared/types';
import { matchesExplicitReceipt } from '../agent/browserEvidenceReview';
import { browserAuthGate } from '../agent/takeoverDetector';

export interface BrowserSemanticSnapshot {
  url: string;
  title: string;
  textExcerpt: string;
  elementsText: string;
  frameCount: number;
  previewDataUrl?: string;
  refreshing?: boolean;
  documentId?: string;
  mode?: 'builtin' | 'external_cdp';
}

export interface BrowserEvidencePage {
  tabId: string;
  url: string;
  lines: string[];
  complete: boolean;
}

interface BrowserTab {
  id: string;
  window: BrowserWindow;
  openerId?: string;
  error?: string;
  failedUrl?: string;
  profile: BrowserProfile;
  navigationVersion: number;
  diagnostics?: {
    status?: number;
    loadError?: string;
    errorCount: number;
    errors: Array<{ kind: string; source: string; line: number }>;
  };
}

function loopbackOrigin(input: string): string | undefined {
  if (!URL.canParse(input)) return;
  const url = new URL(input);
  if (['http:', 'https:'].includes(url.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
      !url.username && !url.password) return url.origin;
}

class SnapshotInvalidated extends Error {}

const TAB_LIMIT = 16;
const DOWNLOAD_HISTORY_LIMIT = 30;

export interface BrowserActionResult {
  message: string;
  snapshot: BrowserSemanticSnapshot;
  outcome: 'blocked' | 'dispatched' | 'verified' | 'unknown';
  verification?: BrowserCheck;
  download?: BrowserDownload;
}

export interface BrowserFieldEdit {
  label: string;
  value: string;
}

const BATCH_TEXT_FIELD = 'textarea:not([readonly]), input:is(:not([type]),[type=text],[type=search],[type=email],[type=tel],[type=url],[type=number],[type=date],[type=time]):not([readonly])';

export interface BrowserRefAnchors {
  tab?: string;
  profile: BrowserProfile;
  subjects: ReadonlyMap<string, string>;
  contexts: ReadonlyMap<string, string>;
}

interface BrowserContextMarker {
  marker: string;
  identity: string;
  contextId: string;
}

export interface BrowserActionBinding {
  context: BrowserContextMarker[];
  focus?: string;
}

interface RefTarget {
  label: string;
  tag: string;
  choices?: string[];
  frame?: WebFrameMain;
  localAttrVal: string;
  identity: string;
  contextId: string;
  contextRole?: 'account' | 'recipient';
  subject: string;
  isExternalCdp?: boolean;
}

export interface ExternalCdpTab {
  id: string;
  title: string;
  url: string;
  webSocketDebuggerUrl: string;
  type: string;
}

/**
 * Lightweight zero-dependency RFC-6455 WebSocket client for localhost Chrome DevTools Protocol (CDP).
 */
class MiniCdpClient {
  private socket?: import('node:stream').Duplex;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private rxBuf: Buffer = Buffer.alloc(0);
  private closed = false;

  static async connect(wsUrl: string, timeoutMs = 4000): Promise<MiniCdpClient> {
    const client = new MiniCdpClient();
    await client.open(wsUrl, timeoutMs);
    return client;
  }

  private open(wsUrl: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const parsed = new URL(wsUrl);
      const key = crypto.randomBytes(16).toString('base64');
      const req = http.request({
        hostname: parsed.hostname || '127.0.0.1',
        port: Number(parsed.port) || 9222,
        path: parsed.pathname + parsed.search,
        method: 'GET',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': key,
          'Sec-WebSocket-Version': '13'
        },
        timeout: timeoutMs
      });

      req.on('upgrade', (_res, socket, head) => {
        this.socket = socket;
        if (head && head.length > 0) {
          this.onData(head);
        }
        socket.on('data', (chunk: Buffer) => this.onData(chunk));
        socket.on('error', (err) => this.closeWithError(err));
        socket.on('close', () => this.closeWithError(new Error('CDP WebSocket closed')));
        resolve();
      });

      req.on('timeout', () => {
        req.destroy();
        reject(new Error('连接外部浏览器 CDP 超时'));
      });
      req.on('error', (err) => reject(err));
      req.end();
    });
  }

  private onData(chunk: Buffer): void {
    this.rxBuf = Buffer.concat([this.rxBuf, chunk]);
    while (this.rxBuf.length >= 2) {
      const firstByte = this.rxBuf[0];
      const secondByte = this.rxBuf[1];
      const opcode = firstByte & 0x0f;
      const masked = (secondByte & 0x80) !== 0;
      let payloadLen = secondByte & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.rxBuf.length < 4) return;
        payloadLen = this.rxBuf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.rxBuf.length < 10) return;
        payloadLen = Number(this.rxBuf.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (this.rxBuf.length < offset + maskLen + payloadLen) return;

      let payload = this.rxBuf.subarray(offset + maskLen, offset + maskLen + payloadLen);
      if (masked) {
        const mask = this.rxBuf.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payload.length);
        for (let i = 0; i < payload.length; i++) {
          unmasked[i] = payload[i] ^ mask[i % 4];
        }
        payload = unmasked;
      }
      this.rxBuf = this.rxBuf.subarray(offset + maskLen + payloadLen);

      if (opcode === 0x8) {
        this.closeWithError(new Error('CDP Peer closed connection'));
        return;
      }
      if (opcode === 0x9) {
        this.sendFrame(0x0a, payload); // Pong
        continue;
      }
      if (opcode === 0x1) {
        try {
          const msg = JSON.parse(payload.toString('utf-8'));
          if (typeof msg.id === 'number') {
            const entry = this.pending.get(msg.id);
            if (entry) {
              this.pending.delete(msg.id);
              clearTimeout(entry.timer);
              if (msg.error) entry.reject(new Error(msg.error.message || 'CDP command error'));
              else entry.resolve(msg.result);
            }
          }
        } catch {}
      }
    }
  }

  private sendFrame(opcode: number, data: Buffer): void {
    if (!this.socket || this.closed) return;
    const mask = crypto.randomBytes(4);
    const len = data.length;
    let header: Buffer;
    if (len < 126) {
      header = Buffer.allocUnsafe(2);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | len;
    } else if (len < 65536) {
      header = Buffer.allocUnsafe(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.allocUnsafe(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    const maskedPayload = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) {
      maskedPayload[i] = data[i] ^ mask[i % 4];
    }
    this.socket.write(Buffer.concat([header, mask, maskedPayload]));
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 7000): Promise<any> {
    if (!this.socket || this.closed) {
      return Promise.reject(new Error('CDP 未连接'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 指令超时 (${method})`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const raw = Buffer.from(JSON.stringify({ id, method, params }), 'utf-8');
      this.sendFrame(0x1, raw);
    });
  }

  private closeWithError(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
    try {
      this.socket?.destroy();
    } catch {}
    this.socket = undefined;
  }

  isOpen(): boolean {
    return Boolean(this.socket && !this.closed);
  }

  close(): void {
    this.closeWithError(new Error('closed'));
  }
}

// Reusable JS snippet injected into each frame (pierces arbitrary nested open Shadow DOMs!)
const nodeRegistryKey = JSON.stringify('petpilot.' + crypto.randomUUID());
const SHADOW_PIERCING_HELPERS_JS = `
  // DOM attributes survive cloneNode. Keep live identity and value versions
  // outside the markup and let detached nodes be collected with the document.
  const __pilotRegistry = (() => {
    const key = Symbol.for(${nodeRegistryKey});
    if (!window[key]) {
      const nodes = new WeakMap();
      const nonce = () => crypto.getRandomValues(new Uint32Array(4)).join('-');
      Object.defineProperty(window, key, { value: (el, slot, value) => {
        let state = nodes.get(el);
        if (!state) nodes.set(el, state = Object.create(null));
        if (!state[slot] || state[slot].value !== value) state[slot] = { value, version: nonce() };
        return state[slot].version;
      } });
    }
    return window[key];
  })();

  function __pilotFocused() {
    let el = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    return el;
  }

  function __pilotSensitiveField(el) {
    return Boolean(el && (el.type === 'password' || /(?:cc-|password|one-time-code)/i.test(el.autocomplete || '')));
  }

  function __pilotContext(el) {
    if (el instanceof HTMLInputElement && ['password', 'hidden', 'file'].includes(el.type)) return '';
    const state = el instanceof HTMLSelectElement ?
      [...el.selectedOptions].map(option => [option.value, option.label, option.index]) :
      el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? [el.value, el.checked] :
        [el.innerText, el.value, el.getAttribute('aria-label'), el.getAttribute('aria-selected'),
          el.getAttribute('aria-valuetext'), el.getAttribute('data-account'), el.getAttribute('data-account-id'),
          el.getAttribute('data-recipient'), el.getAttribute('data-recipient-id')];
    return __pilotRegistry(el, 'context', JSON.stringify(state));
  }

  function __pilotMatchesContext(entry) {
    const el = entry && __pilotFindByRefDeep(document, entry.marker);
    return Boolean(el && entry.contextId && __pilotIdentity(el) === entry.identity &&
      __pilotContext(el) === entry.contextId && el.checkVisibility({ visibilityProperty: true, opacityProperty: true }));
  }

  function __pilotBound(binding) {
    if (!binding) return true;
    if (!binding.context.every(__pilotMatchesContext)) return false;
    const focus = binding.focus && __pilotFocused();
    return !binding.focus || Boolean(focus && focus.tagName !== 'IFRAME' && __pilotIdentity(focus) === binding.focus);
  }

  function __pilotAccessibleName(el) {
    const root = el.getRootNode();
    const labelled = (el.getAttribute('aria-labelledby') || '').split(/\\s+/).filter(Boolean)
      .map((id) => root.getElementById(id)?.textContent || '').join(' ').trim();
    const labels = Array.from(el.labels || [], (label) => label.innerText).join(' ').trim();
    return labelled || el.getAttribute('aria-label') || labels || el.getAttribute('placeholder') ||
      el.getAttribute('title') || el.getAttribute('name') || '';
  }

  function __pilotIdentity(el) {
    const form = el.form || el.closest('form');
    const options = el instanceof HTMLSelectElement ?
      [...el.options].map(option => [option.value, option.label, option.matches(':disabled')]) : undefined;
    return __pilotRegistry(el, 'target', JSON.stringify([__pilotSemantic(el), options,
      form && [__pilotRegistry(form, 'node'), form.action, form.method, form.target],
      el.getAttribute('formaction'), el.getAttribute('formmethod'), el.getAttribute('formtarget')]));
  }

  // Receipt deduplication must still recognize a submission after a reload.
  function __pilotSemantic(el) {
    return JSON.stringify([el.tagName, el.id, el.getAttribute('type'), el.getAttribute('role'), el.getAttribute('href'),
      __pilotAccessibleName(el), el.getAttribute('name'), el.getAttribute('placeholder'), el.getAttribute('title'),
      el.matches('input,textarea,select,[contenteditable]') ? '' : (el.innerText || '').trim().slice(0, 120)]);
  }

  function __pilotBlocked(el) {
    if (el.matches(':disabled') || el.closest('[aria-disabled="true"], [inert]')) return '控件已禁用';
    if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return '控件不可见';
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    const root = el.getRootNode();
    const hit = root.elementFromPoint(
      (Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2,
      (Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2
    );
    return !hit || (hit !== el && !el.contains(hit)) ? '控件被遮挡或不在视口' : '';
  }

  function __pilotCollectInteractive(framePrefix, startCounter) {
    let counter = startCounter;
    const items = [];
    const textChunks = [];

    const isVis = (el) => {
      if (el.tagName === 'INPUT' && el.type === 'file') return true;
      const rect = el.getBoundingClientRect();
      if (rect.width < 3 || rect.height < 3) return false;
      if (rect.bottom < -80 || rect.top > window.innerHeight + 480) return false;
      const st = window.getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden' && parseFloat(st.opacity || '1') > 0.02;
    };

    const interactiveSel = [
      'a[href]', 'button', 'input', 'textarea', 'select', 'summary',
      '[role="button"]', '[role="link"]', '[role="tab"]', '[role="menuitem"]',
      '[role="option"]', '[role="combobox"]', '[role="switch"]', '[role="checkbox"]',
      '[role="radio"]', '[contenteditable="true"]', '[onclick]'
    ].join(', ');

    function walkRoot(root) {
      if (!root) return;
      try {
        root.querySelectorAll('[data-pilot-ref]').forEach((n) => n.removeAttribute('data-pilot-ref'));
      } catch {}

      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let node = walker.currentNode;
      while (node) {
        const el = node;
        if (el.nodeType === 1) {
          let matches = false;
          try { matches = el.matches && el.matches(interactiveSel); } catch {}
          if (matches && items.length < 110 && isVis(el)) {
            const localVal = framePrefix + '_' + counter;
            counter += 1;
            el.setAttribute('data-pilot-ref', localVal);

            const tag = el.tagName.toLowerCase();
            const type = el.getAttribute('type') || el.getAttribute('role') || '';
            const accessibleName = __pilotAccessibleName(el);
            const ownText = tag === 'select' ? '' : el.innerText;
            let txt = (tag === 'select' || !ownText?.trim() ? accessibleName : ownText).replace(/\\s+/g, ' ').trim().slice(0, 72);
            if (tag === 'input' && type === 'file' && !txt) {
              txt = '文件上传控件 (可直接调用 upload_files 静默上传)';
            }

            let stateInfo = '';
            let choices;
            if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
              stateInfo = el.checked ? ' [已勾选]' : ' [未勾选]';
            } else if (el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-selected') === 'true') {
              stateInfo = ' [已选中]';
            } else if (tag === 'select') {
              const opts = Array.from(el.options || []).slice(0, 10).map((o) =>
                ({ label: o.label.slice(0, 32), value: o.value.slice(0, 40), ...(o.matches(':disabled') ? { disabled: true } : {}) }));
              choices = opts.map(({ label }) => label);
              const curVal = el.options && el.selectedIndex >= 0 ? (el.options[el.selectedIndex].text || el.value) : el.value;
              stateInfo = (curVal ? ' value="' + String(curVal).slice(0, 32) + '"' : '') +
                          (opts.length ? ' options=' + JSON.stringify(opts) : '');
            } else if (el.matches('[role="combobox"],[aria-haspopup="listbox"]') && el.hasAttribute('aria-expanded')) {
              stateInfo = el.getAttribute('aria-expanded') === 'true' ? ' [已展开]' : ' [已收起]';
            } else if ((tag === 'input' || tag === 'textarea') && type !== 'password' && type !== 'file' && el.value) {
              stateInfo = ' value="' + String(el.value).replace(/\\s+/g, ' ').slice(0, 48) + '"';
            }

            const href = tag === 'a' ? (el.getAttribute('href') || '').slice(0, 55) : '';
            const disabled = el.disabled || el.getAttribute('aria-disabled') === 'true' ? ' [disabled]' : '';
            // Recognize identity selectors, never infer the account from free-form draft text.
            let contextRole;
            if (el.matches('select, button, [role="button"], [role="combobox"]')) {
              const hint = [accessibleName, el.id, el.getAttribute('name'), txt].join(' ');
              if (el.matches('[data-account],[data-account-id]') || /当前账号|当前账户|切换账号|切换账户|^账号|^账户|\\baccount\\b/i.test(hint.trim())) contextRole = 'account';
              else if (el.matches('[data-recipient],[data-recipient-id]') || /收件人|接收对象|\\brecipient\\b/i.test(hint)) contextRole = 'recipient';
            }
            items.push({ localVal, tag, type, txt, choices, stateInfo, disabled, href, contextRole,
              identity: __pilotIdentity(el), contextId: __pilotContext(el) });
          }

          if (el.shadowRoot) {
            walkRoot(el.shadowRoot);
          }
        }
        node = walker.nextNode();
      }
    }

    walkRoot(document);
    const rawBody = (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 2600);
    if (rawBody) textChunks.push(rawBody);

    return { items, bodyText: textChunks.join('\\n'), title: document.title || '', url: location.href, nextCounter: counter };
  }

  function __pilotFindByRefDeep(root, targetVal) {
    if (!root) return null;
    try {
      const direct = root.querySelector('[data-pilot-ref="' + targetVal + '"]');
      if (direct) return direct;
    } catch {}
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let n = walker.currentNode;
    while (n) {
      if (n.shadowRoot) {
        const found = __pilotFindByRefDeep(n.shadowRoot, targetVal);
        if (found) return found;
      }
      n = walker.nextNode();
    }
    return null;
  }

  function __pilotFindFileInputs(root) {
    const result = [...root.querySelectorAll('input[type="file"]')];
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) result.push(...__pilotFindFileInputs(el.shadowRoot));
    }
    return result;
  }
`;

const WORKBENCH_MIN_WIDTH = 820;
const BROWSER_MIN_WIDTH = 380;
const WINDOW_GAP = 12;
const BROWSER_HOME = 'https://www.baidu.com';

function httpUrl(input: string): string {
  const address = input.trim();
  try {
    if (!address || /\s/.test(address)) throw new Error();
    const url = new URL(address.includes('://') ? address : 'https://' + address);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error();
    return url.href;
  } catch {
    throw new Error('请输入有效的 HTTP 或 HTTPS 网页地址。');
  }
}

export class SemanticBrowserEngine {
  private win: BrowserWindow | null = null;
  private nextRefId = 1;
  private snapshotIndex = 0;
  private pendingSnapshot?: Promise<BrowserSemanticSnapshot>;
  private refRegistry = new Map<string, RefTarget>();
  private layout: BrowserLayout = 'side';
  private preferredLayout: BrowserLayout = 'side';
  private docked?: { window: BrowserWindow; previous: Rectangle; assigned: Rectangle };
  private tabs = new Map<string, BrowserTab>();
  private activeTabId?: string;
  private downloads = new Map<string, BrowserDownload>();
  private downloadSources = new Map<string, string>();
  private downloadsLoaded = false;
  private downloadSessions = new Set<Electron.Session>();
  private profile: BrowserProfile = 'personal';
  private profileLease?: { profile: BrowserProfile; owner: symbol };

  // External real browser (Chrome/Edge/Brave/Arc) CDP session state
  private externalCdp?: {
    endpointBase: string;
    tabId: string;
    tabTitle: string;
    tabUrl: string;
    wsUrl: string;
    client: MiniCdpClient;
  };

  constructor(private onStateChange?: (state: ControlledBrowserState) => void, private iconPath?: string) {}

  getBrowserWindowForEvasion(): BrowserWindow | null {
    return this.win && !this.win.isDestroyed() && this.layout === 'popup' ? this.win : null;
  }

  isUsingExternalCdp(): boolean {
    return Boolean(this.externalCdp?.client.isOpen());
  }

  leaseProfile(profile: BrowserProfile): () => void {
    if (this.profile !== profile || this.profileLease) throw new Error('受控浏览器身份已变化或正在执行其他操作。');
    const owner = Symbol();
    this.profileLease = { profile, owner };
    return () => {
      if (this.profileLease?.owner === owner) this.profileLease = undefined;
    };
  }

  private assertProfileAccess(profile: BrowserProfile) {
    if (this.profileLease && this.profileLease.profile !== profile) {
      throw new Error('当前浏览器操作尚未完成，请稍后切换身份。');
    }
  }

  getState(): ControlledBrowserState {
    const win = this.win;
    const contents = win && !win.isDestroyed() ? win.webContents : undefined;
    const active = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
    return {
      open: Boolean(contents && win?.isVisible() && !win.isMinimized()),
      layout: this.layout,
      url: active?.failedUrl || contents?.getURL() || '',
      loading: contents?.isLoadingMainFrame() ?? false,
      canGoBack: contents?.navigationHistory.canGoBack() ?? false,
      canGoForward: contents?.navigationHistory.canGoForward() ?? false,
      error: active?.error,
      activeTabId: active?.id,
      profile: this.profile,
      tabs: [...this.tabs.values()].filter((tab) => !tab.window.isDestroyed()).map((tab) => ({
        id: tab.id, openerId: tab.openerId, profile: tab.profile,
        title: tab.window.webContents.getTitle(),
        url: tab.failedUrl || tab.window.webContents.getURL(),
        loading: tab.window.webContents.isLoadingMainFrame()
      })),
      downloads: this.listDownloads().filter((item) => (item.profile || 'personal') === this.profile)
    };
  }

  private notify(): void {
    this.onStateChange?.(this.getState());
  }

  private discoverCandidateCdpEndpoints(explicitEndpoint?: string): string[] {
    const candidates: string[] = [];
    if (explicitEndpoint?.trim()) {
      const clean = explicitEndpoint.trim().replace(/\/$/, '');
      candidates.push(clean.startsWith('http') ? clean : `http://${clean}`);
    }
    candidates.push('http://127.0.0.1:9222', 'http://127.0.0.1:9223', 'http://127.0.0.1:9333');

    // Also inspect Chrome / Edge / Brave / Arc DevToolsActivePort files if present
    const home = os.homedir();
    const portFiles =
      process.platform === 'darwin'
        ? [
            path.join(home, 'Library/Application Support/Google/Chrome/DevToolsActivePort'),
            path.join(home, 'Library/Application Support/Microsoft Edge/DevToolsActivePort'),
            path.join(home, 'Library/Application Support/Arc/User Data/DevToolsActivePort'),
            path.join(home, 'Library/Application Support/BraveSoftware/Brave-Browser/DevToolsActivePort')
          ]
        : process.platform === 'win32'
          ? [
              path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/User Data/DevToolsActivePort'),
              path.join(process.env.LOCALAPPDATA || '', 'Microsoft/Edge/User Data/DevToolsActivePort')
            ]
          : [];

    for (const pf of portFiles) {
      try {
        if (pf && fs.existsSync(pf)) {
          const firstLine = fs.readFileSync(pf, 'utf-8').split(/\r?\n/)[0]?.trim();
          const port = Number(firstLine);
          if (port > 1024 && port < 65536) {
            candidates.push(`http://127.0.0.1:${port}`);
          }
        }
      } catch {}
    }

    return Array.from(new Set(candidates));
  }

  async listExternalTabs(explicitEndpoint?: string): Promise<{ endpoint: string; tabs: ExternalCdpTab[] } | null> {
    const endpoints = this.discoverCandidateCdpEndpoints(explicitEndpoint);
    for (const ep of endpoints) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 1500);
        const res = await fetch(`${ep}/json/list`, { signal: ctrl.signal }).finally(() => clearTimeout(timer));
        if (!res.ok) continue;
        const list = (await res.json()) as any[];
        const pages: ExternalCdpTab[] = list
          .filter(
            (t) =>
              t?.type === 'page' &&
              t?.webSocketDebuggerUrl &&
              typeof t.url === 'string' &&
              !t.url.startsWith('devtools://') &&
              !t.url.startsWith('chrome-extension://')
          )
          .map((t) => ({
            id: String(t.id),
            title: String(t.title || ''),
            url: String(t.url || ''),
            webSocketDebuggerUrl: String(t.webSocketDebuggerUrl),
            type: String(t.type)
          }));
        if (pages.length > 0) {
          return { endpoint: ep, tabs: pages };
        }
      } catch {}
    }
    return null;
  }

  async connectExternalBrowser(
    tabQueryOrIndex?: string,
    explicitEndpoint?: string
  ): Promise<{ ok: boolean; message: string; snapshot?: BrowserSemanticSnapshot }> {
    const found = await this.listExternalTabs(explicitEndpoint);
    if (!found || found.tabs.length === 0) {
      return {
        ok: false,
        message:
          '未检测到开启远程调试端口的外部 Chrome/Edge 浏览器。如需直接复用真实浏览器登录态，可在 Chrome 地址栏打开 `chrome://inspect/#remote-debugging` 开启调试，或用终端启动带 `--remote-debugging-port=9222` 的浏览器实例；当前可继续使用内置受控浏览器或 `os_script` 控制外部浏览器。'
      };
    }

    const q = (tabQueryOrIndex || '').trim().toLowerCase();
    const index = /^\d+$/.test(q) ? Number(q) : -1;
    const exact = q && found.tabs.find((tab) => tab.id.toLowerCase() === q);
    const matches = exact ? [exact] : index >= 0 ? found.tabs.slice(index, index + 1) : q
      ? found.tabs.filter((tab) => tab.title.toLowerCase().includes(q) || tab.url.toLowerCase().includes(q))
      : found.tabs;
    if (matches.length !== 1) {
      return { ok: false, message: matches.length ? '找到多个外部标签页。请指定唯一标签页编号。' : '指定的外部标签页不存在，请重新选择。' };
    }
    const [target] = matches;

    try {
      this.disconnectExternalBrowser();
      const client = await MiniCdpClient.connect(target.webSocketDebuggerUrl);
      await client.send('Page.enable').catch(() => {});
      await client.send('Runtime.enable').catch(() => {});
      await client.send('DOM.enable').catch(() => {});
      this.externalCdp = {
        endpointBase: found.endpoint,
        tabId: target.id,
        tabTitle: target.title,
        tabUrl: target.url,
        wsUrl: target.webSocketDebuggerUrl,
        client
      };
      const snap = await this.snapshot();
      return {
        ok: true,
        message: `🔗 已成功接管用户外部真实浏览器标签页：「${snap.title || target.title}」(${snap.url})，可直接复用已登录 Cookie 与扩展态操控 @b 元素！`,
        snapshot: snap
      };
    } catch (e: any) {
      return {
        ok: false,
        message: `连接外部浏览器标签页失败：${e?.message || String(e)}`
      };
    }
  }

  disconnectExternalBrowser(): void {
    if (this.externalCdp) {
      this.externalCdp.client.close();
      this.externalCdp = undefined;
      this.snapshotIndex++;
      this.refRegistry.clear();
    }
  }

  private async evalExternalJs(expression: string): Promise<any> {
    if (!this.externalCdp?.client.isOpen()) {
      throw new Error('外部浏览器 CDP 连接已断开');
    }
    const res = await this.externalCdp.client.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true
    });
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || 'External page JS evaluation failed');
    }
    return res?.result?.value;
  }

  getActiveTaskUrl(): string {
    return this.isUsingExternalCdp() ? this.externalCdp?.tabUrl || '' : this.getState().url;
  }

  private windowOptions(profile: BrowserProfile): BrowserWindowConstructorOptions {
    return {
      width: 520,
      height: 560,
      minWidth: 340,
      minHeight: 290,
      show: false,
      fullscreenable: false,
      title: 'PetPilot 受控浏览器',
      icon: this.iconPath,
      webPreferences: {
        partition: profile === 'personal' ? 'persist:petpilot-browser' : `persist:petpilot-browser-${profile}`,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    };
  }

  private ensureWindow(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const tab = this.registerTab(new BrowserWindow(this.windowOptions(this.profile)), this.profile);
    this.activateTab(tab);
    return tab.window;
  }

  private registerTab(window: BrowserWindow, profile: BrowserProfile, openerId?: string): BrowserTab {
    const tab: BrowserTab = { id: crypto.randomUUID(), window, openerId, profile, navigationVersion: 0 };
    this.tabs.set(tab.id, tab);
    const contents = window.webContents;
    if (!this.downloadSessions.has(contents.session)) {
      this.downloadSessions.add(contents.session);
      contents.session.on('will-download', this.onDownload);
    }
    contents.setWindowOpenHandler(({ url }) => {
      if (this.tabs.size >= TAB_LIMIT || !(/^https?:\/\//i.test(url) || url === 'about:blank')) {
        return { action: 'deny' };
      }
      return { action: 'allow', overrideBrowserWindowOptions: this.windowOptions(profile) };
    });
    contents.on('did-create-window', (popup) => {
      if (this.tabs.size >= TAB_LIMIT) { popup.destroy(); return; }
      const child = this.registerTab(popup, profile, tab.id);
      if (this.activeTabId === tab.id) this.activateTab(child);
      else this.notify();
    });
    contents.on('did-start-navigation', (_event, url, isInPlace, isMainFrame) => {
      if (!isMainFrame) return;
      tab.navigationVersion++;
      if (tab.id === this.activeTabId) {
        this.snapshotIndex++;
        this.refRegistry.clear();
      }
      if (!isInPlace) {
        tab.error = undefined;
        tab.failedUrl = undefined;
        tab.diagnostics = loopbackOrigin(url) ? { errors: [], errorCount: 0 } : undefined;
      }
      this.notify();
    });
    contents.on('did-fail-load', (_event, code, description, failedUrl, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      tab.error = `网页加载失败（${description}），请检查地址或重试。`;
      tab.failedUrl = failedUrl;
      if (tab.diagnostics && loopbackOrigin(failedUrl)) {
        tab.diagnostics.loadError = /^ERR_[A-Z0-9_]+$/.test(description) ? description : String(code);
      }
      this.notify();
    });
    contents.on('did-start-loading', () => this.notify());
    contents.on('did-stop-loading', () => this.notify());
    contents.on('did-navigate', (_event, url, status) => {
      if (!loopbackOrigin(url)) tab.diagnostics = undefined;
      else {
        tab.diagnostics ??= { errors: [], errorCount: 0 };
        if (status >= 100) tab.diagnostics.status = status;
      }
      this.notify();
    });
    contents.on('console-message', (_event, level, message, line, source) => {
      const origin = loopbackOrigin(contents.getURL());
      if (level !== 3 || !tab.diagnostics || !origin || loopbackOrigin(source) !== origin) return;
      const kind = message.match(/\b(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|AggregateError)\b/)?.[0] ??
        message.match(/\bERR_[A-Z0-9_]+\b/)?.[0] ?? 'ConsoleError';
      tab.diagnostics.errorCount++;
      tab.diagnostics.errors.push({ kind, source: new URL(source).pathname.slice(0, 160), line });
      if (tab.diagnostics.errors.length > 20) tab.diagnostics.errors.shift();
    });
    contents.on('did-navigate-in-page', () => this.notify());
    contents.on('page-title-updated', () => this.notify());
    window.on('show', () => this.notify());
    window.on('restore', () => this.notify());
    window.on('minimize', () => {
      if (this.activeTabId === tab.id) this.restoreWorkbench();
      this.notify();
    });
    window.on('hide', () => {
      if (this.activeTabId === tab.id) this.restoreWorkbench();
      this.notify();
    });
    let closeBounds: Rectangle | undefined;
    window.on('close', (event) => {
      if (tab.openerId) {
        if (window.isVisible()) closeBounds = window.getBounds();
        return;
      } // Includes window.close() after an authentication handoff.
      event.preventDefault();
      window.hide();
    });
    window.on('closed', () => {
      this.tabs.delete(tab.id);
      if (this.activeTabId === tab.id) {
        this.win = null;
        this.activeTabId = undefined;
        const candidates = [...this.tabs.values()].filter((item) => item.profile === tab.profile);
        const fallback = (tab.openerId ? this.tabs.get(tab.openerId) : undefined) ?? candidates.at(-1);
        if (fallback) {
          this.activateTab(fallback);
          if (closeBounds) {
            fallback.window.setBounds(closeBounds);
            fallback.window.showInactive();
          }
        } else this.restoreWorkbench();
      }
      this.notify();
    });
    return tab;
  }

  private activateTab(tab: BrowserTab): void {
    if (this.activeTabId === tab.id) return;
    const previous = this.win && !this.win.isDestroyed() ? this.win : undefined;
    const visible = previous?.isVisible() ?? Boolean(this.docked);
    const bounds = previous?.getBounds();
    const parent = previous?.getParentWindow();
    this.activeTabId = tab.id;
    this.profile = tab.profile;
    this.win = tab.window;
    this.snapshotIndex++;
    this.refRegistry.clear();
    previous?.hide();
    if (bounds) tab.window.setBounds(bounds);
    if (parent && parent !== tab.window && !parent.isDestroyed()) tab.window.setParentWindow(parent);
    if (visible) tab.window.showInactive();
    this.notify();
  }

  async newTab(url?: string, profile = this.profile): Promise<string> {
    this.assertProfileAccess(profile);
    if (!BROWSER_PROFILES.includes(profile)) throw new Error('未知的浏览器身份。');
    if (this.tabs.size >= TAB_LIMIT) throw new Error('受控浏览器标签页数量已达上限。');
    const address = url ? httpUrl(url) : 'about:blank';
    this.disconnectExternalBrowser();
    const tab = this.registerTab(new BrowserWindow(this.windowOptions(profile)), profile);
    this.activateTab(tab);
    const contents = tab.window.webContents;
    await tab.window.loadURL(address);
    // Electron can resolve loadURL at did-finish-load, before did-stop-loading.
    // A second navigation in that interval can receive the first page's stop.
    await this.waitForMainFrame(contents);
    if (contents.isDestroyed() || contents.isLoadingMainFrame()) {
      throw new Error('新标签页已关闭或仍在加载，请核对当前页面。');
    }
    return tab.id;
  }

  // Background callers may open several profiles in parallel. Only callers
  // that will act on the foreground page need exclusive ownership of it.
  async openActiveTab(url?: string, profile = this.profile): Promise<string> {
    const id = await this.newTab(url, profile);
    if (this.getActionTabId() !== id) throw new Error('新标签页已切换，请核对当前页面。');
    return id;
  }

  async switchProfile(profile: BrowserProfile): Promise<void> {
    this.assertProfileAccess(profile);
    if (!BROWSER_PROFILES.includes(profile)) throw new Error('未知的浏览器身份。');
    const existing = [...this.tabs.values()].filter((tab) => tab.profile === profile && !tab.window.isDestroyed()).at(-1);
    if (existing) this.switchTab(existing.id);
    else await this.openActiveTab(undefined, profile);
  }

  switchTab(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.window.isDestroyed()) throw new Error('这个标签页已关闭。');
    this.assertProfileAccess(tab.profile);
    this.disconnectExternalBrowser();
    this.activateTab(tab);
  }

  closeTab(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.window.isDestroyed()) throw new Error('这个标签页已关闭。');
    const wasVisible = tabId === this.activeTabId && tab.window.isVisible();
    const bounds = wasVisible ? tab.window.getBounds() : undefined;
    // Select the opener before destroying an active popup so the browser stays visible.
    if (tabId === this.activeTabId) {
      const fallback = (tab.openerId ? this.tabs.get(tab.openerId) : undefined) ??
        [...this.tabs.values()].filter((candidate) => candidate.id !== tabId && candidate.profile === tab.profile).at(-1);
      if (fallback) this.activateTab(fallback);
    }
    tab.window.destroy();
    if (wasVisible && bounds && this.win && !this.win.isDestroyed()) {
      this.win.setBounds(bounds);
      this.win.showInactive();
    }
  }

  private get downloadHistoryPath(): string {
    return path.join(app.getPath('userData'), 'petpilot-browser-downloads.json');
  }

  listDownloads(): BrowserDownload[] {
    if (!this.downloadsLoaded) {
      this.downloadsLoaded = true;
      try {
        const stored: BrowserDownload[] = JSON.parse(fs.readFileSync(this.downloadHistoryPath, 'utf8'));
        for (const item of stored.slice(0, DOWNLOAD_HISTORY_LIMIT).reverse()) {
          if (item && typeof item.id === 'string' && item.state !== 'progressing') this.downloads.set(item.id, item);
        }
      } catch {}
    }
    return [...this.downloads.values()].reverse().slice(0, DOWNLOAD_HISTORY_LIMIT);
  }

  listProfileDownloads() {
    return this.listDownloads().filter((item) => (item.profile || 'personal') === this.profile);
  }

  getCompletedDownload(id: string): BrowserDownload | undefined {
    this.listDownloads();
    const item = this.downloads.get(id);
    if (item?.state !== 'completed' || !item.filePath || (item.profile || 'personal') !== this.profile) return;
    try {
      const stat = fs.statSync(item.filePath);
      if (stat.isFile() && stat.size === item.receivedBytes &&
        (item.modifiedAt === undefined || stat.mtimeMs === item.modifiedAt)) return item;
    } catch {}
  }

  async waitForDownload(id: string, timeout: number, signal: AbortSignal): Promise<BrowserDownload | undefined> {
    this.listDownloads();
    const deadline = Date.now() + Math.max(100, Math.min(timeout, 60000));
    while (true) {
      signal.throwIfAborted();
      const item = this.downloads.get(id);
      if (item && (item.profile || 'personal') !== this.profile) return;
      if (item?.state !== 'progressing') {
        return item?.state === 'completed' ? this.getCompletedDownload(id) : item;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return item;
      await delay(Math.min(150, remaining), undefined, { signal });
    }
  }

  async linkedDownload(tabId: string, href: string, previous: Set<string>, waitMs: number, signal: AbortSignal) {
    const source = new URL(href);
    source.hash = '';
    const deadline = Date.now() + waitMs;
    while (true) {
      signal.throwIfAborted();
      const sourceHash = crypto.createHash('sha256').update(source.href).digest('hex');
      const matches = this.listProfileDownloads().filter((item) => item.tabId === tabId && !previous.has(item.id) &&
        (this.downloadSources.get(item.id) === source.href || item.sourceHash === sourceHash));
      if (matches.length > 1) return;
      if (matches.length === 1) {
        const remaining = deadline - Date.now();
        if (matches[0].state === 'progressing' && remaining <= 0) return { ...matches[0] };
        return this.waitForDownload(matches[0].id, Math.max(100, remaining), signal);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await delay(Math.min(80, remaining), undefined, { signal });
    }
  }

  private onDownload = (_event: Electron.Event, item: DownloadItem, contents: WebContents) => {
    const tab = [...this.tabs.values()].find((candidate) => candidate.window.webContents === contents);
    if (!tab) return;
    const fileName = path.win32.basename(item.getFilename()).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '') || 'download';
    const id = crypto.randomUUID();
    const record: BrowserDownload = { id, tabId: tab.id, profile: tab.profile, fileName, state: 'progressing', totalBytes: item.getTotalBytes(), receivedBytes: 0 };
    const history = this.listDownloads();
    for (const prior of history.slice(DOWNLOAD_HISTORY_LIMIT - 1)) {
      if (prior.state !== 'progressing') {
        this.downloads.delete(prior.id);
        this.downloadSources.delete(prior.id);
      }
    }
    const sourceUrl = item.getURLChain()[0] || item.getURL();
    if (URL.canParse(sourceUrl)) {
      const source = new URL(sourceUrl);
      source.hash = '';
      this.downloadSources.set(id, source.href);
      record.sourceHash = crypto.createHash('sha256').update(source.href).digest('hex');
    }
    this.downloads.set(id, record);
    const update = () => {
      record.receivedBytes = item.getReceivedBytes();
      record.totalBytes = item.getTotalBytes();
      this.notify();
    };
    try {
      const folder = path.join(app.getPath('downloads'), 'PetPilot');
      fs.mkdirSync(folder, { recursive: true });
      const destination = fs.mkdtempSync(path.join(folder, 'download-'));
      const savePath = path.join(destination, fileName);
      item.setSavePath(savePath);
      item.on('updated', update);
      item.once('done', (_done, state) => {
        record.state = state;
        if (state === 'completed') {
          record.filePath = savePath;
          try { record.modifiedAt = fs.statSync(savePath).mtimeMs; } catch {}
        }
        update();
        try {
          const target = this.downloadHistoryPath;
          const final = this.listDownloads().filter((entry) => entry.state !== 'progressing');
          fs.writeFileSync(target + '.tmp', JSON.stringify(final), { mode: 0o600 });
          fs.renameSync(target + '.tmp', target);
        } catch (error) {
          console.warn('无法保存下载记录', (error as Error).message);
        }
      });
      this.notify();
    } catch {
      record.state = 'interrupted';
      item.cancel();
      this.notify();
    }
  };

  private restoreWorkbench(): void {
    const docked = this.docked;
    this.docked = undefined;
    if (!docked || docked.window.isDestroyed() || docked.window.isFullScreen() || docked.window.isMaximized()) return;
    const current = docked.window.getBounds();
    const { assigned, previous } = docked;
    if (
      current.x === assigned.x &&
      current.y === assigned.y &&
      current.width === assigned.width &&
      current.height === assigned.height
    ) {
      docked.window.setBounds(previous);
    }
  }

  showInteractiveWindow(owner?: BrowserWindow | null, preferred = this.preferredLayout, defaultUrl = BROWSER_HOME): void {
    const win = this.ensureWindow();
    const workbench = owner && !owner.isDestroyed() ? owner : undefined;
    const display = workbench ? screen.getDisplayMatching(workbench.getBounds()) : screen.getPrimaryDisplay();
    const area = display.workArea;
    const split =
      preferred === 'side' &&
      workbench &&
      !workbench.isFullScreen() &&
      !workbench.isMaximized() &&
      area.width >= WORKBENCH_MIN_WIDTH + BROWSER_MIN_WIDTH + WINDOW_GAP;
    this.layout = split ? 'side' : 'popup';

    if (win.isMinimized()) win.restore();
    if (win.isMaximized()) win.unmaximize();

    if (split && workbench) {
      if (this.docked && this.docked.window !== workbench) this.restoreWorkbench();
      const previous = this.docked?.previous ?? workbench.getBounds();
      const browserWidth = Math.min(
        660,
        Math.max(BROWSER_MIN_WIDTH, Math.round(area.width * 0.37)),
        area.width - WORKBENCH_MIN_WIDTH - WINDOW_GAP
      );
      const workbenchWidth = area.width - browserWidth - WINDOW_GAP;
      win.setParentWindow(null);
      workbench.setBounds({ ...area, width: workbenchWidth });
      this.docked = { window: workbench, previous, assigned: workbench.getBounds() };
      win.setBounds({ ...area, x: area.x + workbenchWidth + WINDOW_GAP, width: browserWidth });
    } else {
      this.restoreWorkbench();
      win.setParentWindow(workbench?.isFullScreen() ? workbench : null);
      const width = Math.min(540, Math.max(360, Math.round(area.width * 0.45)));
      const height = Math.min(540, Math.max(300, Math.round(area.height * 0.6)));
      const anchor = workbench?.getBounds() ?? area;
      win.setBounds({
        x: Math.max(area.x, Math.min(area.x + area.width - width, anchor.x + anchor.width - width - WINDOW_GAP)),
        y: Math.max(area.y, Math.min(area.y + area.height - height, anchor.y + WINDOW_GAP)),
        width,
        height
      });
    }

    if (!win.isVisible()) win.showInactive();
    else if (this.layout === 'popup') win.moveTop();
    if (!win.webContents.getURL() && !win.webContents.isLoading() && !this.getState().error) {
      void this.loadPage(defaultUrl).catch(() => {});
    }
    this.notify();
  }

  async control(command: ControlledBrowserCommand, owner?: BrowserWindow | null): Promise<void> {
    if (command.action === 'layout') {
      this.preferredLayout = command.layout;
      this.showInteractiveWindow(owner, command.layout);
      return;
    }
    if (command.action === 'navigate') {
      await this.loadPage(command.url);
      return;
    }
    if (command.action === 'new_tab') { await this.openActiveTab(command.url, command.profile); return; }
    if (command.action === 'switch_profile') { await this.switchProfile(command.profile); return; }
    if (command.action === 'switch_tab') { this.switchTab(command.tabId); return; }
    if (command.action === 'close_tab') { this.closeTab(command.tabId); return; }
    if (command.action === 'reveal_download') {
      const item = this.getCompletedDownload(command.downloadId);
      if (!item?.filePath) throw new Error('下载未完成或文件已移动。');
      shell.showItemInFolder(item.filePath);
      return;
    }
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    const history = win.webContents.navigationHistory;
    switch (command.action) {
      case 'back':
        if (history.canGoBack()) history.goBack();
        break;
      case 'forward':
        if (history.canGoForward()) history.goForward();
        break;
      case 'reload':
        if (this.getState().error) await this.loadPage(this.getState().url);
        else win.webContents.reload();
        break;
      case 'close':
        this.restoreWorkbench();
        win.hide();
        break;
    }
  }

  private async waitForPageSettle(maxMs = 900): Promise<void> {
    const start = Date.now();
    if (this.isUsingExternalCdp()) {
      await new Promise((r) => setTimeout(r, 180));
      while (Date.now() - start < maxMs) {
        try {
          const readyState = await this.evalExternalJs('document.readyState');
          if (readyState === 'complete' || readyState === 'interactive') break;
        } catch {
          break;
        }
        await new Promise((r) => setTimeout(r, 120));
      }
      await new Promise((r) => setTimeout(r, 140));
      return;
    }

    const w = this.win;
    if (!w || w.isDestroyed()) return;
    await new Promise((r) => setTimeout(r, 150));
    while (w.webContents.isLoadingMainFrame() && Date.now() - start < maxMs) {
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => setTimeout(r, 140));
  }

  private async loadPage(input: string): Promise<void> {
    const url = httpUrl(input);
    if (this.isUsingExternalCdp()) {
      await this.externalCdp!.client.send('Page.navigate', { url });
      await this.waitForPageSettle(1800);
      return;
    }
    try {
      await this.ensureWindow().loadURL(url);
    } catch (error) {
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string' &&
        /^ERR_[A-Z0-9_]{1,60}$/.test(error.code) ? '（' + error.code + '）' : '';
      throw new Error(this.getState().error || '网页导航未完成' + code + '，请重试。');
    }
  }

  async navigate(url: string): Promise<BrowserSemanticSnapshot> {
    await this.loadPage(url);
    return this.snapshotAfterAction();
  }

  async readAuthSurface(tabId = this.getActionTabId()) {
    if (!tabId) return;
    const script = `
      (() => {
        if (!/^https?:\\/\\//.test(location.href) || document.readyState === 'loading') return null;
        const visible = (el) => el.getBoundingClientRect().width >= 10 && el.getBoundingClientRect().height >= 10 &&
          el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
        const roots = [document];
        let password = false, verification = false, challengeFrame = false;
        const headings = [document.title];
        for (const root of roots) {
          for (const element of root.querySelectorAll('*')) {
            if (element.shadowRoot && visible(element) && roots.length < 20) roots.push(element.shadowRoot);
          }
          const has = (selector) => [...root.querySelectorAll(selector)].some(visible);
          password ||= has('input[type=password]');
          verification ||= has('input[autocomplete=one-time-code],input[name=captcha i],input[name=otp i]');
          challengeFrame ||= [...root.querySelectorAll('iframe')].some((frame) => visible(frame) &&
            /recaptcha\\/(?:api2\\/(?:anchor|bframe)|enterprise\\/(?:anchor|bframe))|hcaptcha\\.com|challenges\\.cloudflare\\.com/i.test(frame.src));
          headings.push(...[...root.querySelectorAll('h1,h2,[role=heading]')].filter(visible).slice(0, 8)
            .map((el) => (el.textContent || '').trim().slice(0, 90)));
        }
        return { url: location.href, password, verification, challengeFrame, heading: headings.filter(Boolean).slice(0, 10).join(' ').slice(0, 800) };
      })()
    `;
    if (this.isUsingExternalCdp()) {
      const connection = this.externalCdp!;
      if (tabId !== connection.tabId) return;
      const evidence = await this.evalExternalJs(script).catch(() => undefined);
      if (!evidence || this.externalCdp !== connection) return;
      return { ...evidence, tabId, profile: this.profile } as import('../agent/takeoverDetector').BrowserAuthSurface;
    }
    const tab = this.tabs.get(tabId);
    if (!tab || tab.window.isDestroyed()) return;
    const contents = tab.window.webContents;
    const url = contents.getURL();
    const version = tab.navigationVersion;
    if (!/^https?:\/\//.test(url) || contents.isLoadingMainFrame()) return;
    const evidence = await contents.executeJavaScriptInIsolatedWorld(1002, [{ code: script }]).catch(() => undefined);
    if (!evidence || tab.navigationVersion !== version || tab.window.isDestroyed() || contents.getURL() !== url) return;
    return { ...evidence, url, tabId, profile: tab.profile } as import('../agent/takeoverDetector').BrowserAuthSurface;
  }

  async showExternalTakeover(tabId: string): Promise<void> {
    if (!this.isUsingExternalCdp() || this.externalCdp?.tabId !== tabId) throw new Error('外部浏览器标签已切换，请打开原标签。');
    await this.externalCdp.client.send('Page.bringToFront');
  }

  researchTabAnchor(id: string) {
    const tab = this.tabs.get(id);
    if (this.isUsingExternalCdp() || !tab || tab.profile !== this.profile || tab.window.isDestroyed() ||
        tab.window.webContents.isLoadingMainFrame() || !/^https?:\/\//.test(tab.window.webContents.getURL())) return;
    return { id: tab.id, profile: tab.profile, version: tab.navigationVersion };
  }

  async readResearchTab(anchor: { id: string; profile: BrowserProfile; version: number }) {
    const current = this.researchTabAnchor(anchor.id);
    if (!current || current.profile !== anchor.profile || current.version !== anchor.version) return;
    const tab = this.tabs.get(anchor.id)!;
    const auth = await this.readAuthSurface(tab.id);
    if (!auth || browserAuthGate(auth) || auth.password) return;
    const data = await this.readEvidencePage(tab.id);
    const verified = this.researchTabAnchor(anchor.id);
    if (!data || !verified || verified.version !== anchor.version || verified.profile !== anchor.profile) return;
    return { title: tab.window.webContents.getTitle(), text: data.lines.join('\n') };
  }

  async captureRemotePage(tabId: string, profile: BrowserProfile) {
    const from = this.researchTabAnchor(tabId);
    if (!from || tabId !== this.activeTabId || from.profile !== profile) return;
    const tab = this.tabs.get(tabId)!;
    const contents = tab.window.webContents;
    const generation = this.snapshotIndex;
    const current = () => {
      const live = this.researchTabAnchor(tabId);
      return generation === this.snapshotIndex && tabId === this.activeTabId && live?.profile === profile &&
        live.version === from.version && !contents.isDestroyed() && tab.window.webContents === contents;
    };
    const readMasks = () => contents.executeJavaScriptInIsolatedWorld(1002, [{ code: `
      (() => {
        const masks = [];
        const roots = [document];
        const privateText = /sk-[a-z0-9_-]{4,}|bearer\\s+|__keychain_enc__:|password|api[ _-]?key|verification code|密钥|密码|验证码|[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}|\\d{12,}/i;
        const rectangle = (rect) => {
          if (rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight && rect.width * rect.height > 0)
            masks.push({left:rect.left, right:rect.right, top:rect.top, bottom:rect.bottom});
        };
        for (const root of roots) {
          const elements = root.querySelectorAll('*');
          if (elements.length > 12000 || roots.length > 60) return null;
          for (const element of elements) {
            if (element.shadowRoot) roots.push(element.shadowRoot);
            const style = getComputedStyle(element);
            if (element.matches('input,textarea,select,[contenteditable],iframe,canvas,video,img,svg,object,embed,[type=password]') ||
                (element.localName.includes('-') && !element.shadowRoot) || style.backgroundImage !== 'none' ||
                ['::before', '::after'].some((pseudo) => privateText.test(getComputedStyle(element, pseudo).content))) rectangle(element.getBoundingClientRect());
          }
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          let text;
          while ((text = walker.nextNode())) {
            if (!privateText.test(text.data) || !text.parentElement?.checkVisibility()) continue;
            const range = document.createRange();
            range.selectNodeContents(text);
            for (const rect of range.getClientRects()) rectangle(rect);
          }
        }
        return masks.length > 4000 ? null : { width: innerWidth, height: innerHeight, masks };
      })()
    ` }]).catch(() => undefined);
    const { encodeRemotePreview, validPreviewGeometry } = await import('../remote/screenPreview');
    // A hidden tab can finish loading before the compositor supplies a frame.
    // A retry may wait for pixels, never for a different document or mask layout.
    let layout: string | undefined;
    for (const waitMs of [0, 40, 80, 160]) {
      if (!current()) return;
      if (waitMs) {
        contents.invalidate();
        await delay(waitMs);
        if (!current()) return;
      }
      const before: unknown = await readMasks();
      if (!current() || !validPreviewGeometry(before)) return;
      const geometry = JSON.stringify(before);
      layout ??= geometry;
      if (layout !== geometry) return;
      const image = await contents.capturePage(undefined, { stayHidden: true }).catch(() => undefined);
      if (!current()) return;
      const after: unknown = await readMasks();
      if (!current() || !validPreviewGeometry(after) || layout !== JSON.stringify(after)) return;
      if (image && !image.isEmpty()) {
        const preview = encodeRemotePreview(image, before, before.masks);
        if (preview) return preview;
      }
    }
  }

  async readEvidencePage(selectedTab?: string): Promise<BrowserEvidencePage | undefined> {
    const tabId = selectedTab ?? this.activeTabId;
    const tab = tabId && this.tabs.get(tabId);
    if (this.isUsingExternalCdp() || !tabId || !tab || tab.window.isDestroyed()) return;
    const contents = tab.window.webContents;
    const url = contents.getURL();
    if (!/^https?:\/\//.test(url) || contents.isLoadingMainFrame()) return;
    const frame = contents.mainFrame;
    const result = await contents.executeJavaScriptInIsolatedWorld(1002, [{ code: `
      (() => {
        const lines = [];
        const roots = [document.body];
        const visible = (el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
        let remaining = 16000;
        for (const root of roots) {
          if (!root) continue;
          for (const el of root.querySelectorAll('*')) if (el.shadowRoot && visible(el)) roots.push(el.shadowRoot);
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          let node, previous, parts = [];
          while ((node = walker.nextNode())) {
            const el = node.parentElement;
            if (!el || el.closest('script,style,noscript,template,textarea,select') || !visible(el)) continue;
            const text = node.textContent.normalize('NFKC').replace(/\\s+/g, ' ').trim();
            if (!text) continue;
            remaining -= text.length + 1;
            if (remaining < 0) return { lines, complete: false };
            const block = el.closest('tr,p,li,h1,h2,h3,h4,h5,h6,pre,[role="status"],[role="alert"],div') || root;
            if (block !== previous && parts.length) { lines.push(parts.join(' ')); parts = []; }
            previous = block;
            parts.push(text);
          }
          if (parts.length) lines.push(parts.join(' '));
        }
        return { lines, complete: !document.querySelector('iframe,frame') };
      })()
    ` }]).catch(() => undefined) as Pick<BrowserEvidencePage, 'lines' | 'complete'> | undefined;
    if (!result || this.isUsingExternalCdp() || (!selectedTab && this.activeTabId !== tabId) || contents.isDestroyed() ||
        contents.getURL() !== url || contents.mainFrame !== frame || contents.isLoadingMainFrame()) return;
    return { tabId, url, ...result };
  }

  async verifyCheck(check: BrowserCheck, purpose: 'content' | 'receipt' = 'content'): Promise<boolean> {
    const receipt = purpose === 'receipt' && check.type === 'page_text';
    const inspect = `
      (() => {
        const check = ${JSON.stringify(check)};
        const visible = (el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
        const normalize = (text) => String(text || '').normalize('NFKC').replace(/\\s+/g, ' ').trim();
        for (let ancestor = window; ancestor !== ancestor.top; ancestor = ancestor.parent) {
          const frame = ancestor.frameElement;
          if (!frame || !visible(frame)) return [];
        }
        if (check.type === 'page_text' && !normalize(check.expected)) return [];
        const roots = [document.body];
        const values = [];
        for (const root of roots) {
          if (!root) continue;
          for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot && visible(el)) roots.push(el.shadowRoot);
          }
          if (check.type === 'page_text' && ${receipt}) {
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
            let node, previous, parts = [], remaining = 64000;
            while ((node = walker.nextNode())) {
              const el = node.parentElement;
              if (!el || !visible(el) || el.isContentEditable ||
                  el.closest('script,style,noscript,template,textarea,select,button,[role="button"]')) continue;
              const text = normalize(node.textContent);
              if (!text) continue;
              remaining -= text.length + 1;
              if (remaining < 0) return [false];
              const block = el.closest('tr,p,li,h1,h2,h3,h4,h5,h6,pre,[role="status"],[role="alert"],div') || root;
              if (previous !== block && parts.length) { values.push(parts.join(' ')); parts = []; }
              previous = block;
              parts.push(text);
            }
            if (parts.length) values.push(parts.join(' '));
          } else if (check.type === 'page_text') {
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
            const strings = [];
            let node;
            while ((node = walker.nextNode())) {
              if (node.parentElement && visible(node.parentElement) && node.textContent.trim()) strings.push(node.textContent);
            }
            if (normalize(strings.join(' ')).includes(normalize(check.expected))) values.push(true);
          } else {
            for (const el of root.querySelectorAll('input:not([type="password"]), textarea, select, [contenteditable]')) {
              if (!visible(el)) continue;
              const labelledBy = (el.getAttribute('aria-labelledby') || '').split(/\\s+/).filter(Boolean)
                .map((id) => el.getRootNode().getElementById(id)?.textContent || '').join(' ');
              const labels = [el.getAttribute('aria-label'), labelledBy, el.placeholder, ...[...(el.labels || [])].map((label) => label.textContent)];
              if (!labels.some((label) => label && normalize(label) === normalize(check.label))) continue;
              const value = el.isContentEditable ? el.innerText : el.value;
              const matchingOptions = !check.exactValue && el.tagName === 'SELECT' && !el.multiple
                ? Array.from(el.options).filter((option) => option.value === check.expected || option.label.trim() === check.expected)
                : [];
              const matched = matchingOptions.length
                ? matchingOptions.length === 1 && matchingOptions[0].selected
                : value === check.expected;
              values.push(matched);
            }
          }
        }
        return values;
      })()
    `;
    const matches: Array<string | boolean> = [];
    if (this.isUsingExternalCdp()) {
      if (check.tabId) return false;
      const connection = this.externalCdp;
      const values = await this.evalExternalJs(`location.href === ${JSON.stringify(check.url)} ? ${inspect} : []`);
      if (this.externalCdp !== connection || !Array.isArray(values)) return false;
      matches.push(...values);
    } else {
      const tabId = check.tabId ?? this.activeTabId;
      const tab = tabId ? this.tabs.get(tabId) : undefined;
      const profile = this.profile;
      if (!tab || tab.profile !== profile || tab.window.isDestroyed()) return false;
      const contents = tab.window.webContents;
      if (contents.isDestroyed() || contents.isLoadingMainFrame() || contents.getURL() !== check.url) return false;
      const navigationVersion = tab.navigationVersion;
      const mainFrame = contents.mainFrame;
      const origin = new URL(check.url).origin;
      for (const frame of mainFrame.framesInSubtree) {
        if (!frame.url || new URL(frame.url).origin !== origin) continue;
        const values = await frame.executeJavaScript(inspect).catch(() => undefined);
        if (!Array.isArray(values)) return false;
        matches.push(...values);
      }
      if ((!check.tabId && this.activeTabId !== tabId) || this.profile !== profile || this.tabs.get(tab.id) !== tab ||
          tab.navigationVersion !== navigationVersion || this.isUsingExternalCdp() || contents.isDestroyed() ||
          contents.getURL() !== check.url || contents.mainFrame !== mainFrame) return false;
    }
    if (receipt) return matches.every((item): item is string => typeof item === 'string') &&
      matchesExplicitReceipt(matches, check.expected);
    return check.type === 'page_text' ? matches.includes(true) : matches.length === 1 && matches[0] === true;
  }

  private formatSnapshotLine(publicRef: string, fIdx: number, it: any): string {
    const frameBadge = fIdx > 0 ? ` [iframe#${fIdx}]` : '';
    const typePart = it.type ? `:${it.type}` : '';
    const hrefPart = it.href ? ` -> ${it.href}` : '';
    const statePart = it.stateInfo || '';
    const disabledPart = it.disabled || '';
    return `[@${publicRef}]${frameBadge} <${it.tag}${typePart}> "${it.txt}"${statePart}${disabledPart}${hrefPart}`;
  }

  // Traverses ALL frames (including cross-origin iframes via WebFrameMain.framesInSubtree!) AND nested Shadow DOMs!
  async snapshot(includePreview = false): Promise<BrowserSemanticSnapshot> {
    this.pendingSnapshot ??= this.readStableSnapshot().finally(() => { this.pendingSnapshot = undefined; });
    const snapshot = await this.pendingSnapshot;
    if (!includePreview) return snapshot;
    const target = this.getActionTabId();
    const generation = this.snapshotIndex;
    const url = this.getActiveTaskUrl();
    if (url !== snapshot.url) return snapshot;
    const external = this.externalCdp;
    let previewDataUrl: string | undefined;
    try {
      if (snapshot.mode === 'external_cdp' && external) {
        const shot = await external.client.send('Page.captureScreenshot', { format: 'jpeg', quality: 68 }, 3000);
        if (shot?.data) previewDataUrl = `data:image/jpeg;base64,${shot.data}`;
      } else if (this.win && !this.win.isDestroyed()) {
        const image = await this.win.webContents.capturePage();
        if (!image.isEmpty()) previewDataUrl = `data:image/jpeg;base64,${image.resize({ width: 800 }).toJPEG(72).toString('base64')}`;
      }
    } catch {}
    return previewDataUrl && generation === this.snapshotIndex && target === this.getActionTabId() &&
      external === this.externalCdp && url === this.getActiveTaskUrl() ? { ...snapshot, previewDataUrl } : snapshot;
  }

  private async readStableSnapshot(): Promise<BrowserSemanticSnapshot> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try { return await this.readSnapshot(); }
      catch (error) {
        if (!(error instanceof SnapshotInvalidated) || attempt === 2) throw error;
      }
    }
    throw new SnapshotInvalidated('页面仍在切换，请重新读取快照。');
  }

  private async waitForMainFrame(contents: WebContents) {
    if (contents.isDestroyed() || !contents.isLoadingMainFrame()) return;
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timeout);
        contents.removeListener('did-stop-loading', finish);
        contents.removeListener('destroyed', finish);
        resolve();
      };
      const timeout = setTimeout(finish, 450);
      contents.once('did-stop-loading', finish);
      contents.once('destroyed', finish);
    });
  }

  private async snapshotAfterAction(): Promise<BrowserSemanticSnapshot> {
    const contents = this.isUsingExternalCdp() || this.win?.isDestroyed() ? undefined : this.win?.webContents;
    if (contents) await this.waitForMainFrame(contents);
    try {
      return await this.snapshot();
    } catch (error) {
      if (!(error instanceof SnapshotInvalidated)) throw error;
      const state = this.getState();
      const active = state.tabs?.find((tab) => tab.id === state.activeTabId);
      return {
        url: this.getActiveTaskUrl(),
        title: this.isUsingExternalCdp() ? this.externalCdp?.tabTitle ?? '' : active?.title ?? '',
        textExcerpt: '', elementsText: '', frameCount: 0, refreshing: true,
        mode: this.isUsingExternalCdp() ? 'external_cdp' : 'builtin'
      };
    }
  }

  private async readSnapshot(): Promise<BrowserSemanticSnapshot> {
    this.refRegistry.clear();
    const generation = ++this.snapshotIndex;
    const refs = new Map<string, RefTarget>();
    const external = this.externalCdp;
    const current = () => generation === this.snapshotIndex;

    if (external && this.isUsingExternalCdp()) {
      try {
        const res = await this.evalExternalJs(`
          (() => {
            ${SHADOW_PIERCING_HELPERS_JS}
            return { ...__pilotCollectInteractive('s${generation}_ext0', 1), timeOrigin: performance.timeOrigin };
          })();
        `);
        const allLines: string[] = [];
        let globalIdx = 1;
        if (Array.isArray(res?.items)) {
          for (const it of res.items) {
            if (globalIdx > 110) break;
            globalIdx++;
            const publicRef = `b${this.nextRefId++}`;
            refs.set(publicRef, {
              localAttrVal: it.localVal,
              identity: it.identity,
              contextId: it.contextId,
              contextRole: it.contextRole,
              label: it.txt,
              tag: it.tag,
              choices: it.choices,
              subject: JSON.stringify([res.url, 'external', it.identity]),
              isExternalCdp: true
            });
            allLines.push(this.formatSnapshotLine(publicRef, 0, it));
          }
        }
        if (!current() || this.externalCdp !== external) throw new SnapshotInvalidated('标签页已变化，请重新读取快照。');
        const url = String(res?.url || external.tabUrl || '');
        const title = String(res?.title || external.tabTitle || '');
        external.tabUrl = url;
        external.tabTitle = title;
        this.refRegistry = refs;
        return {
          url,
          title,
          textExcerpt: String(res?.bodyText || '').slice(0, 3600),
          elementsText: allLines.join('\n'),
          frameCount: 1,
          documentId: typeof res?.timeOrigin === 'number' ? external.tabId + ':' + JSON.stringify([url, res.timeOrigin]) : undefined,
          mode: 'external_cdp'
        };
      } catch {
        if (!current() || this.externalCdp !== external) throw new SnapshotInvalidated('浏览器快照已过期，请重新读取。');
        this.disconnectExternalBrowser();
        throw new SnapshotInvalidated('外部浏览器连接已断开。');
      }
    }

    const w = this.ensureWindow();
    const winId = w.id;
    const navigationUrl = w.webContents.getURL();
    const frames = w.webContents.mainFrame.framesInSubtree.filter((f) => {
      const u = f.url || '';
      return u && u !== 'about:blank' && !u.startsWith('devtools://');
    });
    const targetFrames = frames.length > 0 ? frames : [w.webContents.mainFrame];

    let globalIdx = 1;
    const allLines: string[] = [];
    const allTextExcerpts: string[] = [];

    for (let fIdx = 0; fIdx < targetFrames.length; fIdx++) {
      const frame = targetFrames[fIdx];
      try {
        const res: any = await frame.executeJavaScript(`
          (() => {
            ${SHADOW_PIERCING_HELPERS_JS}
            return __pilotCollectInteractive('s${generation}_f${fIdx}', 1);
          })();
        `);

        if (res?.bodyText) {
          allTextExcerpts.push(
            fIdx === 0 ? res.bodyText : `[子框架 iframe #${fIdx}]:\n${res.bodyText.slice(0, 800)}`
          );
        }

        if (Array.isArray(res?.items)) {
          for (const it of res.items) {
            if (globalIdx > 110) break;
            globalIdx++;
            const publicRef = `b${this.nextRefId++}`;
            refs.set(publicRef, {
              frame,
              localAttrVal: it.localVal,
              identity: it.identity,
              contextId: it.contextId,
              contextRole: it.contextRole,
              label: it.txt,
              tag: it.tag,
              choices: it.choices,
              subject: JSON.stringify([frame.url, fIdx, it.identity])
            });
            allLines.push(this.formatSnapshotLine(publicRef, fIdx, it));
          }
        }
      } catch {
        // Ignore unloaded/detached transient subframes
      }
    }

    if (!current() || this.win?.id !== winId || w.isDestroyed() || w.webContents.getURL() !== navigationUrl) {
      throw new SnapshotInvalidated('浏览器快照已过期，请重新读取。');
    }
    this.refRegistry = refs;
    return {
      url: navigationUrl,
      documentId: this.getActiveDocumentId(),
      title: w.webContents.getTitle() || '',
      textExcerpt: allTextExcerpts.join('\n\n').slice(0, 3600),
      elementsText: allLines.join('\n'),
      frameCount: targetFrames.length,
      mode: 'builtin'
    };
  }

  private async runInTarget(target: Pick<RefTarget, 'frame' | 'isExternalCdp'>, jsBody: string): Promise<any> {
    if (target.isExternalCdp) {
      return this.evalExternalJs(jsBody);
    }
    if (!target.frame || target.frame.isDestroyed() || !this.win?.webContents.mainFrame.framesInSubtree.includes(target.frame)) {
      return null;
    }
    return target.frame.executeJavaScript(jsBody);
  }

  async describeActionTarget(ref: string, accountRef?: string, recipientRef?: string, requireFocus = false) {
    const target = ref ? this.refRegistry.get(ref.replace(/^@/, '').trim()) : undefined;
    if (ref && !target) return;
    const context = target ?? (this.isUsingExternalCdp() ? { isExternalCdp: true } : { frame: this.win?.webContents.mainFrame });
    const extra = [accountRef, recipientRef].map((id) => id ? this.refRegistry.get(id.replace(/^@/, '').trim()) : undefined);
    const looks = extra.map((item) => item && item.frame === context.frame && item.isExternalCdp === context.isExternalCdp ?
      { marker: item.localAttrVal, identity: item.identity, contextId: item.contextId } : null);
    if ((accountRef && !looks[0]) || (recipientRef && !looks[1])) return;
    const observed = await this.runInTarget(context, `
      (() => {
        ${SHADOW_PIERCING_HELPERS_JS}
        const ref = ${JSON.stringify(target?.localAttrVal ?? '')};
        const focused = __pilotFocused();
        if (${requireFocus} && (!focused || focused.tagName === 'IFRAME')) return null;
        const target = ref ? __pilotFindByRefDeep(document, ref) : focused;
        if (ref && (!target || __pilotIdentity(target) !== ${JSON.stringify(target?.identity ?? '')})) return null;
        if (${requireFocus} && target !== focused) return null;
        const text = (el) => (el?.innerText || (el && __pilotAccessibleName(el)) || '').trim().slice(0, 130);
        const contextual = ${JSON.stringify(looks)}.map((entry) => {
          if (!__pilotMatchesContext(entry)) return null;
          const el = __pilotFindByRefDeep(document, entry.marker);
          if (el instanceof HTMLSelectElement) {
            const options = [...el.selectedOptions];
            return { label: options.map(option => option.label).join(', ').slice(0, 130),
              identity: [entry.contextId] };
          }
          if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
            const value = el.value.trim().slice(0, 130);
            return value ? { label: value, identity: [entry.contextId] } : null;
          }
          return { label: text(el), identity: [entry.contextId] };
        });
        const form = target?.form || target?.closest('form');
        const submit = Boolean(form && ['submit','image'].includes(target?.type));
        const destination = target?.hasAttribute('formaction') ? target.formAction : form?.action;
        const field = target?.matches('input,textarea,select,[contenteditable]');
        return { url: location.href, title: document.title, label: field ? __pilotAccessibleName(target).slice(0, 130) : text(target), destination, submit,
          sensitive: __pilotSensitiveField(target),
          semantic: target ? __pilotSemantic(target) : '',
          form: form && JSON.stringify([form.id, form.getAttribute('name'), form.action]),
          formMethod: target?.getAttribute('formmethod') || form?.method || '',
          account: contextual[0]?.label || '', recipient: contextual[1]?.label || '',
          accountIdentity: contextual[0]?.identity, recipientIdentity: contextual[1]?.identity,
          target: target ? __pilotIdentity(target) : '' };
      })();
    `).catch(() => null);
    if (!observed) return;
    const binding: BrowserActionBinding = {
      context: looks.filter((item): item is BrowserContextMarker => item !== null),
      focus: requireFocus ? observed.target : undefined
    };
    return { ...observed, binding, tab: this.getActionTabId() } as {
      binding: BrowserActionBinding; sensitive: boolean; semantic: string;
      url: string; title: string; label: string; destination?: string; submit: boolean; form?: string; formMethod: string;
      account: string; recipient: string; accountIdentity?: string[]; recipientIdentity?: string[]; target: string; tab?: string;
    };
  }

  observedContextRefs(ref: string, labels: readonly string[] = []) {
    const candidates = [...this.refRegistry].filter(([id, item]) => id !== ref && !labels.includes(item.label));
    const unique = (role: 'account' | 'recipient') => {
      const matches = candidates.filter(([, item]) => item.contextRole === role);
      return matches.length === 1 ? matches[0][0] : undefined;
    };
    return { account: unique('account'), recipient: unique('recipient') };
  }

  async findRefByLabel(label: string, preserveObserved = false) {
    const normalized = label.trim();
    const previous = preserveObserved ? [...this.refRegistry.values()].filter((item) => item.label === normalized) : [];
    const anchors = preserveObserved && this.captureRefAnchors();
    const identities = preserveObserved ? Object.values(this.observedContextRefs('', [normalized])) : [];
    const snapshot = await this.snapshot();
    if (anchors && identities.some((ref) => ref && !this.rebindRef(ref, anchors, true))) {
      throw new Error('定位控件时账号或接收对象已变化，请重新读取网页。');
    }
    const matches = [...this.refRegistry].filter(([, target]) => target.label === normalized);
    return {
      url: snapshot.url,
      count: matches.length,
      ref: matches.length === 1 && (!previous.length || (previous.length === 1 && previous[0].subject === matches[0][1].subject))
        ? matches[0][0] : undefined
    };
  }

  captureRefAnchors(): BrowserRefAnchors {
    return {
      tab: this.getActionTabId(),
      profile: this.profile,
      subjects: new Map([...this.refRegistry].map(([ref, target]) => [ref, target.subject])),
      contexts: new Map([...this.refRegistry].map(([ref, target]) => [ref, target.contextId]))
    };
  }

  rebindRef(ref: string, anchors: BrowserRefAnchors, requireContext = false): string | undefined {
    const tab = this.getActionTabId();
    const subject = anchors.subjects.get(ref);
    if (!subject || !tab || tab !== anchors.tab || this.profile !== anchors.profile) return;
    const matches = [...this.refRegistry].filter(([, target]) => target.subject === subject &&
      (!requireContext || target.contextId === anchors.contexts.get(ref)));
    return matches.length === 1 ? matches[0][0] : undefined;
  }

  matchesActionLabel(ref: string, label: string): boolean {
    return this.refRegistry.get(ref)?.label === label.trim();
  }

  getActionSubject(ref: string): string | undefined {
    return this.refRegistry.get(ref.replace(/^@/, '').trim())?.subject;
  }

  getActionTabId(): string | undefined {
    return this.isUsingExternalCdp() ? this.externalCdp?.tabId : this.activeTabId;
  }

  getActiveDocumentId(): string | undefined {
    const tab = !this.isUsingExternalCdp() && this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
    return tab ? `${tab.id}:${tab.navigationVersion}` : undefined;
  }

  async readActionDocumentId(): Promise<string | undefined> {
    if (!this.isUsingExternalCdp()) return this.getState().loading ? undefined : this.getActiveDocumentId();
    const external = this.externalCdp;
    const document = await this.evalExternalJs("JSON.stringify([location.href, performance.timeOrigin])").catch(() => undefined);
    if (external && external === this.externalCdp && typeof document === 'string') return external.tabId + ':' + document;
  }

  hasMultipleNamedFields(): boolean {
    if (this.isUsingExternalCdp()) return false;
    return new Set(this.listNamedFields().map(({ label }) => label)).size >= 2;
  }

  listNamedFields() {
    return [...this.refRegistry]
      .filter(([, target]) => target.label && ['input', 'textarea', 'select'].includes(target.tag))
      .map(([ref, target]) => ({ ref, label: target.label }));
  }

  listFormControlText(): Set<string> {
    return new Set([...this.refRegistry.values()].flatMap(({ tag, label, choices }) =>
      tag === 'button' ? [label] : choices ?? []));
  }

  readPageDiagnostics(url: string, tabId?: string) {
    if (!loopbackOrigin(url) || this.isUsingExternalCdp() || !this.activeTabId || (tabId && tabId !== this.activeTabId)) return;
    const tab = this.tabs.get(this.activeTabId);
    if (!tab?.diagnostics || tab.window.isDestroyed() || tab.window.webContents.isLoadingMainFrame() ||
        (tab.failedUrl || tab.window.webContents.getURL()) !== url) return;
    return { ...tab.diagnostics, errors: [...tab.diagnostics.errors] };
  }

  async clickRef(ref: string, signal?: AbortSignal, binding?: BrowserActionBinding): Promise<BrowserActionResult> {
    return this.actOnRef(ref, { type: 'click' }, signal, binding);
  }

  async fillRef(ref: string, text: string, pressEnter = false, signal?: AbortSignal, binding?: BrowserActionBinding): Promise<BrowserActionResult> {
    if (!pressEnter && this.refRegistry.get(ref.replace(/^@/, '').trim())?.tag === 'select') {
      return this.selectOptionRef(ref, text, signal, binding);
    }
    return this.actOnRef(ref, { type: 'fill', text, pressEnter }, signal, binding);
  }

  async bindBatchFields(url: string, labels: readonly string[]) {
    const document = await this.readActionDocumentId();
    const tab = this.getActionTabId();
    const profile = this.getState().profile;
    if (!document || !tab || url !== this.getActiveTaskUrl() || this.isUsingExternalCdp()) return;
    // Re-reading a snapshot here would invalidate the account and recipient
    // refs while authorization is still in progress.
    const fields = new Map<string, string>();
    const controls = this.listNamedFields();
    const byFrame = new Map<WebFrameMain, Array<{ marker: string; identity: string }>>();
    for (const label of labels) {
      const hits = controls.filter((entry) => entry.label === label);
      const target = hits.length === 1 ? this.refRegistry.get(hits[0].ref) : undefined;
      if (!target?.frame || fields.has(label)) return;
      fields.set(label, target.subject);
      const entries = byFrame.get(target.frame) ?? [];
      entries.push({ marker: target.localAttrVal, identity: target.identity });
      byFrame.set(target.frame, entries);
    }
    const live = await Promise.all([...byFrame].map(([frame, entries]) => this.runInTarget({ frame }, `
      (() => {
        ${SHADOW_PIERCING_HELPERS_JS}
        let sensitive = false;
        for (const { marker, identity } of ${JSON.stringify(entries)}) {
          const el = __pilotFindByRefDeep(document, marker);
          if (!el || __pilotIdentity(el) !== identity) return null;
          if (__pilotSensitiveField(el)) sensitive = true;
        }
        return sensitive;
      })()
    `).catch(() => null)));
    if (!live.length || live.some((value) => typeof value !== 'boolean') ||
        document !== await this.readActionDocumentId() || url !== this.getActiveTaskUrl() ||
        tab !== this.getActionTabId() || profile !== this.getState().profile) return;
    return { document, tab, profile, fields, sensitive: live.includes(true) };
  }

  async fillFields(url: string, edits: BrowserFieldEdit[], signal: AbortSignal,
    observedSubjects?: ReadonlyMap<string, string>, binding?: BrowserActionBinding) {
    const originTab = this.getActionTabId();
    const window = this.win;
    const tab = originTab ? this.tabs.get(originTab) : undefined;
    const epoch = tab?.navigationVersion;
    const sameDocument = () => Boolean(tab && window && !window.isDestroyed() && !this.isUsingExternalCdp() &&
      this.activeTabId === originTab && this.profile === tab.profile && tab.navigationVersion === epoch &&
      !window.webContents.isLoadingMainFrame() && window.webContents.getURL() === url);
    const verifications: BrowserCheck[] = [];
    const finish = async (message: string, complete = false) => {
      const fallback = { url, title: '', textExcerpt: '', elementsText: '', frameCount: 0, refreshing: true, mode: 'builtin' as const };
      const next = sameDocument() ? await this.snapshotAfterAction() : fallback;
      const valid = sameDocument() && next.url === url && !next.refreshing;
      return { message: complete && !valid ? '页面已切换，批量结果需要重新核对。' : message, verifications,
        snapshot: valid ? next : fallback, outcome: (complete && valid ? 'verified' : 'blocked') as BrowserActionResult['outcome'] };
    };
    if (!sameDocument()) return finish('批量填写要求当前内置标签页与已观察的网址完全一致。');
    signal.throwIfAborted();
    const snapshot = await this.snapshot();
    if (snapshot.url !== url || !sameDocument()) return finish('页面已经切换，批量填写已停止。');

    if (binding?.context.length) {
      const context: BrowserContextMarker[] = [];
      for (const entry of binding.context) {
        const matches = [...this.refRegistry.values()].filter((item) =>
          item.identity === entry.identity && item.contextId === entry.contextId);
        if (matches.length !== 1) return finish('账号或接收对象已变化，尚未填写任何字段。');
        context.push({ ...entry, marker: matches[0].localAttrVal });
      }
      binding = { ...binding, context };
    }
    const targets: Array<{ edit: BrowserFieldEdit; ref: string; target: RefTarget }> = [];
    for (const edit of edits) {
      const matches = [...this.refRegistry].filter(([, target]) => target.label === edit.label);
      if (matches.length !== 1) return finish(`字段「${edit.label}」未能唯一定位，尚未填写任何字段。`);
      const [ref, target] = matches[0];
      if (observedSubjects && target.subject !== observedSubjects.get(edit.label)) {
        return finish(`字段「${edit.label}」的控件在观察后已变化，尚未填写任何字段。请重新观察后再试。`);
      }
      if (!target.frame?.url || !URL.canParse(target.frame.url) || new URL(target.frame.url).origin !== new URL(url).origin) {
        return finish(`字段「${edit.label}」位于其他站点的子页面，请单独核对该字段。`);
      }
      targets.push({ edit, ref, target });
    }

    for (const { edit, target } of targets) {
      signal.throwIfAborted();
      if (!sameDocument()) return finish('页面已经切换，尚未填写任何字段。');
      const ready = await this.runInTarget(target, `
        (() => {
          ${SHADOW_PIERCING_HELPERS_JS}
          const el = __pilotFindByRefDeep(document, ${JSON.stringify(target.localAttrVal)});
          if (!el || __pilotIdentity(el) !== ${JSON.stringify(target.identity)} || __pilotBlocked(el)) return false;
          if (!__pilotBound(${JSON.stringify(binding)})) return false;
          if (el.tagName !== 'SELECT') return el.matches(${JSON.stringify(BATCH_TEXT_FIELD)});
          const value = ${JSON.stringify(edit.value.trim())};
          const options = [...el.options].filter((option) => option.value === value || option.label.trim() === value);
          return !el.multiple && Boolean(value) && options.length === 1 && !options[0].matches(':disabled');
        })();
      `).catch(() => false);
      if (ready !== true) return finish(`字段「${edit.label}」的控件或选项未通过预检，尚未填写任何字段。`);
    }

    for (const { edit, ref, target } of targets) {
      signal.throwIfAborted();
      if (!sameDocument()) return finish(`页面已切换，已核对 ${verifications.length}/${edits.length} 项，后续字段待处理。`);
      const result = target.tag === 'select'
        ? await this.positionedAction(ref, 'select', edit.value.trim(), signal, binding, snapshot)
        : await this.actOnRef(ref, { type: 'fill', text: edit.value, pressEnter: false }, signal, binding, snapshot);
      if (result.outcome !== 'verified' || !result.verification) {
        return finish(`字段「${edit.label}」未核验，已核对 ${verifications.length}/${edits.length} 项。后续字段待处理。`);
      }
      verifications.push(result.verification);
    }
    signal.throwIfAborted();
    const liveValues = await Promise.all(verifications.map((check) => this.verifyCheck(check).catch(() => false)));
    if (!sameDocument() || liveValues.includes(false)) return finish('页面或字段值已变化，批量结果需要重新核对。');
    return finish(`已填写并读回 ${edits.length} 个字段。`, true);
  }

  private async actOnRef(
    ref: string,
    action: { type: 'click' } | { type: 'fill'; text: string; pressEnter: boolean },
    signal?: AbortSignal,
    binding?: BrowserActionBinding,
    batchSnapshot?: BrowserSemanticSnapshot
  ): Promise<BrowserActionResult> {
    const target = this.refRegistry.get(ref.replace(/^@/, '').trim());
    const url = this.getActiveTaskUrl();
    const tabId = target?.isExternalCdp ? undefined : this.activeTabId;
    const finish = async (outcome: BrowserActionResult['outcome'], message: string, expected?: string) =>
      ({ message, outcome, snapshot: batchSnapshot ?? await this.snapshotAfterAction(),
        verification: expected !== undefined && target?.label && url ? {
          type: 'input_value' as const, label: target.label, expected, url, tabId, exactValue: true
        } : undefined });
    if (!target) return finish('blocked', '控件编号已过期，请刷新后重新定位。');

    signal?.throwIfAborted();
    const clickTab = action.type === 'click' && !target.isExternalCdp ? this.activeTabId : undefined;
    const previousDownloads = clickTab ? new Set(this.listProfileDownloads().map((item) => item.id)) : undefined;
    try {
      const result = await this.runInTarget(target, `
        (() => {
          ${SHADOW_PIERCING_HELPERS_JS}
          const action = ${JSON.stringify(action)};
          const el = __pilotFindByRefDeep(document, ${JSON.stringify(target.localAttrVal)});
          const bound = () => el?.isConnected && __pilotIdentity(el) === ${JSON.stringify(target.identity)} &&
            __pilotBound(${JSON.stringify(binding)});
          if (!bound()) return { blocked: '控件或账号已变化，请重新定位。' };
          const blocked = __pilotBlocked(el);
          if (blocked) return { blocked };
          if (action.type === 'click') {
            const submit = el.form && (el.type === 'submit' || el.type === 'image');
            if (submit && !el.form.noValidate && !el.formNoValidate &&
                ![...el.form.elements].every((control) => !control.willValidate || control.validity.valid)) {
              return { blocked: '表单校验未通过，尚未点击提交。请核对必填字段。' };
            }
            const link = el.closest('a[href]');
            const href = link?.href;
            const expectDownload = Boolean(link?.hasAttribute('download'));
            el.click();
            return { href, expectDownload };
          }
          const edit = el.isContentEditable;
          if (!edit && !el.matches('textarea:not([readonly]), input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=button]):not([type=submit]):not([type=reset]):not([type=hidden]):not([readonly])')) {
            return { blocked: '目标不是可填写的文本字段。' };
          }
          const readValue = () => edit ? el.innerText : el.value;
          if (${Boolean(batchSnapshot)} && readValue() === action.text) return {};
          el.focus();
          if (!bound() || __pilotFocused() !== el || __pilotBlocked(el)) return { blocked: '焦点或账号已变化，尚未填写。' };
          if (edit) el.innerText = action.text;
          else {
            const prototype = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            Object.getOwnPropertyDescriptor(prototype, 'value').set.call(el, action.text);
          }
          el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          if (!bound()) return { unknown: true };
          el.dispatchEvent(new Event('change', { bubbles: true }));
          if (!bound() || readValue() !== action.text) return { unknown: true };
          if (action.pressEnter) {
            if (__pilotFocused() !== el || __pilotBlocked(el)) return { unknown: true };
            if (el.form && !el.form.noValidate && ![...el.form.elements].every((control) => !control.willValidate || control.validity.valid)) {
              return { blocked: '表单校验未通过，尚未提交。' };
            }
            if (el.form) HTMLFormElement.prototype.requestSubmit.call(el.form);
            else el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
          }
          return {};
        })();
      `);
      if (!result) return finish('blocked', '当前标签页中的目标已经变化，请先重新定位。');
      if (result.blocked) return finish('blocked', result.blocked);
      if (result.unknown) return finish('unknown', '所填内容未核实，请重新观察。');
      if (action.type === 'click') {
        const dispatched = await finish('dispatched', '已发出点击，请核对页面反馈。');
        const download = clickTab && previousDownloads && typeof result.href === 'string' && URL.canParse(result.href)
          ? await this.linkedDownload(clickTab, result.href, previousDownloads, result.expectDownload ? 1600 : 0,
            signal ?? new AbortController().signal) : undefined;
        return { ...dispatched, download };
      }
      return action.pressEnter ? finish('dispatched', '已发出一次提交，请核对页面回执。') :
        finish('verified', '已写入并读回匹配的字段值。', action.text);
    } catch {
      signal?.throwIfAborted();
      return finish('unknown', '操作结果未确认。请先观察页面，避免重复操作。');
    }
  }

  async hoverRef(ref: string, signal?: AbortSignal): Promise<BrowserActionResult> {
    return this.positionedAction(ref, 'hover', '', signal);
  }

  async selectOptionRef(ref: string, option: string, signal?: AbortSignal, binding?: BrowserActionBinding): Promise<BrowserActionResult> {
    return this.positionedAction(ref, 'select', option.trim(), signal, binding);
  }

  private async positionedAction(ref: string, action: 'hover' | 'select', option: string,
    signal?: AbortSignal, binding?: BrowserActionBinding, batchSnapshot?: BrowserSemanticSnapshot): Promise<BrowserActionResult> {
    const target = this.refRegistry.get(ref.replace(/^@/, '').trim());
    const url = this.getActiveTaskUrl();
    const tabId = target?.isExternalCdp ? undefined : this.activeTabId;
    const finish = async (outcome: BrowserActionResult['outcome'], message: string, expected?: string, displayValue?: string) =>
      ({ message, outcome, snapshot: batchSnapshot ?? await this.snapshotAfterAction(),
        verification: expected !== undefined && target?.label && url ? {
          type: 'input_value' as const, label: target.label, expected, url, tabId, displayValue, exactValue: true
        } : undefined });
    if (!target) return finish('blocked', '控件编号已过期，请重新定位。');
    if (action === 'select' && !option) return finish('blocked', '请提供选项的完整名称或值。');
    signal?.throwIfAborted();
    try {
      const result = await this.runInTarget(target, `
        (() => {
          ${SHADOW_PIERCING_HELPERS_JS}
          const el = __pilotFindByRefDeep(document, ${JSON.stringify(target.localAttrVal)});
          const bound = () => el?.isConnected && __pilotIdentity(el) === ${JSON.stringify(target.identity)} &&
            __pilotBound(${JSON.stringify(binding)});
          if (!bound()) return { blocked: '控件或账号已变化，请重新定位。' };
          const blocked = __pilotBlocked(el);
          if (blocked) return { blocked };
          if (${JSON.stringify(action)} === 'hover') {
            const r = el.getBoundingClientRect();
            const clientX = (Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2;
            const clientY = (Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2;
            const coords = { clientX, clientY };
            el.dispatchEvent(new PointerEvent('pointerover', { ...coords, bubbles: true, composed: true, pointerType: 'mouse' }));
            el.dispatchEvent(new MouseEvent('mouseover', { ...coords, bubbles: true, composed: true }));
            el.dispatchEvent(new MouseEvent('mouseenter', coords));
            return { dispatched: '已发出悬停事件，请查看菜单或提示是否出现。' };
          }
          const option = ${JSON.stringify(option)};
          if (el.tagName === 'SELECT') {
            if (el.multiple) return { blocked: '请使用页面上的多选控件逐项修改选择。' };
            const matches = Array.from(el.options).filter((o) => o.value === option || o.label.trim() === option);
            if (matches.length !== 1) return { blocked: matches.length ? '存在多个同名或同值选项，请提供唯一的选项值。' : '找不到完全匹配的选项。' };
            const chosen = matches[0];
            if (chosen.matches(':disabled')) return { blocked: '匹配的选项已禁用。' };
            if (chosen.selected) return { verified: '已核对，控件当前就是该选项。', value: chosen.value, displayValue: chosen.label.trim() };
            el.selectedIndex = chosen.index;
            el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            if (!bound()) return {};
            el.dispatchEvent(new Event('change', { bubbles: true }));
            if (!bound() || el.selectedOptions[0] !== chosen) return {};
            return { verified: '已选择并读回匹配的选项。', value: el.value, displayValue: chosen.label.trim() };
          }
          if (!el.matches('[role="combobox"], [aria-haspopup="listbox"]')) return { blocked: '目标没有可识别的下拉列表语义。' };
          if (el.getAttribute('aria-expanded') !== 'true') {
            el.click();
            return { dispatched: '已发出展开操作，请从最新快照中查看选项。' };
          }
          const listIds = (el.getAttribute('aria-controls') || el.getAttribute('aria-owns') || '').split(/\\s+/).filter(Boolean);
          const lists = listIds.map((id) => el.getRootNode().getElementById(id)).filter((list) => list?.matches('[role="listbox"]'));
          const options = [...new Set(lists.flatMap((list) => Array.from(list.querySelectorAll('[role="option"]'))))];
          const choices = options.filter((node) => node.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
            [node.getAttribute('aria-label'), node.innerText.trim()].includes(option));
          if (choices.length !== 1) return { blocked: '无法在该下拉框中唯一匹配选项，请从最新快照选取明确的控件。' };
          const choice = choices[0];
          const unavailable = __pilotBlocked(choice);
          if (unavailable) return { blocked: unavailable };
          if (choice.getAttribute('aria-selected') === 'true') return { verified: '已核对，控件当前就是该选项。' };
          choice.click();
          return { dispatched: '已发出选择操作，请核对当前选中值。' };
        })();
      `);
      if (!result || result.blocked) return finish('blocked', result?.blocked ?? '当前标签页已经变化，请重新定位。');
      if (result.verified) return finish('verified', result.verified, result.value, result.displayValue);
      if (result.dispatched) {
        if (action === 'hover') await delay(220, undefined, { signal });
        return finish('dispatched', result.dispatched);
      }
      return finish('unknown', '选项结果未确认，请重新读取当前选中项。');
    } catch {
      signal?.throwIfAborted();
      return finish('unknown', '操作结果未确认，请先观察当前页面。');
    }
  }

  async pressPageKey(keyName: string, signal?: AbortSignal, binding?: BrowserActionBinding): Promise<BrowserActionResult> {
    const key = keyName.trim();
    if (!key) return { outcome: 'blocked', message: '请指定要按下的按键。', snapshot: await this.snapshot() };
    signal?.throwIfAborted();
    let outcome: BrowserActionResult['outcome'] = 'dispatched';
    try {
      if (this.isUsingExternalCdp()) {
        const dispatched = await this.evalExternalJs(`
          (() => {
            ${SHADOW_PIERCING_HELPERS_JS}
            const target = __pilotFocused() || document.body;
            if (!target || !__pilotBound(${JSON.stringify(binding)})) return false;
            target.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true }));
            target.dispatchEvent(new KeyboardEvent('keyup', { key: ${JSON.stringify(key)}, bubbles: true }));
            return true;
          })()
        `);
        if (!dispatched) outcome = 'blocked';
      } else {
        const w = this.win;
        if (!w || w.isDestroyed()) {
          return { outcome: 'blocked', message: '受控浏览器没有打开的网页。', snapshot: await this.snapshot() };
        }
        if (binding) {
          const matched = await w.webContents.executeJavaScript(`
            (() => {
              ${SHADOW_PIERCING_HELPERS_JS}
              return __pilotBound(${JSON.stringify(binding)});
            })()
          `).catch(() => false);
          signal?.throwIfAborted();
          if (matched !== true || this.win !== w || w.isDestroyed() || w.webContents.isLoadingMainFrame()) {
            return { outcome: 'blocked', message: '网页焦点或账号已变化，未发送按键。', snapshot: await this.snapshotAfterAction() };
          }
        }
        w.webContents.sendInputEvent({ type: 'keyDown', keyCode: key === 'Return' ? 'Enter' : key });
        w.webContents.sendInputEvent({ type: 'keyUp', keyCode: key === 'Return' ? 'Enter' : key });
      }
    } catch {
      outcome = 'unknown';
    }
    signal?.throwIfAborted();
    await this.waitForPageSettle(450);
    return { outcome, message: outcome === 'dispatched' ? `已发出按键「${key}」，请核对页面反馈。` :
      '未能确认按键是否发出，请先查看页面状态。', snapshot: await this.snapshotAfterAction() };
  }

  async waitForText(
    expectedText: string, timeoutMs = 5000, signal?: AbortSignal, expectedUrl?: string,
    purpose: 'content' | 'receipt' = 'content'
  ): Promise<{ found: boolean; snapshot: BrowserSemanticSnapshot }> {
    const expected = expectedText.trim();
    const url = expectedUrl || (this.isUsingExternalCdp()
      ? String(await this.evalExternalJs('location.href'))
      : this.win?.webContents.getURL() || '');
    const deadline = Date.now() + Math.min(15000, Math.max(100, timeoutMs));
    while (expected && url) {
      signal?.throwIfAborted();
      if (await this.verifyCheck({ type: 'page_text', url, expected }, purpose).catch(() => false)) {
        return { found: true, snapshot: await this.snapshot() };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await delay(Math.min(125, remaining), undefined, { signal });
    }
    return { found: false, snapshot: await this.snapshot() };
  }

  async uploadFiles(ref: string | undefined, files: string[], signal?: AbortSignal, binding?: BrowserActionBinding): Promise<BrowserActionResult> {
    const finish = async (outcome: BrowserActionResult['outcome'], message: string) =>
      ({ message, outcome, snapshot: await this.snapshotAfterAction() });
    if (!files.length || files.some((file) => !fs.statSync(file, { throwIfNoEntry: false })?.isFile())) {
      return finish('blocked', '有附件不是可用的本地文件，未选择任何文件。');
    }
    const cleanRef = (ref || '').replace(/^@/, '').trim();
    const target = this.refRegistry.get(cleanRef);
    if (cleanRef && !target) return finish('blocked', '上传控件编号已过期。');
    const external = this.isUsingExternalCdp() ? this.externalCdp!.client : undefined;
    const win = external ? undefined : this.ensureWindow();
    const contexts = target ? [target] : external ? [{ isExternalCdp: true }] :
      win!.webContents.mainFrame.framesInSubtree.map((frame) => ({ frame }));
    const marker = crypto.randomUUID();
    const marked: Array<Pick<RefTarget, 'frame' | 'isExternalCdp'>> = [];
    const dbg = win?.webContents.debugger;
    let attachedHere = false;
    let dispatched = false;
    try {
      let count = 0;
      let uploadIdentity: string | undefined;
      for (const context of contexts) {
        signal?.throwIfAborted();
        const found = await this.runInTarget(context, `
          (() => {
            ${SHADOW_PIERCING_HELPERS_JS}
            const target = ${JSON.stringify(target ? [target.localAttrVal, target.identity] : null)};
            const el = target ? __pilotFindByRefDeep(document, target[0]) : null;
            if (!__pilotBound(${JSON.stringify(binding)}) || (target && (!el || __pilotIdentity(el) !== target[1]))) return 0;
            const candidates = __pilotFindFileInputs(document).filter((item) =>
              !item.matches(':disabled') && !item.closest('[aria-disabled="true"],[inert]') &&
              (item.multiple || ${files.length} === 1) && (!el || el === item || el.contains(item) || el.control === item));
            if (candidates.length === 1) {
              candidates[0].dataset.pilotUploadMarker = ${JSON.stringify(marker)};
              return __pilotIdentity(candidates[0]);
            }
            return candidates.length;
          })();
        `).catch(() => 0);
        if (typeof found === 'string') {
          marked.push(context);
          uploadIdentity = found;
          count++;
        } else count += Number(found) || 0;
      }
      if (count !== 1) return finish('blocked', count > 1 ? '有多个匹配的上传控件，请指定一个。' : '指定控件不可用，未改用其他控件。');

      if (dbg && !dbg.isAttached()) {
        dbg.attach('1.3');
        attachedHere = true;
      }
      const command = (method: string, args?: Record<string, unknown>) =>
        external ? external.send(method, args) : dbg!.sendCommand(method, args);
      await command('DOM.enable');
      const { nodes } = await command('DOM.getFlattenedDocument', { depth: -1, pierce: true });
      const matches = nodes.filter((entry: { attributes?: string[] }) => entry.attributes?.some(
        (attribute, i) => i % 2 === 0 && attribute === 'data-pilot-upload-marker' && entry.attributes?.[i + 1] === marker
      ));
      const node = matches.length === 1 ? matches[0] : undefined;
      if (!node?.backendNodeId || !uploadIdentity) return finish('blocked', '上传控件已经变化，请重新定位。');
      const valid = await this.runInTarget(marked[0], `
        (() => {
          ${SHADOW_PIERCING_HELPERS_JS}
          const inputs = __pilotFindFileInputs(document).filter(el => el.dataset.pilotUploadMarker === ${JSON.stringify(marker)});
          return inputs.length === 1 && !inputs[0].matches(':disabled') &&
            __pilotIdentity(inputs[0]) === ${JSON.stringify(uploadIdentity)} && __pilotBound(${JSON.stringify(binding)});
        })()
      `).catch(() => false);
      if (valid !== true) return finish('blocked', '附件控件或账号已变化，未上传文件。');
      signal?.throwIfAborted();
      dispatched = true;
      await command('DOM.setFileInputFiles', { files, backendNodeId: node.backendNodeId });
      const names = await this.runInTarget(marked[0], `
        (() => {
          ${SHADOW_PIERCING_HELPERS_JS}
          const el = __pilotFindFileInputs(document).find((item) => item.dataset.pilotUploadMarker === ${JSON.stringify(marker)});
          return el ? [...el.files].map((file) => file.name) : null;
        })();
      `);
      return JSON.stringify(names) === JSON.stringify(files.map((file) => path.basename(file)))
        ? finish('verified', '已核实目标控件选定的文件。请查询页面回执确认服务端接收。')
        : finish('unknown', '没有保留可核实的附件选择状态。请查询回执，避免重新上传。');
    } catch (error) {
      if (signal?.aborted) throw error;
      return finish(dispatched ? 'unknown' : 'blocked', dispatched ? '附件选择结果未知，请先查询回执。' : '未能选择文件。');
    } finally {
      if (attachedHere && dbg?.isAttached()) {
        try { dbg.detach(); } catch {}
      }
      await Promise.all(marked.map((context) => this.runInTarget(context, `
        (() => {
          ${SHADOW_PIERCING_HELPERS_JS}
          __pilotFindFileInputs(document).find((item) => item.dataset.pilotUploadMarker === ${JSON.stringify(marker)})?.removeAttribute('data-pilot-upload-marker');
        })();
      `).catch(() => {})));
    }
  }

  async scroll(direction: 'down' | 'up'): Promise<BrowserSemanticSnapshot> {
    const dy = direction === 'down' ? 640 : -640;
    if (this.isUsingExternalCdp()) {
      await this.evalExternalJs(`window.scrollBy({ top: ${dy}, behavior: 'instant' });`);
      await new Promise((r) => setTimeout(r, 220));
      return this.snapshot();
    }
    const w = this.ensureWindow();
    await w.webContents.executeJavaScript(`window.scrollBy(0, ${dy});`);
    await new Promise((r) => setTimeout(r, 220));
    return this.snapshot();
  }

  destroy(): void {
    this.disconnectExternalBrowser();
    for (const session of this.downloadSessions) session.removeListener('will-download', this.onDownload);
    this.downloadSessions.clear();
    const tabs = [...this.tabs.values()];
    this.tabs.clear();
    this.activeTabId = undefined;
    this.win = null;
    for (const tab of tabs) {
      if (!tab.window.isDestroyed()) tab.window.destroy();
    }
    this.restoreWorkbench();
  }
}
