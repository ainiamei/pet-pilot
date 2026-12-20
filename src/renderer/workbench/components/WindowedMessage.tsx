import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

type ScrollObserver = { watch: IntersectionObserver; callbacks: Map<Element, (visible: boolean) => void> };
const observers = new WeakMap<Element, ScrollObserver>();

function track(node: Element, visible: (value: boolean) => void) {
  const root = node.closest('.chat-scroll');
  if (!root || !window.IntersectionObserver) {
    visible(true);
    return () => {};
  }
  let observer = observers.get(root);
  if (!observer) {
    const callbacks = new Map<Element, (visible: boolean) => void>();
    const watch = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) callbacks.get(entry.target)?.(entry.isIntersecting);
      },
      { root, rootMargin: '850px 0px', threshold: 0 }
    );
    observer = { watch, callbacks };
    observers.set(root, observer);
  }
  observer.callbacks.set(node, visible);
  observer.watch.observe(node);
  return () => {
    observer.watch.unobserve(node);
    observer.callbacks.delete(node);
    if (!observer.callbacks.size) {
      observer.watch.disconnect();
      observers.delete(root);
    }
  };
}

export function WindowedMessage({
  defer,
  estimate,
  children,
  messageId,
  pinned
}: {
  defer: boolean;
  estimate: number;
  children: () => ReactNode;
  messageId: string;
  pinned: boolean;
}) {
  const element = useRef<HTMLDivElement>(null);
  const height = useRef(estimate);
  const [nearby, setNearby] = useState(false);
  const show = !defer || nearby || pinned;

  useEffect(() => {
    const node = element.current;
    if (!defer || !node) return;
    return track(node, (visible) => {
      // Keep both ends of a drag selection and a pinned quote's return button
      // mounted as the viewport moves. Refocus can precede the next intersection event.
      const selection = window.getSelection();
      setNearby(
        visible ||
          pinned ||
          node.contains(document.activeElement) ||
          Boolean(selection && !selection.isCollapsed && selection.containsNode(node, true))
      );
    });
  }, [defer, pinned]);

  useLayoutEffect(() => {
    const node = element.current;
    if (!show || !node) return;
    const read = () => {
      height.current = Math.max(42, node.getBoundingClientRect().height);
    };
    read();
    const observer = new ResizeObserver(read);
    observer.observe(node);
    return () => observer.disconnect();
  }, [show]);

  return (
    <div
      className="msg-block"
      data-message-id={messageId}
      ref={element}
      style={show ? undefined : { minHeight: height.current }}
      aria-hidden={show ? undefined : true}
    >
      {show ? children() : null}
    </div>
  );
}
