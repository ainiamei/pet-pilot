import { DOMParser } from '@xmldom/xmldom';

export interface Publication {
  title: string;
  url: string;
  snippet: string;
  published: string;
}
const feeds = ['https://openai.com/news/rss.xml', 'https://blog.google/innovation-and-ai/technology/ai/rss/'];
const languageModels =
  /(?:大模型|语言模型|生成式\s*AI|智能体|多模态|人工智能|\b(?:LLMs?|GPT|Gemini|OpenAI|AI agents?|large language models?)\b)/iu;

function relevant(query: string, entry: string) {
  if (
    !languageModels.test(query) ||
    /医疗|医学|教育|金融|市场|规模|国内|中国|融资|定价|价格|商业化|政策|报告下载|开源|本地部署|端侧|榜单|评测|营收/.test(
      query
    )
  )
    return false;
  if (
    /(?:hiring|internship|policy|partnership|shopping|sonnet|cyber|security|tips and prompts|games? development|acquisition|investment|\bads|summit|recap|news roundup|gift|shopping|sponsorship|holiday)\b/i.test(
      entry
    )
  )
    return false;
  const terms = [
    ...query.matchAll(
      /(?:GPT[-.\d]*|Gemini|OpenAI|Codex|Claude|DeepSeek|Qwen|Llama|Anthropic|Kimi|Mistral|GLM)\b/gi
    )
  ];
  if (terms.length && !terms.some(([term]) => entry.toLowerCase().includes(term.toLowerCase()))) return false;
  if (/多模态/.test(query)) return /multimodal|vision|audio|video/i.test(entry);
  if (/智能体|agents?\b/i.test(query)) return /agent|codex|computer use/i.test(entry);
  if (/推理加速|推理效率/.test(query)) return /inference|latency/i.test(entry);
  return /\b(?:GPT[-\d]|Gemini|LLMs?|multimodal|reasoning|agents?|agentic|computer use|inference|language model)/i.test(
    entry
  );
}

export function parseFeed(xml: string, host: string, query: string, now = Date.now()): Publication[] {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) return [];
  const feed = new DOMParser({
    onError: () => {
      throw Error('资料格式无效');
    }
  }).parseFromString(xml, 'application/xml');
  const entries: Publication[] = [];
  for (const item of Array.from(feed.getElementsByTagName('item'))) {
    const read = (name: string) =>
      (item.getElementsByTagName(name)[0]?.textContent ?? '')
        .replace(/<[^>]*>/g, ' ')
        .replace(/\s+/gu, ' ')
        .trim();
    const title = read('title'),
      snippet = read('description'),
      url = read('link');
    const time = Date.parse(read('pubDate'));
    if (
      !Number.isFinite(time) ||
      time > now ||
      now - time > 120 * 86400000 ||
      !title ||
      title.length > 180 ||
      snippet.length < 36 ||
      !relevant(query, title + ' ' + snippet)
    )
      continue;
    try {
      const link = new URL(url);
      if (
        link.protocol !== 'https:' ||
        link.host !== host ||
        link.username ||
        link.password ||
        link.href.length > 350
      )
        continue;
      entries.push({
        title,
        url: link.href,
        snippet: snippet.slice(0, 480),
        published: new Date(time).toISOString().slice(0, 10)
      });
    } catch {
      continue;
    }
  }
  const rank = (item: Publication) =>
    Number(
      /(?:introducing|live-|reasoning|agent|inference|multimodal|benchmark|model|agentic)/i.test(item.title)
    ) *
      2 +
    Number(/(?:GPT|Gemini|Codex|agent|inference|model|reasoning)/i.test(item.snippet));
  return entries.sort((a, b) => rank(b) - rank(a) || b.published.localeCompare(a.published)).slice(0, 6);
}

async function loadFeed(url: string, query: string, signal: AbortSignal) {
  const response = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(7500)])
  });
  if (!response.ok || !response.body) return [];
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 2_000_000) return [];
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return parseFeed(Buffer.concat(chunks).toString('utf8'), new URL(url).host, query);
}

/** Query stays local. Only publisher-owned links from the dated feeds are eligible. */
export async function recentPublications(query: string, signal: AbortSignal) {
  if (!languageModels.test(query)) return [];
  const lists = await Promise.all(feeds.map((url) => loadFeed(url, query, signal).catch(() => [])));
  signal.throwIfAborted();
  const unique = new Map<string, Publication>();
  for (let index = 0; index < 6; index++)
    for (const items of lists) {
      const entry = items[index];
      if (entry) unique.set(entry.url, entry);
    }
  return Array.from(unique.values()).slice(0, 8);
}
