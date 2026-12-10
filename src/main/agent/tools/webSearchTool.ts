// High-speed SSRF-safe Web Search, Redirect Unwrapper, Charset-Aware Readability & Parallel URL Fetcher
import { assertSafeOutboundUrl } from '../../security/securityGuard';

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface SearchResultItem {
  title: string;
  url: string;
  snippet: string;
  engine: 'bing' | 'duckduckgo';
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    });
}

/**
 * Unwrap Bing `bing.com/ck/a?...&u=a1<base64url>` and DuckDuckGo `uddg=<encoded>` redirect links
 * into clean direct destination URLs.
 */
export function unwrapSearchRedirectUrl(rawUrl: string): string {
  const cleaned = decodeHtmlEntities((rawUrl || '').trim());
  if (!cleaned) return '';
  const normalized = cleaned.startsWith('//') ? `https:${cleaned}` : cleaned;

  try {
    const parsed = new URL(normalized);
    // Bing click-tracker: ?u=a1<base64url-encoded-url>
    if (/(?:^|\.)bing\.com$/i.test(parsed.hostname) && parsed.pathname.startsWith('/ck/a')) {
      const uParam = parsed.searchParams.get('u');
      if (uParam && uParam.startsWith('a1')) {
        const b64 = uParam.slice(2).replace(/-/g, '+').replace(/_/g, '/');
        const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
        const decoded = Buffer.from(padded, 'base64').toString('utf-8');
        if (/^https?:\/\//i.test(decoded)) return decoded;
      }
    }
    // DuckDuckGo redirect: ?uddg=<encoded-url>
    if (/(?:^|\.)duckduckgo\.com$/i.test(parsed.hostname) && parsed.searchParams.has('uddg')) {
      const uddg = parsed.searchParams.get('uddg') || '';
      if (/^https?:\/\//i.test(uddg)) return uddg;
    }
    return parsed.toString();
  } catch {
    return normalized;
  }
}

function htmlFragmentToMarkdown(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, '')
      .replace(/<svg[\s\S]*?<\/svg>/gi, '')
      .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<nav[\s\S]*?<\/nav>/gi, '')
      .replace(/<footer[\s\S]*?<\/footer>/gi, '')
      .replace(/<aside[\s\S]*?<\/aside>/gi, '')
      .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, '\n# $1\n')
      .replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, '\n## $1\n')
      .replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, '\n### $1\n')
      .replace(/<h4[^>]*>([\s\S]*?)<\/h4>/gi, '\n#### $1\n')
      .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, '\n- $1')
      .replace(/<th[^>]*>([\s\S]*?)<\/th>/gi, ' | $1')
      .replace(/<td[^>]*>([\s\S]*?)<\/td>/gi, ' | $1')
      .replace(/<(p|div|br|tr|section|article|blockquote)[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, '')
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Extract the primary readable article/main content from an HTML document,
 * stripping navigation bars, sidebars, footers, scripts, and ad chrome.
 */
export function extractMainReadableMarkdown(html: string): { title: string; markdown: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '')).trim() : '';

  // Check RSS/Atom feed first
  if (/<(?:rss|feed)\b/i.test(html.slice(0, 600))) {
    const items: string[] = [];
    const entryRe = /<(?:item|entry)\b[\s\S]*?<\/(?:item|entry)>/gi;
    let m: RegExpExecArray | null;
    while ((m = entryRe.exec(html)) !== null && items.length < 15) {
      const block = m[0];
      const t = block.match(/<title[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i)?.[1] || '';
      const linkAttr = block.match(/<link[^>]+href="([^"]+)"/i)?.[1];
      const linkText = block.match(/<link[^>]*>([\s\S]*?)<\/link>/i)?.[1];
      const link = decodeHtmlEntities((linkAttr || linkText || '').trim());
      const desc =
        block.match(/<(?:description|summary)[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/(?:description|summary)>/i)?.[1] ||
        '';
      const cleanTitle = decodeHtmlEntities(t.replace(/<[^>]+>/g, '')).trim();
      const cleanDesc = htmlFragmentToMarkdown(desc).slice(0, 220);
      if (cleanTitle) {
        items.push(`- **${cleanTitle}**${link ? ` (${link})` : ''}${cleanDesc ? `\n  ${cleanDesc}` : ''}`);
      }
    }
    if (items.length > 0) {
      return { title: title || 'RSS/Atom Feed', markdown: items.join('\n') };
    }
  }

  // Prefer <article>, <main>, or role="main" when substantial
  const mainCandidates: string[] = [];
  for (const re of [
    /<article\b[^>]*>([\s\S]*?)<\/article>/gi,
    /<main\b[^>]*>([\s\S]*?)<\/main>/gi,
    /<div[^>]+role=["']main["'][^>]*>([\s\S]*?)<\/div>/gi
  ]) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
      const md = htmlFragmentToMarkdown(m[1]);
      if (md.length >= 160) mainCandidates.push(md);
    }
    if (mainCandidates.length > 0) break;
  }

  if (mainCandidates.length > 0) {
    const best = mainCandidates.sort((a, b) => b.length - a.length)[0];
    return { title, markdown: best };
  }

  // Fallback: strip <header> and extract body
  const body = (html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1] || html).replace(
    /<header[\s\S]*?<\/header>/gi,
    ''
  );
  return { title, markdown: htmlFragmentToMarkdown(body) };
}

