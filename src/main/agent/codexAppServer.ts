import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import type { SandboxMode } from '../../shared/types';
import { StatefulWorkspaceTools } from '../drivers/statefulShell';
import { discoverAgentSkills } from './agentSkillsLoader';
import { getFileGitDiff, getWorkspaceGitChanges } from './gitDiffWorkbench';
import { runHeadlessCodexAgent, type HeadlessAgentEvent } from './headlessAgentEngine';
import { TurnSteeringQueue } from './planAndSteering';
import { buildCodexProjectPromptBlock, buildWorkspaceRepoMap, discoverProjectInstructions } from './projectContext';
import { executeVerifyProject } from './tools/codexVerifyAndReview';

export interface PersistentCliThread {
  id: string;
  title: string;
  cwd: string;
  sandboxMode: SandboxMode;
  allowNetwork: boolean;
  model?: string;
  baseUrl?: string;
  createdAt: number;
  updatedAt: number;
  turnCount: number;
  messages: Array<Record<string, unknown>>;
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params: Record<string, unknown>;
}

export class CliThreadStore {
  private dir: string;

  constructor(sessionsDir?: string) {
    this.dir = sessionsDir || path.join(os.homedir(), '.petpilot', 'cli-sessions');
    fs.mkdirSync(this.dir, { recursive: true });
  }

