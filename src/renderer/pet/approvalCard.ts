import type { ApprovalRequest } from '../../shared/types';
import { copyText } from '../shared/copyText';

export function updateText(element: Element, value: string) {
  // Replacing an identical text node would clear the native selection.
  if (element.textContent !== value) element.textContent = value;
}

export function bindCopy(button: HTMLButtonElement, read: () => string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;
  const label = button.textContent;
  button.addEventListener('click', async () => {
    const text = read();
    if (!text || !button.isConnected) return;
    const request = ++revision;
    let copied = false;
    try {
      await copyText(text);
      copied = true;
    } catch {
      // Never report success for a failed clipboard write.
    }
    if (request !== revision || !button.isConnected) return;
    clearTimeout(timer);
    button.textContent = copied ? '已复制' : '复制失败';
    timer = setTimeout(() => {
      button.textContent = label;
    }, 1600);
  });
  return () => {
    revision++;
    clearTimeout(timer);
    button.textContent = label;
  };
}

type CardRequest = Pick<ApprovalRequest, 'id' | 'sessionId' | 'title' | 'detail'>;

function readApproval(presence: unknown): CardRequest | undefined {
  if (
    !presence ||
    typeof presence !== 'object' ||
    !('phase' in presence) ||
    presence.phase !== 'approval_needed' ||
    !('sessionId' in presence) ||
    !('pendingApproval' in presence)
  )
    return;
  const request = presence.pendingApproval;
  if (
    !request ||
    typeof request !== 'object' ||
    !('id' in request) ||
    typeof request.id !== 'string' ||
    !request.id.trim() ||
    !('sessionId' in request) ||
    typeof request.sessionId !== 'string' ||
    !request.sessionId ||
    request.sessionId !== presence.sessionId ||
    !('title' in request) ||
    typeof request.title !== 'string' ||
    !request.title.trim() ||
    !('detail' in request) ||
    typeof request.detail !== 'string'
  )
    return;
  const { id, sessionId, title, detail } = request;
  return { id, sessionId, title, detail };
}

export function createApprovalCard(card: HTMLElement) {
  const title = card.querySelector<HTMLElement>('#appr-title')!;
  const detail = card.querySelector<HTMLElement>('#appr-detail')!;
  const notice = card.querySelector<HTMLElement>('#appr-notice')!;
  const actions = card.querySelector<HTMLElement>('.appr-btns')!;
  const template = card.querySelector<HTMLTemplateElement>('#appr-controls')!;
  let current: CardRequest | undefined;

  return (presence: unknown): string | undefined => {
    const request = readApproval(presence);
    if (!request) {
      if (!current) return;
      current = undefined;
      card.classList.add('hidden');
      actions.replaceChildren();
      return;
    }
    if (current?.id === request.id) {
      if (
        current.sessionId !== request.sessionId ||
        current.title !== request.title ||
        current.detail !== request.detail
      ) {
        actions.replaceChildren();
        notice.textContent = '审批内容已变化，请在工作台重新核对。';
      }
      return current.id;
    }

    // Separate controls for each request. A mouse or key release over a newer
    // card must never complete a gesture that started on the previous one.
    current = request;
    const controls = template.content.cloneNode(true) as DocumentFragment;
    const allow = controls.querySelector<HTMLButtonElement>('#appr-allow-btn')!;
    const deny = controls.querySelector<HTMLButtonElement>('#appr-deny-btn')!;
    const copy = controls.querySelector<HTMLButtonElement>('#appr-copy-btn')!;
    bindCopy(copy, () => [request.title, request.detail].filter(Boolean).join('\n'));
    const decide = async (approved: boolean) => {
      if (current !== request || !allow.isConnected || allow.disabled || deny.disabled) return;
      allow.disabled = deny.disabled = true;
      notice.textContent = '正在核对审批…';
      let result: unknown;
      try {
        result = await window.pilotAPI.resolveApproval(request.id, approved);
      } catch {
        // A lost reply doesn't establish whether the decision was applied.
      }
      if (current !== request || !allow.isConnected) return;
      if (result === true) {
        card.classList.add('hidden');
        return;
      }
      notice.textContent =
        result === false ? '审批已失效，请在工作台核对。' : '未能确认审批结果，请在工作台核对。';
      const review = document.createElement('button');
      review.type = 'button';
      review.textContent = '查看原任务';
      review.addEventListener('click', () => {
        if (current === request) window.pilotAPI.openWorkbench('tasks', request.sessionId);
      });
      actions.replaceChildren(copy, review);
    };
    allow.addEventListener('click', (event) => {
      if (event.detail <= 1) void decide(true);
    });
    deny.addEventListener('click', (event) => {
      if (event.detail <= 1) void decide(false);
    });
    title.textContent = request.title;
    detail.textContent = request.detail;
    notice.textContent = '';
    actions.replaceChildren(controls);
    card.classList.remove('hidden');
    title.scrollTop = detail.scrollTop = 0;
    window.pilotAPI.setPetHitTestable(true);
    return request.id;
  };
}
