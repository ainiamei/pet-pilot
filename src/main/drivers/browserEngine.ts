import { BrowserWindow, WebFrameMain } from 'electron';
import * as fs from 'fs';

export interface BrowserSemanticSnapshot {
  url: string;
  title: string;
  textExcerpt: string;
  elementsText: string;
  frameCount: number;
  previewDataUrl?: string;
}

interface RefTarget {
  frame: WebFrameMain;
  localAttrVal: string;
}

// Reusable JS snippet injected into each frame (pierces arbitrary nested open Shadow DOMs!)
const SHADOW_PIERCING_HELPERS_JS = `
  function __pilotCollectInteractive(framePrefix, startCounter) {
    let counter = startCounter;
    const items = [];
    const textChunks = [];

    const isVis = (el) => {
      if (el.tagName === 'INPUT' && el.type === 'file') return true; // Always expose hidden <input type="file"> for silent upload!
      const rect = el.getBoundingClientRect();
      if (rect.width < 3 || rect.height < 3) return false;
      if (rect.bottom < -50 || rect.top > window.innerHeight + 260) return false;
      const st = window.getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden' && parseFloat(st.opacity || '1') > 0.02;
    };

    const interactiveSel = 'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="combobox"], [contenteditable="true"]';

    function walkRoot(root) {
      if (!root) return;
      // Clear stale markers in this root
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
          if (matches && items.length < 85 && isVis(el)) {
            const localVal = framePrefix + '_' + counter;
            counter += 1;
            el.setAttribute('data-pilot-ref', localVal);

            const tag = el.tagName.toLowerCase();
            const type = el.getAttribute('type') || '';
            const aria = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '';
            let txt = (el.innerText || el.value || aria || '').replace(/\\s+/g, ' ').trim().slice(0, 68);
            if (tag === 'input' && type === 'file' && !txt) {
              txt = '文件上传控件 (可直接调用 upload_files 静默上传)';
            }
            const href = tag === 'a' ? (el.getAttribute('href') || '').slice(0, 55) : '';
            items.push({ localVal, tag, type, txt, href });
          }

          if (el.shadowRoot) {
            walkRoot(el.shadowRoot);
          }
        }
        node = walker.nextNode();
      }
    }

    walkRoot(document);
    const rawBody = (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 2400);
    if (rawBody) textChunks.push(rawBody);

    return { items, bodyText: textChunks.join('\\n'), nextCounter: counter };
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

  function __pilotFindFirstFileInputDeep(root) {
    if (!root) return null;
    try {
      const direct = root.querySelector('input[type="file"]');
      if (direct) return direct;
    } catch {}
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let n = walker.currentNode;
    while (n) {
      if (n.shadowRoot) {
        const found = __pilotFindFirstFileInputDeep(n.shadowRoot);
        if (found) return found;
      }
      n = walker.nextNode();
    }
    return null;
  }
`;

export class SemanticBrowserEngine {
  private win: BrowserWindow | null = null;
  private refRegistry = new Map<string, RefTarget>();

