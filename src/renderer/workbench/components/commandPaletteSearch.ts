import type { AgentSession } from '../../../shared/types';
import { transcriptParts, type FindTarget } from './transcriptSearch';

export interface SessionFullTextHit {
  session: AgentSession;
  score: number;
  matchedIn: 'title' | 'goal' | 'summary' | 'message';
  snippet: string;
  matchCount: number;
  target?: FindTarget & { query: string };
}

function buildSnippet(text: string, firstToken: string, maxLen = 110): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  const idx = clean.toLowerCase().indexOf(firstToken.toLowerCase());
  const start = Math.max(0, idx - 28);
  const end = Math.min(clean.length, start + maxLen);
  return (start > 0 ? '…' : '') + clean.slice(start, end) + (end < clean.length ? '…' : '');
}

/** Terms may span fields. Keep the snippet and its destination together, preferring full, recent matches. */
export function searchSessionsFullText(
  sessions: AgentSession[],
  rawQuery: string,
  limit = 12
): SessionFullTextHit[] {
  const query = rawQuery.trim();
  if (!query) return [];
  const phrase = query.toLowerCase();
  const tokens = Array.from(new Set(phrase.split(/\s+/)));
  const hits: SessionFullTextHit[] = [];
  for (const session of sessions) {
    const missing = new Set(tokens);
    const matching = (text: string) => {
      const lower = text.toLowerCase();
      const matches = tokens.filter((token) => lower.includes(token));
      for (const token of matches) missing.delete(token);
      return matches;
    };
    const title = matching(session.title || '');
    const goal = matching(session.goal || '');
    const hit: SessionFullTextHit = {
      session,
      score: (title.length ? 100 : 0) + (goal.length ? 65 : 0),
      matchedIn: goal.length ? 'goal' : 'title',
      snippet: goal.length
        ? '目标 · ' + buildSnippet(session.goal || '', goal[0])
        : session.messages.length + ' 条消息 · ' + (session.workspaceDir || ''),
      matchCount: 0
    };
    let best = 0;
    for (const { text, label, messageId, noteId } of transcriptParts(session)) {
      const found = matching(text);
      if (!found.length) continue;
      hit.matchCount++;
      const exact = text.toLowerCase().includes(phrase);
      const quality = found.length * 2 + Number(exact);
      if (quality < best) continue;
      best = quality;
      // For non-adjacent terms, land on the literal term visible in the snippet.
      const term = exact ? query : found[0];
      hit.target = { messageId, noteId, query: term };
      hit.matchedIn = messageId ? 'message' : 'summary';
      hit.snippet = label + ' · ' + buildSnippet(text, term);
    }
    if (missing.size) continue;
    hit.score += best * 10 + Math.min(hit.matchCount, 10);
    hits.push(hit);
  }
  return hits.sort((a, b) => b.score - a.score || b.session.updatedAt - a.session.updatedAt).slice(0, limit);
}

export interface RankablePaletteItem {
  id: string;
  group: string;
  title: string;
  subtitle?: string;
  keywords?: string;
}

export function rankPaletteActions<T extends RankablePaletteItem>(
  items: T[],
  rawQuery: string,
  limit = 20
): T[] {
  const tokens = String(rawQuery || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return items.slice(0, limit);

  const scored: Array<{ item: T; score: number }> = [];
  for (const item of items) {
    const titleLower = item.title.toLowerCase();
    const subLower = (item.subtitle || '').toLowerCase();
    const kwLower = (item.keywords || '').toLowerCase();
    const grpLower = item.group.toLowerCase();
    const hay = `${titleLower} ${subLower} ${kwLower} ${grpLower}`;
    if (!tokens.every((t) => hay.includes(t))) continue;

    let score = 0;
    for (const t of tokens) {
      if (titleLower.startsWith(t)) score += 60;
      else if (titleLower.includes(t)) score += 40;
      else if (kwLower.includes(t)) score += 25;
      else if (subLower.includes(t)) score += 15;
      else if (grpLower.includes(t)) score += 10;
    }
    scored.push({ item, score });
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.item);
}
