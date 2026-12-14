import { app, shell } from 'electron';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  LocalPluginManifest,
  LocalPluginToolManifest,
  MCPServerConfig,
  MCPServerRuntimeStatus
} from '../../shared/types';
import { LLMToolSpec } from '../agent/modelRouter';
import {
  installApiPluginFromCurl,
  type GenerateApiPluginInput,
  type GeneratedApiPluginResult
} from './apiToolGenerator';
import {
  formatMcpPromptGetResult,
  formatMcpResourceReadResult,
  searchDynamicToolSpecs,
  selectActiveDynamicToolSpecs,
  type McpPromptEntry,
  type McpResourceEntry
} from './mcpCapabilities';

interface ActiveMCPConnection {
  config: MCPServerConfig;
  client: Client | null;
  transport: any;
  status: 'connected' | 'connecting' | 'error' | 'disabled';
  error?: string;
  tools: Array<{
    rawName: string;
    readOnly?: boolean;
    exposedName: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }>;
  resources: Array<{ uri: string; name: string; description?: string; mimeType?: string }>;
  prompts: Array<{ name: string; description?: string; arguments?: Array<{ name: string; description?: string; required?: boolean }> }>;
}

export interface FeaturedMcpTemplate {
  id: string;
  name: string;
  icon: string;
  description: string;
  transport: 'stdio' | 'sse' | 'http';
  command?: string;
  args?: string[];
  envPlaceholder?: Record<string, string>;
}

export const FEATURED_MCP_CATALOG: FeaturedMcpTemplate[] = [
  {
    id: 'tpl_memory',
    name: 'Official Knowledge Graph Memory',
    icon: '🕸️',
    description: 'Anthropic 官方知识图谱记忆插件，支持实体与关系图谱检索',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-memory']
  },
  {
    id: 'tpl_filesystem',
    name: 'Official Filesystem MCP',
    icon: '📂',
    description: '标准受控目录文件系统 MCP 服务（默认挂载用户文稿目录）',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', path.join(os.homedir(), 'Documents')]
  },
  {
    id: 'tpl_github',
    name: 'GitHub Official MCP',
    icon: '🐙',
    description: '直接检索仓库、读取 Issue / PR、创建分支与提交代码（需填 GITHUB_PERSONAL_ACCESS_TOKEN）',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    envPlaceholder: { GITHUB_PERSONAL_ACCESS_TOKEN: '' }
  },
  {
    id: 'tpl_feishu',
    name: '飞书 / Lark 官方 OpenAPI MCP',
    icon: '🐦',
    description: '飞书官方 MCP：直接读写多维表格、云文档、日历与发送飞书消息（需填 APP_ID / APP_SECRET）',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@larksuiteoapi/lark-mcp', 'mcp'],
    envPlaceholder: { LARK_APP_ID: '', LARK_APP_SECRET: '' }
  },
  {
    id: 'tpl_fetch',
    name: 'Web Markdown Fetcher (uvx)',
    icon: '🌐',
    description: '将任意网页智能清洗转换为结构化 Markdown（需本机装有 uvx）',
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-fetch']
  },
  {
    id: 'tpl_sequential',
    name: 'Sequential Thinking 深度推理器',
    icon: '🧩',
    description: '官方多分支结构化思维链推理增强 MCP 插件',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-sequential-thinking']
  }
];

function sanitizeSlug(s: string): string {
  return s.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 24) || 'srv';
}

export class PluginManager {
  private pluginsDir: string;
  private mcpConnections = new Map<string, ActiveMCPConnection>();
  private localPlugins: LocalPluginManifest[] = [];
  private pluginWatcher?: fs.FSWatcher;
  private pluginWatchTimer?: NodeJS.Timeout;
  private changedPlugins = new Set<string>();
  private onStateChanged?: () => void;

  constructor(onStateChanged?: () => void) {
    this.onStateChanged = onStateChanged;
    this.pluginsDir = path.join(app.getPath('userData'), 'petpilot-data', 'plugins');
    fs.mkdirSync(this.pluginsDir, { recursive: true });
    this.ensureStarterLocalPlugin();
    this.reloadLocalPlugins();
    this.watchLocalPlugins();
  }

  getPluginsDir(): string {
    return this.pluginsDir;
  }

  openPluginsFolder(): void {
    shell.openPath(this.pluginsDir);
  }

