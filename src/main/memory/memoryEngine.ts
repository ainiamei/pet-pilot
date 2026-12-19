import { randomUUID } from 'node:crypto';
import type { MemoryItem } from '../../shared/types';
import { durableStatements } from './memoryIntent';

const categories = new Set<MemoryItem['category']>(['preference', 'contact', 'path', 'workflow', 'fact']);
const secret = /\b(?:sk|rk|pk)-(?:[a-z0-9_-]{4,})|\bBearer\s+[a-z0-9._~-]+|__KEYCHAIN_ENC__:|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:api[\s_-]*key|password|passwd|密码|密钥|验证码|银行卡号|身份证号)\s*(?:(?:是|为|改成|改为)\s*|[:=：]\s*)?[^\s。，,;]{2,}|(?<!\d)(?:\d{17}[\dXx]|(?:\d[ -]?){12,18}\d)(?!\d)/i;
const tokenLimit = 1200;
const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
const blank = /^(?:的|是|我|请|改|给|需要|使用|the|a|for|to|my|is)$/i;
const related: Record<string, string> = {
  文件夹: '路径', 目录: '路径', folder: '路径', directory: '路径', path: '路径',
  format: '格式', 格式: '格式', 模板: '格式', template: '格式',
  slides: '演示', pptx: '演示', powerpoint: '演示', 幻灯片: '演示', 演示文稿: '演示',
  mail: '邮件', email: '邮件', 邮箱: '邮件', 电子邮件: '邮件', preference: '偏好'
};

type Candidate = Pick<MemoryItem, 'category' | 'content' | 'subjectKey' | 'confidence'>;

export function containsMemorySecret(text: string): boolean { return secret.test(text.normalize('NFKC')); }

export function memoryStatements(input: string) {
  if (input.length < 5 || input.length > 3000 || containsMemorySecret(input)) return [];
  return durableStatements(input);
}

export function hasMemoryIntent(input: string): boolean {
  return memoryStatements(input).length > 0;
}

function words(text: string) {
  return [...segmenter.segment(text.normalize('NFKC').toLowerCase())]
    .filter(({ isWordLike, segment }) => isWordLike && !blank.test(segment))
    .map(({ segment }) => related[segment] ?? segment);
}

function embedding(text: string) {
  const vector = Array<number>(96).fill(0);
  const tokens = words(text);
  const add = (token: string, weight: number) => {
    let hash = 2166136261;
    for (const char of token) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619);
    vector[(hash >>> 0) % vector.length] += (hash & 256) ? weight : -weight;
  };
  for (const token of tokens) {
    add(token, 1);
    if (token.length >= 4) for (let index = 0; index <= token.length - 3; index++) add(token.slice(index, index + 3), 0.25);
  }
  const norm = Math.hypot(...vector) || 1;
  return vector.map((value) => Number((value / norm).toFixed(4)));
}

function similarity(a: number[], b: number[]) {
  return a.reduce((sum, value, index) => sum + value * (b[index] ?? 0), 0);
}

