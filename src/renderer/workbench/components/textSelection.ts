import { useLayoutEffect, useState, type RefObject } from 'react';

export function hasTextSelection(element: HTMLElement) {
  const selection = element.ownerDocument.getSelection();
  return Boolean(selection && !selection.isCollapsed && selection.containsNode(element, true));
}

/** Keep the rendered Markdown subtree stable across a drag, stream updates and the final reply. */
export function useSelectableText<T extends string | object>(
  container: RefObject<HTMLElement | null>,
  text: T
) {
  const [visible, setVisible] = useState(text);
  useLayoutEffect(() => {
    if (text === visible) return;
    const element = container.current;
    if (!element) return;
    const doc = element.ownerDocument;
    const sync = (event: Event) => {
      // Chromium may clear :active only after dispatching the pointer release.
      if (event.type === 'selectionchange' && element.matches(':active')) return;
      if (!hasTextSelection(element)) setVisible(text);
    };
    // Check at commit time. A chunk can arrive before Chromium sends selectionchange.
    if (!hasTextSelection(element) && !element.matches(':active')) {
      setVisible(text);
      return;
    }
    doc.addEventListener('selectionchange', sync);
    doc.addEventListener('pointerup', sync, true);
    doc.addEventListener('pointercancel', sync, true);
    doc.defaultView?.addEventListener('blur', sync);
    return () => {
      doc.removeEventListener('selectionchange', sync);
      doc.removeEventListener('pointerup', sync, true);
      doc.removeEventListener('pointercancel', sync, true);
      doc.defaultView?.removeEventListener('blur', sync);
    };
  }, [container, text, visible]);
  return visible;
}
