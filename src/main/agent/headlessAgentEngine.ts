import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ModelProfile, ReasoningEffort, SandboxMode, TokenUsage } from '../../shared/types';
import { StatefulWorkspaceTools } from '../drivers/statefulShell';
import { buildAgentSkillsIndexPrompt, loadAgentSkillBody } from './agentSkillsLoader';
import { detectAdaptiveThinkingEffort, extractThinkingBlocksFromPayload, type ThinkingBlock } from './adaptiveThinking';
import { buildAnthropicMessagesRequest } from './anthropicAdapter';
import { queryCodeSymbols } from './codeSymbols';
import { getCodeDiagnostics } from './codeDiagnostics';
import { enrichUsageWithCost } from './costAndFailover';
import { applyMicroCompactionToMessages, runPostEditAutoDiagnostics } from './editDiagnosticsAndCompaction';
import { autoCompactIfNeeded } from './autoCompactionEngine';
import { evaluateExecPolicy } from './execPolicy';
import { buildGeminiGenerateRequest, extractGeminiResponsePayload } from './geminiAdapter';
import {
  applySelectiveHunkDecisions,
  preparePatchHunkReview,
  type HunkDecision,
  type PatchHunkReviewPlan
} from './hunkApprovalEngine';
import { HeadlessMcpManager, type HeadlessMcpServerConfig } from './headlessMcpBridge';
import { buildOpenAIResponsesRequest, extractOpenAIResponsesPayload } from './openaiResponsesAdapter';
import { runLifecycleHooks } from './lifecycleHooks';
import { isSafeParallelReadOnlyTool, runToolBatchesInOrder } from './parallelToolBatch';
import { formatSteeringInjection, type TurnSteeringQueue } from './planAndSteering';
import { buildCodexProjectPromptBlock } from './projectContext';
import { advancedGrepSearch, applyCodexPatch } from './tools/codexPatchEngine';
import { executeVerifyProject, inspectGitDiffForReview } from './tools/codexVerifyAndReview';
import { executeGitOpsTool } from './tools/gitOpsTool';
import { fastReadWebUrl, fastWebSearch } from './tools/webSearchTool';

export type HeadlessEventType =
  | 'session.started'
  | 'turn.round'
  | 'thinking'
  | 'tool.call'
  | 'tool.output'
  | 'tool.result'
  | 'patch.applied'
  | 'verify.result'
  | 'schema.validated'
  | 'turn.completed'
  | 'turn.error';

export interface HeadlessAgentEvent {
  type: HeadlessEventType;
  ts: number;
  payload: Record<string, unknown>;
}

export type HeadlessProvider = 'openai' | 'openai_responses' | 'ollama' | 'anthropic' | 'gemini';

export interface HeadlessAgentOptions {
  prompt: string;
  cwd: string;
  provider?: HeadlessProvider;
  baseUrl: string;
  apiKey?: string;
  model: string;
  reasoningEffort?: ReasoningEffort;
  sandboxMode?: SandboxMode;
  allowNetwork?: boolean;
  maxRounds?: number;
  autoCompactMaxTokens?: number;
  images?: string[];
  outputSchema?: Record<string, unknown>;
  initialMessages?: Array<Record<string, unknown>>;
  threadId?: string;
  steeringQueue?: TurnSteeringQueue;
  signal?: AbortSignal;
  onEvent?: (event: HeadlessAgentEvent) => void;
  enableMcp?: boolean;
  mcpServers?: Record<string, HeadlessMcpServerConfig>;
  onApprovePatch?: (
    patchText: string,
    plan: PatchHunkReviewPlan
  ) => Promise<{ approved: boolean; decisions?: Record<string, HunkDecision>; autoApproveSession?: boolean }>;
  webSearchImpl?: (query: string) => Promise<string>;
  fetchUrlImpl?: (url: string) => Promise<string>;
  fetchImpl?: typeof fetch;
}

export interface HeadlessAgentResult {
  ok: boolean;
  cwd: string;
  provider?: HeadlessProvider;
  model: string;
  sandboxMode: SandboxMode;
  rounds: number;
  toolCallsCount: number;
  finalOutput: string;
  parsedOutput?: unknown;
  schemaValid?: boolean;
  schemaErrors?: string[];
  usage?: TokenUsage;
  updatedMessages?: Array<Record<string, unknown>>;
  events: HeadlessAgentEvent[];
  error?: string;
}

export function detectHeadlessProvider(
  baseUrl: string,
  model: string,
  explicit?: string
): HeadlessProvider {
  if (
    explicit === 'openai' ||
    explicit === 'openai_responses' ||
    explicit === 'ollama' ||
    explicit === 'anthropic' ||
    explicit === 'gemini'
  ) {
    return explicit;
  }
  const u = (baseUrl || '').toLowerCase();
  const m = (model || '').toLowerCase();
  if (u.endsWith('/responses')) return 'openai_responses';
  if (u.includes('anthropic.com') || u.endsWith('/messages') || m.startsWith('claude-')) return 'anthropic';
  if (u.includes('generativelanguage.googleapis.com') || m.startsWith('gemini-')) return 'gemini';
  if (u.includes(':11434')) return 'ollama';
  return 'openai';
}

