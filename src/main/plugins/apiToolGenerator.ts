import * as fs from 'fs';
import * as path from 'path';
import type { LocalPluginManifest } from '../../shared/types';

export interface ParsedCurlSpec {
  method: string;
  url: string;
  baseUrl: string;
  queryParams: Record<string, string>;
  headers: Record<string, string>;
  rawBody?: string;
  jsonBody?: Record<string, unknown>;
}

export interface GenerateApiPluginInput {
  name: string;
  toolName?: string;
  description?: string;
  curlCommand: string;
  icon?: string;
}

export interface GeneratedApiPluginResult {
  pluginId: string;
  pluginName: string;
  toolName: string;
  dirPath: string;
  method: string;
  url: string;
  parameterKeys: string[];
}

function tokenizeShellCommand(input: string): string[] {
  // Join line continuations (`\` + newline)
  const normalized = input.replace(/\\\r?\n/g, ' ').trim();
  const tokens: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escape = false;

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '\\') {
      escape = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

export function parseCurlCommand(rawCurl: string): ParsedCurlSpec {
  const tokens = tokenizeShellCommand(rawCurl);
  if (tokens.length === 0) {
    throw new Error('请先粘贴有效的 cURL 命令或 HTTP API 地址。');
  }

  let idx = 0;
  if (tokens[0].toLowerCase() === 'curl') idx = 1;

  let method = '';
  let url = '';
  const headers: Record<string, string> = {};
  const dataParts: string[] = [];

  for (; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    if (tok === '-X' || tok === '--request') {
      method = (tokens[++idx] || '').toUpperCase();
    } else if (tok.startsWith('-X') && tok.length > 2) {
      method = tok.slice(2).toUpperCase();
    } else if (tok === '-H' || tok === '--header') {
      const headerStr = tokens[++idx] || '';
      const sep = headerStr.indexOf(':');
      if (sep > 0) {
        const key = headerStr.slice(0, sep).trim();
        const val = headerStr.slice(sep + 1).trim();
        if (key) headers[key] = val;
      }
    } else if (
      tok === '-d' ||
      tok === '--data' ||
      tok === '--data-raw' ||
      tok === '--data-binary' ||
      tok === '--data-urlencode'
    ) {
      const body = tokens[++idx];
      if (body !== undefined) dataParts.push(body);
    } else if (tok === '--json') {
      const body = tokens[++idx];
      if (body !== undefined) {
        dataParts.push(body);
        if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
          headers['Content-Type'] = 'application/json';
        }
      }
    } else if (tok === '-u' || tok === '--user') {
      const cred = tokens[++idx] || '';
      if (cred) {
        headers['Authorization'] = `Basic ${Buffer.from(cred, 'utf-8').toString('base64')}`;
      }
    } else if (tok === '--url') {
      url = tokens[++idx] || url;
    } else if (tok === '-A' || tok === '--user-agent') {
      headers['User-Agent'] = tokens[++idx] || '';
    } else if (tok.startsWith('-')) {
      // Skip common flags that take a parameter vs boolean flags
      if (['-o', '--output', '-m', '--max-time', '--connect-timeout', '-b', '--cookie', '-e', '--referer'].includes(tok)) {
        idx++;
      }
    } else if (!url && /^https?:\/\//i.test(tok)) {
      url = tok;
    }
  }

  if (!url) {
    throw new Error('未在 cURL 命令中检测到以 http:// 或 https:// 开头的接口地址。');
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error(`接口地址格式不合法：${url}`);
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(`仅支持 http / https 协议，当前为：${parsedUrl.protocol}`);
  }

  const queryParams: Record<string, string> = {};
  parsedUrl.searchParams.forEach((v, k) => {
    queryParams[k] = v;
  });
  const baseUrl = `${parsedUrl.origin}${parsedUrl.pathname}`;

  const rawBody = dataParts.length > 0 ? dataParts.join('&') : undefined;
  let jsonBody: Record<string, unknown> | undefined;
  if (rawBody) {
    const trimmedBody = rawBody.trim();
    if (trimmedBody.startsWith('{') && trimmedBody.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmedBody);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          jsonBody = parsed as Record<string, unknown>;
        }
      } catch {}
    }
  }

  if (!method) {
    method = rawBody ? 'POST' : 'GET';
  }

  return {
    method,
    url: parsedUrl.toString(),
    baseUrl,
    queryParams,
    headers,
    rawBody,
    jsonBody
  };
}

