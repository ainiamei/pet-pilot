import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { SourcePreviewResult, SourceReference } from '../../../shared/sourceReference';
import { copyText } from '../../shared/copyText';
import { WorkbenchIcon } from '../WorkbenchIcon';
import './sourcePreview.css';

interface SourcePreviewProps {
  sessionId: string;
  messageId: string;
  reference: SourceReference;
  onClose: () => void;
  onQuote?: (text: string) => void;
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

function SourceDialog({ sessionId, messageId, reference, onClose, onQuote }: SourcePreviewProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const pressedBackdrop = useRef(false);
  const revision = useRef(0);
  const [result, setResult] = useState<SourcePreviewResult>();
  const [line, setLine] = useState(reference.line);
  const [input, setInput] = useState(String(reference.line));
  const [notice, setNotice] = useState('');
  const { id: referenceId, path, line: origin, endLine } = reference;
  const end = line === origin ? endLine : line;
  const range = line === end ? String(line) : `${line}-${end}`;
  const page = result?.ok ? result : undefined;
  const lastLine = page ? page.firstLine + page.lines.length - 1 : 0;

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

  const copy = async () => {
    if (!page) return;
    const request = revision.current;
    try {
      await copyText(page.lines.slice(line - page.firstLine, end - page.firstLine + 1).join('\n'));
      if (request === revision.current) setNotice('已复制高亮代码');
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
            <span role="status">{notice || `第 ${range} 行`}</span>
            <button type="button" className="source-copy" title="复制高亮代码" onClick={copy}>
              <WorkbenchIcon name="copy" />
              复制代码
            </button>
            {onQuote && (
              <button
                type="button"
                className="source-quote"
                title={`引用 ${path}:${range}`}
                onClick={() => {
                  close();
                  onQuote(`${path}:${range}`);
                }}
              >
                引用到对话
              </button>
            )}
          </footer>
        )}
      </section>
    </dialog>
  );
}
