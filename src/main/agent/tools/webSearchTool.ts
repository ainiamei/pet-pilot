// Lightweight high-speed Web Search & Readable Markdown URL Fetcher (zero browser window overhead!)

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function htmlToCleanMarkdown(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<nav[\s\S]*?<\/nav>/gi, '')
      .replace(/<footer[\s\S]*?<\/footer>/gi, '')
      .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, '\n# $1\n')
      .replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, '\n## $1\n')
      .replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, '\n### $1\n')
      .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, '\n- $1')
      .replace(/<(p|div|br|tr)[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, '')
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function fastWebSearch(query: string): Promise<string> {
  const q = query.trim();
  if (!q) return '搜索词不能为空';

  try {
    const bingUrl = `https://www.bing.com/search?q=${encodeURIComponent(q)}&count=8`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 7000);
    const resp = await fetch(bingUrl, {
      headers: {
        'User-Agent': BROWSER_UA,
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
      },
      signal: ctrl.signal
    });
    clearTimeout(timer);

    const html = await resp.text();
    const results: Array<{ title: string; url: string; snippet: string }> = [];

    const blockRegex = /<li class="b_algo"[\s\S]*?<\/li>/gi;
    let blockMatch: RegExpExecArray | null;
    while ((blockMatch = blockRegex.exec(html)) !== null && results.length < 8) {
      const block = blockMatch[0];
      const aMatch = block.match(/<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
      if (!aMatch) continue;
      const href = decodeHtmlEntities(aMatch[1]);
      const title = decodeHtmlEntities(aMatch[2].replace(/<[^>]+>/g, '')).trim();
      const pMatch = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
      const snippet = pMatch
        ? decodeHtmlEntities(pMatch[1].replace(/<[^>]+>/g, '')).trim()
        : '';
      if (href.startsWith('http') && title) {
        results.push({ title, url: href, snippet });
      }
    }

    if (results.length > 0) {
      return [
        `🌐 极速联网搜索「${q}」命中 ${results.length} 条结果：`,
        ...results.map(
          (r, idx) => `${idx + 1}. **${r.title}**\n   - 链接: ${r.url}\n   - 摘要: ${r.snippet || '(无摘要)'}`
        )
      ].join('\n\n');
    }
  } catch {}

  // Fallback to DuckDuckGo HTML lite
  try {
    const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`;
    const resp = await fetch(ddgUrl, { headers: { 'User-Agent': BROWSER_UA } });
    const html = await resp.text();
    const cleaned = htmlToCleanMarkdown(html).slice(0, 3500);
    return `🌐 联网检索摘要：\n${cleaned}`;
  } catch (e: any) {
    return `联网检索超时（可改用 browser_control 访问网页）：${e?.message || String(e)}`;
  }
}

export async function fastReadWebUrl(url: string): Promise<string> {
  if (!/^https?:\/\//i.test(url)) return `无效的 HTTP/HTTPS 链接：${url}`;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const resp = await fetch(url, {
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8'
      },
      signal: ctrl.signal
    });
    clearTimeout(timer);

    const contentType = resp.headers.get('content-type') || '';
    const raw = await resp.text();
    if (contentType.includes('json') || contentType.includes('plain')) {
      return `📄 读取 URL (${url}) 内容：\n${raw.slice(0, 8000)}`;
    }
    const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).trim() : url;
    const md = htmlToCleanMarkdown(raw).slice(0, 8000);
    return `📄 网页标题：${title}\n🔗 链接：${url}\n\n${md}`;
  } catch (e: any) {
    return `读取网页失败（若为动态渲染页面请改用 browser_control）：${e?.message || String(e)}`;
  }
}