  private fileFor(id: string): string {
    const safeId = id.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.dir, `${safeId}.json`);
  }

  create(opts: {
    cwd: string;
    title?: string;
    sandboxMode?: SandboxMode;
    allowNetwork?: boolean;
    model?: string;
    baseUrl?: string;
  }): PersistentCliThread {
    const now = Date.now();
    const id = `thr_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const thread: PersistentCliThread = {
      id,
      title: (opts.title || path.basename(opts.cwd) || 'cli-session').slice(0, 64),
      cwd: path.resolve(opts.cwd),
      sandboxMode: opts.sandboxMode || 'workspace-write',
      allowNetwork: opts.allowNetwork ?? (opts.sandboxMode !== 'read-only'),
      model: opts.model,
      baseUrl: opts.baseUrl,
      createdAt: now,
      updatedAt: now,
      turnCount: 0,
      messages: []
    };
    this.save(thread);
    return thread;
  }

  save(thread: PersistentCliThread): void {
    thread.updatedAt = Date.now();
    fs.mkdirSync(this.dir, { recursive: true });
    const target = this.fileFor(thread.id);
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(thread, null, 2), 'utf-8');
    fs.renameSync(tmp, target);
  }

  get(id: string): PersistentCliThread | null {
    if (id === 'last' || id === '--last') {
      const all = this.list();
      return all[0] ? this.get(all[0].id) : null;
    }
    const target = this.fileFor(id);
    if (!fs.existsSync(target)) return null;
    try {
      return JSON.parse(fs.readFileSync(target, 'utf-8')) as PersistentCliThread;
    } catch {
      return null;
    }
  }

  list(): Array<Omit<PersistentCliThread, 'messages'> & { messageCount: number }> {
    if (!fs.existsSync(this.dir)) return [];
    const out: Array<Omit<PersistentCliThread, 'messages'> & { messageCount: number }> = [];
    for (const file of fs.readdirSync(this.dir)) {
      if (!file.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(this.dir, file), 'utf-8')) as PersistentCliThread;
        if (!parsed?.id) continue;
        const { messages, ...meta } = parsed;
        out.push({ ...meta, messageCount: Array.isArray(messages) ? messages.length : 0 });
      } catch {
        // skip corrupted session file
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  delete(id: string): boolean {
    const target = this.fileFor(id);
    if (!fs.existsSync(target)) return false;
    fs.unlinkSync(target);
    return true;
  }
}

/**
 * Exports a persisted CLI/App-Server thread to shareable Markdown, JSON, or Codex-style JSONL.
 * Strips raw base64 image payloads so exported transcripts remain compact and readable.
 */
export function exportCliThreadTranscript(
  thread: PersistentCliThread,
  format: 'md' | 'json' | 'jsonl' = 'md'
): string {
  const sanitizeContent = (content: unknown): string => {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .map((part: any) => {
          if (part?.type === 'text') return String(part.text || '');
          if (part?.type === 'image_url') return '[附带图像]';
          return JSON.stringify(part);
        })
        .filter(Boolean)
        .join('\n');
    }
    return content == null ? '' : JSON.stringify(content);
  };

  if (format === 'json') {
    return JSON.stringify(
      {
        ...thread,
        messages: (thread.messages || []).map((m) => ({ ...m, content: sanitizeContent(m.content) }))
      },
      null,
      2
    );
  }

  if (format === 'jsonl') {
    const lines = [
      JSON.stringify({
        type: 'session.meta',
        id: thread.id,
        title: thread.title,
        cwd: thread.cwd,
        model: thread.model,
        sandboxMode: thread.sandboxMode,
        turnCount: thread.turnCount,
        createdAt: thread.createdAt,
        updatedAt: thread.updatedAt
      })
    ];
    for (const msg of thread.messages || []) {
      lines.push(JSON.stringify({ type: 'message', ...msg, content: sanitizeContent(msg.content) }));
    }
    return lines.join('\n');
  }

  const md: string[] = [
    `# PetPilot CLI 会话记录 · ${thread.title || thread.id}`,
    '',
    `- **Session ID**：\`${thread.id}\``,
    `- **工作目录**：\`${thread.cwd}\``,
    `- **模型 / 沙箱**：\`${thread.model || 'default'}\` · \`${thread.sandboxMode}\``,
    `- **总轮次 / 消息数**：${thread.turnCount} 轮 · ${(thread.messages || []).length} 条消息`,
    `- **更新时间**：${new Date(thread.updatedAt || Date.now()).toISOString()}`,
    ''
  ];

  for (const msg of thread.messages || []) {
    const role = String(msg.role || 'unknown');
    if (role === 'user') {
      md.push('## 👤 User', '', sanitizeContent(msg.content), '');
    } else if (role === 'assistant') {
      md.push('## 🤖 Assistant', '');
      const txt = sanitizeContent(msg.content).trim();
      if (txt) md.push(txt, '');
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        for (const tc of msg.tool_calls as any[]) {
          md.push(`- 🔧 工具调用 \`${tc?.function?.name || 'tool'}\`: \`${String(tc?.function?.arguments || '{}').slice(0, 300)}\``);
        }
        md.push('');
      }
    } else if (role === 'tool') {
      const body = sanitizeContent(msg.content);
      md.push(
        `> **Tool Result** (\`${msg.tool_call_id || ''}\`):`,
        '```text',
        body.length > 1200 ? `${body.slice(0, 1200)}\n... [已截断]` : body,
        '```',
        ''
      );
    }
  }
  return md.join('\n').trim() + '\n';
}

export class CodexAppServer {
  readonly store: CliThreadStore;
  private steeringQueue = new TurnSteeringQueue();
  private activeTurns = new Map<string, { controller: AbortController; accepting: boolean }>();
  private subscribers = new Set<(note: JsonRpcNotification) => void>();
  private defaults: { baseUrl?: string; apiKey?: string; model?: string; fetchImpl?: typeof fetch };

  constructor(opts?: {
    sessionsDir?: string;
    baseUrl?: string;
    apiKey?: string;
    model?: string;
    fetchImpl?: typeof fetch;
  }) {
    this.store = new CliThreadStore(opts?.sessionsDir);
    this.defaults = {
      baseUrl: opts?.baseUrl,
      apiKey: opts?.apiKey,
      model: opts?.model,
      fetchImpl: opts?.fetchImpl
    };
  }

