import type { AgentSession } from '../../../shared/types';

export interface SessionFullTextHit {
  session: AgentSession;
  score: number;
  matchedIn: 'title' | 'goal' | 'summary' | 'message';
  snippet: string;
  matchCount: number;
}

function buildSnippet(text: string, firstToken: string, maxLen = 110): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const idx = clean.toLowerCase().indexOf(firstToken.toLowerCase());
  if (idx < 0) return clean.slice(0, maxLen) + (clean.length > maxLen ? '…' : '');
  const start = Math.max(0, idx - 28);
  const end = Math.min(clean.length, start + maxLen);
  return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
}

/**
 * Full-text multi-term search across ALL sessions (titles, goals, rolling summaries, and message bodies).
 * Returns ranked hits with contextual snippets around the first matching token.
 */
export function searchSessionsFullText(
  sessions: AgentSession[],
  rawQuery: string,
  limit = 12
): SessionFullTextHit[] {
  const tokens = String(rawQuery || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return [];

  const hits: SessionFullTextHit[] = [];
  for (const session of sessions || []) {
    const title = String(session.title || '');
    const goal = String(session.goal || '');
    const summary = String(session.rollingSummary || '');
    const msgs = Array.isArray(session.messages) ? session.messages : [];

    // Check combined corpus so multi-token queries can span title + body
    const combinedParts = [title, goal, summary, ...msgs.map((m) => String(m?.content || ''))];
    const combinedLower = combinedParts.join('\n').toLowerCase();
    if (!tokens.every((t) => combinedLower.includes(t))) continue;

    let score = 0;
    let matchedIn: SessionFullTextHit['matchedIn'] = 'message';
    let snippet = '';
    let matchCount = 0;

    const titleLower = title.toLowerCase();
    if (tokens.some((t) => titleLower.includes(t))) {
      score += 100;
      matchedIn = 'title';
      matchCount++;
    }
    if (goal && tokens.some((t) => goal.toLowerCase().includes(t))) {
      score += 65;
      if (matchedIn === 'message') matchedIn = 'goal';
      if (!snippet) snippet = `目标：${buildSnippet(goal, tokens[0])}`;
      matchCount++;
    }
    if (summary && tokens.some((t) => summary.toLowerCase().includes(t))) {
      score += 55;
      if (matchedIn === 'message') matchedIn = 'summary';
      if (!snippet) snippet = `摘要：${buildSnippet(summary, tokens[0])}`;
      matchCount++;
    }

    // Scan messages newest-first so the most relevant recent snippet surfaces first
    for (let i = msgs.length - 1; i >= 0; i--) {
      const content = String(msgs[i]?.content || '');
      if (!content) continue;
      const lower = content.toLowerCase();
      const matchedTokens = tokens.filter((t) => lower.includes(t));
      if (matchedTokens.length > 0) {
        score += matchedTokens.length === tokens.length ? 45 : 18;
        matchCount++;
        if (!snippet || matchedIn === 'title') {
          const roleTag = msgs[i].role === 'user' ? '你' : 'AI';
          snippet = `${roleTag}: ${buildSnippet(content, matchedTokens[0])}`;
          if (matchedIn === 'title' && !tokens.every((t) => titleLower.includes(t))) {
            matchedIn = 'message';
          }
        }
      }
    }

    if (!snippet) {
      snippet = `${msgs.length} 条消息 · ${session.workspaceDir || ''}`;
    }

    // Small recency tie-breaker
    score += Math.min(10, Math.floor((session.updatedAt || 0) / 1e12));
    hits.push({ session, score, matchedIn, snippet, matchCount });
  }

  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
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
