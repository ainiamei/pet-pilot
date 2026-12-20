import { useContext, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { copyText } from '../../shared/copyText';
import { WorkbenchIcon } from '../WorkbenchIcon';
import type { WorkbenchState } from '../useWorkbenchState';
import { canQuoteMessage, captureMessageQuote } from './messageSelection';
import { selectedOutput } from './terminalSelection';
import { TerminalComposer } from './TerminalComposer';
import { attachSourceQuote } from './SourceQuotes';
import './chatSelection.css';

function transcriptSelection(root: HTMLElement | null) {
  const selection = root?.ownerDocument.getSelection();
  if (
    !root ||
    !selection ||
    selection.isCollapsed ||
    !root.contains(selection.anchorNode) ||
    !root.contains(selection.focusNode)
  )
    return;
  return selection;
}

function quoteSession(model: WorkbenchState) {
  if (
    model.desktopAvailable &&
    model.currentSession?.id === model.currentSessionId &&
    model.draftStorage !== 'loading'
  )
    return model.currentSession;
}

/** Keep selection native. Never keep a second copy of the selected message in React state. */
export function ChatSelection({
  scroller,
  model
}: {
  scroller: RefObject<HTMLElement | null>;
  model: WorkbenchState;
}) {
  const [mode, setMode] = useState<'copy' | 'quote'>();
  const [pending, setPending] = useState(false);
  const latest = useRef<WorkbenchState | null>(null);
  useLayoutEffect(() => {
    latest.current = model;
    return () => {
      latest.current = null;
    };
  }, [model]);
  const session = quoteSession(model);
  const terminal = useContext(TerminalComposer);
  // The scroller mounts after the header. Read its ref after the full tree has committed.
  useEffect(() => {
    const doc = scroller.current?.ownerDocument;
    if (!doc) return;
    const update = () => {
      const selection = transcriptSelection(scroller.current);
      if (!selection) setMode(undefined);
      else
        setMode(
          session && (canQuoteMessage(selection, session) || (terminal && selectedOutput(selection, session)))
            ? 'quote'
            : 'copy'
        );
    };
    update();
    doc.addEventListener('selectionchange', update);
    return () => doc.removeEventListener('selectionchange', update);
  }, [scroller, session, terminal]);
  if (!mode) return null;
  const copy = async () => {
    const text = transcriptSelection(scroller.current)?.toString();
    if (!text) {
      model.flashBanner('请重新选中要复制的文字。');
      return;
    }
    try {
      await copyText(text);
      latest.current?.flashBanner('已复制选中内容');
    } catch {
      latest.current?.flashBanner('复制失败，请右键复制选中文字。');
    }
  };

  const quote = async () => {
    if (pending || !session) return;
    const selection = transcriptSelection(scroller.current);
    const pre = selection && selectedOutput(selection, session);
    if (terminal && pre) {
      terminal(pre);
      return;
    }
    if (!selection || !canQuoteMessage(selection, session)) {
      model.flashBanner('请在同一条提问或回复中重新选择文字。');
      return;
    }
    const range = selection.getRangeAt(0);
    setPending(true);
    try {
      // The component is keyed by session. Recheck the latest streaming content
      // after hashing, and abandon the capture if the user navigated away.
      const captured = await captureMessageQuote(selection, session, () =>
        latest.current ? (quoteSession(latest.current) ?? undefined) : undefined
      );
      const active = latest.current;
      if (!active || quoteSession(active)?.id !== session.id) return;
      if (selection.rangeCount && selection.getRangeAt(0) === range) selection.removeAllRanges();
      attachSourceQuote(active, captured);
    } catch (error) {
      latest.current?.flashBanner(error instanceof Error ? error.message : '无法核对原文，请重新选择。');
    } finally {
      if (latest.current) setPending(false);
    }
  };

  return (
    <div className="chat-selection-actions" role="group" aria-label="选中内容">
      <button
        type="button"
        className="chat-copy-selection"
        aria-label="复制选中内容"
        title="复制选中内容"
        onMouseDown={(event) => event.preventDefault()}
        onClick={copy}
      >
        <WorkbenchIcon name="copy" />
        <span>复制</span>
      </button>
      {mode === 'quote' && (
        <button
          type="button"
          className="chat-quote-selection"
          aria-label="引用选中内容"
          title="引用到输入框，继续追问"
          disabled={pending}
          onMouseDown={(event) => event.preventDefault()}
          onClick={quote}
        >
          <WorkbenchIcon name="quote" />
          <span>引用</span>
        </button>
      )}
    </div>
  );
}
