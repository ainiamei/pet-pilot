import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { terminalQuoteVersion } from '../../../shared/terminalQuote';
import type { MessageQuote, TerminalQuote } from '../../../shared/sourceQuote';
import { quoteOwner } from '../../../shared/messageQuote';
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
  source?: {
    quote: MessageQuote | TerminalQuote;
    terminalVersion?: string;
    trigger: HTMLButtonElement;
    returnMessageId?: string;
    scrollTop: number;
  };
}

function findRoot(view: HTMLElement, messageId?: string, noteId?: string, logId?: string) {
  if (messageId === undefined) {
    const summary = view.querySelector<HTMLDetailsElement>('.context-summary');
    if (summary) summary.open = true;
    return summary?.querySelector<HTMLElement>('div');
  }
  const turn = view.querySelector('[data-message-id="' + CSS.escape(messageId) + '"]');
  if (logId)
    return turn?.querySelector<HTMLElement>(
      '.terminal-result[data-command-id="' + CSS.escape(logId) + '"] .command-output'
    );
  return turn?.querySelector<HTMLElement>(
    noteId === undefined
      ? '.msg-user > div:first-child, .md-content'
      : '[data-note-id="' + CSS.escape(noteId) + '"]'
  );
}

function centerRange(view: HTMLElement, range: Range) {
  let rect = range.getClientRects()[0];
  if (!rect) return;
  const output = range.startContainer.parentElement?.closest<HTMLElement>('.command-output');
  if (output) {
    const box = output.getBoundingClientRect();
    output.scrollTop += rect.top - box.top - (output.clientHeight - rect.height) / 2;
    rect = range.getClientRects()[0];
    if (!rect) return;
  }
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
  const [status, setStatus] = useState<'missing' | 'loading'>();
  useLayoutEffect(() => {
    const view = scroller.current;
    const quote = state?.source?.quote;
    const root =
      view && state && offset !== undefined
        ? findRoot(view, messageId, noteId, quote?.kind === 'terminal' ? quote.logId : undefined)
        : undefined;
    if (!view || !state || offset === undefined || !root) {
      setStatus(state?.source ? 'missing' : undefined);
      return;
    }
    const name = 'chat-find-active';
    let positioned = false;
    let frame = 0;
    const highlight = () => {
      // Never interpret a detailed log offset in the summary, including while the
      // original record is loading or if it is no longer locally available.
      if (quote?.kind === 'terminal' && quote.detail && root.dataset.detailState !== 'ready') {
        CSS.highlights?.delete(name);
        setStatus(root.dataset.detailState === 'loading' ? 'loading' : 'missing');
        return;
      }
      const range = locateMatch(root, offset, state.query, Boolean(state.source));
      setStatus(state.source && !range ? 'missing' : undefined);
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
    observer.observe(root, {
      subtree: true,
      childList: true,
      characterData: true,
      attributeFilter: ['data-detail-state']
    });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      CSS.highlights?.delete(name);
    };
  }, [scroller, state, messageId, noteId, offset]);
  return status;
}

function terminalVersion(session: AgentSession | null, quote: TerminalQuote) {
  try {
    return terminalQuoteVersion(session ?? undefined, quote);
  } catch {
    return;
  }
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
  const source = state?.source;
  const returnButton = useRef<HTMLButtonElement>(null);
  const results = useMemo(
    () =>
      session && state && !state.source ? findInTranscript(session, state.query, state.preferred) : undefined,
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
  const locateQuote = (quote: MessageQuote | TerminalQuote, text: string, trigger: HTMLButtonElement) => {
    const view = scroller.current;
    if (!view || sessionId !== quote.sessionId || !trigger.isConnected) return;
    const returnMessageId = trigger.closest<HTMLElement>('[data-message-id]')?.dataset.messageId;
    setSearch({
      sessionId,
      query: text,
      source: {
        quote,
        trigger,
        returnMessageId,
        scrollTop: view.scrollTop,
        terminalVersion: quote.kind === 'terminal' ? terminalVersion(session, quote) : undefined
      }
    });
  };
  const returnToQuote = useCallback(() => {
    if (!source) return;
    const view = scroller.current;
    const { trigger, scrollTop } = source;
    setSearch(undefined);
    if (view) view.scrollTop = scrollTop;
    if (!trigger.isConnected) {
      composerInput.current?.focus({ preventScroll: true });
      return;
    }
    trigger.focus({ preventScroll: true });
    if (view?.contains(trigger)) trigger.scrollIntoView({ block: 'nearest' });
  }, [composerInput, scroller, source]);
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
  useLayoutEffect(() => {
    if (source) returnButton.current?.focus({ preventScroll: true });
    else focus();
  }, [focus, state?.sessionId, jump, source]);
  const target = source?.quote;
  const targetMatches =
    target?.kind === 'terminal'
      ? !!source?.terminalVersion && source.terminalVersion === terminalVersion(session, target)
      : session && target && quoteOwner(session, target.messageId, target.role);
  const active = target
    ? targetMatches
      ? { messageId: target.messageId, offset: target.start }
      : undefined
    : results?.active;
  const status = useHighlight(scroller, state, active);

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
        if (source) returnToQuote();
        else close();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sessionId, open, close, state, source, returnToQuote]);

  const move = (step: number) => {
    if (!state || !results?.count) return;
    const preferred = results.at(results.index + step);
    setSearch({ ...state, preferred });
    input.current?.focus({ preventScroll: true });
  };
  const bar = source ? (
    <div className="chat-find" id="chat-find" role="group" aria-label="引用位置">
      <span role="status">
        {status === 'loading'
          ? '正在读取详细输出…'
          : status === 'missing'
            ? '原文已变化，请重新选择'
            : '已定位到所选原文'}
      </span>
      <button
        type="button"
        className="chat-find-return"
        ref={returnButton}
        title="返回引用 (Esc)"
        onClick={returnToQuote}
      >
        返回引用
      </button>
    </div>
  ) : (
    state &&
    results && (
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
    )
  );
  return {
    bar,
    open,
    close,
    dismiss: () => setSearch(undefined),
    active: Boolean(active),
    locateQuote,
    terminalTarget: target?.kind === 'terminal' && targetMatches ? target : undefined,
    returnMessageId: source?.returnMessageId,
    messageId: active?.messageId
  };
}
