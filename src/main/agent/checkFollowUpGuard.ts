import { createHash } from 'node:crypto';
import { checkFollowUp, linkedCheckIntent, quotedCheckIntent } from '../../shared/checkFollowUp';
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
        quotes.length !== 1 ||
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
      const { range } = current;
      const [selected] = quotes;
      if (
        range.sessionId !== selected.sessionId ||
        range.detail !== selected.detail ||
        (current.previousDigest !== undefined &&
          (!current.previousPayload ||
            createHash('sha256').update(current.previousPayload).digest('hex') !== current.previousDigest)) ||
        createHash('sha256').update(current.payload).digest('hex') !== selected.digest ||
        range.logId !== selected.logId ||
        range.messageId !== selected.messageId ||
        range.start !== selected.start ||
        range.end !== selected.end
      )
        return expired;
      if (selected.detail) verifiedTerminalQuote(session, selected, details);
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