export function resolveCliModelProfile(
  profileName: string,
  explicitProfilesFile?: string
): Partial<ModelProfile> | null {
  const target = profileName.trim().toLowerCase();
  if (!target) return null;
  const candidates = [
    explicitProfilesFile,
    path.join(os.homedir(), '.petpilot', 'cli-profiles.json'),
    path.join(os.homedir(), 'Library', 'Application Support', 'PetPilot', 'petpilot-settings.json')
  ].filter((p): p is string => Boolean(p));

  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      const list: any[] = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.profiles)
          ? parsed.profiles
          : Array.isArray(parsed?.modelProfiles)
            ? parsed.modelProfiles
            : [];
      const found = list.find(
        (p) =>
          p &&
          (String(p.name || '').toLowerCase() === target ||
            String(p.id || '').toLowerCase() === target)
      );
      if (found) {
        const apiKey =
          typeof found.apiKey === 'string' && !found.apiKey.startsWith('enc:')
            ? found.apiKey
            : typeof found.apiKeyEnv === 'string'
              ? process.env[found.apiKeyEnv] || ''
              : '';
        return {
          id: found.id,
          name: found.name,
          provider: found.provider || 'openai',
          baseUrl: found.baseUrl || '',
          apiKey,
          mainModel: found.mainModel || '',
          reasoningEffort: found.reasoningEffort
        };
      }
    } catch {
      // skip malformed profile file
    }
  }
  return null;
}

const HEADLESS_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a workspace file with optional 1-based startLine/endLine range.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          startLine: { type: 'number' },
          endLine: { type: 'number' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'grep_search',
      description: 'Search text or regex across workspace files with optional glob filter.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          isRegex: { type: 'boolean' },
          include: { type: 'string' },
          contextLines: { type: 'number' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'code_symbols',
      description: 'Inspect symbols/definitions/references in TS/JS/Python/Go/Rust/Swift.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['symbols', 'definition', 'references'] },
          file: { type: 'string' },
          line: { type: 'number' },
          column: { type: 'number' }
        },
        required: ['action', 'file']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'code_diagnostics',
      description: 'Run fast millisecond compiler/syntax diagnostics on one or more TS/JS/JSON/Python/Swift files.',
      parameters: {
        type: 'object',
        properties: {
          files: { type: 'array', items: { type: 'string' } }
        },
        required: ['files']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'load_skill',
      description: 'Load full SKILL.md instructions and scripts/references paths from open-standard skills directories.',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string' } }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'apply_patch',
      description: 'Atomically apply a Codex (*** Begin Patch) or Unified Diff patch across one or more files.',
      parameters: {
        type: 'object',
        properties: {
          patch: { type: 'string' },
          dryRun: { type: 'boolean' }
        },
        required: ['patch']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'run_shell',
      description: 'Execute a shell command inside the active sandbox and ExecPolicy guard.',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string' } },
        required: ['command']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'verify_project',
      description: 'Run project typecheck/build/test verification or static diff review.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['verify', 'review_diff'] },
          checks: { type: 'array', items: { type: 'string' } },
          customCommand: { type: 'string' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'git_ops',
      description: 'Run structured git status/diff/log/blame/branches or save/list safety checkpoints.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'diff', 'log', 'blame', 'branches', 'checkpoint_save', 'checkpoint_list'] },
          file: { type: 'string' },
          baseRef: { type: 'string' },
          stagedOnly: { type: 'boolean' },
          label: { type: 'string' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: 'Search public documentation, release notes, or error messages online (SSRF-guarded; disabled under --no-network).',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Concise search query' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'fetch_url',
      description: 'Fetch and extract clean readable Markdown from a public HTTP/HTTPS URL (SSRF-guarded; disabled under --no-network).',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Public http:// or https:// URL to read' }
        },
        required: ['url']
      }
    }
  }
];

function extractJsonCandidate(text: string): { ok: boolean; value?: unknown; error?: string } {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const raw = fenced ? fenced[1].trim() : trimmed;
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (err: any) {
    // Try extracting outermost {...} or [...]
    const startObj = raw.indexOf('{');
    const endObj = raw.lastIndexOf('}');
    if (startObj >= 0 && endObj > startObj) {
      try {
        return { ok: true, value: JSON.parse(raw.slice(startObj, endObj + 1)) };
      } catch {
        // fall through
      }
    }
    return { ok: false, error: `输出不是合法 JSON：${err?.message || String(err)}` };
  }
}

export function validateJsonAgainstSchema(
  value: unknown,
  schema: Record<string, unknown>,
  pathLabel = '$'
): string[] {
  const errors: string[] = [];
  const expectedType = schema.type;

  if (expectedType) {
    const types = Array.isArray(expectedType) ? expectedType : [expectedType];
    const actualType =
      value === null
        ? 'null'
        : Array.isArray(value)
          ? 'array'
          : typeof value === 'number' && Number.isInteger(value)
            ? 'integer'
            : typeof value;

    const matches = types.some((t) => t === actualType || (t === 'number' && actualType === 'integer'));
    if (!matches) {
      errors.push(`${pathLabel}: expected type ${types.join('|')}, got ${actualType}`);
      return errors;
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    errors.push(`${pathLabel}: value must be one of ${JSON.stringify(schema.enum)}`);
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === 'string' && !(reqKey in obj)) {
          errors.push(`${pathLabel}: missing required property "${reqKey}"`);
        }
      }
    }
    const props = (schema.properties && typeof schema.properties === 'object' ? schema.properties : {}) as Record<
      string,
      Record<string, unknown>
    >;
    for (const [k, propSchema] of Object.entries(props)) {
      if (k in obj && propSchema && typeof propSchema === 'object') {
        errors.push(...validateJsonAgainstSchema(obj[k], propSchema, `${pathLabel}.${k}`));
      }
    }
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(obj)) {
        if (!(k in props)) errors.push(`${pathLabel}: unexpected property "${k}"`);
      }
    }
  }

  if (Array.isArray(value) && schema.items && typeof schema.items === 'object') {
    const itemSchema = schema.items as Record<string, unknown>;
    value.forEach((item, idx) => {
      errors.push(...validateJsonAgainstSchema(item, itemSchema, `${pathLabel}[${idx}]`));
    });
  }

  return errors;
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
};

