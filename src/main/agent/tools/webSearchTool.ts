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

const WMO_WEATHER_ZH: Record<number, string> = {
  0: '晴',
  1: '大部晴朗',
  2: '局部多云',
  3: '阴',
  45: '雾',
  48: '冻雾',
  51: '小毛毛雨',
  53: '中等毛毛雨',
  55: '强毛毛雨',
  56: '轻冻毛毛雨',
  57: '强冻毛毛雨',
  61: '小雨',
  63: '中雨',
  65: '大雨',
  66: '小冻雨',
  67: '强冻雨',
  71: '小雪',
  73: '中雪',
  75: '大雪',
  77: '雪粒',
  80: '阵雨',
  81: '中阵雨',
  82: '强阵雨',
  85: '小阵雪',
  86: '大阵雪',
  95: '雷阵雨',
  96: '雷阵雨伴小冰雹',
  99: '雷阵雨伴强冰雹'
};

/**
 * Extracts a city name when the user query is asking for live weather
 * (e.g. "今天上海天气怎么样", "上海的天气如何", "北京明天天气", "weather in Tokyo").
 */
export function extractWeatherCityFromQuery(query: string): string | null {
  const q = query.trim();
  if (!/(?:天气|气温|温度|下雨|下雪|weather|forecast)/i.test(q)) return null;
  if (/(?:写一个|写个|编写|开发|实现|组件|卡片|代码|接口|API|React|Vue|HTML|CSS|Python|脚本|画一|生成|设计|页面)/i.test(q)) {
    return null;
  }

  // English patterns first: "weather in Shanghai" / "Tokyo weather"
  const enIn = /weather\s+(?:in|for|of)\s+([A-Za-z][A-Za-z\s-]{1,30})/i.exec(q);
  if (enIn) return enIn[1].trim();
  const enPre = /^([A-Za-z][A-Za-z\s-]{1,30})\s+(?:today\s+)?weather\b/i.exec(q);
  if (enPre) return enPre[1].trim();

  // Chinese pattern: [时间词]? [城市名] [时间词]? [的]? 天气...
  const zhCleaned = q
    .replace(/^(?:请问|帮我查一下|查一下|查询|查|告诉我|看看)\s*/u, '')
    .replace(/(?:今天|今日|明天|明日|后天|现在|实时|目前|最近|未来几天|这周|本周|今明两天)/gu, ' ')
    .replace(/(?:的)?(?:实时)?(?:天气预报|天气情况|天气怎么样|天气如何|天气|气温|温度|下不下雨|会下雨吗)[\s?？!！。,.，]*$/u, '')
    .replace(/^(?:天气预报|天气|气温)\s*/u, '')
    .replace(/[?？!！。,.，]+/g, ' ')
    .trim();
  if (zhCleaned && zhCleaned.length >= 2 && zhCleaned.length <= 24 && !/(?:预报|怎么样|如何|什么|为什么|weather|forecast)/i.test(zhCleaned)) {
    return zhCleaned.replace(/市$/, '') || zhCleaned;
  }
  return null;
}

/**
 * Queries Open-Meteo's zero-key global Geocoding + Forecast APIs to return accurate,
 * noise-free live weather & 3-day forecast without vulnerable HTML scraping.
 */
