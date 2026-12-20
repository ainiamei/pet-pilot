import { excerptAt, quoteOwner } from './messageQuote';
import { isSessionId } from './sessionHistory';
import type { TerminalQuote } from './sourceQuote';
import { isTestSummary, testIssue } from './testEvidence';
import type { AgentSession, TerminalLogRecord } from './types';

export function commandResult(log: TerminalLogRecord) {
  const reportedIssue = typeof log.verificationIssue === 'string' ? log.verificationIssue.trim() : '';
  if (log.stopConfirmed === false && (log.aborted || log.timedOut)) {
    return {
      state: log.timedOut ? '超时 · 停止待确认' : '停止待确认',
      issue: reportedIssue || '尚未确认原命令已退出，请核对后再继续。'
    };
  }
  if (log.timedOut) return { state: '超时' };
  if (log.withdrawn === true) return { state: '已撤回', issue: reportedIssue };
  if (log.aborted) return { state: '已取消' };
  const issue = reportedIssue || testIssue(log.tests);
  return { state: issue ? '核验失败' : log.exitCode === 0 ? '完成' : '失败', issue };
}

type Conversation = Pick<AgentSession, 'id' | 'messages' | 'terminalLogs'>;
export type TerminalTarget = Pick<TerminalQuote, 'sessionId' | 'messageId' | 'logId'>;
export type TerminalRange = TerminalTarget & Pick<TerminalQuote, 'start' | 'end'>;

export const changedTerminal = '原命令输出已变化或不在当前会话的执行记录中，请移除后重新选择。';

export function terminalText(output: string) {
  return output.replace(/\r\n?/g, '\n');
}

/** Tool IDs may recur across rounds. Match the turn, call position and individual attempt together. */
function boundCommand(session: Conversation | undefined, target: TerminalTarget) {
  if (!session || session.id !== target.sessionId || !isSessionId(target.logId)) return;
  const owner = quoteOwner(session, target.messageId, 'assistant');
  const records = session.terminalLogs?.filter((item) => item.id === target.logId);
  if (!owner || records?.length !== 1) return;
  const [log] = records;
  if (
    log.messageId !== owner.id ||
    log.toolIndex === undefined ||
    !Number.isSafeInteger(log.toolIndex) ||
    log.toolIndex < 0 ||
    typeof log.toolId !== 'string' ||
    !log.toolId ||
    !Number.isSafeInteger(log.exitCode) ||
    !Number.isFinite(log.timestamp) ||
    typeof log.command !== 'string' ||
    typeof log.cwd !== 'string' ||
    typeof log.output !== 'string' ||
    [log.withdrawn, log.stopConfirmed, log.aborted, log.timedOut, log.escalated].some(
      (flag) => flag !== undefined && typeof flag !== 'boolean'
    ) ||
    (log.verificationIssue !== undefined && typeof log.verificationIssue !== 'string') ||
    (log.tests !== undefined && !isTestSummary(log.tests))
  )
    return;
  const tool = owner.toolCalls?.[log.toolIndex];
  if (!tool || tool.id !== log.toolId || (tool.name !== 'run_shell' && tool.name !== 'verify_project'))
    return;
  return { log, toolName: tool.name };
}

export function terminalRecord(session: Conversation | undefined, target: TerminalTarget) {
  return boundCommand(session, target)?.log;
}

/** Only text, outcome and exitCode may enter the prompt. The payload is local hash input. */
export function terminalQuoteProof(session: Conversation | undefined, range: TerminalRange) {
  const bound = boundCommand(session, range);
  if (!bound) throw new Error(changedTerminal);
  const { log, toolName } = bound;
  // A silent command still has an exit receipt. Empty offsets cannot refer to nonempty output.
  const text =
    range.start === 0 && range.end === 0 && !log.output.trim()
      ? ''
      : excerptAt(terminalText(log.output), range.start, range.end);
  const outcome = commandResult(log).state;
  const payload = JSON.stringify([
    range.sessionId,
    range.messageId,
    log.id,
    toolName,
    log.toolId,
    log.toolIndex,
    log.timestamp,
    log.command,
    log.cwd,
    log.escalated,
    log.exitCode,
    log.withdrawn,
    log.aborted,
    log.stopConfirmed,
    log.timedOut,
    log.verificationIssue,
    log.tests,
    log.output,
    outcome,
    range.start,
    range.end
  ]);
  return { payload, text, exitCode: log.exitCode, outcome };
}