/**
 * Encodes local CLI image paths (`-i / --image`) or data URLs into an OpenAI-compatible
 * multimodal content array that Anthropic and Gemini adapters also translate natively.
 */
export function encodeLocalImagesToUserContent(
  prompt: string,
  imagePaths: string[] | undefined,
  cwd: string
): string | Array<Record<string, unknown>> {
  if (!Array.isArray(imagePaths) || imagePaths.length === 0) return prompt;
  const parts: Array<Record<string, unknown>> = [{ type: 'text', text: prompt }];
  let attachedCount = 0;

  for (const raw of imagePaths.slice(0, 6)) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) continue;
    if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(trimmed)) {
      parts.push({ type: 'image_url', image_url: { url: trimmed } });
      attachedCount++;
      continue;
    }
    const resolved = path.isAbsolute(trimmed) ? trimmed : path.resolve(cwd, trimmed);
    if (!fs.existsSync(resolved)) continue;
    try {
      const stat = fs.statSync(resolved);
      if (!stat.isFile() || stat.size === 0 || stat.size > 10 * 1024 * 1024) continue;
      const ext = path.extname(resolved).toLowerCase();
      const mime = IMAGE_MIME_BY_EXT[ext] || 'image/png';
      const b64 = fs.readFileSync(resolved).toString('base64');
      parts.push({
        type: 'image_url',
        image_url: { url: `data:${mime};base64,${b64}` }
      });
      attachedCount++;
    } catch {
      // skip unreadable image
    }
  }
  return attachedCount > 0 ? parts : prompt;
}

