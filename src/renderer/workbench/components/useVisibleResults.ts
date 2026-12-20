import { useLayoutEffect, useRef, type RefObject } from 'react';

type Marker = { messageId: string; outcomeId: string };
type Report = (ids: string[]) => void;

const dwellMs = 800;
const overlays = 'dialog[open], [aria-modal="true"], :popover-open';

// Progress, reasoning and controls can fill several screens before the answer starts.
function resultBody(reply: HTMLElement, viewport: DOMRect) {
  if (
    reply.closest('[aria-hidden="true"], [inert]') ||
    reply.querySelector('.turn-progress, .resume-markdown')
  )
    return;
  const body = reply.querySelector('.md-content');
  if (body) return visible(body, viewport) ? body : undefined;
  const outputs = reply.querySelectorAll(
    '.chat-artifact-links[aria-label="交付文件"] button, .tool-body > pre:nth-of-type(2), ' +
      '.command-output:has(+ [data-action="copy-output"]:enabled)'
  );
  for (const output of outputs) if (visible(output, viewport)) return output;
}

function visible(body: Element, viewport: DOMRect) {
  const box = body.getBoundingClientRect();
  const top = Math.max(box.top, viewport.top, 0);
  const bottom = Math.min(box.bottom, viewport.bottom, window.innerHeight);
  const left = Math.max(box.left, viewport.left, 0);
  const right = Math.min(box.right, viewport.right, window.innerWidth);
  // Use a readable portion of the viewport for replies taller than a screen.
  if (
    bottom <= top ||
    right <= left ||
    bottom - top < Math.min(box.height * 0.6, Math.max(18, viewport.height * 0.4), 80) ||
    right - left < Math.min(box.width, viewport.width) / 2 ||
    !body.checkVisibility({ opacityProperty: true, visibilityProperty: true })
  )
    return false;
  return (
    body.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2)) &&
    Boolean(body.textContent?.trim())
  );
}

function observeResults(root: HTMLDivElement, sessionId: string) {
  const reported = new Set<string>();
  let markers = new Map<string, string>();
  let report: Report;
  let pending = new Map<string, { body: Element; since: number }>();
  let frame = 0;
  let timer = 0;

  function pause() {
    window.clearTimeout(timer);
    cancelAnimationFrame(frame);
    frame = 0;
    pending.clear();
  }

  function check() {
    frame = 0;
    window.clearTimeout(timer);
    if (
      !root.isConnected ||
      document.hidden ||
      !document.hasFocus() ||
      Array.from(document.querySelectorAll(overlays)).some((node) => node.checkVisibility())
    ) {
      pause();
      return;
    }
    const now = performance.now();
    const viewport = root.getBoundingClientRect();
    const next = new Map<string, { body: Element; since: number }>();
    const read: string[] = [];
    let due = Infinity;
    for (const reply of root.querySelectorAll<HTMLElement>('.msg-assistant[data-outcome-id]')) {
      const id = reply.dataset.outcomeId;
      if (
        !id ||
        reported.has(id) ||
        !markers.has(id) ||
        reply.closest<HTMLElement>('[data-message-id]')?.dataset.messageId !== markers.get(id)
      )
        continue;
      const body = resultBody(reply, viewport);
      if (!body) continue;
      const last = pending.get(id);
      const since = last?.body === body ? last.since : now;
      if (now - since >= dwellMs) {
        reported.add(id);
        read.push(id);
      } else {
        next.set(id, { body, since });
        due = Math.min(due, since + dwellMs);
      }
    }
    pending = next;
    if (next.size) timer = window.setTimeout(schedule, Math.ceil(due - now));
    if (read.length) report(read);
  }

  // One frame per layout change and one deadline for the whole visible batch.
  function schedule() {
    if (!frame && markers.size > reported.size) frame = requestAnimationFrame(check);
  }

  function visibility() {
    if (document.hidden) pause();
    else schedule();
  }

  const resize = new ResizeObserver(schedule);
  resize.observe(root);
  const changes = new MutationObserver((records) => {
    if (markers.size === reported.size) return;
    if (
      records.some((record) => {
        if (root.contains(record.target)) return true;
        if (record.type === 'attributes')
          return (
            record.attributeName === 'open' ||
            record.attributeName === 'aria-modal' ||
            (record.target instanceof Element &&
              (record.target.matches(overlays) || record.target.contains(root)))
          );
        return [...record.addedNodes, ...record.removedNodes].some(
          (node) => node instanceof Element && (node.matches(overlays) || node.querySelector(overlays))
        );
      })
    )
      schedule();
  });
  changes.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [
      'aria-hidden',
      'data-outcome-id',
      'data-message-id',
      'open',
      'aria-modal',
      'hidden',
      'inert'
    ]
  });
  window.addEventListener('blur', pause);
  window.addEventListener('focus', schedule);
  document.addEventListener('visibilitychange', visibility);
  document.addEventListener('toggle', schedule, true);
  root.addEventListener('scroll', schedule);
  root.addEventListener('load', schedule, true);

  return {
    root,
    sessionId,
    update(entries: readonly Marker[], onRead: Report) {
      report = onRead;
      if (
        entries.length === markers.size &&
        entries.every(({ messageId, outcomeId }) => markers.get(outcomeId) === messageId)
      )
        return;
      const next = new Map(entries.map(({ messageId, outcomeId }) => [outcomeId, messageId]));
      for (const [id, message] of markers) {
        if (next.get(id) !== message) {
          pending.delete(id);
          reported.delete(id);
        }
      }
      markers = next;
      schedule();
    },
    disconnect() {
      markers.clear();
      pause();
      resize.disconnect();
      changes.disconnect();
      window.removeEventListener('blur', pause);
      window.removeEventListener('focus', schedule);
      document.removeEventListener('visibilitychange', visibility);
      document.removeEventListener('toggle', schedule, true);
      root.removeEventListener('scroll', schedule);
      root.removeEventListener('load', schedule, true);
    }
  };
}

/** Count a finished reply only after its body stays visible in the active conversation. */
export function useVisibleResults(
  scroller: RefObject<HTMLDivElement | null>,
  sessionId: string,
  markers: readonly Marker[],
  onRead: Report
) {
  const observer = useRef<ReturnType<typeof observeResults> | undefined>(undefined);
  useLayoutEffect(() => {
    const root = scroller.current;
    if (
      observer.current &&
      (observer.current.root !== root || observer.current.sessionId !== sessionId || !markers.length)
    ) {
      observer.current.disconnect();
      observer.current = undefined;
    }
    if (!root || !sessionId || !markers.length) return;
    observer.current ??= observeResults(root, sessionId);
    observer.current.update(markers, onRead);
  });
  useLayoutEffect(
    () => () => {
      observer.current?.disconnect();
      observer.current = undefined;
    },
    []
  );
}
