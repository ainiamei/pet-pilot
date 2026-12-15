import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

export interface LspServerSpec {
  languageId: string;
  extensions: string[];
  command: string;
  args: string[];
}

export interface LspLocation {
  filePath: string;
  line: number; // 1-based for agent readability
  character: number; // 1-based
}

export interface LspHoverResult {
  contents: string;
  filePath: string;
  line: number;
  character: number;
}

export interface LspDiagnosticItem {
  filePath: string;
  line: number;
  character: number;
  severity: 'error' | 'warning' | 'info' | 'hint';
  message: string;
  source?: string;
}

export const BUILTIN_LSP_SERVERS: readonly LspServerSpec[] = [
  { languageId: 'typescript', extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'], command: 'typescript-language-server', args: ['--stdio'] },
  { languageId: 'python', extensions: ['.py'], command: 'pyright-langserver', args: ['--stdio'] },
  { languageId: 'go', extensions: ['.go'], command: 'gopls', args: [] },
  { languageId: 'rust', extensions: ['.rs'], command: 'rust-analyzer', args: [] },
  { languageId: 'swift', extensions: ['.swift'], command: 'sourcekit-lsp', args: [] }
];

export function selectLanguageServerForFile(filePath: string): LspServerSpec | null {
  const ext = path.extname(filePath).toLowerCase();
  return BUILTIN_LSP_SERVERS.find((s) => s.extensions.includes(ext)) || null;
}

export function detectInstalledLanguageServers(): Array<LspServerSpec & { available: boolean; resolvedPath?: string }> {
  const checker = process.platform === 'win32' ? 'where' : 'which';
  return BUILTIN_LSP_SERVERS.map((spec) => {
    try {
      const out = execFileSync(checker, [spec.command], {
        encoding: 'utf-8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore']
      }).trim();
      return { ...spec, available: Boolean(out), resolvedPath: out.split(/\r?\n/)[0] };
    } catch {
      return { ...spec, available: false };
    }
  });
}

function uriToPathSafe(uri: string): string {
  try {
    if (uri.startsWith('file://')) return fileURLToPath(uri);
  } catch {
    // fallback
  }
  return uri;
}

/**
 * Standard LSP JSON-RPC 2.0 client over stdio using exact UTF-8 `Content-Length` framing.
 */