export async function runHeadlessCodexAgent(opts: HeadlessAgentOptions): Promise<HeadlessAgentResult> {
  const cwd = path.resolve(opts.cwd);
  const sandboxMode: SandboxMode = opts.sandboxMode || 'workspace-write';
  const allowNetwork = opts.allowNetwork ?? (sandboxMode !== 'read-only');
  const maxRounds = Math.max(1, Math.min(opts.maxRounds ?? 12, 30));
  const doFetch = opts.fetchImpl || fetch;
  const shell = new StatefulWorkspaceTools();
  let currentCwd = cwd;

  const events: HeadlessAgentEvent[] = [];
  const emit = (type: HeadlessEventType, payload: Record<string, unknown>) => {
    const ev: HeadlessAgentEvent = { type, ts: Date.now(), payload };
    events.push(ev);
    opts.onEvent?.(ev);
  };

  emit('session.started', {
    cwd,
    model: opts.model,
    sandboxMode,
    allowNetwork,
    hasOutputSchema: Boolean(opts.outputSchema)
  });

  const sessionStartHook = await runLifecycleHooks({
    event: 'SessionStart',
    sessionId: opts.threadId,
    workspaceDir: cwd,
    cwd: currentCwd
  }).catch(() => undefined);

  const promptSubmitHook = await runLifecycleHooks({
    event: 'UserPromptSubmit',
    sessionId: opts.threadId,
    workspaceDir: cwd,
    cwd: currentCwd,
    prompt: opts.prompt
  }).catch(() => undefined);

  if (promptSubmitHook?.blocked) {
    const msg = `生命周期 Hook (UserPromptSubmit) 拦截：${promptSubmitHook.blockReason || '策略拒绝执行该提示词'}`;
    emit('turn.error', { error: msg, blockedByHook: true });
    return {
      ok: false,
      cwd,
      provider: detectHeadlessProvider(opts.baseUrl, opts.model, opts.provider),
      model: opts.model,
      sandboxMode,
      rounds: 0,
      toolCallsCount: 0,
      finalOutput: '',
      events,
      error: msg
    };
  }

  const effectivePrompt = [
    promptSubmitHook?.updatedPrompt || opts.prompt,
    ...(promptSubmitHook?.additionalContext || [])
  ]
    .filter(Boolean)
    .join('\n\n');

  const projectContext = buildCodexProjectPromptBlock(cwd, cwd);
  const skillsIndex = buildAgentSkillsIndexPrompt(cwd);
  const schemaInstruction = opts.outputSchema
    ? `\n\n【严格结构化输出要求】\n最终答复必须仅输出符合以下 JSON Schema 的合法 JSON（不要附加解释性前后缀）：\n${JSON.stringify(opts.outputSchema)}`
    : '';

  const systemPrompt = [
    `你是 PetPilot Headless Codex Agent。当前工作区：${cwd}，沙箱档位：${sandboxMode}。`,
    sandboxMode === 'read-only'
      ? '当前为严格只读沙箱，禁止写入文件或修改工作区。'
      : '修改代码请优先使用 apply_patch，改完后运行 verify_project 复验。',
    projectContext,
    skillsIndex,
    ...(sessionStartHook?.additionalContext || []),
    schemaInstruction
  ]
    .filter(Boolean)
    .join('\n\n');

  const priorMessages = Array.isArray(opts.initialMessages)
    ? opts.initialMessages.filter((m) => m && m.role !== 'system')
    : [];
  const userMessageContent = encodeLocalImagesToUserContent(effectivePrompt, opts.images, cwd);
  const messages: Record<string, unknown>[] = [
    { role: 'system', content: systemPrompt },
    ...priorMessages,
    { role: 'user', content: userMessageContent }
  ];

  const activeTools = HEADLESS_TOOLS.filter((t) => {
    const n = t.function.name;
    if (sandboxMode === 'read-only' && n === 'apply_patch') return false;
    if (!allowNetwork && (n === 'web_search' || n === 'fetch_url')) return false;
    return true;
  });

  let rounds = 0;
  let toolCallsCount = 0;
  let schemaRepairAttempts = 0;
  let finalOutput = '';
  const provider = detectHeadlessProvider(opts.baseUrl, opts.model, opts.provider);
  let totalUsage: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

  const baseUrl = opts.baseUrl.replace(/\/+$/, '');
  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
  const snapshotHistory = () => messages.filter((m) => m.role !== 'system');
  const pendingCount = () => (opts.threadId && opts.steeringQueue?.peekCount(opts.threadId)) || 0;
  const superseded = () => opts.signal?.aborted || pendingCount() > 0;
  const skippedReason = () =>
    opts.signal?.aborted
      ? '任务已中断，未执行此操作。'
      : '已收到补充要求，未执行此操作。请根据最新要求重新判断。';
  const failed = (reason: string): HeadlessAgentResult => {
    const pending = pendingCount();
    const aborted = opts.signal?.aborted;
    const cause = aborted ? '任务已被外部中断' : reason;
    const error = pending ? `${cause}。${pending} 条补充要求尚未执行。` : cause;
    emit('turn.error', { error, round: rounds, rounds, aborted, pending });
    return {
      ok: false,
      cwd,
      provider,
      model: opts.model,
      sandboxMode,
      rounds,
      toolCallsCount,
      finalOutput: '',
      usage: totalUsage,
      updatedMessages: snapshotHistory(),
      events,
      error
    };
  };

  const addRoundUsage = (u?: Partial<TokenUsage>) => {
    if (!u) return;
    const p = Number(u.promptTokens) || 0;
    const c = Number(u.completionTokens) || 0;
    const t = Number(u.totalTokens) || p + c;
    const cached = Number(u.cachedTokens) || 0;
    const enriched = enrichUsageWithCost(
      { promptTokens: p, completionTokens: c, totalTokens: t, ...(cached > 0 ? { cachedTokens: cached } : {}) },
      opts.model,
      provider,
      false
    );
    totalUsage = {
      promptTokens: totalUsage.promptTokens + enriched.promptTokens,
      completionTokens: totalUsage.completionTokens + enriched.completionTokens,
      totalTokens: totalUsage.totalTokens + enriched.totalTokens,
      ...((totalUsage.cachedTokens || 0) + (enriched.cachedTokens || 0) > 0
        ? { cachedTokens: (totalUsage.cachedTokens || 0) + (enriched.cachedTokens || 0) }
        : {}),
      ...((totalUsage.costUsd || 0) + (enriched.costUsd || 0) > 0
        ? { costUsd: Math.round(((totalUsage.costUsd || 0) + (enriched.costUsd || 0)) * 1_000_000) / 1_000_000 }
        : {}),
      ...((totalUsage.cacheSavedUsd || 0) + (enriched.cacheSavedUsd || 0) > 0
        ? { cacheSavedUsd: Math.round(((totalUsage.cacheSavedUsd || 0) + (enriched.cacheSavedUsd || 0)) * 1_000_000) / 1_000_000 }
        : {}),
      modelUsed: opts.model
    };
  };

  let lastResponseId: string | undefined;
  // Only an in-flight model request is disposable. Commands and other tools
  // keep the outer task signal until their side effects can be accounted for.
  const requestModel = async (
    url: string,
    headers: Record<string, string>,
    body: unknown,
    label = '模型接口'
  ) => {
    const controller = new AbortController();
    const unsubscribe = opts.threadId
      ? opts.steeringQueue?.onEnqueue(opts.threadId, () => controller.abort())
      : undefined;
    try {
      const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
      const response = await doFetch(url, { method: 'POST', headers, signal, body: JSON.stringify(body) });
      if (!response.ok) {
        const details = await response.text().catch(() => '');
        throw new Error(`${label}返回 HTTP ${response.status}: ${details.slice(0, 300)}`);
      }
      // Keep the listener until the response body has been fully consumed.
      const data = await response.json();
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${label}响应格式无效。`);
      return { data };
    } catch (error) {
      const interrupted =
        error === controller.signal.reason || (error instanceof Error && error.name === 'AbortError');
      if (!interrupted || !controller.signal.aborted || opts.signal?.aborted || !pendingCount()) throw error;
      lastResponseId = undefined;
      return undefined;
    } finally {
      unsubscribe?.();
    }
  };

  let sessionAutoApprovePatches = false;
  const promptCacheKey = `petpilot:${opts.threadId || path.basename(cwd)}`;

  // Optional external stdio MCP servers (.mcp.json / .claude/settings.json / explicit opts.mcpServers)
  const mcpManager = new HeadlessMcpManager();
  let mcpToolSpecs: any[] = [];
  if (opts.enableMcp !== false) {
    const mcpConn = await mcpManager.connectAll(cwd, opts.mcpServers).catch(() => ({
      connectedServers: [],
      tools: [],
      errors: []
    }));
    mcpToolSpecs = mcpManager.getToolSpecs();
    if (mcpConn.connectedServers.length > 0) {
      emit('session.started', {
        mcpConnected: mcpConn.connectedServers,
        mcpToolCount: mcpToolSpecs.length
      });
    }
  }
  const activeToolsWithMcp = mcpToolSpecs.length > 0 ? [...activeTools, ...mcpToolSpecs] : activeTools;

  try {
    for (let round = 1; round <= maxRounds; round++) {
      opts.signal?.throwIfAborted();
      rounds = round;
      emit('turn.round', { round, maxRounds, provider });

      const autoCompacted = await autoCompactIfNeeded({
        messages,
        workspaceDir: cwd,
        sessionId: opts.threadId,
        provider,
        previousResponseId: lastResponseId,
        responsesCfg:
          provider === 'openai_responses'
            ? { baseUrl: opts.baseUrl, apiKey: opts.apiKey || '', mainModel: opts.model }
            : undefined,
        maxContextTokens: opts.autoCompactMaxTokens ?? 96_000,
        fetchImpl: doFetch
      });
      if (autoCompacted.compacted) {
        if (autoCompacted.mode === 'server' && autoCompacted.nextResponseId) {
          lastResponseId = autoCompacted.nextResponseId;
        } else if (autoCompacted.mode === 'local') {
          messages.splice(0, messages.length, ...autoCompacted.messages);
          lastResponseId = undefined;
        }
        emit('turn.round', { round, autoCompacted: true, mode: autoCompacted.mode, savedTokens: autoCompacted.savedTokens });
      }

      const compactPreview = applyMicroCompactionToMessages(messages, {
        keepRecentToolCount: 4,
        minCompactChars: 1400
      });
      if (compactPreview.compactedCount > 0) {
        await runLifecycleHooks({
          event: 'PreCompact',
          sessionId: opts.threadId,
          workspaceDir: cwd,
          cwd: currentCwd,
          compactReason: 'micro_compaction',
          messageCount: messages.length
        }).catch(() => {});
      }
      const compactedMsgs = compactPreview.messages;
      // Drain after asynchronous compaction so input received during a hook is
      // included in this request and retained exactly once in the transcript.
      opts.signal?.throwIfAborted();
      const notes = opts.threadId ? opts.steeringQueue?.drain(opts.threadId) : undefined;
      if (notes?.length) {
        const message = { role: 'user', content: formatSteeringInjection(notes) };
        messages.push(message);
        compactedMsgs.push(message);
      }

      let content = '';
      let toolCalls: Array<{ id: string; function: { name: string; arguments: string } }> = [];
      let roundThinkingBlocks: ThinkingBlock[] = [];
      const adaptiveThinking = detectAdaptiveThinkingEffort(opts.prompt, opts.reasoningEffort);
      const effectiveReasoningEffort = adaptiveThinking.effort;

      if (provider === 'anthropic') {
        const req = buildAnthropicMessagesRequest(
          {
            provider: 'anthropic',
            baseUrl: opts.baseUrl || 'https://api.anthropic.com',
            apiKey: opts.apiKey || '',
            mainModel: opts.model,
            coderModel: opts.model,
            visionModel: opts.model,
            reasoningEffort: effectiveReasoningEffort,
            systemPrompt: '',
            requireApprovalForSensitive: true,
            shakeToTakeover: false
          },
          compactedMsgs,
          activeToolsWithMcp as any,
          opts.model
        );
        req.body.stream = false;
        const response = await requestModel(req.url, req.headers, req.body, 'Anthropic 模型接口');
        if (!response) continue;
        const { data } = response;
        const pStr = String(provider);
        const thinkingProvider: 'anthropic' | 'openai' | 'gemini' =
          pStr === 'gemini' ? 'gemini' : pStr === 'anthropic' ? 'anthropic' : 'openai';
        roundThinkingBlocks = extractThinkingBlocksFromPayload(thinkingProvider, data);
        if (roundThinkingBlocks.length > 0) {
          emit('thinking', {
            provider: thinkingProvider,
            blocks: roundThinkingBlocks.length,
            preview: roundThinkingBlocks.map((b) => b.thinking || '').join('\n').slice(0, 600)
          });
        }
        const blocks = Array.isArray(data?.content) ? data.content : [];
        for (const blk of blocks) {
          if (blk?.type === 'text' && typeof blk.text === 'string') content += blk.text;
          if (blk?.type === 'tool_use' && typeof blk.name === 'string') {
            toolCalls.push({
              id: String(blk.id || `ant_${Date.now()}_${toolCalls.length}`),
              function: { name: blk.name, arguments: JSON.stringify(blk.input ?? {}) }
            });
          }
        }
        const u = data?.usage || {};
        const promptTokens = (Number(u.input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0);
        const completionTokens = Number(u.output_tokens) || 0;
        addRoundUsage({
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          cachedTokens: Number(u.cache_read_input_tokens) || 0
        });
      } else if (provider === 'gemini') {
        const req = buildGeminiGenerateRequest(
          {
            baseUrl: opts.baseUrl || 'https://generativelanguage.googleapis.com',
            apiKey: opts.apiKey || '',
            mainModel: opts.model,
            reasoningEffort: opts.reasoningEffort
          },
          compactedMsgs,
          activeToolsWithMcp as any,
          { overrideModel: opts.model, stream: false, temperature: 0.1 }
        );
        const response = await requestModel(req.endpoint, req.headers, req.body, 'Gemini 模型接口');
        if (!response) continue;
        const { data } = response;
        const pStr = String(provider);
        const thinkingProvider: 'anthropic' | 'openai' | 'gemini' =
          pStr === 'gemini' ? 'gemini' : pStr === 'anthropic' ? 'anthropic' : 'openai';
        roundThinkingBlocks = extractThinkingBlocksFromPayload(thinkingProvider, data);
        if (roundThinkingBlocks.length > 0) {
          emit('thinking', {
            provider: thinkingProvider,
            blocks: roundThinkingBlocks.length,
            preview: roundThinkingBlocks.map((b) => b.thinking || '').join('\n').slice(0, 600)
          });
        }
        const extracted = extractGeminiResponsePayload(data);
        content = extracted.text;
        toolCalls = extracted.toolCalls.map((tc) => ({
          id: tc.id,
          function: { name: tc.name, arguments: tc.argumentsJson }
        }));
        addRoundUsage(extracted.usage);
      } else if (provider === 'openai_responses') {
        const req = buildOpenAIResponsesRequest(
          {
            baseUrl: opts.baseUrl || 'https://api.openai.com/v1',
            apiKey: opts.apiKey || '',
            mainModel: opts.model,
            reasoningEffort: opts.reasoningEffort
          },
          compactedMsgs,
          activeToolsWithMcp as any,
          {
            overrideModel: opts.model,
            stream: false,
            previousResponseId: lastResponseId,
            promptCacheKey,
            includeEncryptedReasoning: true
          }
        );
        const response = await requestModel(req.endpoint, req.headers, req.body, 'OpenAI Responses 接口');
        if (!response) continue;
        const { data } = response;
        const pStr = String(provider);
        const thinkingProvider: 'anthropic' | 'openai' | 'gemini' =
          pStr === 'gemini' ? 'gemini' : pStr === 'anthropic' ? 'anthropic' : 'openai';
        roundThinkingBlocks = extractThinkingBlocksFromPayload(thinkingProvider, data);
        if (roundThinkingBlocks.length > 0) {
          emit('thinking', {
            provider: thinkingProvider,
            blocks: roundThinkingBlocks.length,
            preview: roundThinkingBlocks.map((b) => b.thinking || '').join('\n').slice(0, 600)
          });
        }
        const extracted = extractOpenAIResponsesPayload(data);
        if (extracted.responseId) lastResponseId = extracted.responseId;
        if (roundThinkingBlocks.length === 0 && extracted.thinkingBlocks.length > 0) {
          roundThinkingBlocks = extracted.thinkingBlocks;
        }
        content = extracted.text;
        toolCalls = extracted.toolCalls.map((tc) => ({
          id: tc.id,
          function: { name: tc.name, arguments: tc.argumentsJson }
        }));
        addRoundUsage(extracted.usage);
      } else {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`;
        const response = await requestModel(endpoint, headers, {
          model: opts.model,
          temperature: 0.1,
          messages: compactedMsgs,
          tools: activeToolsWithMcp,
          tool_choice: 'auto'
        });
        if (!response) continue;
        const { data } = response;
        const pStr = String(provider);
        const thinkingProvider: 'anthropic' | 'openai' | 'gemini' =
          pStr === 'gemini' ? 'gemini' : pStr === 'anthropic' ? 'anthropic' : 'openai';
        roundThinkingBlocks = extractThinkingBlocksFromPayload(thinkingProvider, data);
        if (roundThinkingBlocks.length > 0) {
          emit('thinking', {
            provider: thinkingProvider,
            blocks: roundThinkingBlocks.length,
            preview: roundThinkingBlocks.map((b) => b.thinking || '').join('\n').slice(0, 600)
          });
        }
        const choice = data?.choices?.[0]?.message;
        content = typeof choice?.content === 'string' ? choice.content : '';
        toolCalls = Array.isArray(choice?.tool_calls) ? choice.tool_calls : [];
        if (data?.usage) {
          addRoundUsage({
            promptTokens: Number(data.usage.prompt_tokens) || 0,
            completionTokens: Number(data.usage.completion_tokens) || 0,
            totalTokens: Number(data.usage.total_tokens) || 0,
            cachedTokens: Number(data.usage.prompt_tokens_details?.cached_tokens || data.usage.cached_tokens) || 0
          });
        }
      }

      // An in-flight reply was generated without the latest instructions.
      // Drop it before accepting an answer or dispatching any of its tools.
      // Responses API must not chain from a discarded function_call either.
      opts.signal?.throwIfAborted();
      if (pendingCount()) {
        lastResponseId = undefined;
        continue;
      }

      if (toolCalls.length === 0) {
        if (!content.trim() && !opts.outputSchema) return failed('模型未返回有效回复或工具调用，请重试。');
        finalOutput = content;
        if (opts.outputSchema) {
          const parsed = extractJsonCandidate(finalOutput);
          const schemaErrors = parsed.ok
            ? validateJsonAgainstSchema(parsed.value, opts.outputSchema)
            : [parsed.error || 'JSON 解析失败'];
          const schemaValid = parsed.ok && schemaErrors.length === 0;
          emit('schema.validated', { valid: schemaValid, errors: schemaErrors });
          opts.signal?.throwIfAborted();
          if (pendingCount()) {
            lastResponseId = undefined;
            continue;
          }

          if (!schemaValid && schemaRepairAttempts < 1 && round < maxRounds) {
            schemaRepairAttempts++;
            messages.push({ role: 'assistant', content });
            messages.push({
              role: 'user',
              content: `你的 JSON 输出未通过 Schema 校验：\n- ${schemaErrors.join('\n- ')}\n请立刻修正并仅输出合法 JSON。`
            });
            continue;
          }

          messages.push({ role: 'assistant', content });
          emit('turn.completed', { ok: schemaValid, rounds, toolCallsCount, schemaValid });
          return {
            ok: schemaValid,
            cwd,
            provider,
            model: opts.model,
            sandboxMode,
            rounds,
            toolCallsCount,
            finalOutput,
            parsedOutput: parsed.value,
            schemaValid,
            schemaErrors,
            usage: totalUsage,
            updatedMessages: snapshotHistory(),
            events,
            error: schemaValid ? undefined : `Schema 校验未通过：${schemaErrors.join('; ')}`
          };
        }

        messages.push({ role: 'assistant', content });
        emit('turn.completed', { ok: true, rounds, toolCallsCount, provider, usage: totalUsage });
        return { ok: true, cwd, provider, model: opts.model, sandboxMode, rounds, toolCallsCount, finalOutput, usage: totalUsage, updatedMessages: snapshotHistory(), events };
      }

      messages.push({
        role: 'assistant',
        content: content || null,
        tool_calls: toolCalls,
        ...(roundThinkingBlocks.length > 0 ? { thinkingBlocks: roundThinkingBlocks } : {})
      });

      const parsedToolCalls = toolCalls.map((tc) => {
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(tc.function?.arguments || '{}') || {};
        } catch {
          parsed = {};
        }
        return { id: tc.id, name: tc.function?.name || '', args: parsed };
      });

      const batchResults = await runToolBatchesInOrder(
        parsedToolCalls,
        (item) => isSafeParallelReadOnlyTool(item.name, item.args),
        async (item) => {
          const name = item.name;
          const finish = (toolOk: boolean, resultText: string) => {
            // Publish each receipt before the next sequential operation starts.
            emit('tool.result', { id: item.id, name, ok: toolOk, preview: resultText.slice(0, 240) });
            return { id: item.id, name, toolOk, resultText };
          };
          // Keep the original call/result pairing even for skipped tools.
          if (superseded()) return finish(false, skippedReason());
          toolCallsCount++;
          let args = item.args;
          emit('tool.call', { id: item.id, name, args });
          if (superseded()) return finish(false, skippedReason());

          let resultText = '';
          let toolOk = true;

          try {
            const preHook = await runLifecycleHooks({
              event: 'PreToolUse',
              sessionId: opts.threadId,
              workspaceDir: cwd,
              cwd: currentCwd,
              toolName: name,
              args
            });
            if (superseded()) return finish(false, skippedReason());
            if (preHook.blocked) {
              return finish(
                false,
                `生命周期 Hook (PreToolUse) 拦截：${preHook.blockReason || '策略不允许执行该操作'}`
              );
            }
            if (preHook.updatedArgs) args = preHook.updatedArgs;

            if (name === 'read_file') {
              const target = path.resolve(currentCwd, String(args.path || ''));
              const rel = path.relative(cwd, target);
              if (rel.startsWith('..') || path.isAbsolute(rel)) {
                toolOk = false;
                resultText = `拒绝越界读取工作区外文件：${target}`;
              } else {
                const raw = fs.readFileSync(target, 'utf-8');
                const lines = raw.split(/\r?\n/);
                const start = Math.max(1, Number(args.startLine || 1));
                const end = Math.min(lines.length, Number(args.endLine || Math.min(lines.length, start + 240)));
                resultText = lines
                  .slice(start - 1, end)
                  .map((l, idx) => `${start + idx}: ${l}`)
                  .join('\n');
              }
            } else if (name === 'grep_search') {
              const g = await advancedGrepSearch({
                dir: currentCwd,
                query: String(args.query || ''),
                isRegex: Boolean(args.isRegex),
                include: typeof args.include === 'string' ? args.include : undefined,
                contextLines: typeof args.contextLines === 'number' ? args.contextLines : 0
              });
              resultText = g.hits.length ? g.hits.slice(0, 120).join('\n') : '(无匹配结果)';
            } else if (name === 'code_symbols') {
              const sym = queryCodeSymbols(cwd, {
                action: (args.action as 'symbols' | 'definition' | 'references') || 'symbols',
                file: String(args.file || ''),
                line: typeof args.line === 'number' ? args.line : undefined,
                column: typeof args.column === 'number' ? args.column : undefined
              });
              resultText = JSON.stringify(sym);
            } else if (name === 'code_diagnostics') {
              const files = Array.isArray(args.files) ? args.files.map(String).filter(Boolean) : [];
              const diag = getCodeDiagnostics(currentCwd, files);
              toolOk = diag.ok;
              resultText = diag.summary;
            } else if (name === 'load_skill') {
              const sk = loadAgentSkillBody(cwd, String(args.name || ''));
              toolOk = sk.ok;
              resultText = sk.text;
            } else if (name === 'apply_patch') {
              if (sandboxMode === 'read-only') {
                toolOk = false;
                resultText = '只读沙箱（read-only）禁止执行 apply_patch。';
              } else {
                const rawPatch = String(args.patch || '');
                if (!args.dryRun && opts.onApprovePatch && !sessionAutoApprovePatches) {
                  const reviewPlan = preparePatchHunkReview(rawPatch, 'default');
                  if (reviewPlan.hunks.length > 0) {
                    const userChoice = await opts.onApprovePatch(rawPatch, reviewPlan);
                    if (superseded()) return finish(false, skippedReason());
                    if (userChoice.autoApproveSession) sessionAutoApprovePatches = true;
                    if (!userChoice.approved) {
                      toolOk = false;
                      resultText = '❌ 用户拒绝了本次补丁写入（未修改任何文件）。';
                      emit('patch.applied', { ok: false, cancelled: true });
                    } else if (userChoice.decisions && Object.keys(userChoice.decisions).length > 0) {
                      const sel = applySelectiveHunkDecisions(rawPatch, cwd, userChoice.decisions, { dryRun: false });
                      toolOk = sel.ok;
                      const touched = sel.patchResult ? [...sel.patchResult.updated, ...sel.patchResult.added] : [];
                      const diagSuffix = sel.ok && touched.length > 0 ? runPostEditAutoDiagnostics(cwd, touched) : '';
                      const fb = sel.reworkFeedbackPrompt ? `\n\n${sel.reworkFeedbackPrompt}` : '';
                      resultText = `${sel.summary}${diagSuffix}${fb}`;
                      emit('patch.applied', {
                        ok: sel.ok,
                        appliedCount: sel.appliedCount,
                        rejectedCount: sel.rejectedCount
                      });
                    } else {
                      const p = applyCodexPatch(rawPatch, { workspaceDir: cwd, dryRun: false });
                      toolOk = p.ok;
                      const diagSuffix = p.ok ? runPostEditAutoDiagnostics(cwd, [...p.updated, ...p.added]) : '';
                      resultText = `${p.summary}${diagSuffix}`;
                      emit('patch.applied', { ok: p.ok, updated: p.updated, added: p.added, deleted: p.deleted });
                    }
                  } else {
                    const p = applyCodexPatch(rawPatch, { workspaceDir: cwd, dryRun: false });
                    toolOk = p.ok;
                    resultText = p.summary;
                    emit('patch.applied', { ok: p.ok, updated: p.updated, added: p.added, deleted: p.deleted });
                  }
                } else {
                  const p = applyCodexPatch(rawPatch, {
                    workspaceDir: cwd,
                    dryRun: Boolean(args.dryRun)
                  });
                  toolOk = p.ok;
                  const diagSuffix = p.ok && !args.dryRun ? runPostEditAutoDiagnostics(cwd, [...p.updated, ...p.added]) : '';
                  resultText = `${p.summary}${diagSuffix}`;
                  emit('patch.applied', { ok: p.ok, updated: p.updated, added: p.added, deleted: p.deleted });
                }
              }
            } else if (name === 'run_shell') {
              const command = String(args.command || '');
              const policy = evaluateExecPolicy(command, cwd, { approvalPolicy: 'never' });
              if (policy.effect === 'deny') {
                toolOk = false;
                resultText = `ExecPolicy 拦截危险命令：${policy.reason}`;
              } else {
                const runRes = await shell.runCommand(command, currentCwd, cwd, {
                  mode: sandboxMode,
                  allowNetwork,
                  signal: opts.signal,
                  onOutputChunk: (chunk, stream) => emit('tool.output', { id: item.id, name, stream, chunk })
                });
                currentCwd = runRes.newCwd;
                toolOk = runRes.exitCode === 0;
                resultText = `[cwd: ${runRes.newCwd} | exit: ${runRes.exitCode}]\n${runRes.output}`;
              }
            } else if (name === 'verify_project') {
              if (args.action === 'review_diff') {
                const rev = inspectGitDiffForReview({
                  workspaceDir: cwd,
                  baseRef: typeof args.baseRef === 'string' ? args.baseRef : undefined,
                  mergeBase: typeof args.mergeBase === 'string' ? args.mergeBase : undefined,
                  prNumber: typeof args.prNumber === 'number' || typeof args.prNumber === 'string' ? args.prNumber : undefined
                });
                toolOk = rev.ok;
                resultText = rev.report;
                emit('verify.result', { action: 'review_diff', ok: rev.ok, findings: rev.audit.findings.length });
              } else if (sandboxMode === 'read-only') {
                toolOk = false;
                resultText = '只读沙箱（read-only）仅允许 verify_project(action="review_diff")。';
              } else {
                const v = await executeVerifyProject(
                  {
                    checks: Array.isArray(args.checks) ? (args.checks as any) : undefined,
                    customCommand: typeof args.customCommand === 'string' ? args.customCommand : undefined
                  },
                  {
                    workspaceDir: cwd,
                    runCommand: async (command) => {
                      if (superseded()) return { exitCode: 130, output: skippedReason(), durationMs: 0 };
                      const r = await shell.runCommand(command, currentCwd, cwd, {
                        mode: sandboxMode,
                        collectTests: true,
                        allowNetwork,
                        signal: opts.signal,
                        onOutputChunk: (chunk, stream) => emit('tool.output', { id: item.id, name, stream, chunk })
                      });
                      return { exitCode: r.exitCode, output: r.output, durationMs: r.durationMs, tests: r.tests };
                    }
                  }
                );
                toolOk = v.ok;
                resultText = v.summary;
                emit('verify.result', { action: 'verify', ok: v.ok, steps: v.steps.length });
              }
            } else if (name === 'git_ops') {
              const g = executeGitOpsTool(args as any, currentCwd);
              toolOk = g.ok;
              resultText = g.text;
            } else if (name === 'web_search') {
              if (!allowNetwork) {
                toolOk = false;
                resultText = '🚫 当前沙箱已禁用联网（--no-network），禁止执行 web_search。';
              } else {
                const q = String(args.query || '').trim();
                resultText = q
                  ? await (opts.webSearchImpl ? opts.webSearchImpl(q) : fastWebSearch(q))
                  : '❌ web_search 缺少 query 参数。';
                toolOk = Boolean(q);
              }
            } else if (name === 'fetch_url') {
              if (!allowNetwork) {
                toolOk = false;
                resultText = '🚫 当前沙箱已禁用联网（--no-network），禁止执行 fetch_url。';
              } else {
                const u = String(args.url || '').trim();
                resultText = u
                  ? await (opts.fetchUrlImpl ? opts.fetchUrlImpl(u) : fastReadWebUrl(u))
                  : '❌ fetch_url 缺少 url 参数。';
                toolOk = Boolean(u);
              }
            } else if (mcpManager.hasTool(name)) {
              const mcpRes = await mcpManager.callTool(name, args);
              toolOk = mcpRes.ok;
              resultText = mcpRes.text;
            } else {
              toolOk = false;
              resultText = `未知无头工具：${name}`;
            }

            const postHook = await runLifecycleHooks({
              event: 'PostToolUse',
              sessionId: opts.threadId,
              workspaceDir: cwd,
              cwd: currentCwd,
              toolName: name,
              args,
              toolResult: resultText,
              toolError: !toolOk
            }).catch(() => undefined);
            if (postHook?.additionalContext.length) {
              resultText = `${resultText}\n\n${postHook.additionalContext.join('\n')}`;
            }
          } catch (toolErr: any) {
            toolOk = false;
            resultText = `工具执行异常：${toolErr?.message || String(toolErr)}`;
          }

          return finish(toolOk, resultText);
        }
      );

      for (const br of batchResults) {
        messages.push({ role: 'tool', tool_call_id: br.id, content: br.resultText.slice(0, 10_000) });
      }
    }

    return failed(`达到最大无头轮数上限 (${maxRounds})`);
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  } finally {
    await mcpManager.disposeAll().catch(() => {});
    await runLifecycleHooks({
      event: 'Stop',
      sessionId: opts.threadId,
      workspaceDir: cwd,
      cwd: currentCwd,
      stopReason: 'headless_completed'
    }).catch(() => {});
  }
}