export async function fetchLiveWeatherReport(
  city: string,
  fetchImpl: typeof fetch = fetch
): Promise<string | null> {
  const cleanCity = city.trim();
  if (!cleanCity) return null;
  try {
    const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(cleanCity)}&count=1&language=zh`;
    const geoRes = await fetchImpl(geoUrl, {
      headers: { 'User-Agent': BROWSER_UA },
      signal: AbortSignal.timeout(5500)
    });
    if (!geoRes.ok) return null;
    const geoData = (await geoRes.json()) as {
      results?: Array<{ name?: string; admin1?: string; country?: string; latitude?: number; longitude?: number }>;
    };
    const loc = geoData.results?.[0];
    if (!loc || typeof loc.latitude !== 'number' || typeof loc.longitude !== 'number') return null;

    const forecastUrl =
      `https://api.open-meteo.com/v1/forecast?latitude=${loc.latitude}&longitude=${loc.longitude}` +
      `&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m` +
      `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max` +
      `&timezone=auto&forecast_days=3`;
    const wxRes = await fetchImpl(forecastUrl, {
      headers: { 'User-Agent': BROWSER_UA },
      signal: AbortSignal.timeout(5500)
    });
    if (!wxRes.ok) return null;
    const wx = (await wxRes.json()) as any;
    const cur = wx?.current;
    if (!cur || typeof cur.temperature_2m !== 'number') return null;

    const place = [loc.country, loc.admin1 && loc.admin1 !== loc.name ? loc.admin1 : '', loc.name || cleanCity]
      .filter(Boolean)
      .join(' · ');
    const curDesc = WMO_WEATHER_ZH[Number(cur.weather_code)] || `天气码 ${cur.weather_code}`;
    const lines = [
      `🌤️ 实时气象数据（来源：Open-Meteo 官方气象接口 · ${place}）`,
      `- 观测时间：${cur.time || '当前'}`,
      `- 实时天气：${curDesc}，当前气温 ${cur.temperature_2m}°C（体感 ${cur.apparent_temperature}°C）`,
      `- 相对湿度：${cur.relative_humidity_2m}%｜风速：${cur.wind_speed_10m} km/h`
    ];

    const daily = wx?.daily;
    if (Array.isArray(daily?.time) && daily.time.length > 0) {
      lines.push('- 未来 3 天预报：');
      for (let i = 0; i < Math.min(3, daily.time.length); i++) {
        const dDesc = WMO_WEATHER_ZH[Number(daily.weather_code?.[i])] || '多云';
        const minT = daily.temperature_2m_min?.[i];
        const maxT = daily.temperature_2m_max?.[i];
        const pop = daily.precipitation_probability_max?.[i];
        const popStr = typeof pop === 'number' ? `，降水概率 ${pop}%` : '';
        lines.push(`  · ${daily.time[i]}：${dDesc}，${minT}°C ~ ${maxT}°C${popStr}`);
      }
    }
    return lines.join('\n');
  } catch {
    return null;
  }
}

/**
 * Detects anti-bot poisoned SERP pages (e.g. Bing returning completely unrelated TV shows
 * for a Chinese weather query) by checking whether top results share any meaningful token with the query.
 */
export function isPoisonedSerpResult(query: string, items: SearchResultItem[]): boolean {
  if (items.length === 0) return true;
  const q = query.trim().toLowerCase();
  const tokens: string[] = [];
  // Extract ASCII words (>=2 chars)
  for (const m of q.matchAll(/[a-z0-9]{2,}/g)) tokens.push(m[0]);
  // Extract 2-char CJK bigrams (excluding generic stop words)
  const stopBigrams = new Set(['今天', '明天', '怎么', '么样', '如何', '什么', '一下', '请问', '知道']);
  const cjkRuns = q.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  for (const run of cjkRuns) {
    for (let i = 0; i <= run.length - 2; i++) {
      const bi = run.slice(i, i + 2);
      if (!stopBigrams.has(bi)) tokens.push(bi);
    }
  }
  if (tokens.length === 0) return false;
  const corpus = items
    .slice(0, 5)
    .map((r) => `${r.title} ${r.snippet}`.toLowerCase())
    .join('\n');
  const meaningful = [...new Set(tokens.filter(token => !/^(?:19|20)\d{2}$|^(?:the|and|latest|new|of|for|in|to|最新|近期|当前)$/iu.test(token)))];
  if (!meaningful.length) return !tokens.some(token => corpus.includes(token));
  const hits = meaningful.filter(token => corpus.includes(token));
  return hits.length < Math.min(2, Math.ceil(meaningful.length / 3));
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

  // Fast-path 0: Live structured Weather API (Open-Meteo) — zero scraping noise, immune to Bing anti-bot!
  const weatherCity = extractWeatherCityFromQuery(q);
  if (weatherCity) {
    const liveWeather = await fetchLiveWeatherReport(weatherCity);
    if (liveWeather) {
      return liveWeather;
    }
  }

  // Engine 1: Bing (Global / CN fallback) with Anti-Bot SERP relevance guard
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
      if (results.length > 0 && !isPoisonedSerpResult(q, results)) {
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
    if (structured.length > 0 && !isPoisonedSerpResult(q, structured)) {
      return formatSearchResults(q, structured);
    }
    if (structured.length || !resp.ok || /captcha|anomaly-modal|complete the following challenge|bots use DuckDuckGo/i.test(html)) {
      return '检索未返回相关的可用网页，不能把验证页面或无关摘要作为依据。';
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
