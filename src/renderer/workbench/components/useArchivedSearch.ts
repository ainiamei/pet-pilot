import { useEffect, useState } from 'react';
import { isArchivePage } from '../../../shared/sessionHistory';
import { searchSessionsFullText, type SessionFullTextHit } from './commandPaletteSearch';
import { transcriptParts } from './transcriptSearch';

export interface ArchiveHit {
  session: Pick<SessionFullTextHit['session'], 'id' | 'title'>;
  target?: SessionFullTextHit['target'];
  snippet: string;
}

interface Request {
  query: string;
  cursors: string[];
}

interface Results {
  request: Request;
  hits: ArchiveHit[];
  unreadable: number;
  next?: string;
  loading?: boolean;
  failed?: boolean;
}

const dateAndTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });

// The archive lives on disk. Keep only one screenful of snippets and cursors for back navigation.
export function useArchivedSearch(archiveOnly: boolean) {
  const [request, setRequest] = useState<Request>({ query: '', cursors: [] });
  const [results, setResults] = useState<Results>();
  const [composing, setComposing] = useState(false);
  const term = request.query.trim();
  const enabled = !composing && (archiveOnly || (term !== '' && !!window.pilotAPI?.archivedSessions));

  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    const scan = async () => {
      let cursor = request.cursors.at(-1);
      const seen = new Set(request.cursors);
      const hits: ArchiveHit[] = [];
      let unreadable = 0;
      try {
        do {
          const page: unknown = await window.pilotAPI.archivedSessions(cursor);
          if (stopped) return;
          if (!isArchivePage(page) || (page.next !== undefined && seen.has(page.next))) {
            throw new Error('无法读取归档会话');
          }
          const previousCount = hits.length + unreadable;
          unreadable += page.unreadable ?? 0;
          if (term) {
            // Parsing thousands of Markdown replies in a single frame delays typing and Escape.
            // Populate the same per-message cache used by the matcher in short, interruptible slices.
            let started = performance.now();
            const searchable = [];
            for (const session of page.sessions) {
              try {
                for (const _part of transcriptParts(session)) {
                  if (performance.now() - started < 10) continue;
                  await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
                  if (stopped) return;
                  started = performance.now();
                }
                searchable.push(session);
              } catch {
                unreadable++;
              }
            }
            for (const {
              session: { id, title },
              snippet,
              target
            } of searchSessionsFullText(searchable, term, searchable.length)) {
              hits.push({ session: { id, title }, snippet, target });
            }
          } else {
            for (const { id, title, updatedAt, messages } of page.sessions) {
              const timestamp = Number.isNaN(new Date(updatedAt).getTime())
                ? '时间未知'
                : dateAndTime.format(updatedAt);
              hits.push({
                session: { id, title },
                snippet: timestamp + ' · ' + messages.length + ' 条消息'
              });
            }
          }
          cursor = page.next;
          if (!cursor || !term || hits.length >= 20) break;
          seen.add(cursor);
          if (hits.length + unreadable !== previousCount)
            setResults({ request, hits: hits.slice(), unreadable, loading: true });
        } while (!stopped);
        setResults({ request, hits, unreadable, next: cursor });
      } catch {
        if (!stopped) setResults({ request, hits, unreadable, failed: true });
      }
    };
    const timer = window.setTimeout(scan, term && !request.cursors.length ? 160 : 0);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [request, enabled, term]);

  // Match by request identity, including repeat searches for the same text after a change.
  const current = enabled && results?.request === request ? results : undefined;
  const back = () => setRequest({ ...request, cursors: request.cursors.slice(0, -1) });
  const refresh = () => setRequest({ ...request });
  const next = current?.next;
  return {
    query: request.query,
    search: (query: string) => setRequest({ query, cursors: [] }),
    setComposing,
    hits: current?.hits ?? [],
    loading: enabled && (!current || current.loading),
    failed: current?.failed,
    unreadable: current?.unreadable,
    more: next ? () => setRequest({ ...request, cursors: [...request.cursors, next] }) : undefined,
    back: request.cursors.length ? back : undefined,
    refresh,
    afterDelete: current?.hits.length === 1 && !next && request.cursors.length ? back : refresh
  };
}
