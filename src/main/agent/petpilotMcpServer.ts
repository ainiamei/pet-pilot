import * as path from 'path';
import * as readline from 'readline';
import { StatefulWorkspaceTools } from '../drivers/statefulShell';
import { extractPdfTextUniversal } from '../office/pdfExtractor';
import { discoverAgentSkills, loadAgentSkillBody } from './agentSkillsLoader';
import { getCodeDiagnostics } from './codeDiagnostics';
import { queryCodeSymbols } from './codeSymbols';
import { runPostEditAutoDiagnostics } from './editDiagnosticsAndCompaction';
import { buildCodexProjectPromptBlock } from './projectContext';
import { advancedGrepSearch, applyCodexPatch } from './tools/codexPatchEngine';
import { executeVerifyProject, inspectGitDiffForReview } from './tools/codexVerifyAndReview';
import { executeGitOpsTool } from './tools/gitOpsTool';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  mutating?: boolean;
}

export interface PetPilotMcpServerOptions {
  cwd: string;
  readOnly?: boolean;
  allowTools?: string[];
}

const ALL_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'petpilot_context',
    description: 'Inspect hierarchical AGENTS.md instructions, workspace toolchain Repo Map, and available SKILL.md catalog.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'petpilot_grep_search',
    description: 'Fast ripgrep-powered regex/glob/context search across the workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        isRegex: { type: 'boolean' },
        include: { type: 'string' },
        contextLines: { type: 'number' }
      },
      required: ['query']
    }
  },
  {
    name: 'petpilot_code_symbols',
    description: 'Query symbols, definitions, and references across TypeScript/JS/Python/Go/Rust/Swift.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['symbols', 'definition', 'references'] },
        file: { type: 'string' },
        line: { type: 'number' },
        column: { type: 'number' }
      },
      required: ['action', 'file']
    }
  },
  {
    name: 'petpilot_code_diagnostics',
    description: 'Run millisecond compiler/syntax diagnostics on TS/JS/JSON/Python/Swift files.',
    inputSchema: {
      type: 'object',
      properties: { files: { type: 'array', items: { type: 'string' } } },
      required: ['files']
    }
  },
  {
    name: 'petpilot_apply_patch',
    description: 'Atomically apply a Codex (*** Begin Patch) or Unified Diff patch with automatic post-edit diagnostics.',
    mutating: true,
    inputSchema: {
      type: 'object',
      properties: { patch: { type: 'string' }, dryRun: { type: 'boolean' } },
      required: ['patch']
    }
  },
  {
    name: 'petpilot_verify_project',
    description: 'Run auto-detected typecheck/build/test verification or P0/P1/P2 Git/PR diff review.',
    mutating: true,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['verify', 'review_diff'] },
        checks: { type: 'array', items: { type: 'string' } },
        customCommand: { type: 'string' },
        baseRef: { type: 'string' },
        mergeBase: { type: 'string' },
        prNumber: { type: 'number' },
        stagedOnly: { type: 'boolean' }
      },
      required: ['action']
    }
  },
  {
    name: 'petpilot_git_ops',
    description: 'Structured git status/diff/log/blame/branches and zero-disruption safety checkpoints.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'diff', 'log', 'blame', 'branches', 'checkpoint_save', 'checkpoint_list', 'checkpoint_restore'] },
        file: { type: 'string' },
        baseRef: { type: 'string' },
        stagedOnly: { type: 'boolean' },
        label: { type: 'string' },
        checkpointId: { type: 'string' }
      },
      required: ['action']
    }
  },
  {
    name: 'petpilot_load_skill',
    description: 'Load full SKILL.md body and script/reference paths from open-standard skills directories.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' } }
    }
  },
  {
    name: 'petpilot_pdf_extract',
    description: 'Extract text from digital or scanned image-only PDFs using PDFKit + automatic Apple Vision OCR.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string' },
        maxPages: { type: 'number' }
      },
      required: ['filePath']
    }
  }
];

export class PetPilotMcpServer {
  private cwd: string;
  private readOnly: boolean;
  private allowSet?: Set<string>;
  private shell = new StatefulWorkspaceTools();

  constructor(opts: PetPilotMcpServerOptions) {
    this.cwd = path.resolve(opts.cwd || process.cwd());
    this.readOnly = Boolean(opts.readOnly);
    if (opts.allowTools?.length) {
      this.allowSet = new Set(opts.allowTools.map((s) => s.trim()).filter(Boolean));
    }
  }

