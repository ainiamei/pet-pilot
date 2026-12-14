import type { LLMToolSpec } from '../agent/modelRouter';

export interface McpResourceEntry {
  serverId: string;
  serverName: string;
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptEntry {
  serverId: string;
  serverName: string;
  name: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}

export interface McpToolSearchMatch {
  exposedName: string;
  description: string;
  score: number;
  parameters: Record<string, unknown>;
}

function tokenizeQuery(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fa5_-]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

/**
 * Ranks dynamic MCP & local plugin tools against a query/prompt so large tool catalogs
 * never flood the model's context window.
 */
export function searchDynamicToolSpecs(
  specs: LLMToolSpec[],
  query: string,
  limit = 10
): McpToolSearchMatch[] {
  const tokens = tokenizeQuery(query);
  const scored: McpToolSearchMatch[] = [];

  for (const spec of specs) {
    const name = spec.function.name;
    const desc = spec.function.description || '';
    const lowerName = name.toLowerCase();
    const lowerDesc = desc.toLowerCase();
    let score = 0;

    if (tokens.length === 0) {
      score = 1;
    } else {
      for (const tok of tokens) {
        if (lowerName === tok) score += 10;
        else if (lowerName.includes(tok)) score += 5;
        if (lowerDesc.includes(tok)) score += 2;
      }
    }

    if (score > 0 || tokens.length === 0) {
      scored.push({
        exposedName: name,
        description: desc,
        score,
        parameters: spec.function.parameters
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.exposedName.localeCompare(b.exposedName));
  return scored.slice(0, Math.max(1, limit));
}

export const MCP_META_SEARCH_TOOLS_SPEC: LLMToolSpec = {
  type: 'function',
  function: {
    name: 'mcp__meta__search_tools',
    description: '当外部 MCP / 插件工具数量较多时，按关键词检索工具名称、描述与参数 Schema，再用 mcp__meta__call_tool 调用。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '工具名称或功能关键词' },
        limit: { type: 'number', description: '返回条数上限，默认 8' }
      },
      required: ['query']
    }
  }
};

export const MCP_META_CALL_TOOL_SPEC: LLMToolSpec = {
  type: 'function',
  function: {
    name: 'mcp__meta__call_tool',
    description: '调用通过 mcp__meta__search_tools 检索到的外部 MCP 或本地插件工具。',
    parameters: {
      type: 'object',
      properties: {
        exposedName: { type: 'string', description: '完整的工具名（如 mcp__server__tool）' },
        arguments: { type: 'object', description: '传给目标工具的参数对象' }
      },
      required: ['exposedName']
    }
  }
};

export const MCP_META_READ_RESOURCE_SPEC: LLMToolSpec = {
  type: 'function',
  function: {
    name: 'mcp__meta__read_resource',
    description: '列出或读取已连接 MCP Server 提供的 Resources（文档、数据库 Schema、工单或远程状态）。不传 uri 时返回可用资源清单。',
    parameters: {
      type: 'object',
      properties: {
        server: { type: 'string', description: '可选：MCP Server 名称或 ID' },
        uri: { type: 'string', description: '要读取的资源 URI；留空则列出所有可用 MCP 资源' }
      }
    }
  }
};

export const MCP_META_GET_PROMPT_SPEC: LLMToolSpec = {
  type: 'function',
  function: {
    name: 'mcp__meta__get_prompt',
    description: '列出或展开已连接 MCP Server 提供的 Prompt 模板。不传 name 时返回可用 Prompt 清单。',
    parameters: {
      type: 'object',
      properties: {
        server: { type: 'string', description: '可选：MCP Server 名称或 ID' },
        name: { type: 'string', description: 'Prompt 名称；留空则列出全部可用 Prompt' },
        arguments: { type: 'object', description: '传给 Prompt 模板的键值对参数' }
      }
    }
  }
};

/**
 * Selects inline dynamic tool specs with automatic lazy-indexing overflow protection.
 */
export function selectActiveDynamicToolSpecs(
  allSpecs: LLMToolSpec[],
  opts?: {
    promptHint?: string;
    maxInlineTools?: number;
    hasResources?: boolean;
    hasPrompts?: boolean;
  }
): { specs: LLMToolSpec[]; lazyIndexedCount: number } {
  const maxInline = Math.max(4, opts?.maxInlineTools ?? 16);
  const extras: LLMToolSpec[] = [];
  if (opts?.hasResources) extras.push(MCP_META_READ_RESOURCE_SPEC);
  if (opts?.hasPrompts) extras.push(MCP_META_GET_PROMPT_SPEC);

  if (allSpecs.length <= maxInline) {
    return { specs: [...allSpecs, ...extras], lazyIndexedCount: 0 };
  }

  const topMatches = opts?.promptHint
    ? searchDynamicToolSpecs(allSpecs, opts.promptHint, maxInline)
    : allSpecs.slice(0, maxInline).map((s) => ({
        exposedName: s.function.name,
        description: s.function.description,
        score: 1,
        parameters: s.function.parameters
      }));

  const keepSet = new Set(topMatches.map((m) => m.exposedName));
  let selected = allSpecs.filter((s) => keepSet.has(s.function.name)).slice(0, maxInline);
  if (selected.length === 0) {
    selected = allSpecs.slice(0, Math.min(6, maxInline));
  }
  const lazyIndexedCount = Math.max(0, allSpecs.length - selected.length);

  return {
    specs: [...selected, MCP_META_SEARCH_TOOLS_SPEC, MCP_META_CALL_TOOL_SPEC, ...extras],
    lazyIndexedCount
  };
}

export function formatMcpResourceReadResult(result: any, maxChars = 12_000): string {
  const contents = Array.isArray(result?.contents) ? result.contents : [];
  if (contents.length === 0) return '(MCP Resource 内容为空)';
  const parts = contents.map((item: any) => {
    const uri = item?.uri ? `[${item.uri}]` : '';
    if (typeof item?.text === 'string') {
      return `${uri}\n${item.text}`.trim();
    }
    if (typeof item?.blob === 'string') {
      return `${uri} (二进制资源 mimeType=${item.mimeType || 'application/octet-stream'}, base64长度=${item.blob.length})`;
    }
    return JSON.stringify(item);
  });
  const combined = parts.join('\n\n');
  return combined.length > maxChars
    ? `${combined.slice(0, maxChars)}\n... [MCP Resource 已截断，共 ${combined.length} 字符]`
    : combined;
}

export function formatMcpPromptGetResult(result: any): string {
  const lines: string[] = [];
  if (result?.description) lines.push(`说明：${result.description}`);
  const messages = Array.isArray(result?.messages) ? result.messages : [];
  for (const m of messages) {
    const role = m?.role || 'user';
    const c = m?.content;
    const text =
      typeof c === 'string'
        ? c
        : c?.type === 'text'
          ? String(c.text || '')
          : JSON.stringify(c ?? '');
    lines.push(`[${role}] ${text}`);
  }
  return lines.join('\n') || '(MCP Prompt 返回为空)';
}