  onNotification(listener: (note: JsonRpcNotification) => void): () => void {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  private broadcast(method: string, params: Record<string, unknown>): void {
    const note: JsonRpcNotification = { jsonrpc: '2.0', method, params };
    for (const fn of this.subscribers) {
      try {
        fn(note);
      } catch {
        // ignore subscriber write error
      }
    }
  }

  async handleRpc(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const id = req?.id ?? null;
    if (!req || req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 Request' } };
    }
    const p = (req.params && typeof req.params === 'object' ? req.params : {}) as Record<string, any>;

    try {
      let result: unknown;
      switch (req.method) {
        case 'initialize': {
          result = {
            protocolVersion: '2.0',
            serverInfo: { name: 'petpilot-app-server', version: '1.0.3' },
            capabilities: {
              methods: [
                'initialize',
                'thread/create',
                'thread/list',
                'thread/get',
                'thread/resume',
                'thread/delete',
                'turn/start',
                'turn/steer',
                'turn/interrupt',
                'diff/get',
                'context/get',
                'verify/run'
              ],
              streamingEvents: true,
              sandboxModes: ['read-only', 'workspace-write', 'danger-full-access']
            }
          };
          break;
        }

        case 'thread/create': {
          const cwd = typeof p.cwd === 'string' && p.cwd.trim() ? p.cwd.trim() : process.cwd();
          const thread = this.store.create({
            cwd,
            title: typeof p.title === 'string' ? p.title : undefined,
            sandboxMode: p.sandboxMode,
            allowNetwork: typeof p.allowNetwork === 'boolean' ? p.allowNetwork : undefined,
            model: typeof p.model === 'string' ? p.model : this.defaults.model,
            baseUrl: typeof p.baseUrl === 'string' ? p.baseUrl : this.defaults.baseUrl
          });
          result = { thread };
          break;
        }

        case 'thread/list': {
          result = { threads: this.store.list() };
          break;
        }

        case 'thread/get':
        case 'thread/resume': {
          const tid = String(p.threadId || 'last');
          const thread = this.store.get(tid);
          if (!thread) throw Object.assign(new Error(`Thread not found: ${tid}`), { code: -32004 });
          result = { thread };
          break;
        }

        case 'thread/delete': {
          const tid = String(p.threadId || '');
          const thread = this.store.get(tid);
          if (thread && this.activeTurns.has(thread.id)) {
            throw Object.assign(new Error('该会话正在执行，请先中断再删除。'), { code: -32009 });
          }
          const deleted = this.store.delete(tid);
          result = { deleted };
          break;
        }

        case 'turn/steer': {
          const tid = typeof p.threadId === 'string' ? p.threadId : '';
          const active = this.activeTurns.get(tid)?.accepting === true;
          const accepted =
            active && typeof p.instruction === 'string' && this.steeringQueue.enqueue(tid, p.instruction);
          result = { ok: Boolean(accepted), active, queued: this.steeringQueue.peekCount(tid) };
          break;
        }

        case 'turn/interrupt': {
          const tid = typeof p.threadId === 'string' ? p.threadId : '';
          const turn = this.activeTurns.get(tid);
          if (turn?.accepting) {
            turn.accepting = false;
            turn.controller.abort();
            result = { ok: true, interrupted: true };
          } else {
            result = { ok: false, interrupted: false };
          }
          break;
        }

        case 'turn/start': {
          const tid = typeof p.threadId === 'string' ? p.threadId : '';
          const thread = this.store.get(tid);
          if (!thread) throw Object.assign(new Error(`Thread not found: ${tid}`), { code: -32004 });
          if (this.activeTurns.has(thread.id)) {
            throw Object.assign(new Error('该会话已有任务正在执行，请用 turn/steer 补充要求。'), { code: -32009 });
          }
          const prompt = typeof p.prompt === 'string' ? p.prompt.trim() : '';
          if (!prompt) throw Object.assign(new Error('prompt is required'), { code: -32602 });

          const baseUrl = String(p.baseUrl || thread.baseUrl || this.defaults.baseUrl || process.env.PETPILOT_API_BASE || process.env.OPENAI_BASE_URL || '');
          const apiKey = String(p.apiKey || this.defaults.apiKey || process.env.PETPILOT_API_KEY || process.env.OPENAI_API_KEY || '');
          const model = String(p.model || thread.model || this.defaults.model || process.env.PETPILOT_MODEL || 'qwen-plus');
          if (!baseUrl) throw Object.assign(new Error('baseUrl is required (pass params.baseUrl or PETPILOT_API_BASE)'), { code: -32602 });

          const turn = { controller: new AbortController(), accepting: true };
          this.activeTurns.set(thread.id, turn);
          try {
            const runRes = await runHeadlessCodexAgent({
              prompt,
              cwd: thread.cwd,
              baseUrl,
              apiKey,
              model,
              sandboxMode: (p.sandboxMode as SandboxMode) || thread.sandboxMode,
              allowNetwork: typeof p.allowNetwork === 'boolean' ? p.allowNetwork : thread.allowNetwork,
              maxRounds: typeof p.maxRounds === 'number' ? p.maxRounds : 12,
              outputSchema: p.outputSchema && typeof p.outputSchema === 'object' ? p.outputSchema : undefined,
              initialMessages: thread.messages,
              threadId: thread.id,
              steeringQueue: this.steeringQueue,
              signal: turn.controller.signal,
              fetchImpl: this.defaults.fetchImpl,
              onEvent: (event: HeadlessAgentEvent) => {
                // Keep the writer lock through cleanup/save, but close input before
                // listeners see the terminal event and attempt a late submission.
                if (event.type === 'turn.completed' || event.type === 'turn.error') turn.accepting = false;
                this.broadcast('event', { threadId: thread.id, event });
              }
            });

            const pending = this.steeringQueue.peek(thread.id);
            if (pending.length) {
              const text = pending.map((note) => note.text).join('\n');
              const content = `【上次未处理的补充要求，仅供参考，请按本轮最新指示决定是否继续】\n${text}`;
              runRes.updatedMessages = [
                ...(runRes.updatedMessages ?? thread.messages),
                { role: 'user', content }
              ];
            }
            if (runRes.updatedMessages) {
              thread.messages = runRes.updatedMessages.slice(-80);
            }
            thread.turnCount += 1;
            if (thread.turnCount === 1 && (!thread.title || thread.title === path.basename(thread.cwd))) {
              thread.title = prompt.slice(0, 40);
            }
            this.store.save(thread);
            result = { threadId: thread.id, turnCount: thread.turnCount, ...runRes };
          } finally {
            this.activeTurns.delete(thread.id);
            this.steeringQueue.clear(thread.id);
          }
          break;
        }

        case 'diff/get': {
          const cwd = p.threadId ? this.store.get(String(p.threadId))?.cwd : String(p.cwd || process.cwd());
          if (!cwd) throw Object.assign(new Error('Invalid cwd or threadId'), { code: -32602 });
          if (typeof p.file === 'string' && p.file.trim()) {
            result = getFileGitDiff(cwd, p.file, p.scope || 'all', p.baseRef);
          } else {
            result = getWorkspaceGitChanges(cwd, p.scope || 'all', p.baseRef);
          }
          break;
        }

        case 'context/get': {
          const cwd = p.threadId ? this.store.get(String(p.threadId))?.cwd : String(p.cwd || process.cwd());
          if (!cwd) throw Object.assign(new Error('Invalid cwd or threadId'), { code: -32602 });
          result = {
            cwd,
            instructions: discoverProjectInstructions(cwd, cwd).files.map((f) => f.path),
            repoMap: buildWorkspaceRepoMap(cwd, cwd),
            skills: discoverAgentSkills(cwd).map((s) => ({ name: s.name, description: s.description, scope: s.scope })),
            promptBlock: buildCodexProjectPromptBlock(cwd, cwd)
          };
          break;
        }

        case 'verify/run': {
          const cwd = p.threadId ? this.store.get(String(p.threadId))?.cwd : String(p.cwd || process.cwd());
          if (!cwd) throw Object.assign(new Error('Invalid cwd or threadId'), { code: -32602 });
          const sh = new StatefulWorkspaceTools();
          result = await executeVerifyProject(
            { checks: Array.isArray(p.checks) ? p.checks : undefined, customCommand: typeof p.customCommand === 'string' ? p.customCommand : undefined },
            {
              workspaceDir: cwd,
              runCommand: async (command) => {
                const r = await sh.runCommand(command, cwd, cwd, { mode: 'workspace-write', allowNetwork: true, collectTests: true });
                return { exitCode: r.exitCode, output: r.output, durationMs: r.durationMs, tests: r.tests };
              }
            }
          );
          break;
        }

        default:
          return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${req.method}` } };
      }

      if (req.id === undefined) return null; // JSON-RPC notification expects no reply
      return { jsonrpc: '2.0', id, result };
    } catch (err: any) {
      if (req.id === undefined) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: typeof err?.code === 'number' ? err.code : -32000,
          message: err?.message || String(err)
        }
      };
    }
  }

  /**
   * Attaches the JSON-RPC 2.0 server to NDJSON stdio streams (ideal for VS Code / Neovim / IDE extensions).
   */
  attachStdio(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): () => void {
    const writeLine = (obj: unknown) => {
      try {
        output.write(JSON.stringify(obj) + '\n');
      } catch {
        // ignore broken pipe
      }
    };
    const unsubscribe = this.onNotification((note) => writeLine(note));
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    rl.on('line', async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed) as JsonRpcRequest;
        const reply = await this.handleRpc(parsed);
        if (reply) writeLine(reply);
      } catch (err: any) {
        writeLine({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err?.message || err}` } });
      }
    });
    return () => {
      unsubscribe();
      rl.close();
    };
  }

  /**
   * Starts a loopback-only (`127.0.0.1`) HTTP JSON-RPC + SSE App-Server.
   */
  async listenHttp(opts?: { port?: number; token?: string }): Promise<{ server: http.Server; port: number; url: string; close: () => Promise<void> }> {
    const sseClients = new Set<http.ServerResponse>();
    const unsubscribe = this.onNotification((note) => {
      const frame = `event: rpc\ndata: ${JSON.stringify(note)}\n\n`;
      for (const client of sseClients) {
        try {
          client.write(frame);
        } catch {
          sseClients.delete(client);
        }
      }
    });

    const server = http.createServer((req, res) => {
      if (opts?.token) {
        const auth = String(req.headers.authorization || '');
        if (auth !== `Bearer ${opts.token}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized' }));
          return;
        }
      }

      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, server: 'petpilot-app-server', threads: this.store.list().length }));
        return;
      }

      if (req.method === 'GET' && req.url === '/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });
        res.write(': connected\n\n');
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (req.method === 'POST' && (req.url === '/rpc' || req.url === '/')) {
        let body = '';
        req.on('data', (chunk) => {
          if (body.length < 4 * 1024 * 1024) body += chunk;
        });
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body);
            if (Array.isArray(parsed)) {
              const replies = (await Promise.all(parsed.map((item) => this.handleRpc(item)))).filter(Boolean);
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify(replies));
            } else {
              const reply = await this.handleRpc(parsed);
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify(reply ?? { ok: true }));
            }
          } catch (err: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err?.message || err}` } }));
          }
        });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found' }));
    });

    await new Promise<void>((resolve) => server.listen(opts?.port ?? 0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const url = `http://127.0.0.1:${addr.port}`;

    return {
      server,
      port: addr.port,
      url,
      close: async () => {
        unsubscribe();
        for (const c of sseClients) c.end();
        sseClients.clear();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    };
  }
}
