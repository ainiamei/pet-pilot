import { useCallback, useLayoutEffect, useState, type RefObject } from 'react';

export function hasTextSelection(element: HTMLElement) {
  const selection = element.ownerDocument.getSelection();
  return Boolean(selection && !selection.isCollapsed && selection.containsNode(element, true));
}

/** Keep the rendered subtree stable across a drag, stream updates and the final reply.
 * For a rolling log, check its old scroll position before replacing the contents. */
export function useSelectableText<T extends string | object | undefined>(
  container: RefObject<HTMLElement | null>,
  text: T,
  followEnd = false
) {
  const [visible, setVisible] = useState(text);
  const [held, setHeld] = useState(false);
  const showLatest = useCallback(() => {
    setVisible(text);
    setHeld(false);
  }, [text]);
  useLayoutEffect(() => {
    if (text === visible) return;
    const element = container.current;
    if (!element) return;
    const doc = element.ownerDocument;
    const sync = (event?: Event) => {
      // Chromium may clear :active only after dispatching the pointer release.
      if (
        (!event || event.type === 'selectionchange' || event.type === 'scroll') &&
        element.matches(':active')
      )
        return;
      if (hasTextSelection(element)) return;
      if (followEnd && element.scrollHeight - element.scrollTop - element.clientHeight >= 8) return;
      showLatest();
      return true;
    };
    // Check at commit time. A chunk can arrive before Chromium sends selectionchange.
    if (sync()) return;
    // Avoid announcing new output on each ordinary frame before React paints it.
    setHeld(true);
    if (followEnd) element.addEventListener('scroll', sync);
    doc.addEventListener('selectionchange', sync);
    doc.addEventListener('pointerup', sync, true);
    doc.addEventListener('pointercancel', sync, true);
    doc.defaultView?.addEventListener('blur', sync);
    return () => {
      if (followEnd) element.removeEventListener('scroll', sync);
      doc.removeEventListener('selectionchange', sync);
      doc.removeEventListener('pointerup', sync, true);
      doc.removeEventListener('pointercancel', sync, true);
      doc.defaultView?.removeEventListener('blur', sync);
    };
  }, [container, text, visible, showLatest, followEnd]);
  return { visible, held: held && visible !== text, showLatest };
}
