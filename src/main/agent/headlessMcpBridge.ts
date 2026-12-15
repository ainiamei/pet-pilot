import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface HeadlessMcpServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  disabled?: boolean;
}

export interface HeadlessMcpToolEntry {
  fullName: string;
  serverName: string;
  toolName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

function sanitizeMcpIdent(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'tool';
}

function readMcpServersFromJson(filePath: string): Record<string, HeadlessMcpServerConfig> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    const map = parsed?.mcpServers;
    if (!map || typeof map !== 'object') return {};
    const out: Record<string, HeadlessMcpServerConfig> = {};
    for (const [name, cfg] of Object.entries(map as Record<string, any>)) {
      if (!cfg || typeof cfg !== 'object' || typeof cfg.command !== 'string' || !cfg.command.trim()) continue;
      out[name] = {
        command: cfg.command.trim(),
        args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
        env: cfg.env && typeof cfg.env === 'object' ? { ...cfg.env } : undefined,
        cwd: typeof cfg.cwd === 'string' ? cfg.cwd : undefined,
        disabled: Boolean(cfg.disabled)
      };
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Discovers stdio MCP servers across user & project configs
 * (`~/.petpilot/mcp.json`, `~/.claude/settings.json`, `<cwd>/.claude/settings.json`, `<cwd>/.mcp.json`).
 * Project entries override user entries of the same server name.
 */
export function discoverHeadlessMcpConfigs(
  cwd: string,
  userHome = os.homedir()
): Record<string, HeadlessMcpServerConfig> {
  const layers = [
    path.join(userHome, '.petpilot', 'mcp.json'),
    path.join(userHome, '.claude', 'settings.json'),
    path.join(cwd, '.claude', 'settings.json'),
    path.join(cwd, '.mcp.json')
  ];
  const merged: Record<string, HeadlessMcpServerConfig> = {};
  for (const fp of layers) {
    const found = readMcpServersFromJson(fp);
    for (const [name, cfg] of Object.entries(found)) {
      merged[name] = cfg;
    }
  }
  return merged;
}

/**
 * Lightweight zero-dependency MCP JSON-RPC 2.0 client over stdio (newline-delimited JSON).
 */
export class HeadlessStdioMcpClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private buffer = '';
  private pending = new Map<
    number,
    { resolve: (val: any) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();

  constructor(
    readonly serverName: string,
    private readonly cfg: HeadlessMcpServerConfig,
    private readonly defaultCwd: string,
    private readonly timeoutMs = 8000
  ) {}

  async connect(): Promise<void> {
    if (this.proc) return;
    this.proc = spawn(this.cfg.command, this.cfg.args || [], {
      cwd: this.cfg.cwd || this.defaultCwd,
      env: { ...process.env, ...(this.cfg.env || {}) },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    this.proc.stdout.setEncoding('utf-8');
    this.proc.stdout.on('data', (chunk: string) => this.handleChunk(chunk));
    this.proc.once('exit', () => {
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`MCP server "${this.serverName}" exited`));
      }
      this.pending.clear();
      this.proc = null;
    });

    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'petpilot-headless', version: '1.0.3' }
    });
    this.notify('notifications/initialized', {});
  }

  private handleChunk(chunk: string): void {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof msg?.id === 'number' && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(msg.error?.message || JSON.stringify(msg.error)));
        } else {
          entry.resolve(msg.result);
        }
      }
    }
  }

  private notify(method: string, params?: Record<string, unknown>): void {
    if (!this.proc?.stdin.writable) return;
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  private request(method: string, params?: Record<string, unknown>): Promise<any> {
    if (!this.proc?.stdin.writable) {
      return Promise.reject(new Error(`MCP server "${this.serverName}" is not running`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc!.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async listTools(): Promise<Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>> {
    const res = await this.request('tools/list', {});
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(toolName: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
    const res = await this.request('tools/call', { name: toolName, arguments: args || {} });
    const isError = Boolean(res?.isError);
    const content = Array.isArray(res?.content) ? res.content : [];
    const text = content
      .map((item: any) => {
        if (typeof item?.text === 'string') return item.text;
        if (item?.type === 'resource' && item?.resource?.text) return String(item.resource.text);
        return JSON.stringify(item);
      })
      .filter(Boolean)
      .join('\n');
    return { ok: !isError, text: text || JSON.stringify(res ?? {}) };
  }

  async close(): Promise<void> {
    const proc = this.proc;
    this.proc = null;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('MCP client closed'));
    }
    this.pending.clear();
    if (proc) {
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Manages project/user external MCP servers inside Headless CLI & TypeScript SDK runs.
 */
export class HeadlessMcpManager {
  private clients = new Map<string, HeadlessStdioMcpClient>();
  private toolIndex = new Map<string, HeadlessMcpToolEntry>();
  private connectionErrors: string[] = [];

  async connectAll(
    cwd: string,
    explicitServers?: Record<string, HeadlessMcpServerConfig>,
    opts?: { userHome?: string; timeoutMs?: number }
  ): Promise<{ connectedServers: string[]; tools: HeadlessMcpToolEntry[]; errors: string[] }> {
    const discovered = explicitServers
      ? { ...discoverHeadlessMcpConfigs(cwd, opts?.userHome), ...explicitServers }
      : discoverHeadlessMcpConfigs(cwd, opts?.userHome);

    const connectedServers: string[] = [];
    for (const [serverName, cfg] of Object.entries(discovered)) {
      if (!cfg || cfg.disabled) continue;
      const client = new HeadlessStdioMcpClient(serverName, cfg, cwd, opts?.timeoutMs ?? 6000);
      try {
        await client.connect();
        const rawTools = await client.listTools();
        this.clients.set(serverName, client);
        connectedServers.push(serverName);
        for (const t of rawTools) {
          if (!t?.name) continue;
          const fullName = `mcp__${sanitizeMcpIdent(serverName)}__${sanitizeMcpIdent(t.name)}`;
          this.toolIndex.set(fullName, {
            fullName,
            serverName,
            toolName: t.name,
            description: `[MCP:${serverName}] ${t.description || t.name}`,
            inputSchema: t.inputSchema && typeof t.inputSchema === 'object'
              ? t.inputSchema
              : { type: 'object', properties: {} }
          });
        }
      } catch (err: any) {
        this.connectionErrors.push(`${serverName}: ${err?.message || String(err)}`);
        await client.close();
      }
    }

    return {
      connectedServers,
      tools: [...this.toolIndex.values()],
      errors: [...this.connectionErrors]
    };
  }

  getToolSpecs(): Array<{ type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }> {
    return [...this.toolIndex.values()].map((entry) => ({
      type: 'function',
      function: {
        name: entry.fullName,
        description: entry.description,
        parameters: entry.inputSchema
      }
    }));
  }

  hasTool(fullName: string): boolean {
    return this.toolIndex.has(fullName);
  }

  async callTool(fullName: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
    const entry = this.toolIndex.get(fullName);
    if (!entry) return { ok: false, text: `未找到 MCP 工具：${fullName}` };
    const client = this.clients.get(entry.serverName);
    if (!client) return { ok: false, text: `MCP 服务器未连接：${entry.serverName}` };
    try {
      return await client.callTool(entry.toolName, args);
    } catch (err: any) {
      return { ok: false, text: `MCP 工具 ${fullName} 执行失败：${err?.message || String(err)}` };
    }
  }

  async disposeAll(): Promise<void> {
    const all = [...this.clients.values()];
    this.clients.clear();
    this.toolIndex.clear();
    await Promise.all(all.map((c) => c.close().catch(() => {})));
  }
}