  private ensureWindow(showWindow = false): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) {
      if (showWindow && !this.win.isVisible()) {
        this.win.show();
        this.win.focus();
      }
      return this.win;
    }

    this.win = new BrowserWindow({
      width: 1220,
      height: 840,
      show: showWindow,
      title: 'PetPilot 受控浏览器（支持跨 iframe / Shadow DOM 穿透与静默文件上传）',
      webPreferences: {
        partition: 'persist:petpilot-browser',
        contextIsolation: true,
        nodeIntegration: false
      }
    });

    this.win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) {
        this.win?.loadURL(url);
      }
      return { action: 'deny' };
    });

    this.win.on('close', (e) => {
      if (this.win && !this.win.isDestroyed() && this.win.isVisible()) {
        e.preventDefault();
        this.win.hide();
      }
    });

    return this.win;
  }

  showInteractiveWindow(defaultUrl = 'https://www.baidu.com'): void {
    const w = this.ensureWindow(true);
    if (!w.webContents.getURL() || w.webContents.getURL() === 'about:blank') {
      w.loadURL(defaultUrl);
    }
    w.show();
    w.focus();
  }

  async navigate(url: string): Promise<BrowserSemanticSnapshot> {
    const w = this.ensureWindow(false);
    const normalized = /^https?:\/\//i.test(url) ? url : `https://${url}`;
    await w.loadURL(normalized).catch(() => {});
    await new Promise((r) => setTimeout(r, 750));
    return await this.snapshot();
  }

  // Traverses ALL frames (including cross-origin iframes via WebFrameMain.framesInSubtree!) AND nested Shadow DOMs!
  async snapshot(): Promise<BrowserSemanticSnapshot> {
    const w = this.ensureWindow(false);
    this.refRegistry.clear();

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
            return __pilotCollectInteractive('f${fIdx}', 1);
          })();
        `);

        if (res?.bodyText) {
          allTextExcerpts.push(
            fIdx === 0 ? res.bodyText : `[子框架 iframe #${fIdx}]:\n${res.bodyText.slice(0, 800)}`
          );
        }

        if (Array.isArray(res?.items)) {
          for (const it of res.items) {
            if (globalIdx > 95) break;
            const publicRef = `b${globalIdx}`;
            globalIdx += 1;
            this.refRegistry.set(publicRef, {
              frame,
              localAttrVal: it.localVal
            });
            const frameBadge = fIdx > 0 ? ` [iframe#${fIdx}]` : '';
            const typePart = it.type ? `:${it.type}` : '';
            const hrefPart = it.href ? ` -> ${it.href}` : '';
            allLines.push(`[@${publicRef}]${frameBadge} <${it.tag}${typePart}> "${it.txt}"${hrefPart}`);
          }
        }
      } catch {
        // Ignore unloaded/detached transient subframes
      }
    }

    let previewDataUrl: string | undefined;
    try {
      const img = await w.webContents.capturePage();
      if (!img.isEmpty()) {
        previewDataUrl = `data:image/jpeg;base64,${img.resize({ width: 800 }).toJPEG(72).toString('base64')}`;
      }
    } catch {}

    return {
      url: w.webContents.getURL(),
      title: w.webContents.getTitle() || '',
      textExcerpt: allTextExcerpts.join('\n\n').slice(0, 3400),
      elementsText: allLines.join('\n'),
      frameCount: targetFrames.length,
      previewDataUrl
    };
  }

  async clickRef(ref: string): Promise<{ message: string; snapshot: BrowserSemanticSnapshot }> {
    const cleanRef = ref.replace(/^@/, '').trim();
    const target = this.refRegistry.get(cleanRef);

    if (!target || target.frame.isDestroyed()) {
      const snap = await this.snapshot();
      return {
        message: `未找到或已刷新的元素 @${cleanRef}，已重新扫描全页（含 iframe 与 Shadow DOM），请使用最新 @b 编号。`,
        snapshot: snap
      };
    }

    const clicked: any = await target.frame.executeJavaScript(`
      (() => {
        ${SHADOW_PIERCING_HELPERS_JS}
        const el = __pilotFindByRefDeep(document, ${JSON.stringify(target.localAttrVal)});
        if (!el) return { ok: false, label: '' };
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        const label = (el.innerText || el.value || el.getAttribute('aria-label') || el.tagName).replace(/\\s+/g, ' ').trim().slice(0, 50);
        el.focus();
        el.click();
        return { ok: true, label };
      })();
    `);

    await new Promise((r) => setTimeout(r, 650));
    const snap = await this.snapshot();
    return {
      message: clicked?.ok
        ? `已穿透点击元素 [@${cleanRef}] "${clicked.label}"`
        : `元素 [@${cleanRef}] 已不在当前视图中`,
      snapshot: snap
    };
  }

  async fillRef(
    ref: string,
    text: string,
    pressEnter = true
  ): Promise<{ message: string; snapshot: BrowserSemanticSnapshot }> {
    const cleanRef = ref.replace(/^@/, '').trim();
    const target = this.refRegistry.get(cleanRef);
    const w = this.ensureWindow(false);

    if (!target || target.frame.isDestroyed()) {
      const snap = await this.snapshot();
      return { message: `未找到输入框 @${cleanRef}，请参考最新 @b 列表。`, snapshot: snap };
    }

    const res: any = await target.frame.executeJavaScript(`
      (() => {
        ${SHADOW_PIERCING_HELPERS_JS}
        const el = __pilotFindByRefDeep(document, ${JSON.stringify(target.localAttrVal)});
        if (!el) return { ok: false };
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        el.focus();

        if (el.isContentEditable) {
          el.innerText = ${JSON.stringify(text)};
        } else {
          const proto = el.tagName === 'TEXTAREA'
            ? window.HTMLTextAreaElement.prototype
            : window.HTMLInputElement.prototype;
          const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (nativeSetter) nativeSetter.call(el, ${JSON.stringify(text)});
          else el.value = ${JSON.stringify(text)};
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));

        if (${pressEnter ? 'true' : 'false'}) {
          el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
          if (el.form) {
            try { el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit(); } catch {}
          }
        }
        return { ok: true };
      })();
    `);

    if (pressEnter) {
      w.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
      w.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
    }

    await new Promise((r) => setTimeout(r, 700));
    const snap = await this.snapshot();
    return {
      message: res?.ok
        ? `已在 [@${cleanRef}] 填入「${text}」${pressEnter ? '并提交' : ''}`
        : `填写 [@${cleanRef}] 失败`,
      snapshot: snap
    };
  }

  // Silent Native Local File Upload via CDP DOM.setFileInputFiles (pierces iframes & Shadow DOMs with ZERO OS dialog!)
  async uploadFiles(
    ref: string | undefined,
    filePaths: string[]
  ): Promise<{ message: string; snapshot: BrowserSemanticSnapshot }> {
    const validFiles = filePaths.filter((p) => p && fs.existsSync(p));
    if (validFiles.length === 0) {
      const snap = await this.snapshot();
      return {
        message: `上传失败：未找到有效的本地文件路径（传入：${filePaths.join(', ')}）`,
        snapshot: snap
      };
    }

    const w = this.ensureWindow(false);
    const cleanRef = (ref || '').replace(/^@/, '').trim();
    const targetEntry = cleanRef ? this.refRegistry.get(cleanRef) : undefined;
    const candidateFrames = targetEntry && !targetEntry.frame.isDestroyed()
      ? [targetEntry.frame, ...w.webContents.mainFrame.framesInSubtree]
      : w.webContents.mainFrame.framesInSubtree;

    const uploadMarker = `pilot_up_${Date.now()}`;
    let markedFrame: WebFrameMain | null = null;

    for (const frame of candidateFrames) {
      try {
        const marked = await frame.executeJavaScript(`
          (() => {
            ${SHADOW_PIERCING_HELPERS_JS}
            let inputEl = null;
            const refVal = ${JSON.stringify(targetEntry?.localAttrVal || '')};
            if (refVal) {
              const byRef = __pilotFindByRefDeep(document, refVal);
              if (byRef) {
                if (byRef.tagName === 'INPUT' && byRef.type === 'file') {
                  inputEl = byRef;
                } else {
                  inputEl = byRef.querySelector?.('input[type="file"]') || byRef.closest?.('form,div,label')?.querySelector?.('input[type="file"]');
                }
              }
            }
            if (!inputEl) {
              inputEl = __pilotFindFirstFileInputDeep(document);
            }
            if (!inputEl) return false;
            inputEl.setAttribute('data-pilot-upload-marker', ${JSON.stringify(uploadMarker)});
            return true;
          })();
        `);
        if (marked) {
          markedFrame = frame;
          break;
        }
      } catch {}
    }

    if (!markedFrame) {
      const snap = await this.snapshot();
      return {
        message: '未在当前网页（含所有 iframe 与 Shadow DOM）中找到 <input type="file"> 上传控件。如果该页面需先点击按钮动态创建上传框，请先 click_ref 对应按钮再调用 upload_files。',
        snapshot: snap
      };
    }

    const dbg = w.webContents.debugger;
    let attachedHere = false;
    try {
      if (!dbg.isAttached()) {
        dbg.attach('1.3');
        attachedHere = true;
      }
      await dbg.sendCommand('DOM.enable');
      // DOM.getFlattenedDocument with depth:-1 and pierce:true natively pierces ALL iframes & Shadow DOMs in Blink!
      const { nodes } = await dbg.sendCommand('DOM.getFlattenedDocument', {
        depth: -1,
        pierce: true
      });

      const targetNode = (nodes as any[]).find((n) => {
        const attrs: string[] = n.attributes || [];
        for (let i = 0; i < attrs.length; i += 2) {
          if (attrs[i] === 'data-pilot-upload-marker' && attrs[i + 1] === uploadMarker) {
            return true;
          }
        }
        return false;
      });

      if (!targetNode?.backendNodeId) {
        throw new Error('CDP 未能定位到上传控件节点');
      }

      await dbg.sendCommand('DOM.setFileInputFiles', {
        files: validFiles,
        backendNodeId: targetNode.backendNodeId
      });

      // Trigger standard input & change events so React / Vue / AntD / ElementPlus uploaders react immediately!
      await markedFrame.executeJavaScript(`
        (() => {
          ${SHADOW_PIERCING_HELPERS_JS}
          const walker = document.createTreeWalker(document, NodeFilter.SHOW_ELEMENT);
          const findMarked = (root) => {
            const d = root.querySelector?.('[data-pilot-upload-marker="${uploadMarker}"]');
            if (d) return d;
            const w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
            let cur = w.currentNode;
            while (cur) {
              if (cur.shadowRoot) {
                const sub = findMarked(cur.shadowRoot);
                if (sub) return sub;
              }
              cur = w.nextNode();
            }
            return null;
          };
          const el = findMarked(document);
          if (el) {
            el.removeAttribute('data-pilot-upload-marker');
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
        })();
      `);
    } finally {
      if (attachedHere && dbg.isAttached()) {
        try { dbg.detach(); } catch {}
      }
    }

    await new Promise((r) => setTimeout(r, 750));
    const snap = await this.snapshot();
    return {
      message: `✅ 已通过 CDP 免弹窗静默上传 ${validFiles.length} 个本地文件：${validFiles.map((f) => f.split(/[\\/]/).pop()).join(', ')}`,
      snapshot: snap
    };
  }

  async scroll(direction: 'down' | 'up'): Promise<BrowserSemanticSnapshot> {
    const w = this.ensureWindow(false);
    const dy = direction === 'down' ? 620 : -620;
    await w.webContents.executeJavaScript(`window.scrollBy(0, ${dy});`);
    await new Promise((r) => setTimeout(r, 300));
    return await this.snapshot();
  }

  destroy(): void {
    if (this.win && !this.win.isDestroyed()) {
      this.win.removeAllListeners('close');
      this.win.destroy();
    }
    this.win = null;
  }
}
