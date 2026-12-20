import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { detailUnavailable, type TerminalDetail as DetailMetadata } from '../../../shared/terminalDetail';
import type { TerminalTarget } from '../../../shared/terminalQuote';
import { WorkbenchIcon } from '../WorkbenchIcon';
import { TerminalComposer } from './TerminalComposer';
import { readDetail } from './terminalSelection';
import { literalPattern, locateMatch } from './transcriptSearch';

/** Both the log and the surrounding transcript may be scrolled. Keep the
 * controls and the active line visible together when the viewport permits. */
function revealMatch(pre: HTMLPreElement, range: Range) {
  const line = range.getClientRects()[0];
  if (!line) return;
  const box = pre.getBoundingClientRect();
  const view = pre.closest<HTMLElement>('.chat-scroll');
  const viewport = view?.getBoundingClientRect();
  const top = pre.closest('.terminal-detail')?.getBoundingClientRect().top ?? box.top;
  const room = viewport ? Math.max(line.height, viewport.height - (box.top - top) - 16) : pre.clientHeight;
  pre.scrollTop += line.top - box.top - (Math.min(pre.clientHeight, room) - line.height) / 2;
  const hit = range.getClientRects()[0];
  if (!view || !viewport || !hit) return;
  const margin = 8;
  if (top >= viewport.top + margin && hit.bottom <= viewport.bottom - margin) return;
  if (hit.bottom - top <= viewport.height - margin * 2) {
    view.scrollTop += top - viewport.top - margin;
  } else {
    view.scrollTop += hit.top - viewport.top - (viewport.height - hit.height) / 2;
  }
}

interface DetailProps {
  id: string;
  target: TerminalTarget;
  metadata: DetailMetadata;
  locating: boolean;
  close: () => void;
  copy: (value: string) => Promise<void>;
}

/** This view only exists while expanded. A changed log mounts a separate instance. */
export function TerminalDetail({ id, target, metadata, locating, close, copy }: DetailProps) {
  const input = useRef<HTMLInputElement>(null);
  const output = useRef<HTMLPreElement>(null);
  const quote = useContext(TerminalComposer);
  const [text, setText] = useState<string | null>();
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const { sessionId, messageId, logId } = target;
  const { digest, length, truncated, temporary } = metadata;

  useEffect(() => {
    let active = true;
    void readDetail({ sessionId, messageId, logId }, { digest, length, truncated }).then(
      (value) => {
        if (active) setText(value);
      },
      () => {
        if (active) setText(null);
      }
    );
    return () => {
      active = false;
    };
  }, [sessionId, messageId, logId, digest, length, truncated]);

  useLayoutEffect(() => {
    // During navigation the conversation's Return button owns keyboard focus.
    if (!locating) input.current?.focus();
  }, []);

  const offsets = useMemo(() => {
    const pattern = literalPattern(query);
    return text && pattern ? Array.from(text.matchAll(pattern), (match) => match.index) : [];
  }, [text, query]);
  const offset = offsets[index];

  useLayoutEffect(() => {
    const pre = output.current;
    if (locating || !pre || offset === undefined) return;
    const range = locateMatch(pre, offset, query);
    if (!range) return;
    // One range per open log. Do not disturb the user's selection or copied text.
    const name = 'terminal-find-active';
    const highlights = CSS.highlights;
    if (highlights) {
      const group = highlights.get(name) ?? new Highlight();
      group.add(range);
      highlights.set(name, group);
    }
    revealMatch(pre, range);
    return () => {
      const group = highlights?.get(name);
      group?.delete(range);
      if (group?.size === 0) highlights.delete(name);
    };
  }, [locating, offset, query, text]);

  const move = (step: number) => {
    if (!offsets.length) return;
    setIndex((previous) => (previous + offsets.length + step) % offsets.length);
    input.current?.focus({ preventScroll: true });
  };
  return (
    <div
      className="terminal-detail"
      onKeyDown={(event) => {
        if (locating || event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          close();
        } else if (
          (event.ctrlKey || event.metaKey) &&
          !event.altKey &&
          !event.shiftKey &&
          event.key.toLowerCase() === 'f'
        ) {
          event.preventDefault();
          input.current?.focus();
          input.current?.select();
        }
      }}
    >
      {!locating && (
        <div className="terminal-detail-search" role="search" aria-label="在详细输出中查找">
          <div className="terminal-detail-field">
            <WorkbenchIcon name="search" />
            <input
              ref={input}
              aria-label="查找详细输出"
              spellCheck={false}
              autoComplete="off"
              maxLength={512}
              placeholder="查找输出"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setIndex(0);
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return;
                event.preventDefault();
                move(event.shiftKey ? -1 : 1);
              }}
            />
            <output aria-live="polite" aria-atomic="true">
              {offsets.length ? index + 1 + ' / ' + offsets.length : text && query.trim() ? '无匹配' : ''}
            </output>
          </div>
          <button
            type="button"
            data-action="previous-match"
            aria-label="上一个匹配"
            title="上一个匹配 (Shift+Enter)"
            disabled={!offsets.length}
            onClick={() => move(-1)}
          >
            <WorkbenchIcon name="up" />
          </button>
          <button
            type="button"
            data-action="next-match"
            aria-label="下一个匹配"
            title="下一个匹配 (Enter)"
            disabled={!offsets.length}
            onClick={() => move(1)}
          >
            <WorkbenchIcon name="down" />
          </button>
        </div>
      )}
      {text === undefined && <div role="status">正在读取详细输出…</div>}
      {text === null && (
        <div className="command-issue" role="alert">
          {detailUnavailable}
        </div>
      )}
      {text && truncated && (
        <div className="command-truncated">输出过长，中间部分已省略。仅能查找和复制保留的内容。</div>
      )}
      {text && temporary && <div className="command-truncated">详细输出仅在本次应用运行期间可用。</div>}
      <div className="command-line command-stream" hidden={!text}>
        <pre
          ref={output}
          id={id}
          tabIndex={0}
          className="command-output"
          aria-label="详细输出"
          data-expanded="true"
          data-detail="true"
          data-empty={!text}
          data-detail-state={text ? 'ready' : text === null ? 'error' : 'loading'}
        >
          {text}
        </pre>
        {text && (
          <div className="command-output-actions">
            <button
              type="button"
              data-action="copy-output"
              aria-label="复制详细输出"
              title="复制详细输出"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void copy(text)}
            >
              <WorkbenchIcon name="copy" />
            </button>
            {quote && (
              <button
                type="button"
                data-action="quote-output"
                aria-label="引用选中片段"
                title="引用详细输出中的选中片段"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  if (output.current) quote(output.current);
                }}
              >
                <WorkbenchIcon name="quote" />
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