/**
 * Decode an HTTP response buffer honoring Content-Type charset or HTML `<meta charset>`
 * (including Chinese `gbk` / `gb18030` / `gb2312` legacy pages).
 */
export function decodeResponseBody(bytes: Uint8Array, contentType = ''): string {
  const headerCharset = contentType.match(/charset=([a-zA-Z0-9_-]+)/i)?.[1]?.toLowerCase();
  const sniffAscii = Buffer.from(bytes.subarray(0, Math.min(2048, bytes.length))).toString('latin1');
  const metaCharset =
    sniffAscii.match(/<meta[^>]+charset=["']?\s*([a-zA-Z0-9_-]+)/i)?.[1]?.toLowerCase() ||
    sniffAscii.match(/content=["'][^"']*charset=([a-zA-Z0-9_-]+)/i)?.[1]?.toLowerCase();

  let encoding = headerCharset || metaCharset || 'utf-8';
  if (encoding === 'gb2312' || encoding === 'gbk') encoding = 'gb18030';

  try {
    return new TextDecoder(encoding, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

export function parseBingResults(html: string, limit = 8): SearchResultItem[] {
  const results: SearchResultItem[] = [];
  const seen = new Set<string>();
  const blockRegex = /<li class="b_algo"[\s\S]*?<\/li>/gi;
  let blockMatch: RegExpExecArray | null;

  while ((blockMatch = blockRegex.exec(html)) !== null && results.length < limit) {
    const block = blockMatch[0];
    const aMatch = block.match(/<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!aMatch) continue;
    const url = unwrapSearchRedirectUrl(aMatch[1]);
    const title = decodeHtmlEntities(aMatch[2].replace(/<[^>]+>/g, '')).trim();
    const pMatch = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    const snippet = pMatch ? decodeHtmlEntities(pMatch[1].replace(/<[^>]+>/g, '')).trim() : '';
    if (!/^https?:\/\//i.test(url) || !title || seen.has(url)) continue;
    seen.add(url);
    results.push({ title, url, snippet, engine: 'bing' });
  }
  return results;
}

export function parseDuckDuckGoResults(html: string, limit = 8): SearchResultItem[] {
  const results: SearchResultItem[] = [];
  const seen = new Set<string>();
  const blockRegex = /<div[^>]+class="[^"]*result__body[^"]*"[\s\S]*?<\/div>\s*<\/div>/gi;
  const blocks = html.match(blockRegex) || [];

  // Fallback simpler anchor pairing if DDG Lite markup differs
  if (blocks.length === 0) {
    const linkRe = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    let m: RegExpExecArray | null;
    while ((m = linkRe.exec(html)) !== null && results.length < limit) {
      const url = unwrapSearchRedirectUrl(m[1]);
      const title = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, '')).trim();
      if (!/^https?:\/\//i.test(url) || !title || seen.has(url)) continue;
      seen.add(url);
      results.push({ title, url, snippet: '', engine: 'duckduckgo' });
    }
    return results;
  }

  for (const block of blocks) {
    if (results.length >= limit) break;
    const aMatch = block.match(/<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!aMatch) continue;
    const url = unwrapSearchRedirectUrl(aMatch[1]);
    const title = decodeHtmlEntities(aMatch[2].replace(/<[^>]+>/g, '')).trim();
    const sMatch = block.match(/<(?:a|div)[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/i);
    const snippet = sMatch ? decodeHtmlEntities(sMatch[1].replace(/<[^>]+>/g, '')).trim() : '';
    if (!/^https?:\/\//i.test(url) || !title || seen.has(url)) continue;
    seen.add(url);
    results.push({ title, url, snippet, engine: 'duckduckgo' });
  }
  return results;
}

function formatSearchResults(query: string, items: SearchResultItem[]): string {
  return [
    `🌐 极速联网搜索「${query}」命中 ${items.length} 条结果（已自动解包直达链接）：`,
    ...items.map(
      (r, idx) =>
        `${idx + 1}. **${r.title}**\n   - 链接: ${r.url}\n   - 摘要: ${r.snippet || '(无摘要)'}`
    )
  ].join('\n\n');
}

export async function fastWebSearch(query: string): Promise<string> {
  const q = query.trim();
  if (!q) return '搜索词不能为空';

  // Engine 1: Bing (Global / CN fallback)
  for (const host of ['https://www.bing.com', 'https://cn.bing.com']) {
    try {
      const bingUrl = `${host}/search?q=${encodeURIComponent(q)}&count=8`;
      const resp = await fetch(bingUrl, {
        headers: {
          'User-Agent': BROWSER_UA,
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
        },
        signal: AbortSignal.timeout(7000)
      });
      if (!resp.ok) continue;
      const html = await resp.text();
      const results = parseBingResults(html, 8);
      if (results.length > 0) {
        return formatSearchResults(q, results);
      }
    } catch {}
  }

  // Engine 2: DuckDuckGo HTML structured fallback
  try {
    const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`;
    const resp = await fetch(ddgUrl, {
      headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' },
      signal: AbortSignal.timeout(8000)
    });
    const html = await resp.text();
    const structured = parseDuckDuckGoResults(html, 8);
    if (structured.length > 0) {
      return formatSearchResults(q, structured);
    }
    const cleaned = htmlFragmentToMarkdown(html).slice(0, 3500);
    return `🌐 联网检索摘要：\n${cleaned}`;
  } catch (e: any) {
    return `联网检索超时（可改用 browser_control 访问网页）：${e?.message || String(e)}`;
  }
}

export async function fastReadWebUrl(
  url: string,
  opts?: { allowLoopback?: boolean; maxChars?: number }
): Promise<string> {
  if (!/^https?:\/\//i.test(url)) return `无效的 HTTP/HTTPS 链接：${url}`;
  const maxChars = Math.max(1000, Math.min(16_000, opts?.maxChars ?? 8000));
  try {
    const safeUrl = await assertSafeOutboundUrl(url, {
      allowLoopback: Boolean(opts?.allowLoopback),
      allowPrivateLan: false
    });
    const resp = await fetch(safeUrl.toString(), {
      headers: {
        'User-Agent': BROWSER_UA,
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        Accept: 'text/html,application/xhtml+xml,application/xml,application/json,text/plain;q=0.9,*/*;q=0.8'
      },
      signal: AbortSignal.timeout(9000)
    });

    const contentType = resp.headers.get('content-type') || '';
    const bytes = new Uint8Array(await resp.arrayBuffer());
    const raw = decodeResponseBody(bytes, contentType);

    if (contentType.includes('json') || contentType.includes('text/plain')) {
      return `📄 读取 URL (${safeUrl.toString()}) 内容：\n${raw.slice(0, maxChars)}`;
    }
    const { title, markdown } = extractMainReadableMarkdown(raw);
    return `📄 网页标题：${title || safeUrl.toString()}\n🔗 链接：${safeUrl.toString()}\n\n${markdown.slice(0, maxChars)}`;
  } catch (e: any) {
    return `读取网页失败（若为内网/安全拦截或动态页面请改用 browser_control）：${e?.message || String(e)}`;
  }
}

/**
 * Concurrently fetch and extract readable Markdown from 2–5 URLs in parallel,
 * slashing multi-source research latency by 3×–4×.
 */
export async function fastReadWebUrls(
  urls: string[],
  opts?: { allowLoopback?: boolean; maxCharsPerUrl?: number }
): Promise<string> {
  const unique = [...new Set(urls.map((u) => String(u || '').trim()).filter(Boolean))].slice(0, 5);
  if (unique.length === 0) return '请提供至少 1 个有效的 HTTP/HTTPS 链接数组 urls。';
  const perLimit = opts?.maxCharsPerUrl ?? Math.max(1800, Math.floor(11_000 / unique.length));

  const settled = await Promise.all(
    unique.map(async (u, idx) => {
      const content = await fastReadWebUrl(u, {
        allowLoopback: opts?.allowLoopback,
        maxChars: perLimit
      });
      return `### [${idx + 1}/${unique.length}] ${u}\n${content}`;
    })
  );

  return `📚 已并行抓取 ${unique.length} 个网页正文：\n\n${settled.join('\n\n---\n\n')}`;
}
