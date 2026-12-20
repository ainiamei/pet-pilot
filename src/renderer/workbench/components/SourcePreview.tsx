import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { SourcePreviewResult, SourceReference } from '../../../shared/sourceReference';
import { extractQuoteText, type SourceQuote } from '../../../shared/sourceQuote';
import { sourceSelection, type CodeSpan } from './sourceSelection';
import { copyText } from '../../shared/copyText';
import { WorkbenchIcon } from '../WorkbenchIcon';
import './sourcePreview.css';

interface SourcePreviewProps {
  sessionId: string;
  messageId: string;
  reference: SourceReference;
  onClose: () => void;
  onQuote?: (text: string) => void;
  onAttach?: (quote: SourceQuote) => void;
}

function lineRange({ line, endLine }: Pick<CodeSpan, 'line' | 'endLine'>) {
  return line === endLine ? String(line) : `${line}-${endLine}`;
}

function quoteWarning(page: Extract<SourcePreviewResult, { ok: true }>, span: CodeSpan) {
  try {
    extractQuoteText(page.lines, page.firstLine, span);
    return '';
  } catch (error) {
    return error instanceof Error ? error.message : '请重新选择代码。';
  }
}

export function SourcePreview(props: SourcePreviewProps) {
  const { sessionId, messageId, reference } = props;
  // Replacing a reference must drop the old file and its in-flight requests before paint.
  return createPortal(
    <SourceDialog {...props} />,
    document.body,
    JSON.stringify([sessionId, messageId, reference.id, reference.path, reference.line, reference.endLine])
  );
}

