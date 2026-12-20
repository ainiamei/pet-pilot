import { useEffect, useState, type RefObject } from 'react';
import { copyText } from '../../shared/copyText';
import { WorkbenchIcon } from '../WorkbenchIcon';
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

/** Keep selection native. Never keep a second copy of the selected message in React state. */
export function ChatSelection({
  scroller,
  notify
}: {
  scroller: RefObject<HTMLElement | null>;
  notify: (message: string) => void;
}) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const doc = scroller.current?.ownerDocument;
    if (!doc) return;
    const update = () => setVisible(Boolean(transcriptSelection(scroller.current)));
    update();
    doc.addEventListener('selectionchange', update);
    return () => doc.removeEventListener('selectionchange', update);
  }, [scroller]);
  if (!visible) return null;
  const copy = async () => {
    const text = transcriptSelection(scroller.current)?.toString();
    if (!text) {
      notify('请重新选中要复制的文字。');
      return;
    }
    try {
      await copyText(text);
      notify('已复制选中内容');
    } catch {
      notify('复制失败，请右键复制选中文字。');
    }
  };
  return (
    <button
      type="button"
      className="chat-copy-selection"
      aria-label="复制选中内容"
      title="复制选中内容"
      onMouseDown={(event) => event.preventDefault()}
      onClick={copy}
    >
      <WorkbenchIcon name="copy" />
      <span>复制选中内容</span>
    </button>
  );
}
