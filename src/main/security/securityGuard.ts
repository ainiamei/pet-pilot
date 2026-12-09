import * as dns from 'node:dns/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import ipaddr from 'ipaddr.js';

export interface OutboundUrlCheckOptions {
  allowLoopback?: boolean;
  allowPrivateLan?: boolean;
}

const BLOCKED_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata',
  'instance-data',
  'metadata.azure.internal'
]);

function isBlockedIpAddress(rawIp: string, opts?: OutboundUrlCheckOptions): { blocked: boolean; range: string } {
  let addr: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    addr = ipaddr.parse(rawIp);
  } catch {
    return { blocked: true, range: 'invalid' };
  }
  if (addr.kind() === 'ipv6' && (addr as ipaddr.IPv6).isIPv4MappedAddress()) {
    addr = (addr as ipaddr.IPv6).toIPv4Address();
  }
  const range = addr.range();
  if (range === 'unspecified' || range === 'linkLocal' || range === 'multicast' || range === 'reserved') {
    return { blocked: true, range };
  }
  if (range === 'loopback') {
    return { blocked: !opts?.allowLoopback, range };
  }
  if (range === 'private' || range === 'uniqueLocal' || range === 'carrierGradeNat') {
    return { blocked: !opts?.allowPrivateLan, range };
  }
  return { blocked: false, range };
}

/**
 * Validates outbound HTTP/HTTPS URLs against SSRF targets (cloud metadata,
 * link-local, loopback, and private RFC1918 networks) including post-DNS checks.
 */
export async function assertSafeOutboundUrl(
  rawUrl: string,
  opts?: OutboundUrlCheckOptions
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(`URL 格式不合法：${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`安全策略仅允许 http:// 或 https:// 协议，当前为 ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) throw new Error('URL 缺少有效主机名。');
  if (BLOCKED_HOSTNAMES.has(host)) {
    throw new Error(`SSRF 安全拦截：禁止访问云元数据地址 ${host}`);
  }

  // Direct IP literal check
  if (ipaddr.isValid(host)) {
    const check = isBlockedIpAddress(host, opts);
    if (check.blocked) {
      throw new Error(`SSRF 安全拦截：禁止访问受限网段地址 ${host} (${check.range})`);
    }
    return parsed;
  }

  if (host === 'localhost' || host.endsWith('.localhost')) {
    if (!opts?.allowLoopback) {
      throw new Error(`SSRF 安全拦截：禁止访问本机回环地址 ${host}`);
    }
    return parsed;
  }

  // DNS resolution check against rebinding / private A/AAAA records
  try {
    const resolved = await dns.lookup(host, { all: true });
    for (const rec of resolved) {
      const check = isBlockedIpAddress(rec.address, opts);
      if (check.blocked) {
        throw new Error(`SSRF 安全拦截：域名 ${host} 解析到受限地址 ${rec.address} (${check.range})`);
      }
    }
  } catch (err: any) {
    if (err?.message?.startsWith('SSRF 安全拦截')) throw err;
    // Allow DNS failures to surface naturally via fetch
  }

  return parsed;
}

const SECRET_REDACTION_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  { re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, replacement: '[REDACTED_PRIVATE_KEY]' },
  { re: /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{18,}\b/g, replacement: '[REDACTED_API_KEY]' },
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, replacement: '[REDACTED_GITHUB_TOKEN]' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{24,}\b/g, replacement: '[REDACTED_GITHUB_TOKEN]' },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[REDACTED_AWS_KEY]' },
  { re: /(\bAuthorization\s*[:=]\s*Bearer\s+)[A-Za-z0-9._~+/-]{14,}=*/gi, replacement: '$1[REDACTED_TOKEN]' }
];

/**
 * Scrubs API keys, Bearer tokens, and private keys from tool output before it enters model context.
 */
export function redactSecrets(input: string): string {
  let out = String(input || '');
  if (!out) return out;
  for (const rule of SECRET_REDACTION_PATTERNS) {
    out = out.replace(rule.re, rule.replacement);
  }
  return out;
}

function escapeSeatbeltPath(p: string): string {
  return p.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Builds a macOS Seatbelt (`sandbox-exec`) profile that:
 * 1. Denies reading SSH keys, Keychains, AWS/GnuPG credentials, and browser cookie/login databases
 * 2. Denies ALL file writes outside explicitly permitted workspace & temp directories
 * 3. Denies outbound network access by default unless `allowNetwork` is explicitly true
 */
export function buildMacSeatbeltProfile(opts: {
  writeDirs: string[];
  allowNetwork?: boolean;
}): string {
  const home = os.homedir();
  const denyReadDirs = [
    path.join(home, '.ssh'),
    path.join(home, '.aws'),
    path.join(home, '.gnupg'),
    path.join(home, 'Library', 'Keychains'),
    path.join(home, 'Library', 'Cookies'),
    path.join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'Default', 'Login Data'),
    path.join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'Default', 'Cookies')
  ];

  const allowedWriteDirs = Array.from(
    new Set([
      ...opts.writeDirs.map((d) => path.resolve(d)),
      '/tmp',
      '/private/tmp',
      '/var/folders',
      '/private/var/folders',
      '/dev/null'
    ])
  );

  const lines: string[] = [
    '(version 1)',
    '(allow default)',
    '; Deny reading high-sensitivity credential & keychain paths',
    ...denyReadDirs.map((d) => `(deny file-read* (subpath "${escapeSeatbeltPath(d)}"))`),
    '; Restrict all file writes strictly to the task workspace and temp directories',
    '(deny file-write*)',
    ...allowedWriteDirs.map((d) =>
      d === '/dev/null'
        ? '(allow file-write* (literal "/dev/null"))'
        : `(allow file-write* (subpath "${escapeSeatbeltPath(d)}"))`
    )
  ];

  if (!opts.allowNetwork) {
    lines.push('; Disable outbound network inside code sandbox by default');
    lines.push('(deny network-outbound)');
  }

  return lines.join('\n') + '\n';
}
