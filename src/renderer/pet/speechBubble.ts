import { bindCopy } from './approvalCard';

// A stationary cursor, retained focus or lost pointer release must not pin an
// always-on-top window indefinitely. Further interaction renews this interval.
const IDLE_LIMIT_MS = 60_000;

export function createSpeechBubble(bubble: HTMLElement, text: HTMLElement) {
  const button = bubble.querySelector<HTMLButtonElement>('#speech-copy-btn')!;
  let timer: number | undefined;
  let duration: number | undefined;
  let hovering = false;
  let focused = false;
  let dragging = false;

  function speechSelection() {
    const selection = document.getSelection();
    if (
      selection &&
      !selection.isCollapsed &&
      text.contains(selection.anchorNode) &&
      text.contains(selection.focusNode)
    )
      return selection;
  }

  function hide() {
    duration = undefined;
    hovering = false;
    focused = false;
    dragging = false;
    window.clearTimeout(timer);
    resetCopy();
    // Chromium can retain the range across display:none. A later identical
    // reply reuses the text node and would otherwise copy the old excerpt.
    speechSelection()?.removeAllRanges();
    bubble.classList.add('hidden');
  }

  function refresh() {
    window.clearTimeout(timer);
    // A zero duration is the login prompt. Only completion may dismiss it.
    if (!duration) return;
    timer = window.setTimeout(hide, hovering || focused || dragging ? IDLE_LIMIT_MS : duration);
  }

  button.addEventListener('mousedown', (event) => event.preventDefault());
  const resetCopy = bindCopy(button, () => {
    refresh();
    return speechSelection()?.toString() || text.textContent || '';
  });
  document.addEventListener('copy', () => {
    if (speechSelection()) refresh();
  });
  document.addEventListener('selectionchange', () => {
    if (dragging && speechSelection()) refresh();
  });
  bubble.addEventListener('pointerenter', () => {
    hovering = true;
    refresh();
  });
  bubble.addEventListener('pointerleave', () => {
    hovering = false;
    refresh();
  });
  bubble.addEventListener('pointerdown', (event) => {
    if (event.button === 0) dragging = true;
    refresh();
  });
  const release = () => {
    if (!dragging) return;
    dragging = false;
    refresh();
  };
  window.addEventListener('pointerup', release);
  window.addEventListener('pointercancel', release);
  bubble.addEventListener('focusin', () => {
    // Scrollable text may also receive focus on mouse down.
    focused = !dragging;
    refresh();
  });
  bubble.addEventListener('focusout', () => {
    focused = false;
    refresh();
  });
  bubble.addEventListener('keydown', refresh);
  text.addEventListener('scroll', refresh);
  window.addEventListener('blur', () => {
    hovering = false;
    focused = false;
    dragging = false;
    refresh();
  });
  window.addEventListener('pagehide', hide);

  return {
    show(message: string, ms: number) {
      const changed = text.textContent !== message;
      const opening = duration === undefined;
      duration = ms;
      if (changed || opening) {
        resetCopy();
        text.textContent = message;
        bubble.classList.remove('hidden');
        text.scrollTop = 0;
      }
      refresh();
    },
    endTakeover() {
      if (duration === 0) hide();
    }
  };
}