  // Seed a genuine, immediately usable Local Script Plugin out of the box!
  private ensureStarterLocalPlugin(): void {
    const sampleDir = path.join(this.pluginsDir, 'sys-network-inspector');
    const manifestPath = path.join(sampleDir, 'plugin.json');
    if (fs.existsSync(manifestPath)) return;

    fs.mkdirSync(sampleDir, { recursive: true });
    const manifest: LocalPluginManifest = {
      id: 'sys-network-inspector',
      name: '本机网络与端口速查器',
      version: '1.0.0',
      icon: '📡',
      description: '示例本地脚本插件：一键查询本机局域网 IPv4 地址、主机信息或检测指定端口占用情况',
      enabled: true,
      tools: [
        {
          name: 'inspect_local_network',
          description: '获取本机局域网 IP 列表、系统运行时长，或检查某端口是否被占用',
          runner: 'node',
          entry: 'index.js',
          parameters: {
            type: 'object',
            properties: {
              port: {
                type: 'number',
                description: '可选：需要检查连通/占用情况的本地端口号，如 3000 或 8080'
              }
            }
          }
        }
      ]
    };

    const scriptCode = [
      "const os = require('os');",
      "const net = require('net');",
      "const raw = process.env.PETPILOT_ARGS_JSON || '{}';",
      "const args = JSON.parse(raw);",
      "const nets = os.networkInterfaces();",
      "const ips = [];",
      "for (const [name, list] of Object.entries(nets)) {",
      "  for (const it of list || []) {",
      "    if (it.family === 'IPv4' && !it.internal) ips.push(`${name}: ${it.address}`);",
      "  }",
      "}",
      "const summary = {",
      "  hostname: os.hostname(),",
      "  platform: `${os.type()} ${os.release()} (${os.arch()})`,",
      "  lanIPv4: ips,",
      "  uptimeHours: Number((os.uptime() / 3600).toFixed(2)),",
      "  freeMemGB: Number((os.freemem() / 1073741824).toFixed(2))",
      "};",
      "if (args.port) {",
      "  const sock = new net.Socket();",
      "  sock.setTimeout(800);",
      "  sock.on('connect', () => { summary.portCheck = `端口 ${args.port} 当前处于监听占用状态 (OPEN)`; sock.destroy(); console.log(JSON.stringify(summary, null, 2)); });",
      "  sock.on('error', () => { summary.portCheck = `端口 ${args.port} 当前空闲未监听 (FREE)`; console.log(JSON.stringify(summary, null, 2)); });",
      "  sock.on('timeout', () => { summary.portCheck = `端口 ${args.port} 连接超时`; sock.destroy(); console.log(JSON.stringify(summary, null, 2)); });",
      "  sock.connect(Number(args.port), '127.0.0.1');",
      "} else {",
      "  console.log(JSON.stringify(summary, null, 2));",
      "}"
    ].join('\n');

    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');
    fs.writeFileSync(path.join(sampleDir, 'index.js'), scriptCode, 'utf-8');
  }

