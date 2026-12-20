import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { AgentSession } from '../../../shared/types';
import { WorkbenchIcon } from '../WorkbenchIcon';
import { findInTranscript, locateMatch, type FindLocation, type FindTarget } from './transcriptSearch';
import './chatFind.css';

export interface TranscriptJump {
  sessionId: string;
  target?: FindTarget & { query: string };
}

interface QueryState {
  sessionId: string;
  query: string;
  preferred?: FindTarget & { offset?: number };
}

function findRoot(view: HTMLElement, messageId?: string, noteId?: string) {
  if (messageId === undefined) {
    const summary = view.querySelector<HTMLDetailsElement>('.context-summary');
    if (summary) summary.open = true;
    return summary?.querySelector<HTMLElement>('div');
  }
  const turn = view.querySelector('[data-message-id="' + CSS.escape(messageId) + '"]');
  return turn?.querySelector<HTMLElement>(
    noteId === undefined
      ? '.msg-user > div:first-child, .md-content'
      : '[data-note-id="' + CSS.escape(noteId) + '"]'
  );
}

function centerRange(view: HTMLElement, range: Range) {
  const rect = range.getClientRects()[0];
  if (!rect) return;
  const code = range.startContainer.parentElement?.closest('.md-code-pre');
  if (code) {
    const box = code.getBoundingClientRect();
    if (rect.left < box.left || rect.right > box.right) code.scrollLeft += rect.left - box.left - 12;
  }
  view.scrollTop += rect.top - view.getBoundingClientRect().top - (view.clientHeight - rect.height) / 2;
}

/** Expand only the selected virtual row. Never use the user's Selection for search. */
function useHighlight(scroller: RefObject<HTMLElement | null>, state?: QueryState, active?: FindLocation) {
  const { messageId, noteId, offset } = active ?? {};
  useLayoutEffect(() => {
    const view = scroller.current;
    if (!view || !state || offset === undefined) return;
    const root = findRoot(view, messageId, noteId);
    if (!root) return;
    const name = 'chat-find-active';
    let positioned = false;
    let frame = 0;
    const highlight = () => {
      const range = locateMatch(root, offset, state.query);
      if (!range) {
        CSS.highlights?.delete(name);
        return;
      }
      if (CSS.highlights) CSS.highlights.set(name, new Highlight(range));
      if (positioned) return;
      positioned = true;
      centerRange(view, range);
      // Neighbouring virtual rows replace estimated heights after the first scroll.
      let frames = 3;
      const settle = () => {
        if (!range.collapsed) centerRange(view, range);
        if (--frames) frame = requestAnimationFrame(settle);
      };
      frame = requestAnimationFrame(settle);
    };
    highlight();
    const observer = new MutationObserver(highlight);
    observer.observe(root, { subtree: true, childList: true, characterData: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      CSS.highlights?.delete(name);
    };
  }, [scroller, state, messageId, noteId, offset]);
}

interface ChatFindOptions {
  session: AgentSession | null;
  scroller: RefObject<HTMLElement | null>;
  composerInput: RefObject<HTMLTextAreaElement | null>;
  jump?: TranscriptJump;
  onJumpHandled?: () => void;
}

export function useChatFind({ session, scroller, composerInput, jump, onJumpHandled }: ChatFindOptions) {
  const input = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState<QueryState>();
  const sessionId = session?.id;
  const state = sessionId === search?.sessionId ? search : undefined;
  const results = useMemo(
    () => (session && state ? findInTranscript(session, state.query, state.preferred) : undefined),
    [session, state]
  );
  const focus = useCallback(() => {
    input.current?.focus({ preventScroll: true });
    input.current?.select();
  }, []);
  const open = useCallback(() => {
    if (!sessionId) return;
    if (input.current) focus();
    else setSearch({ sessionId, query: '' });
  }, [focus, sessionId]);
  const close = useCallback(() => {
    setSearch(undefined);
    composerInput.current?.focus({ preventScroll: true });
  }, [composerInput]);

  useLayoutEffect(() => {
    if (jump && sessionId === jump.sessionId) {
      setSearch(jump.target ? { sessionId, query: jump.target.query, preferred: jump.target } : undefined);
      onJumpHandled?.();
    } else if (search && !state) setSearch(undefined);
  }, [jump, onJumpHandled, sessionId, search, state]);
  useLayoutEffect(focus, [focus, state?.sessionId, jump]);
  useHighlight(scroller, state, results?.active);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')
      )
        return;
      if (
        sessionId &&
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === 'f'
      ) {
        event.preventDefault();
        document.querySelector<HTMLElement>('.conversation-options:popover-open')?.hidePopover();
        open();
      } else if (state && event.key === 'Escape' && !document.querySelector(':popover-open')) {
        event.preventDefault();
        close();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sessionId, open, close, state]);

  const move = (step: number) => {
    if (!state || !results?.count) return;
    const preferred = results.at(results.index + step);
    setSearch({ ...state, preferred });
    input.current?.focus({ preventScroll: true });
  };
  const bar = state && results && (
    <div className="chat-find" id="chat-find" role="search" aria-label="在会话中查找">
      <div className="chat-find-field">
        <WorkbenchIcon name="search" />
        <input
          ref={input}
          aria-label="查找会话内容"
          value={state.query}
          placeholder="在会话中查找"
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => setSearch({ sessionId: state.sessionId, query: event.target.value })}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            move(event.shiftKey ? -1 : 1);
          }}
        />
        <output aria-live="polite" aria-atomic="true">
          {results.count ? results.index + 1 + ' / ' + results.count : state.query.trim() ? '无匹配' : ''}
        </output>
      </div>
      <button
        type="button"
        aria-label="上一个匹配"
        title="上一个匹配 (Shift+Enter)"
        disabled={!results.count}
        onClick={() => move(-1)}
      >
        <WorkbenchIcon name="up" />
      </button>
      <button
        type="button"
        aria-label="下一个匹配"
        title="下一个匹配 (Enter)"
        disabled={!results.count}
        onClick={() => move(1)}
      >
        <WorkbenchIcon name="down" />
      </button>
      <button type="button" aria-label="关闭查找" title="关闭查找 (Esc)" onClick={close}>
        <WorkbenchIcon name="close" />
      </button>
    </div>
  );
  return {
    bar,
    open,
    close,
    dismiss: () => setSearch(undefined),
    active: Boolean(results?.active),
    messageId: results?.active?.messageId
  };
}