export class LspStdioClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private buffer = Buffer.alloc(0);
  private pending = new Map<number, { resolve: (val: any) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>();
  private diagnosticsByFile = new Map<string, LspDiagnosticItem[]>();
  private openedVersions = new Map<string, number>();
  private initialized = false;

  constructor(
    private readonly spec: { command: string; args: string[]; languageId: string; cwd: string },
    private readonly requestTimeoutMs = 8000
  ) {}

  async start(): Promise<void> {
    if (this.proc) return;
    this.proc = spawn(this.spec.command, this.spec.args, {
      cwd: this.spec.cwd,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    this.proc.stdout.on('data', (chunk: Buffer) => this.handleData(chunk));
    this.proc.once('exit', () => {
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`LSP server "${this.spec.command}" exited unexpectedly`));
      }
      this.pending.clear();
      this.proc = null;
      this.initialized = false;
    });
  }

  private handleData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) break;
      const headerStr = this.buffer.subarray(0, headerEnd).toString('ascii');
      const lenMatch = /Content-Length:\s*(\d+)/i.exec(headerStr);
      if (!lenMatch) {
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }
      const contentLen = Number(lenMatch[1]);
      const msgStart = headerEnd + 4;
      if (this.buffer.length < msgStart + contentLen) break;

      const bodyBuf = this.buffer.subarray(msgStart, msgStart + contentLen);
      this.buffer = this.buffer.subarray(msgStart + contentLen);
      try {
        const msg = JSON.parse(bodyBuf.toString('utf-8'));
        this.handleMessage(msg);
      } catch {
        // ignore malformed frame
      }
    }
  }

  private handleMessage(msg: any): void {
    if (typeof msg?.id === 'number' && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || `LSP error ${msg.error.code}`));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg?.method === 'textDocument/publishDiagnostics' && msg.params?.uri) {
      const fp = uriToPathSafe(String(msg.params.uri));
      const sevMap: Record<number, LspDiagnosticItem['severity']> = {
        1: 'error',
        2: 'warning',
        3: 'info',
        4: 'hint'
      };
      const items: LspDiagnosticItem[] = Array.isArray(msg.params.diagnostics)
        ? msg.params.diagnostics.map((d: any) => ({
            filePath: fp,
            line: Number(d?.range?.start?.line ?? 0) + 1,
            character: Number(d?.range?.start?.character ?? 0) + 1,
            severity: sevMap[Number(d?.severity)] || 'info',
            message: String(d?.message || ''),
            source: typeof d?.source === 'string' ? d.source : undefined
          }))
        : [];
      this.diagnosticsByFile.set(path.resolve(fp), items);
    }
  }

  private sendFrame(payload: Record<string, unknown>): void {
    if (!this.proc?.stdin.writable) {
      throw new Error(`LSP server "${this.spec.command}" is not running`);
    }
    const json = JSON.stringify({ jsonrpc: '2.0', ...payload });
    const bytes = Buffer.byteLength(json, 'utf-8');
    this.proc.stdin.write(`Content-Length: ${bytes}\r\n\r\n${json}`, 'utf-8');
  }

  request(method: string, params?: Record<string, unknown>): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`LSP request "${method}" timed out after ${this.requestTimeoutMs}ms`));
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.sendFrame({ id, method, params });
      } catch (err: any) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.sendFrame({ method, params });
  }

  async initialize(): Promise<any> {
    if (this.initialized) return { alreadyInitialized: true };
    await this.start();
    const rootUri = pathToFileURL(path.resolve(this.spec.cwd)).href;
    const res = await this.request('initialize', {
      processId: process.pid,
      rootUri,
      capabilities: {
        textDocument: {
          hover: { contentFormat: ['markdown', 'plaintext'] },
          definition: { linkSupport: true },
          references: {}
        }
      }
    });
    this.notify('initialized', {});
    this.initialized = true;
    return res;
  }

  async ensureDocumentOpen(filePath: string): Promise<string> {
    const abs = path.resolve(filePath);
    const uri = pathToFileURL(abs).href;
    const text = fs.readFileSync(abs, 'utf-8');
    const prevVersion = this.openedVersions.get(abs);
    if (!prevVersion) {
      this.openedVersions.set(abs, 1);
      this.notify('textDocument/didOpen', {
        textDocument: { uri, languageId: this.spec.languageId, version: 1, text }
      });
    } else {
      const nextVer = prevVersion + 1;
      this.openedVersions.set(abs, nextVer);
      this.notify('textDocument/didChange', {
        textDocument: { uri, version: nextVer },
        contentChanges: [{ text }]
      });
    }
    return uri;
  }

  async gotoDefinition(filePath: string, line1Based: number, char1Based: number): Promise<LspLocation[]> {
    await this.initialize();
    const uri = await this.ensureDocumentOpen(filePath);
    const result = await this.request('textDocument/definition', {
      textDocument: { uri },
      position: { line: Math.max(0, line1Based - 1), character: Math.max(0, char1Based - 1) }
    });
    const list = Array.isArray(result) ? result : result ? [result] : [];
    return list
      .map((item: any) => {
        const targetUri = item.targetUri || item.uri;
        const range = item.targetSelectionRange || item.targetRange || item.range;
        if (!targetUri || !range?.start) return null;
        return {
          filePath: uriToPathSafe(String(targetUri)),
          line: Number(range.start.line) + 1,
          character: Number(range.start.character) + 1
        };
      })
      .filter((x): x is LspLocation => Boolean(x));
  }

  async findReferences(filePath: string, line1Based: number, char1Based: number): Promise<LspLocation[]> {
    await this.initialize();
    const uri = await this.ensureDocumentOpen(filePath);
    const result = await this.request('textDocument/references', {
      textDocument: { uri },
      position: { line: Math.max(0, line1Based - 1), character: Math.max(0, char1Based - 1) },
      context: { includeDeclaration: true }
    });
    if (!Array.isArray(result)) return [];
    return result
      .map((item: any) => {
        if (!item?.uri || !item?.range?.start) return null;
        return {
          filePath: uriToPathSafe(String(item.uri)),
          line: Number(item.range.start.line) + 1,
          character: Number(item.range.start.character) + 1
        };
      })
      .filter((x): x is LspLocation => Boolean(x));
  }

  async hover(filePath: string, line1Based: number, char1Based: number): Promise<LspHoverResult | null> {
    await this.initialize();
    const uri = await this.ensureDocumentOpen(filePath);
    const result = await this.request('textDocument/hover', {
      textDocument: { uri },
      position: { line: Math.max(0, line1Based - 1), character: Math.max(0, char1Based - 1) }
    });
    if (!result?.contents) return null;
    const raw = result.contents;
    let contents = '';
    if (typeof raw === 'string') contents = raw;
    else if (typeof raw.value === 'string') contents = raw.value;
    else if (Array.isArray(raw)) {
      contents = raw.map((c: any) => (typeof c === 'string' ? c : c?.value || '')).filter(Boolean).join('\n');
    }
    return contents ? { contents: contents.trim(), filePath: path.resolve(filePath), line: line1Based, character: char1Based } : null;
  }

  getDiagnostics(filePath: string): LspDiagnosticItem[] {
    return this.diagnosticsByFile.get(path.resolve(filePath)) || [];
  }

  async shutdown(): Promise<void> {
    if (!this.proc) return;
    try {
      await Promise.race([
        this.request('shutdown'),
        new Promise((r) => setTimeout(r, 1200))
      ]);
      this.notify('exit');
    } catch {
      // ignore
    }
    try {
      this.proc?.kill('SIGTERM');
    } catch {
      // ignore
    }
    this.proc = null;
    this.initialized = false;
  }
}

export class LspBridgeManager {
  private clients = new Map<string, LspStdioClient>();

  getOrCreateClient(workspaceDir: string, spec: { command: string; args: string[]; languageId: string }): LspStdioClient {
    const key = `${path.resolve(workspaceDir)}::${spec.languageId}::${spec.command}`;
    let client = this.clients.get(key);
    if (!client) {
      client = new LspStdioClient({ ...spec, cwd: path.resolve(workspaceDir) });
      this.clients.set(key, client);
    }
    return client;
  }

  async disposeAll(): Promise<void> {
    const all = [...this.clients.values()];
    this.clients.clear();
    await Promise.all(all.map((c) => c.shutdown().catch(() => {})));
  }
}
