import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import ipaddr from 'ipaddr.js';

const userAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';

export function canonicalResearchUrl(input: string): string | undefined {
  try {
    const url = new URL(input);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        (url.port && !['80', '443'].includes(url.port))) return;
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|fbclid$|gclid$|msclkid$|ref_src$)/i.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    return url.href;
  } catch { return; }
}

export function isPublicResearchAddress(address: string): boolean {
  try { return ipaddr.process(address).range() === 'unicast'; }
  catch { return false; }
}

async function resolvePublicRoute(target: URL, signal: AbortSignal) {
  const host = target.hostname.replace(/^\[|\]$/g, '');
  const labels = await lookup(host, { all: true });
  signal.throwIfAborted();
  if (labels.length && labels.every((entry) => isPublicResearchAddress(entry.address))) return labels[0];

  // Some VPNs synthesize benchmark-range IPs for public names. Keep their TLS
  // route only after an independent public DNS answer confirms the hostname.
  if (target.protocol === 'https:' && !ipaddr.isValid(host) && host.includes('.') &&
      labels.length && labels.every((entry) => /^198\.(18|19)\./.test(entry.address))) {
    const dnsUrl = new URL('https://dns.google/resolve');
    dnsUrl.searchParams.set('name', host);
    dnsUrl.searchParams.set('type', 'A');
    dnsUrl.searchParams.set('edns_client_subnet', '0.0.0.0/0');
    const response = await fetch(dnsUrl, { signal, redirect: 'error' });
    if (response.ok) {
      const answer = await response.json() as { Status?: number; Answer?: Array<{ type: number; data: string }> };
      const addresses = answer.Answer?.filter((record) => record.type === 1).map((record) => record.data) ?? [];
      if (answer.Status === 0 && addresses.length && addresses.every(isPublicResearchAddress)) return labels[0];
    }
  }
  throw new Error('研究来源必须位于公网。');
}

/** Pin the connection to a checked public address. Redirects are checked independently. */
async function readPublic(input: string, outerSignal: AbortSignal, limit = 800_000, direct = false) {
  const signal = AbortSignal.any([outerSignal, AbortSignal.timeout(11000)]);
  let url = input;
  for (let redirects = 0; redirects <= 4; redirects++) {
    const canonical = canonicalResearchUrl(url);
    if (!canonical) throw new Error('该来源的链接协议或端口不受支持。');
    const target = new URL(direct ? url : canonical);
    target.hash = '';
    const pinned = await resolvePublicRoute(target, signal);
    const result = await new Promise<{ body?: Buffer; type?:string; redirect?: string; truncated?:boolean }>((resolve, reject) => {
      const api = target.protocol === 'https:' ? https : http;
      const request = api.get(target, {
        signal, family: pinned.family, headers: {
          'User-Agent': userAgent, Accept: direct ? 'text/html,text/plain,application/json,application/pdf,*/*;q=0.2' : 'text/html,application/xhtml+xml,application/rss+xml,application/xml,text/plain;q=0.9'
        },
        lookup: (_hostname, _options, callback) => callback(null, pinned.address, pinned.family)
      }, (response) => {
        response.once('error', reject);
        const status = response.statusCode ?? 500;
        if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
          response.destroy();
          resolve({ redirect: response.headers.location });
          return;
        }
        const type = response.headers['content-type'] ?? '';
        if (status < 200 || status >= 300 ||
            !/^(text\/|application\/(?:rss\+xml|xml|xhtml\+xml|json|[\w.-]+\+json)\b)/i.test(type) &&
            !(direct && /^application\/pdf\b/i.test(type))) {
          response.destroy();
          reject(new Error([401, 403].includes(status) ? '该链接需要登录或访问授权。' : '来源不可读取或正文格式不受支持。'));
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on('data', (chunk: Buffer) => {
          const remaining = limit - bytes;
          if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
          bytes += chunk.length;
          if (bytes > limit) {
            resolve({ body: Buffer.concat(chunks), type, truncated: true });
            response.destroy();
          }
        });
        response.once('end', () => resolve({ body: Buffer.concat(chunks), type }));
      });
      request.once('error', reject);
    });
    if (result.body !== undefined) {
      const type = result.type ?? '';
      const pdf = /^application\/pdf\b/i.test(type) ? result.body : undefined;
      const charset = /charset=["']?([\w-]+)/i.exec(type)?.[1] || 'utf-8';
      let body = '';
      if (!pdf) {
        try { body = new TextDecoder(charset).decode(result.body); }
        catch { body = result.body.toString('utf8'); }
      }
      return { url: target.href, body, pdf, type, truncated: Boolean(result.truncated) };
    }
    url = new URL(result.redirect ?? '', target).href;
  }
  throw new Error('研究来源重定向过多。');
}

function decode(value: string): string {
  return value.replace(/&#(x[\da-f]+|\d+);|&(amp|lt|gt|quot|apos|nbsp);/gi, (_, numeric: string, named: string) => {
    if (numeric) {
      const point = numeric.startsWith('x') ? parseInt(numeric.slice(1), 16) : Number(numeric);
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : ' ';
    }
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' } as Record<string, string>)[named.toLowerCase()];
  });
}

function cleanHtml(body: string) {
  return decode(body.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style|nav|footer|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/?[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

export async function readLinkedPage(url: string, signal: AbortSignal) {
  const page = await readPublic(url, signal, 6 * 1024 * 1024, true);
  if (page.pdf && page.truncated) throw Error('PDF 超过 6 MB，请下载后添加为附件。');
  const html = /html|xml/i.test(page.type);
  const article = html && page.body.match(/<(main|article)\b[^>]*>([\s\S]*?)<\/\1>/i)?.[2];
  if (html && !article && /<input\b[^>]{0,512}\btype\s*=\s*["']?password/i.test(page.body))
    throw Error('该链接需要登录或访问授权。');
  const text = html ? cleanHtml(article || page.body) : page.body.trim();
  return { text, url: page.url, pdf: page.pdf, truncated: page.truncated };
}

export async function searchResearchWeb(query: string, signal: AbortSignal): Promise<string[]> {
  try {
    const rss = await readPublic('https://www.bing.com/search?format=rss&q=' + encodeURIComponent(query), signal);
    const links = [...rss.body.matchAll(/<item\b[^>]*>[\s\S]*?<link>([^<]+)<\/link>[\s\S]*?<\/item>/gi)]
      .map((match) => decode(match[1].trim())).filter((link) => canonicalResearchUrl(link));
    if (links.length) return links.slice(0, 12);
  } catch { signal.throwIfAborted(); }
  const html = await readPublic('https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query), signal);
  return [...html.body.matchAll(/<a\s[^>]*class=["'][^"']*result__a[^"']*["'][^>]*href=["']([^"']+)/gi)].flatMap((hit) => {
    try {
      const link = new URL(decode(hit[1]), html.url);
      return [link.searchParams.get('uddg') || link.href];
    } catch { return []; }
  }).slice(0, 12);
}

export async function readResearchSource(url: string, signal: AbortSignal) {
  const page = await readPublic(url, signal);
  const title = cleanHtml(page.body.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] || new URL(page.url).hostname).slice(0, 180);
  const article = page.body.match(/<(?:main|article)\b[^>]*>([\s\S]*?)<\/(?:main|article)>/i)?.[1] || page.body;
  const text = cleanHtml(article).slice(0, 16_000);
  if (text.length < 160) throw new Error('网页可读正文不足。');
  return { url: page.url, title, text };
}
