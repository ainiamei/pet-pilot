import { createHash } from 'node:crypto';
import {
  changedTerminal,
  terminalRecord,
  terminalQuoteProof,
  terminalText
} from '../../shared/terminalQuote';
import type { TerminalQuote } from '../../shared/sourceQuote';
import type { AgentSession } from '../../shared/types';
import type { TerminalDetailReader } from '../store/terminalDetails';
import { sanitizeCommandText } from './commandOutput';

/** Resolve the selected bytes again on the main side. Do not trust a renderer
 * excerpt, or let missing extended output fall back to summary offsets. */
export function verifiedTerminalQuote(
  session: AgentSession | undefined,
  quote: TerminalQuote,
  details?: TerminalDetailReader
) {
  const log = terminalRecord(session, quote);
  if (!session || !log) throw new Error(changedTerminal);
  if (quote.followUp && quote.detail) {
    const suggested = log.detail?.diagnostic;
    if (!suggested || suggested.start !== quote.start || suggested.end !== quote.end)
      throw new Error(changedTerminal);
  }
  const extended = quote.detail ? details?.read(session, quote) : undefined;
  if (
    quote.detail &&
    (!extended ||
      !log.detail ||
      log.detail.truncated !== extended.truncated ||
      createHash('sha256').update(extended.text).digest('hex') !== log.detail.digest)
  )
    throw new Error(changedTerminal);
  const result = terminalQuoteProof(session, quote, extended?.text);
  if (createHash('sha256').update(result.payload).digest('hex') !== quote.digest)
    throw new Error(changedTerminal);
  // A selection can omit a secret's prefix. Check the whole source, including
  // legacy summaries that were written before the current filtering rules.
  const source = extended?.text ?? terminalText(log.output);
  if (sanitizeCommandText(source) !== source)
    throw new Error('此输出可能包含未遮盖的私密信息，无法直接引用。请先脱敏。');
  return result;
}
