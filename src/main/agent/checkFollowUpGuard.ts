import { createHash } from 'node:crypto';
import {
  checkFollowUp,
  linkedCheckIntent,
  quotedCheckIntent,
  sameCheckRange
} from '../../shared/checkFollowUp';
import { commandResult, terminalRecord } from '../../shared/terminalQuote';
import { testCounts } from '../../shared/testEvidence';
import type { TerminalQuote, TurnQuote } from '../../shared/sourceQuote';
import type { TerminalDetailReader } from '../store/terminalDetails';
import { verifiedTerminalQuote } from './terminalReferences';
import type { AgentSession, ExecutionMode } from '../../shared/types';
import { commandKind } from './projectVerification';
import { bindQuotedChecks } from './quotedChecks';

interface Request {
  sourceQuotes?: TurnQuote[];
  prompt: string;
  mode?: ExecutionMode;
  requestedMode?: ExecutionMode;
  skillId?: string;
  attachments?: string[];
  remote?: boolean;
  research?: unknown;
  mentionPin?: unknown;
  imChoice?: unknown;
  sourceContext?: string;
}

const expired = '关联的检查已变化，未执行操作。请在执行记录中重新选择要核对的命令。';

export function linkedFollowUp(request: Pick<Request, 'sourceQuotes'>) {
  return request.sourceQuotes?.some(
    (quote) => 'kind' in quote && quote.kind === 'terminal' && quote.followUp
  );
}

/** Answer only from the verified process receipts, never from console prose. */
export function terminalStatusText(session: AgentSession, quotes: readonly TurnQuote[]) {
  let passed = 0;
  const results = quotes.map((quote) => {
    const log = 'kind' in quote && quote.kind === 'terminal' && terminalRecord(session, quote);
    if (!log) throw new Error(expired);
    const { state } = commandResult(log);
    if (quotes.length === 1)
      return (
        '该次命令' +
        state +
        '，退出码为 ' +
        log.exitCode +
        '。' +
        (log.tests ? '\n\n' + testCounts(log.tests) + '。' : '')
      );
    if (state === '完成') passed++;
    return (
      '- `' +
      log.command.replace(/[`\r\n]/gu, ' ') +
      '` ' +
      (state === '完成' ? '通过' : state) +
      '，退出码 ' +
      log.exitCode +
      (log.tests ? '。' + testCounts(log.tests) : '')
    );
  });
  if (results.length === 1) return results[0];
  const failed = results.length - passed;
  return (
    '上次检查有 ' +
    passed +
    ' 项通过' +
    (failed ? '，' + failed + ' 项未通过' : '') +
    '。\n\n' +
    results.join('\n')
  );
}

/** Check a pinned target before retiring a waiting task. An explicit selection may
 * name an older attempt. An inferred reference must still resolve to the same one. */
export function checkRequestProblem(
  session: AgentSession | undefined,
  request: Request,
  details?: TerminalDetailReader
) {
  if (!request.sourceQuotes?.length) return;
  const quotes = request.sourceQuotes.filter(
    (item): item is TerminalQuote => 'kind' in item && item.kind === 'terminal'
  );
  if (!quotes.length) return;
  const mode = request.requestedMode ?? request.mode ?? 'auto';
  const automatic = linkedFollowUp(request);
  const executing =
    quotes.length === request.sourceQuotes.length &&
    mode !== 'chat' &&
    mode !== 'plan' &&
    (automatic ? linkedCheckIntent(request.prompt) : quotedCheckIntent(request.prompt));
  if (!automatic && !executing && !quotes.some((q) => q.detail)) return;
  if (!session) return expired;
  try {
    if (automatic) {
      if (
        quotes.length !== request.sourceQuotes.length ||
        !quotes.every((q) => q.followUp) ||
        request.skillId ||
        request.attachments?.length ||
        request.remote ||
        request.research ||
        request.mentionPin ||
        request.imChoice ||
        request.sourceContext
      )
        return expired;
      const current = checkFollowUp(session, request.prompt, mode);
      if (!current || 'issue' in current || (executing && request.mode === 'chat')) return expired;
      if (
        current.items.length !== quotes.length ||
        current.prior.some(
          ({ payload, digest }) => createHash('sha256').update(payload).digest('hex') !== digest
        )
      )
        return expired;
      for (const [index, selected] of quotes.entries()) {
        const item = current.items[index];
        if (
          !sameCheckRange(item.range, selected) ||
          createHash('sha256').update(item.payload).digest('hex') !== selected.digest
        )
          return expired;
        if (selected.detail) verifiedTerminalQuote(session, selected, details);
      }
    } else {
      for (const quote of quotes) verifiedTerminalQuote(session, quote, details);
    }
    if (executing) {
      bindQuotedChecks(session, { content: request.prompt, sourceQuotes: quotes }, commandKind);
    }
  } catch (error) {
    return error instanceof Error ? error.message : expired;
  }
}