function deriveToolName(parsed: ParsedCurlSpec, fallbackName?: string): string {
  const fromInput = String(fallbackName || '')
    .trim()
    .replace(/[^a-zA-Z0-9_]/g, '_')
    .replace(/^_+|_+$/g, '');
  if (fromInput && /^[a-zA-Z]/.test(fromInput)) {
    return fromInput.slice(0, 40).toLowerCase();
  }
  try {
    const u = new URL(parsed.baseUrl);
    const segs = u.pathname
      .split('/')
      .filter(Boolean)
      .slice(-2)
      .join('_')
      .replace(/[^a-zA-Z0-9_]/g, '_');
    const hostSlug = u.hostname.replace(/^www\./, '').split('.')[0].replace(/[^a-zA-Z0-9_]/g, '_');
    const base = `api_${parsed.method.toLowerCase()}_${segs || hostSlug || 'call'}`;
    return base.replace(/_+/g, '_').slice(0, 40);
  } catch {
    return `api_${parsed.method.toLowerCase()}_call`;
  }
}

export function buildApiPluginBundle(input: GenerateApiPluginInput): {
  slug: string;
  manifest: LocalPluginManifest;
  configJson: Record<string, unknown>;
  scriptSource: string;
  parsed: ParsedCurlSpec;
  parameterKeys: string[];
} {
  const parsed = parseCurlCommand(input.curlCommand);
  const toolName = deriveToolName(parsed, input.toolName);
  const pluginName = input.name.trim() || `${parsed.method} ${new URL(parsed.baseUrl).hostname}`;
  const slug = `api-${toolName.replace(/[^a-z0-9_]/gi, '-').slice(0, 22)}-${Date.now().toString(36).slice(-4)}`;

  const properties: Record<string, Record<string, unknown>> = {};
  const queryKeys = Object.keys(parsed.queryParams);
  const bodyKeys = parsed.jsonBody ? Object.keys(parsed.jsonBody) : [];

  for (const key of queryKeys) {
    properties[key] = {
      type: 'string',
      description: `URL 查询参数 ${key}（默认值：${String(parsed.queryParams[key]).slice(0, 60)}）`
    };
  }

  if (parsed.jsonBody) {
    for (const key of bodyKeys) {
      const sample = parsed.jsonBody[key];
      const jsonType =
        typeof sample === 'number'
          ? 'number'
          : typeof sample === 'boolean'
            ? 'boolean'
            : typeof sample === 'object' && sample !== null
              ? Array.isArray(sample)
                ? 'array'
                : 'object'
              : 'string';
      properties[key] = {
        type: jsonType,
        description: `JSON 请求体字段 ${key}（默认示例：${JSON.stringify(sample).slice(0, 80)}）`
      };
    }
  }

  if (Object.keys(properties).length === 0) {
    properties.query = {
      type: 'object',
      description: '可选：附加 URL 查询参数键值对'
    };
    if (parsed.method !== 'GET' && parsed.method !== 'HEAD') {
      properties.body = {
        type: 'string',
        description: '可选：自定义请求体内容（JSON 字符串或文本）'
      };
    }
  }

  const parameterKeys = Object.keys(properties);
  const description =
    input.description?.trim() ||
    `调用 ${parsed.method} ${parsed.baseUrl} 接口（支持参数：${parameterKeys.join(', ') || '无'}）`;

  const manifest: LocalPluginManifest = {
    id: slug,
    name: pluginName,
    version: '1.0.0',
    icon: input.icon || '🌐',
    description,
    enabled: true,
    tools: [
      {
        name: toolName,
        description,
        runner: 'node',
        entry: 'index.js',
        parameters: {
          type: 'object',
          properties
        }
      }
    ]
  };

  const configJson = {
    method: parsed.method,
    baseUrl: parsed.baseUrl,
    defaultQuery: parsed.queryParams,
    defaultHeaders: parsed.headers,
    defaultRawBody: parsed.jsonBody ? undefined : parsed.rawBody,
    defaultJsonBody: parsed.jsonBody,
    queryKeys,
    bodyKeys
  };

  const scriptSource = `// Auto-generated by PetPilot Zero-Code cURL API Plugin Generator
const fs = require('fs');
const path = require('path');

async function main() {
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf-8'));
  let args = {};
  try {
    args = JSON.parse(process.env.PETPILOT_ARGS_JSON || '{}');
  } catch {}

  const url = new URL(cfg.baseUrl);
  const queryMap = { ...(cfg.defaultQuery || {}) };
  for (const k of cfg.queryKeys || []) {
    if (args[k] !== undefined && args[k] !== null && args[k] !== '') {
      queryMap[k] = String(args[k]);
    }
  }
  if (args.query && typeof args.query === 'object') {
    for (const [k, v] of Object.entries(args.query)) {
      if (v !== undefined && v !== null) queryMap[k] = String(v);
    }
  }
  for (const [k, v] of Object.entries(queryMap)) {
    url.searchParams.set(k, String(v));
  }

  const headers = { ...(cfg.defaultHeaders || {}) };
  let body;
  if (cfg.defaultJsonBody && typeof cfg.defaultJsonBody === 'object') {
    const merged = { ...cfg.defaultJsonBody };
    for (const k of cfg.bodyKeys || []) {
      if (args[k] !== undefined) merged[k] = args[k];
    }
    body = JSON.stringify(merged);
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/json';
    }
  } else if (typeof args.body === 'string' && args.body.length > 0) {
    body = args.body;
  } else if (typeof cfg.defaultRawBody === 'string') {
    body = cfg.defaultRawBody;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const init = { method: cfg.method || 'GET', headers, signal: controller.signal };
    if (body !== undefined && !['GET', 'HEAD'].includes(String(init.method).toUpperCase())) {
      init.body = body;
    }
    const resp = await fetch(url.toString(), init);
    const text = await resp.text();
    let preview = text;
    try {
      preview = JSON.stringify(JSON.parse(text), null, 2);
    } catch {}
    console.log(JSON.stringify({
      ok: resp.ok,
      status: resp.status,
      statusText: resp.statusText,
      url: url.toString(),
      body: preview.slice(0, 4800)
    }, null, 2));
  } catch (err) {
    console.error('API 调用失败:', err && err.message ? err.message : String(err));
    process.exitCode = 1;
  } finally {
    clearTimeout(timer);
  }
}

main();
`;

  return { slug, manifest, configJson, scriptSource, parsed, parameterKeys };
}

export function installApiPluginFromCurl(
  pluginsDir: string,
  input: GenerateApiPluginInput
): GeneratedApiPluginResult {
  const bundle = buildApiPluginBundle(input);
  const dirPath = path.join(pluginsDir, bundle.slug);
  fs.mkdirSync(dirPath, { recursive: true });
  fs.writeFileSync(path.join(dirPath, 'plugin.json'), JSON.stringify(bundle.manifest, null, 2), 'utf-8');
  fs.writeFileSync(path.join(dirPath, 'config.json'), JSON.stringify(bundle.configJson, null, 2), {
    encoding: 'utf-8',
    mode: 0o600
  });
  fs.writeFileSync(path.join(dirPath, 'index.js'), bundle.scriptSource, 'utf-8');

  return {
    pluginId: bundle.slug,
    pluginName: bundle.manifest.name,
    toolName: bundle.manifest.tools[0].name,
    dirPath,
    method: bundle.parsed.method,
    url: bundle.parsed.baseUrl,
    parameterKeys: bundle.parameterKeys
  };
}