function SourceDialog({ sessionId, messageId, reference, onClose, onQuote, onAttach }: SourcePreviewProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const pressedBackdrop = useRef(false);
  const revision = useRef(0);
  const [result, setResult] = useState<SourcePreviewResult>();
  const [line, setLine] = useState(reference.line);
  const [input, setInput] = useState(String(reference.line));
  const [notice, setNotice] = useState('');
  const [selection, setSelection] = useState<CodeSpan | null>();
  const { id: referenceId, path, line: origin, endLine } = reference;
  const end = line === origin ? endLine : line;
  const range = lineRange({ line, endLine: end });
  const page = result?.ok ? result : undefined;
  const lastLine = page ? page.firstLine + page.lines.length - 1 : 0;
  const highlighted = page && {
    line,
    endLine: end,
    startColumn: 1,
    endColumn: page.lines[end - page.firstLine].length + 1
  };
  const span = selection === undefined ? highlighted : selection;
  const activeRange = selection ? lineRange(selection) : range;
  const targetLabel = `${selection ? '已选' : '高亮'}第 ${activeRange} 行`;
  let warning = selection === null ? '请仅在代码区内选择内容。' : '';
  if (onAttach && page && span) {
    warning = quoteWarning(page, span);
  }

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  const close = () => {
    dialog.current?.close();
    onClose();
  };

  const load = useCallback(
    async (target: number) => {
      const request = ++revision.current;
      const current = document.getSelection();
      if (viewport.current && current?.containsNode(viewport.current, true)) current.removeAllRanges();
      setSelection(undefined);
      setLine(target);
      setInput(String(target));
      setNotice('');
      setResult(undefined);
      try {
        const response: SourcePreviewResult = await window.pilotAPI.previewSource({
          sessionId,
          messageId,
          referenceId,
          line: target
        });
        if (request !== revision.current) return;
        // Preload validates the payload. Also require the entire requested range for copy and quote.
        const last = target === origin ? endLine : target;
        if (
          response.ok &&
          (response.path !== path ||
            response.firstLine > target ||
            response.firstLine + response.lines.length <= last)
        ) {
          setResult({ ok: false, message: '无法核对文件和行号，请重新读取。' });
        } else {
          setResult(response);
        }
      } catch {
        if (request === revision.current) setResult({ ok: false, message: '读取文件失败，请重试。' });
      }
    },
    [sessionId, messageId, referenceId, path, origin, endLine]
  );

  useEffect(() => {
    void load(origin);
    return () => {
      revision.current++;
    };
  }, [load, origin]);

  useLayoutEffect(() => {
    const pane = viewport.current;
    const first = pane?.querySelector<HTMLElement>('[data-highlighted="true"]');
    if (!pane || !first) return;
    const height = first.offsetHeight * (end - line + 1);
    pane.scrollTop = first.offsetTop - Math.max(0, (pane.clientHeight - height) / 2);
    if (document.activeElement === document.body) pane.focus({ preventScroll: true });
  }, [page, line, end]);

  useLayoutEffect(() => {
    const pane = viewport.current;
    if (!pane || !page) return;
    const update = () => {
      setSelection(sourceSelection(pane, page));
      setNotice('');
    };
    update();
    const doc = pane.ownerDocument;
    doc.addEventListener('selectionchange', update);
    return () => doc.removeEventListener('selectionchange', update);
  }, [page]);

  // A native selection may change before Chromium dispatches selectionchange.
  // Never expand a disappearing selection into the full highlighted block.
  function currentSpan() {
    if (!page || !viewport.current) return;
    const current = sourceSelection(viewport.current, page);
    if (current === undefined && selection !== undefined) return;
    return current === undefined ? highlighted : current;
  }

  const attach = () => {
    const selected = currentSpan();
    if (!onAttach || !page || !selected) return;
    const issue = quoteWarning(page, selected);
    if (issue) {
      setNotice(issue);
      return;
    }
    close();
    onAttach({ id: crypto.randomUUID(), sessionId, messageId, referenceId, path, ...selected });
  };

  const copy = async () => {
    const selected = currentSpan();
    if (!page || !selected) return;
    const request = revision.current;
    try {
      await copyText(extractQuoteText(page.lines, page.firstLine, selected, 'copy'));
      if (request === revision.current)
        setNotice(`已复制${selection ? '选区' : '高亮代码'} · 第 ${lineRange(selected)} 行`);
    } catch {
      if (request === revision.current) setNotice('复制失败，请选中文字后复制。');
    }
  };

  const reveal = async () => {
    const request = revision.current;
    try {
      const response: { ok: boolean; message: string } = await window.pilotAPI.revealSource({
        sessionId,
        messageId,
        referenceId
      });
      if (request === revision.current && !response.ok) setResult({ ok: false, message: response.message });
    } catch {
      if (request === revision.current) setResult({ ok: false, message: '打开所在文件夹失败，请重试。' });
    }
  };

  return (
    <dialog
      className="source-preview"
      ref={dialog}
      aria-label={`只读预览 ${path}`}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (
          (event.metaKey || event.ctrlKey) &&
          !event.altKey &&
          !event.shiftKey &&
          event.key.toLowerCase() === 'a' &&
          !(event.target instanceof HTMLInputElement) &&
          viewport.current
        ) {
          event.preventDefault();
          document.getSelection()?.selectAllChildren(viewport.current);
        }
      }}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onPointerDown={(event) => {
        pressedBackdrop.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        event.stopPropagation();
        if (pressedBackdrop.current && event.target === event.currentTarget) close();
      }}
    >
      <section>
        <header>
          <span className="source-badge">只读</span>
          <bdi className="source-path" title={path}>
            {path}
          </bdi>
          <button
            type="button"
            className="source-close"
            aria-label="关闭预览"
            title="关闭预览 (Esc)"
            onClick={close}
          >
            <WorkbenchIcon name="close" />
          </button>
        </header>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            const target = Number(input);
            if (Number.isSafeInteger(target) && target > 0 && (!page || target <= page.totalLines))
              void load(target);
          }}
        >
          <input
            className="source-goto-input"
            aria-label="跳转到行号"
            type="number"
            min={1}
            max={page?.totalLines}
            required
            value={input}
            onChange={(event) => setInput(event.target.value)}
          />
          <button className="source-goto" type="submit">
            跳转
          </button>
          <button type="button" className="source-origin" onClick={() => void load(origin)}>
            回到引用
          </button>
          {page && (
            <div className="source-pages">
              <span>
                {page.firstLine}–{lastLine} / {page.totalLines} 行
              </span>
              <button
                type="button"
                className="source-prev"
                aria-label="查看上方代码"
                title="查看上方代码"
                disabled={page.firstLine === 1}
                onClick={() => void load(page.firstLine - 1)}
              >
                <WorkbenchIcon name="up" />
              </button>
              <button
                type="button"
                className="source-next"
                aria-label="查看下方代码"
                title="查看下方代码"
                disabled={lastLine === page.totalLines}
                onClick={() => void load(lastLine + 1)}
              >
                <WorkbenchIcon name="down" />
              </button>
            </div>
          )}
        </form>
        {page ? (
          <div
            ref={viewport}
            className="source-lines"
            data-short-numbers={lastLine < 10000}
            role="region"
            tabIndex={0}
            aria-label={`文件内容，高亮第 ${range} 行`}
          >
            <div>
              {page.lines.map((text, index) => {
                const number = page.firstLine + index;
                return (
                  <div
                    key={number}
                    className="source-line"
                    data-line={number}
                    data-highlighted={number >= line && number <= end}
                  >
                    <code>{text || <br />}</code>
                  </div>
                );
              })}
            </div>
          </div>
        ) : result?.ok === false ? (
          <div className="source-error" role="alert">
            <p>{result.message}</p>
            <button type="button" onClick={() => void load(line)}>
              <WorkbenchIcon name="refresh" />
              重新读取
            </button>
          </div>
        ) : (
          <p className="source-loading" role="status">
            正在读取文件…
          </p>
        )}
        {page && (
          <footer>
            <button
              type="button"
              className="source-reveal"
              title="显示所在文件夹"
              aria-label="显示所在文件夹"
              onClick={reveal}
            >
              <WorkbenchIcon name="folder" />
              <span>显示所在文件夹</span>
            </button>
            <span role="status" data-warning={Boolean(warning)}>
              {notice || warning || targetLabel}
            </span>
            <button
              type="button"
              className="source-copy"
              disabled={!span}
              title={selection ? '复制选区' : '复制高亮代码'}
              onMouseDown={(event) => event.preventDefault()}
              onClick={copy}
            >
              <WorkbenchIcon name="copy" />
              {selection ? '复制选区' : '复制代码'}
            </button>
            {onQuote && (
              <button
                type="button"
                className="source-quote"
                title={`仅引用位置 ${path}:${activeRange}`}
                disabled={!span}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  const chosen = currentSpan();
                  if (!chosen) return;
                  close();
                  onQuote(`${path}:${lineRange(chosen)}`);
                }}
              >
                引用位置
              </button>
            )}
            {onAttach && (
              <button
                type="button"
                className="source-attach"
                title={warning || `把第 ${activeRange} 行的${selection ? '选中' : '高亮'}代码加入草稿`}
                data-line={span?.line}
                data-end-line={span?.endLine}
                data-start-column={span?.startColumn}
                data-end-column={span?.endColumn}
                onMouseDown={(event) => event.preventDefault()}
                onClick={attach}
                disabled={!span || Boolean(warning)}
              >
                引用代码
              </button>
            )}
          </footer>
        )}
      </section>
    </dialog>
  );
}
