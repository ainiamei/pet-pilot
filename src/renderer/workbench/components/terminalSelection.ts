import { excerptAt, quoteOwner } from '../../../shared/messageQuote';
import {
  detailUnavailable,
  isTerminalDetail,
  parseTerminalDetailResult,
  type TerminalDetail
} from '../../../shared/terminalDetail';
import type { TerminalQuote } from '../../../shared/sourceQuote';
import {
  changedTerminal,
  terminalQuoteProof,
  terminalQuoteVersion,
  terminalRecord,
  terminalText,
  type TerminalRange,
  type TerminalTarget
} from '../../../shared/terminalQuote';
import type { AgentSession } from '../../../shared/types';
import { digest } from './messageSelection';

export type TerminalPick =
  | { live: false; range: TerminalRange; payload: string; selected?: string }
  | { live: true; range: TerminalTarget; text: string; toolIndex: number; toolId: string };

/** Only ask for the bound attempt and verify the returned text before it enters the DOM. */
export async function readDetail(target: TerminalTarget, expected: TerminalDetail | undefined) {
  if (!isTerminalDetail(expected)) throw new Error(detailUnavailable);
  const { sessionId, messageId, logId } = target;
  const response = parseTerminalDetailResult(
    await window.pilotAPI.readTerminalDetail({ sessionId, messageId, logId }).catch(() => undefined)
  );
  if (
    !response.ok ||
    response.truncated !== expected.truncated ||
    response.text.length !== expected.length ||
    (await digest(response.text)) !== expected.digest
  )
    throw new Error(detailUnavailable);
  return response.text;
}

function output(node: Node) {
  return (node instanceof Element ? node : node.parentElement)?.closest<HTMLPreElement>('pre.command-output');
}

function owner(pre: HTMLPreElement, session: AgentSession) {
  const panel = pre.closest<HTMLElement>('.command-panel');
  const messageId = pre.closest<HTMLElement>('[data-message-id]')?.dataset.messageId;
  const logId = panel?.dataset.commandId;
  if (!panel || !messageId || !logId || pre.dataset.empty === 'true') return;
  const target = { sessionId: session.id, messageId, logId };
  if (panel.classList.contains('live-command')) {
    const message = quoteOwner(session, messageId, 'assistant');
    const toolIndex = Number(panel.dataset.toolIndex);
    const call = message?.toolCalls?.[toolIndex];
    if (!call || call.id !== panel.dataset.toolId || !['run_shell', 'verify_project'].includes(call.name))
      return;
    return { live: true, target, toolIndex, toolId: call.id } as const;
  }
  const log = terminalRecord(session, target);
  if (log) return { live: false, target, log } as const;
}

export function selectedOutput(selection: Selection, session: AgentSession) {
  if (selection.isCollapsed || selection.rangeCount !== 1) return;
  const range = selection.getRangeAt(0);
  const pre = output(range.startContainer);
  if (pre && pre === output(range.endContainer) && owner(pre, session)) return pre;
}

/** A collapsed preview contains just the last three lines. Anchor it to the end
 * of the record rather than searching for the first occurrence of the selection. */
export function pickTerminal(
  pre: HTMLPreElement,
  session: AgentSession,
  selection: Selection | null
): TerminalPick {
  const bound = owner(pre, session);
  if (!bound) throw new Error(changedTerminal);
  const visible = pre.textContent ?? '';
  const selected = selection && !selection.isCollapsed;
  let start = 0;
  let end = visible.length;
  if (selected) {
    if (selectedOutput(selection, session) !== pre) throw new Error('请只在这条命令的输出里选择文字。');
    const range = selection.getRangeAt(0);
    const before = range.cloneRange();
    before.selectNodeContents(pre);
    before.setEnd(range.startContainer, range.startOffset);
    start = before.toString().length;
    end = start + range.toString().length;
  }
  if (bound.live) {
    if (!selected || pre.dataset.empty === 'true') throw new Error('请先选中命令输出。');
    return {
      live: true,
      range: bound.target,
      text: excerptAt(visible, start, end),
      toolIndex: bound.toolIndex,
      toolId: bound.toolId
    };
  }
  if (pre.dataset.detail === 'true') {
    if (!selected) throw new Error('请先在详细输出里选择要引用的片段。');
    const range = { ...bound.target, start, end, detail: true } as const;
    const { payload, text } = terminalQuoteProof(session, range, visible);
    return { live: false, range, payload, selected: text };
  }
  const full = terminalText(bound.log.output);
  const shown = pre.dataset.expanded === 'true' ? full : full.replace(/\n+$/, '');
  if (!visible || !shown.endsWith(visible)) throw new Error(changedTerminal);
  const offset = shown.length - visible.length;
  const range = {
    ...bound.target,
    start: selected ? start + offset : 0,
    end: selected ? end + offset : full.length
  };
  const { payload } = terminalQuoteProof(session, range);
  return { live: false, range, payload };
}

export async function resolvePick(pick: TerminalPick, session: AgentSession) {
  if (!pick.live) {
    if (terminalQuoteVersion(session, pick.range) !== pick.payload) throw new Error(changedTerminal);
    if (pick.range.detail) {
      const detail = await readDetail(pick.range, terminalRecord(session, pick.range)?.detail);
      if (terminalQuoteProof(session, pick.range, detail).text !== pick.selected)
        throw new Error(changedTerminal);
    }
    return pick;
  }
  const record = terminalRecord(session, pick.range);
  if (!record) {
    const message = quoteOwner(session, pick.range.messageId, 'assistant');
    if (
      message?.runStatus === 'running' &&
      !session.terminalLogs?.some((item) => item.id === pick.range.logId)
    )
      return;
    throw new Error(changedTerminal);
  }
  if (record.toolId !== pick.toolId || record.toolIndex !== pick.toolIndex) throw new Error(changedTerminal);
  // The final receipt can reorder stderr/stdout, overwrite progress lines or
  // trim the middle. Never guess which duplicate or missing text the user meant.
  if (record.detail?.truncated)
    throw new Error('部分输出已省略，无法确定片段是否唯一，请在执行记录中重新选择。');
  const detail = record.detail ? await readDetail(pick.range, record.detail) : undefined;
  const text = detail ?? terminalText(record.output);
  const start = text.indexOf(pick.text);
  if (start < 0 || start !== text.lastIndexOf(pick.text))
    throw new Error('最终输出中找不到唯一匹配的片段，请在执行记录中重新选择。');
  const range: TerminalRange = {
    ...pick.range,
    start,
    end: start + pick.text.length,
    ...(detail !== undefined && { detail: true })
  };
  return { live: false, range, payload: terminalQuoteProof(session, range, detail).payload } as const;
}

export async function previewTerminalQuote(session: AgentSession, quote: TerminalQuote) {
  const payload = terminalQuoteVersion(session, quote);
  if ((await digest(payload)) !== quote.digest) throw new Error(changedTerminal);
  const detail = quote.detail ? await readDetail(quote, terminalRecord(session, quote)?.detail) : undefined;
  const { text, exitCode, outcome } = terminalQuoteProof(session, quote, detail);
  return { text, exitCode, outcome };
}