  private readLocalPlugin(directory: string): LocalPluginManifest | undefined {
    const dirPath = path.join(this.pluginsDir, directory);
    if (!fs.lstatSync(dirPath, { throwIfNoEntry: false })?.isDirectory()) return;
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dirPath, 'plugin.json'), 'utf-8')) as LocalPluginManifest;
      if (manifest?.id && Array.isArray(manifest.tools)) {
        return { ...manifest, enabled: manifest.enabled !== false, dirPath };
      }
    } catch {}
  }

  reloadLocalPlugins(): LocalPluginManifest[] {
    const entries = fs.existsSync(this.pluginsDir)
      ? fs.readdirSync(this.pluginsDir, { withFileTypes: true }) : [];
    this.localPlugins = entries.filter((entry) => entry.isDirectory())
      .map((entry) => this.readLocalPlugin(entry.name))
      .filter((plugin): plugin is LocalPluginManifest => Boolean(plugin));
    return this.localPlugins;
  }

  private watchLocalPlugins(): void {
    try {
      this.pluginWatcher = fs.watch(this.pluginsDir, { recursive: true, persistent: false }, (_event, filename) => {
        const parts = filename?.split(/[\\/]/) ?? [];
        if (parts.length > 1 && (parts.length !== 2 || parts[1] !== 'plugin.json')) return;
        if (parts[0]?.startsWith('.')) return;
        this.changedPlugins.add(parts[0] || '');
        clearTimeout(this.pluginWatchTimer);
        this.pluginWatchTimer = setTimeout(() => {
          const previous = JSON.stringify(this.localPlugins);
          const names = [...this.changedPlugins];
          this.changedPlugins.clear();
          try {
            if (names.includes('')) this.reloadLocalPlugins();
            else {
              const changed = new Set(names.map((name) => path.join(this.pluginsDir, name)));
              this.localPlugins = this.localPlugins.filter((plugin) => !changed.has(plugin.dirPath || ''));
              for (const name of names) {
                const plugin = this.readLocalPlugin(name);
                if (plugin) this.localPlugins.push(plugin);
              }
            }
            if (previous !== JSON.stringify(this.localPlugins)) this.onStateChanged?.();
          } catch (error) {
            console.warn('本地插件同步失败', (error as Error).message);
          }
        }, 220);
      });
      this.pluginWatcher.on('error', (error) => console.warn('本地插件监听失败', error.message));
    } catch (error) {
      console.warn('无法监听本地插件', (error as Error).message);
    }
  }

  getLocalPlugins(): LocalPluginManifest[] {
    return this.localPlugins;
  }

  toggleLocalPlugin(pluginId: string, enabled: boolean): LocalPluginManifest[] {
    const target = this.localPlugins.find((p) => p.id === pluginId);
    if (target && target.dirPath) {
      target.enabled = enabled;
      const manifestFile = path.join(target.dirPath, 'plugin.json');
      const { dirPath, ...toSave } = target;
      fs.writeFileSync(manifestFile, JSON.stringify(toSave, null, 2), 'utf-8');
    }
    return this.localPlugins;
  }

  createLocalScriptPlugin(params: {
    name: string;
    toolName: string;
    description: string;
    runner: 'node' | 'python3' | 'sh' | 'powershell';
    scriptContent: string;
  }): LocalPluginManifest[] {
    const slug = `custom-${Date.now().toString(36)}`;
    const dir = path.join(this.pluginsDir, slug);
    fs.mkdirSync(dir, { recursive: true });

    const extMap: Record<string, string> = {
      node: 'index.js',
      python3: 'main.py',
      sh: 'run.sh',
      powershell: 'run.ps1'
    };
    const entryFile = extMap[params.runner] || 'index.js';
    const safeToolName = params.toolName.replace(/[^a-zA-Z0-9_]/g, '_') || 'run_custom_tool';

    const manifest: LocalPluginManifest = {
      id: slug,
      name: params.name.trim() || '自定义脚本插件',
      version: '1.0.0',
      icon: '🧩',
      description: params.description.trim() || '用户自定义本地工具插件',
      enabled: true,
      tools: [
        {
          name: safeToolName,
          description: params.description.trim() || params.name,
          runner: params.runner,
          entry: entryFile,
          parameters: {
            type: 'object',
            properties: {
              input: { type: 'string', description: '传递给插件脚本的输入参数' }
            }
          }
        }
      ]
    };

    fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf-8');
    fs.writeFileSync(path.join(dir, entryFile), params.scriptContent, 'utf-8');
    return this.reloadLocalPlugins();
  }

  createApiPluginFromCurl(params: GenerateApiPluginInput): {
    created: GeneratedApiPluginResult;
    localPlugins: LocalPluginManifest[];
  } {
    const created = installApiPluginFromCurl(this.pluginsDir, params);
    const localPlugins = this.reloadLocalPlugins();
    return { created, localPlugins };
  }

  deleteLocalPlugin(pluginId: string): LocalPluginManifest[] {
    const target = this.localPlugins.find((p) => p.id === pluginId);
    if (target?.dirPath && target.dirPath.startsWith(this.pluginsDir)) {
      fs.rmSync(target.dirPath, { recursive: true, force: true });
    }
    return this.reloadLocalPlugins();
  }

  // Enrich PATH for macOS/Windows GUI launches so npx / uvx / node / python3 are always found!
  private buildRichEnv(extraEnv?: Record<string, string>): Record<string, string> {
    const baseEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === 'string') baseEnv[k] = v;
    }
    if (process.platform === 'darwin') {
      const extraPaths = [
        '/opt/homebrew/bin',
        '/usr/local/bin',
        path.join(os.homedir(), '.local', 'bin'),
        path.join(os.homedir(), '.nvm/versions/node', process.version, 'bin'),
        path.dirname(process.execPath)
      ];
      baseEnv.PATH = Array.from(
        new Set([...extraPaths, ...(baseEnv.PATH || '').split(':').filter(Boolean)])
      ).join(':');
    }
    return { ...baseEnv, ...(extraEnv || {}) };
  }

  // Sync MCP Server connections with current AppSettings.mcpServers
  async syncMcpServers(configs: MCPServerConfig[]): Promise<MCPServerRuntimeStatus[]> {
    const desiredIds = new Set(configs.map((c) => c.id));

    // Close removed servers
    for (const [id, conn] of this.mcpConnections.entries()) {
      if (!desiredIds.has(id)) {
        await this.closeConnection(conn);
        this.mcpConnections.delete(id);
      }
    }

    // Connect or update each configured server
    await Promise.all(
      configs.map(async (cfg) => {
        const existing = this.mcpConnections.get(cfg.id);
        if (!cfg.enabled) {
          if (existing) await this.closeConnection(existing);
          this.mcpConnections.set(cfg.id, {
            config: cfg,
            client: null,
            transport: null,
            status: 'disabled',
            tools: [],
            resources: [],
            prompts: []
          });
          return;
        }

        // Reuse healthy connection if config unchanged
        if (
          existing &&
          existing.status === 'connected' &&
          JSON.stringify(existing.config) === JSON.stringify(cfg)
        ) {
          return;
        }

        if (existing) {
          await this.closeConnection(existing);
        }

        const pendingConn: ActiveMCPConnection = {
          config: cfg,
          client: null,
          transport: null,
          status: 'connecting',
          tools: [],
          resources: [],
          prompts: []
        };
        this.mcpConnections.set(cfg.id, pendingConn);
        this.onStateChanged?.();

        try {
          const client = new Client(
            { name: 'PetPilot-Client', version: '1.0.0' },
            { capabilities: {} }
          );

          let transport: any;
          const transportType = cfg.transport || 'stdio';

          if (transportType === 'stdio') {
            if (!cfg.command) throw new Error('缺少启动命令 command');
            transport = new StdioClientTransport({
              command: cfg.command,
              args: cfg.args || [],
              env: this.buildRichEnv(cfg.env)
            });
          } else if (transportType === 'sse') {
            if (!cfg.url) throw new Error('缺少远程 SSE URL');
            transport = new SSEClientTransport(new URL(cfg.url), {
              requestInit: cfg.headers ? { headers: cfg.headers } : undefined
            });
          } else {
            if (!cfg.url) throw new Error('缺少远程 Streamable HTTP URL');
            transport = new StreamableHTTPClientTransport(new URL(cfg.url), {
              requestInit: cfg.headers ? { headers: cfg.headers } : undefined
            });
          }

          await Promise.race([
            client.connect(transport),
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error('连接 MCP 服务超时 (15s)')), 15000)
            )
          ]);

          const listed = await client.listTools();
          const serverSlug = sanitizeSlug(cfg.name || cfg.id);
          const mappedTools = (listed.tools || []).map((t: any) => ({
            rawName: String(t.name),
            readOnly: t.annotations?.readOnlyHint === true,
            exposedName: `mcp__${serverSlug}__${sanitizeSlug(String(t.name))}`,
            description: `[MCP插件:${cfg.name}] ${t.description || t.name}`,
            inputSchema: (t.inputSchema as Record<string, unknown>) || {
              type: 'object',
              properties: {}
            }
          }));

          let mappedResources: ActiveMCPConnection['resources'] = [];
          try {
            const resListed = await client.listResources();
            mappedResources = (resListed?.resources || []).map((r: any) => ({
              uri: String(r.uri || ''),
              name: String(r.name || r.uri || ''),
              description: typeof r.description === 'string' ? r.description : undefined,
              mimeType: typeof r.mimeType === 'string' ? r.mimeType : undefined
            })).filter((r: any) => r.uri);
          } catch {
            mappedResources = [];
          }

          let mappedPrompts: ActiveMCPConnection['prompts'] = [];
          try {
            const promptListed = await client.listPrompts();
            mappedPrompts = (promptListed?.prompts || []).map((p: any) => ({
              name: String(p.name || ''),
              description: typeof p.description === 'string' ? p.description : undefined,
              arguments: Array.isArray(p.arguments)
                ? p.arguments.map((a: any) => ({
                    name: String(a.name || ''),
                    description: typeof a.description === 'string' ? a.description : undefined,
                    required: Boolean(a.required)
                  }))
                : undefined
            })).filter((p: any) => p.name);
          } catch {
            mappedPrompts = [];
          }

          pendingConn.client = client;
          pendingConn.transport = transport;
          pendingConn.status = 'connected';
          pendingConn.tools = mappedTools;
          pendingConn.resources = mappedResources;
          pendingConn.prompts = mappedPrompts;
        } catch (err: any) {
          pendingConn.status = 'error';
          pendingConn.error = err?.message || String(err);
        }
        this.onStateChanged?.();
      })
    );

    return this.getMcpStatuses();
  }

  private async closeConnection(conn: ActiveMCPConnection): Promise<void> {
    try {
      await conn.client?.close();
    } catch {}
    try {
      await conn.transport?.close?.();
    } catch {}
  }

  getMcpStatuses(): MCPServerRuntimeStatus[] {
    return Array.from(this.mcpConnections.values()).map((c) => ({
      id: c.config.id,
      name: c.config.name,
      transport: c.config.transport || 'stdio',
      enabled: c.config.enabled,
      status: c.status,
      error: c.error,
      tools: c.tools.map((t) => ({ name: t.rawName, description: t.description })),
      resources: c.resources,
      prompts: c.prompts
    }));
  }

  listAllMcpResources(): McpResourceEntry[] {
    const out: McpResourceEntry[] = [];
    for (const conn of this.mcpConnections.values()) {
      if (conn.status !== 'connected') continue;
      for (const r of conn.resources) {
        out.push({ serverId: conn.config.id, serverName: conn.config.name, ...r });
      }
    }
    return out;
  }

  listAllMcpPrompts(): McpPromptEntry[] {
    const out: McpPromptEntry[] = [];
    for (const conn of this.mcpConnections.values()) {
      if (conn.status !== 'connected') continue;
      for (const p of conn.prompts) {
        out.push({ serverId: conn.config.id, serverName: conn.config.name, ...p });
      }
    }
    return out;
  }

  async readMcpResource(uri: string, serverFilter?: string): Promise<string> {
    const targetUri = uri.trim();
    if (!targetUri) {
      const all = this.listAllMcpResources();
      if (!all.length) return '当前已连接的 MCP Server 未提供可读取的 Resources。';
      return `📚 可用 MCP Resources（共 ${all.length} 项）：\n${all
        .map((r) => `- [${r.serverName}] ${r.uri} · ${r.name}${r.description ? ` — ${r.description}` : ''}`)
        .join('\n')}`;
    }
    for (const conn of this.mcpConnections.values()) {
      if (conn.status !== 'connected' || !conn.client) continue;
      if (serverFilter && conn.config.id !== serverFilter && conn.config.name.toLowerCase() !== serverFilter.toLowerCase()) continue;
      const matchesUri = conn.resources.some((r) => r.uri === targetUri) || Boolean(serverFilter);
      if (!matchesUri) continue;
      const res = await conn.client.readResource({ uri: targetUri });
      return formatMcpResourceReadResult(res);
    }
    return `未找到匹配 URI「${targetUri}」的已连接 MCP Resource。`;
  }

  async getMcpPrompt(name: string, promptArgs?: Record<string, string>, serverFilter?: string): Promise<string> {
    const targetName = name.trim();
    if (!targetName) {
      const all = this.listAllMcpPrompts();
      if (!all.length) return '当前已连接的 MCP Server 未提供 Prompts 模板。';
      return `✨ 可用 MCP Prompts（共 ${all.length} 项）：\n${all
        .map((p) => `- [${p.serverName}] ${p.name}${p.description ? ` — ${p.description}` : ''}`)
        .join('\n')}`;
    }
    for (const conn of this.mcpConnections.values()) {
      if (conn.status !== 'connected' || !conn.client) continue;
      if (serverFilter && conn.config.id !== serverFilter && conn.config.name.toLowerCase() !== serverFilter.toLowerCase()) continue;
      if (!conn.prompts.some((p) => p.name === targetName)) continue;
      const res = await conn.client.getPrompt({ name: targetName, arguments: promptArgs });
      return formatMcpPromptGetResult(res);
    }
    return `未找到匹配名称「${targetName}」的已连接 MCP Prompt。`;
  }

  private collectAllRawDynamicToolSpecs(): LLMToolSpec[] {
    const specs: LLMToolSpec[] = [];

    // 1. MCP Server tools
    for (const conn of this.mcpConnections.values()) {
      if (conn.status !== 'connected') continue;
      for (const t of conn.tools) {
        specs.push({
          type: 'function',
          function: {
            name: t.exposedName,
            description: t.description,
            parameters: t.inputSchema
          }
        });
      }
    }

    // 2. Local Script Plugin tools
    for (const plug of this.localPlugins) {
      if (!plug.enabled) continue;
      const pSlug = sanitizeSlug(plug.id);
      for (const tool of plug.tools) {
        specs.push({
          type: 'function',
          function: {
            name: `plugin__${pSlug}__${sanitizeSlug(tool.name)}`,
            description: `[本地插件:${plug.name}] ${tool.description}`,
            parameters: tool.parameters || {
              type: 'object',
              properties: {
                input: { type: 'string', description: '输入参数' }
              }
            }
          }
        });
      }
    }

    return specs;
  }

  // Returns dynamic LLMToolSpec definitions with automatic lazy-indexing overflow protection + MCP Resources/Prompts meta-tools
  getDynamicToolSpecs(promptHint?: string, maxInlineTools = 16): LLMToolSpec[] {
    const raw = this.collectAllRawDynamicToolSpecs();
    const { specs } = selectActiveDynamicToolSpecs(raw, {
      promptHint,
      maxInlineTools,
      hasResources: this.listAllMcpResources().length > 0,
      hasPrompts: this.listAllMcpPrompts().length > 0
    });
    return specs;
  }

  isDynamicPluginTool(toolName: string): boolean {
    return toolName.startsWith('mcp__') || toolName.startsWith('plugin__');
  }

  personalMailSources() {
    return [...this.mcpConnections.values()].filter((conn) => conn.status === 'connected').flatMap((conn) =>
      conn.tools.filter((tool) => tool.readOnly).map((tool) => ({ id: JSON.stringify([conn.config.id, tool.rawName]), label: `${conn.config.name} · ${tool.rawName}` })));
  }

  async readPersonalMailbox(id: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const [serverId, toolName] = JSON.parse(id);
    const connection = this.mcpConnections.get(serverId);
    if (!connection?.client || connection.status !== 'connected' || !connection.tools.some((tool) => tool.rawName === toolName && tool.readOnly)) {
      throw new Error('获授权的只读邮件工具已断开或标记已变更。');
    }
    const result = await connection.client.callTool({ name: toolName, arguments: args }, undefined, { signal, timeout: 15000 });
    if (result.isError) throw new Error('邮件工具读取失败。');
    if (result.structuredContent) return result.structuredContent;
    const content = (Array.isArray(result.content) ? result.content.find((part: any) => part.type === 'text') : undefined) as { text: string } | undefined;
    if (!content || content.text.length > 512000) throw new Error('邮件工具需要返回有稳定消息 ID 的 JSON。');
    return JSON.parse(content.text);
  }

  async executeDynamicTool(
    exposedToolName: string,
    args: Record<string, unknown>,
    workspaceDir: string
  ): Promise<string> {
    // 0. Route MCP Meta-Tools (Resources, Prompts, On-Demand Tool Search/Call)
    if (exposedToolName === 'mcp__meta__read_resource') {
      return await this.readMcpResource(
        String(args.uri || ''),
        typeof args.server === 'string' ? args.server : undefined
      );
    }
    if (exposedToolName === 'mcp__meta__get_prompt') {
      const pArgs =
        args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments)
          ? Object.fromEntries(Object.entries(args.arguments as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '')]))
          : undefined;
      return await this.getMcpPrompt(
        String(args.name || ''),
        pArgs,
        typeof args.server === 'string' ? args.server : undefined
      );
    }
    if (exposedToolName === 'mcp__meta__search_tools') {
      const matches = searchDynamicToolSpecs(
        this.collectAllRawDynamicToolSpecs(),
        String(args.query || ''),
        typeof args.limit === 'number' ? args.limit : 8
      );
      if (!matches.length) return '未检索到匹配的 MCP 或插件工具。';
      return JSON.stringify(
        matches.map((m) => ({ exposedName: m.exposedName, description: m.description, parameters: m.parameters })),
        null,
        2
      );
    }
    if (exposedToolName === 'mcp__meta__call_tool') {
      const target = String(args.exposedName || '');
      if (!target || target.startsWith('mcp__meta__')) {
        return '无效的目标工具名，请提供通过 mcp__meta__search_tools 检索到的工具名。';
      }
      const targetArgs =
        args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments)
          ? (args.arguments as Record<string, unknown>)
          : {};
      return await this.executeDynamicTool(target, targetArgs, workspaceDir);
    }

    // 1. Route MCP tool call
    if (exposedToolName.startsWith('mcp__')) {
      for (const conn of this.mcpConnections.values()) {
        if (conn.status !== 'connected' || !conn.client) continue;
        const found = conn.tools.find((t) => t.exposedName === exposedToolName);
        if (found) {
          const res = await conn.client.callTool({
            name: found.rawName,
            arguments: args
          });
          const parts = Array.isArray(res.content) ? res.content : [];
          const texts = parts
            .map((p: any) => {
              if (p.type === 'text') return p.text;
              return JSON.stringify(p);
            })
            .join('\n');
          return texts || '(MCP 工具调用成功，返回为空)';
        }
      }
      return `未找到已连接的 MCP 工具：${exposedToolName}`;
    }

    // 2. Route Local Script Plugin tool call
    if (exposedToolName.startsWith('plugin__')) {
      for (const plug of this.localPlugins) {
        if (!plug.enabled || !plug.dirPath) continue;
        const pSlug = sanitizeSlug(plug.id);
        for (const t of plug.tools) {
          const candidate = `plugin__${pSlug}__${sanitizeSlug(t.name)}`;
          if (candidate === exposedToolName) {
            return await this.runLocalPluginScript(plug, t, args, workspaceDir);
          }
        }
      }
      return `未找到已启用的本地插件工具：${exposedToolName}`;
    }

    return `未知插件工具：${exposedToolName}`;
  }

  private runLocalPluginScript(
    plugin: LocalPluginManifest,
    tool: LocalPluginToolManifest,
    args: Record<string, unknown>,
    workspaceDir: string
  ): Promise<string> {
    return new Promise((resolve) => {
      const dir = plugin.dirPath!;
      const scriptPath = path.join(dir, tool.entry);
      if (!fs.existsSync(scriptPath)) {
        resolve(`插件入口文件不存在：${scriptPath}`);
        return;
      }

      // Note: When running inside Electron, process.execPath with ELECTRON_RUN_AS_NODE=1 acts as a universal embedded Node.js runtime even on Macs/PCs without global Node installed!
      let cmd = 'node';
      let cmdArgs: string[] = [scriptPath];
      const env = this.buildRichEnv({
        PETPILOT_ARGS_JSON: JSON.stringify(args || {}),
        PETPILOT_WORKSPACE: workspaceDir
      });

      if (tool.runner === 'node') {
        cmd = process.execPath;
        env.ELECTRON_RUN_AS_NODE = '1';
        cmdArgs = [scriptPath];
      } else if (tool.runner === 'python3') {
        cmd = process.platform === 'win32' ? 'python' : 'python3';
        cmdArgs = [scriptPath];
      } else if (tool.runner === 'powershell') {
        cmd = 'powershell.exe';
        cmdArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath];
      } else if (tool.runner === 'sh') {
        cmd = '/bin/sh';
        cmdArgs = [scriptPath];
      }

      const child = spawn(cmd, cmdArgs, {
        cwd: dir,
        env,
        stdio: ['pipe', 'pipe', 'pipe']
      });

      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill();
        resolve(`插件执行超时 (20s)：\n${stdout}\n${stderr}`);
      }, 20000);

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        const out = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n');
        resolve(out ? out.slice(0, 6000) : `(插件脚本退出码 ${code})`);
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        resolve(`插件启动失败：${err.message}`);
      });

      try {
        child.stdin.write(JSON.stringify(args || {}));
        child.stdin.end();
      } catch {}
    });
  }

  async destroy(): Promise<void> {
    this.pluginWatcher?.close();
    clearTimeout(this.pluginWatchTimer);
    for (const conn of this.mcpConnections.values()) {
      await this.closeConnection(conn);
    }
    this.mcpConnections.clear();
  }
}