export function extractPathMemory(userText: string): Candidate | undefined {
  const statements = memoryStatements(userText);
  if (statements.length !== 1) return;
  const [input] = statements;
  const path = input.match(/(?:`([^`]+)`|((?:~\/|\/|[a-z]:[\\/])[^\s，。；,;!?"'）)]+))/i);
  const value = path?.[1] || path?.[2];
  if (!path || !value || !/^(?:~\/|\/|[a-z]:[\\/])/i.test(value)) return;
  const topic = input.slice(0, path.index).replace(/^(?:请|记住|以后|今后|往后|我(?:的)?|默认|请记住|[:：\s])+/, '')
    .replace(/(?:默认|统一|一直|长期|始终|输出|归档|存放|保存|目录|路径|文件夹|改|更改|移|换|设|到|在|为|成|用|[:：\s])+$/gu, '').trim();
  if (topic.length < 2 || topic.length > 60 || !/^(?:[\p{L}\p{N}._ -])+$/u.test(topic)) return;
  return { category: 'path', subjectKey: `path.${topic.toLowerCase()}`, content: `${topic}路径为 ${value}`, confidence: 1 };
}

export function extractModelMemories(raw: string, userText: string): Candidate[] {
  const statements = memoryStatements(userText);
  if (!statements.length) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw.match(/\[[\s\S]*\]/)?.[0] ?? '[]'); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  return parsed.slice(0, 4).flatMap((value) => {
    if (!value || !categories.has(value.category) || typeof value.quote !== 'string' || value.quote.length > 500 ||
        !value.quote.trim() || !statements.some(text => text.includes(value.quote)) || containsMemorySecret(value.quote) ||
        typeof value.subjectKey !== 'string' || !/^[\p{L}\p{N}_.-]{2,60}$/u.test(value.subjectKey) ||
        typeof value.confidence !== 'number' || value.confidence < 0.82 || value.confidence > 1) return [];
    return [{ category: value.category, subjectKey: `${value.category}.${value.subjectKey.toLowerCase()}`,
      content: value.quote.trim(), confidence: value.confidence }];
  });
}

export function reconcileMemories(items: MemoryItem[], candidates: Candidate[], sessionId: string, at: number): MemoryItem[] {
  let result = items;
  for (const candidate of candidates) {
    if (containsMemorySecret(candidate.content)) continue;
    const active = result.filter((item) => !item.supersededBy && item.category === candidate.category);
    if (active.some((item) => item.content === candidate.content)) continue;
    const vector = embedding(candidate.content);
    const byKey = active.filter((item) => (item.subjectKey ?? (item.category === 'path' ? extractPathMemory(item.content)?.subjectKey : undefined)) === candidate.subjectKey);
    const similar = active.filter((item) => item.sourceSessionId && !item.subjectKey &&
      similarity(item.embedding ?? embedding(item.content), vector) >= 0.91);
    const prior = byKey.length ? byKey : similar.length === 1 ? similar : [];
    if (prior.some((item) => item.updatedAt > at)) continue;
    const record = { ...candidate, id: `mem_${randomUUID()}`, updatedAt: at, source: '自动学习',
      sourceSessionId: sessionId, hitCount: 0, embedding: vector };
    const previous = new Set(prior.map(({ id }) => id));
    result = [record, ...result.map((item) => previous.has(item.id) ? { ...item, supersededBy: record.id } : item)];
  }
  return result;
}

export function restoreMemory(items: MemoryItem[], id: string): MemoryItem[] {
  const previous = items.find((item) => item.id === id && item.supersededBy);
  if (!previous) return items;
  const replacement = items.find((item) => item.id === previous.supersededBy && !item.supersededBy);
  const current = items.find((item) => !item.supersededBy && previous.subjectKey && item.subjectKey === previous.subjectKey) ?? replacement;
  return items.map((item) => {
    if (item.id === id) return { ...item, supersededBy: undefined, updatedAt: Date.now() };
    if (item.id === current?.id) return { ...item, supersededBy: id };
    return item;
  });
}

export function recallMemory(items: MemoryItem[], input: string) {
  const active = items.filter((item) => !item.supersededBy && !containsMemorySecret(item.content));
  const query = [...new Set(words(input))].slice(0, 100);
  const docs = active.map((item) => ({ item, terms: words(item.content) }));
  const averageLength = docs.reduce((sum, { terms }) => sum + terms.length, 0) / (docs.length || 1) || 1;
  const idf = new Map(query.map((term) => [term, Math.log(1 + (docs.length + 0.5) /
    (docs.filter(({ terms }) => terms.includes(term)).length + 0.5))]));
  const vector = embedding(input);
  const ranked = docs.map(({ item, terms }) => {
    const bm25 = query.reduce((score, term) => {
      const frequency = terms.reduce((count, word) => count + Number(word === term), 0);
      return score + idf.get(term)! * frequency * 2.2 / (frequency + 1.2 * (0.25 + 0.75 * terms.length / averageLength));
    }, 0);
    const dense = similarity(vector, item.embedding?.length === 96 ? item.embedding : embedding(item.content));
    return { item, score: Math.log1p(bm25) + Math.max(0, dense) * 1.8 };
  }).sort((a, b) => b.score - a.score || b.item.updatedAt - a.item.updatedAt);
  const preferences = active.filter((item) => item.category === 'preference');
  const core = [
    ...preferences.filter((item) => !item.sourceSessionId),
    ...preferences.filter((item) => item.sourceSessionId && (item.confidence ?? 0) >= 0.9)
      .sort((a, b) => (b.hitCount ?? 0) - (a.hitCount ?? 0) || b.updatedAt - a.updatedAt)
  ].slice(0, 3);
  const selected = [...new Set([...core, ...ranked.filter(({ score }) => active.length <= 12 || score >= 0.28).map(({ item }) => item)])]
    .slice(0, active.length <= 12 ? 12 : 8);
  const lines: string[] = [];
  const ids: string[] = [];
  let estimated = 80;
  for (const item of selected) {
    const line = `- [${item.category}] ${item.content.replace(/\s+/g, ' ').slice(0, 450)}`;
    const cost = (line.match(/[^\x00-\x7f]/g)?.length ?? 0) * 2 + Math.ceil((line.match(/[\x00-\x7f]/g)?.length ?? 0) / 2);
    if (estimated + cost > tokenLimit) continue;
    estimated += cost;
    lines.push(line);
    ids.push(item.id);
  }
  return { ids, text: lines.join('\n') };
}