  listTools(): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> {
    return ALL_MCP_TOOLS.filter((t) => {
      if (this.readOnly && t.name === 'petpilot_apply_patch') return false;
      if (this.allowSet && !this.allowSet.has(t.name)) return false;
      return true;
    }).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
    const allowed = this.listTools().some((t) => t.name === name);
    if (!allowed) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Tool "${name}" is not available (disabled by readOnly or allowTools policy).` }]
      };
    }

    try {
      let text = '';
      let isError = false;

      if (name === 'petpilot_context') {
        const block = buildCodexProjectPromptBlock(this.cwd, this.cwd);
        const skills = discoverAgentSkills(this.cwd);
        text = [block || '(no AGENTS.md / repo map)', `Skills (${skills.length}): ${skills.map((s) => s.name).join(', ') || 'none'}`].join('\n\n');
      } else if (name === 'petpilot_grep_search') {
        const g = await advancedGrepSearch({
          dir: this.cwd,
          query: String(args.query || ''),
          isRegex: Boolean(args.isRegex),
          include: typeof args.include === 'string' ? args.include : undefined,
          contextLines: typeof args.contextLines === 'number' ? args.contextLines : 0
        });
        text = g.hits.length ? g.hits.slice(0, 150).join('\n') : '(no matches)';
      } else if (name === 'petpilot_code_symbols') {
        const sym = queryCodeSymbols(this.cwd, {
          action: (args.action as any) || 'symbols',
          file: String(args.file || ''),
          line: typeof args.line === 'number' ? args.line : undefined,
          column: typeof args.column === 'number' ? args.column : undefined
        });
        text = JSON.stringify(sym, null, 2);
      } else if (name === 'petpilot_code_diagnostics') {
        const files = Array.isArray(args.files) ? args.files.map(String).filter(Boolean) : [];
        const diag = getCodeDiagnostics(this.cwd, files);
        isError = !diag.ok;
        text = diag.summary;
      } else if (name === 'petpilot_apply_patch') {
        if (this.readOnly) {
          isError = true;
          text = 'MCP server is running in --read-only mode; apply_patch is disabled.';
        } else {
          const p = applyCodexPatch(String(args.patch || ''), {
            workspaceDir: this.cwd,
            dryRun: Boolean(args.dryRun)
          });
          isError = !p.ok;
          const diagSuffix = p.ok && !args.dryRun ? runPostEditAutoDiagnostics(this.cwd, [...p.updated, ...p.added]) : '';
          text = `${p.summary}${diagSuffix}`;
        }
      } else if (name === 'petpilot_verify_project') {
        if (args.action === 'review_diff') {
          const rev = inspectGitDiffForReview({
            workspaceDir: this.cwd,
            baseRef: typeof args.baseRef === 'string' ? args.baseRef : undefined,
            mergeBase: typeof args.mergeBase === 'string' ? args.mergeBase : undefined,
            prNumber: typeof args.prNumber === 'number' || typeof args.prNumber === 'string' ? args.prNumber : undefined,
            stagedOnly: Boolean(args.stagedOnly)
          });
          isError = !rev.ok;
          text = rev.report;
        } else if (this.readOnly) {
          isError = true;
          text = 'MCP server is running in --read-only mode; only action="review_diff" is permitted.';
        } else {
          const v = await executeVerifyProject(
            {
              checks: Array.isArray(args.checks) ? (args.checks as any) : undefined,
              customCommand: typeof args.customCommand === 'string' ? args.customCommand : undefined
            },
            {
              workspaceDir: this.cwd,
              runCommand: async (command) => {
                const r = await this.shell.runCommand(command, this.cwd, this.cwd, { mode: 'workspace-write', allowNetwork: true, collectTests: true });
                return { exitCode: r.exitCode, output: r.output, durationMs: r.durationMs, tests: r.tests };
              }
            }
          );
          isError = !v.ok;
          text = v.summary;
        }
      } else if (name === 'petpilot_git_ops') {
        const act = String(args.action || 'status');
        if (this.readOnly && ['checkpoint_save', 'checkpoint_restore'].includes(act)) {
          isError = true;
          text = `MCP server is in --read-only mode; git_ops action "${act}" is disabled.`;
        } else {
          const g = executeGitOpsTool(args as any, this.cwd);
          isError = !g.ok;
          text = g.text;
        }
      } else if (name === 'petpilot_load_skill') {
        const sk = loadAgentSkillBody(this.cwd, String(args.name || ''));
        isError = !sk.ok;
        text = sk.text;
      } else if (name === 'petpilot_pdf_extract') {
        const target = path.resolve(this.cwd, String(args.filePath || ''));
        const rel = path.relative(this.cwd, target);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          isError = true;
          text = `Refused reading PDF outside workspace: ${target}`;
        } else {
          const pdf = await extractPdfTextUniversal(target, { maxPages: typeof args.maxPages === 'number' ? args.maxPages : 20, enableOcr: true });
          isError = !pdf.ok;
          text = pdf.text || 'PDF extraction failed';
        }
      }

      return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: `MCP tool execution error: ${err?.message || String(err)}` }]
      };
    }
  }

  async handleMessage(msg: any): Promise<Record<string, unknown> | null> {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC request' } };
    }

    const id = msg.id;
    const isNotification = id === undefined;

    if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') {
      return null;
    }

    try {
      let result: unknown;
      if (msg.method === 'initialize') {
        result = {
          protocolVersion: '2024-11-05',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'petpilot-mcp-server', version: '1.0.3' }
        };
      } else if (msg.method === 'ping') {
        result = {};
      } else if (msg.method === 'tools/list') {
        result = { tools: this.listTools() };
      } else if (msg.method === 'tools/call') {
        const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, any>;
        result = await this.callTool(String(params.name || ''), (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>);
      } else {
        if (isNotification) return null;
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
      }

      if (isNotification) return null;
      return { jsonrpc: '2.0', id, result };
    } catch (err: any) {
      if (isNotification) return null;
      return { jsonrpc: '2.0', id, error: { code: -32000, message: err?.message || String(err) } };
    }
  }

  attachStdio(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): () => void {
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    rl.on('line', async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed);
        const reply = await this.handleMessage(parsed);
        if (reply) output.write(JSON.stringify(reply) + '\n');
      } catch (err: any) {
        output.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err?.message || err}` } }) + '\n');
      }
    });
    return () => rl.close();
  }
}
