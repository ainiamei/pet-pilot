import { useEffect, useMemo, useState } from 'react';
import { checkFollowUp, checkQuestion, linkedCheckIntent } from '../../shared/checkFollowUp';
import type { TerminalQuote, TurnQuote } from '../../shared/sourceQuote';
import { detailUnavailable } from '../../shared/terminalDetail';
import { terminalQuoteVersion, type TerminalRange } from '../../shared/terminalQuote';
import type { AgentSession } from '../../shared/types';
import { previewTerminalQuote } from './components/terminalSelection';
import { digest } from './components/messageSelection';
import type { ComposerDraft } from './useDraftArchive';

type Match = Extract<ReturnType<typeof checkFollowUp>, { range: TerminalRange }>;
type LinkedQuote = TerminalQuote & { followUp: true };

export interface PendingCheck {
  range: TerminalRange;
  quote: Promise<LinkedQuote | undefined>;
}

export function isLinkedCheck(quote: TurnQuote): quote is LinkedQuote {
  return 'kind' in quote && quote.kind === 'terminal' && quote.followUp === true;
}

export function eligibleCheckDraft(
  draft: Pick<ComposerDraft, 'prompt' | 'mode' | 'skillId' | 'images' | 'attachments' | 'sourceQuotes'>
) {
  if (
    draft.skillId ||
    draft.images.length ||
    draft.attachments.length ||
    draft.sourceQuotes?.some((quote) => !isLinkedCheck(quote))
  )
    return false;
  const question = checkQuestion(draft.prompt);
  if (draft.mode === 'chat') return !!question;
  return (
    ['safe_code', 'computer_use', 'auto'].includes(draft.mode) &&
    Boolean(question || linkedCheckIntent(draft.prompt))
  );
}

const stale = '原检查记录已变化，请在执行记录中重新引用或改写问题。';

function sameCommand(a: TerminalRange, b: TerminalRange) {
  return a.sessionId === b.sessionId && a.messageId === b.messageId && a.logId === b.logId;
}

function sameRange(a: TerminalRange, b: TerminalRange) {
  return sameCommand(a, b) && a.detail === b.detail && a.start === b.start && a.end === b.end;
}

function pin(session: AgentSession, match: Match, prior?: LinkedQuote | PendingCheck['quote']): PendingCheck {
  const { range, payload } = match;
  const create = async (): Promise<LinkedQuote | undefined> => {
    // A change of intent may switch between the summary and an excerpt of the
    // same command. A replacement log with the same ID must never inherit it.
    if (prior) {
      const original = await prior;
      if (!original || (await digest(terminalQuoteVersion(session, original))) !== original.digest) return;
    }
    return {
      kind: 'terminal',
      followUp: true,
      id: crypto.randomUUID(),
      ...range,
      digest: await digest(payload)
    };
  };
  return { range, quote: create().catch(() => undefined) };
}

/** Run only for changes to an input draft. Session updates and restoring saved text
 * must never retarget a pending question to a newer command. */
export function reviseLinkedCheck(
  current: ComposerDraft,
  next: ComposerDraft,
  session: AgentSession | undefined,
  origin?: 'typing' | 'restore'
) {
  const linked = next.sourceQuotes?.find(isLinkedCheck);
  if (!next.prompt.trim()) next.followUpDismissed = undefined;
  else if (!linked && current.sourceQuotes?.some(isLinkedCheck)) next.followUpDismissed = true;
  if (!eligibleCheckDraft(next)) {
    if (linked) next.sourceQuotes = undefined;
    next.pendingCheck = undefined;
    return;
  }
  if (!origin || !session) return;
  if (origin === 'typing' && next.followUpDismissed) return;
  const match = checkFollowUp(session, next.prompt, next.mode);
  if (!match || 'issue' in match) return;
  const pinned = linked ?? next.pendingCheck?.range;
  if (pinned) {
    if (!sameCommand(pinned, match.range) || pinned.detail === match.range.detail) return;
    // A late session update may have gained or lost a diagnostic. Only switch
    // sources if the prior prompt still resolves to its saved selection.
    const before = checkFollowUp(session, current.prompt, current.mode);
    if (!before || 'issue' in before || !sameRange(before.range, pinned)) return;
  }
  next.followUpDismissed = undefined;
  next.pendingCheck = pin(session, match, linked ?? next.pendingCheck?.quote);
  next.sourceQuotes = undefined;
}

/** The preceding question and the new reply can use different excerpts. Verify
 * each against its own version, including the retained text for this request. */
async function checkIssue(
  session: AgentSession,
  quote: LinkedQuote,
  { payload, previousPayload, previousDigest }: Pick<Match, 'payload' | 'previousPayload' | 'previousDigest'>
) {
  try {
    if (
      previousDigest !== undefined &&
      (!previousPayload || (await digest(previousPayload)) !== previousDigest)
    )
      return stale;
    if (terminalQuoteVersion(session, quote) !== payload) return stale;
    await previewTerminalQuote(session, quote);
  } catch (error) {
    return error instanceof Error && error.message === detailUnavailable
      ? detailUnavailable + '请移除引用，在执行记录中重新选择。'
      : stale;
  }
}

interface LinkedCheckState {
  issue?: string;
  restore?: string;
  command?: string;
  hint?: string;
  pending?: boolean;
}

export function useLinkedCheckState(
  session: AgentSession | null,
  draft: ComposerDraft
): LinkedCheckState | undefined {
  const quote = draft.sourceQuotes?.find(isLinkedCheck);
  const pinned = quote ?? draft.pendingCheck?.range;
  const { prompt, mode } = draft;
  const eligible = eligibleCheckDraft(draft);
  const match = useMemo(
    () => (session && eligible ? checkFollowUp(session, prompt, mode) : undefined),
    [session, prompt, mode, eligible]
  );
  const proof = quote && match && 'range' in match && sameRange(quote, match.range) ? match : undefined;
  const { payload, previousPayload, previousDigest } = proof ?? {};
  const [verified, setVerified] = useState<{ quote: LinkedQuote; session: AgentSession; issue?: string }>();
  useEffect(() => {
    if (!quote || !session || !payload) {
      setVerified(undefined);
      return;
    }
    let active = true;
    void checkIssue(session, quote, { payload, previousPayload, previousDigest }).then((issue) => {
      if (active) setVerified({ quote, session, issue });
    });
    return () => {
      active = false;
    };
  }, [quote, session, payload, previousPayload, previousDigest]);
  if (!match) return pinned ? { issue: stale } : undefined;
  if ('issue' in match) return match;
  if (!pinned)
    return {
      issue: '未关联检查，请选择原命令或改写问题。',
      restore: match.command
    };
  if (!sameRange(pinned, match.range)) return { issue: stale };
  if (!quote) return { pending: true };
  if (verified?.session !== session || verified.quote !== quote) return { hint: '正在核对关联检查…' };
  if (verified.issue) return { issue: verified.issue };
  const hint = {
    status: '仅在本机核对这次检查的结果。',
    explain: '将向模型发送报错片段和退出状态，仅解释原因。',
    rerun: '仅在本机按原参数重跑，仍按当前设置审批。',
    repair: '将向模型发送报错片段和退出状态，修改后按原参数复验。'
  }[match.intent];
  return {
    hint: quote.detail ? `已从详细输出自动选取 ${quote.end - quote.start} 字符，可预览或移除。${hint}` : hint,
    command: match.command
  };
}

/** Enter can arrive before Web Crypto or a draft save completes. Check the exact
 * revision again before creating a submission receipt, without changing its text. */
export async function confirmLinkedCheck(
  session: AgentSession,
  draft: ComposerDraft,
  latest: () => { draft: ComposerDraft; session: AgentSession | null }
) {
  const quote = draft.sourceQuotes?.find(isLinkedCheck) ?? (await draft.pendingCheck?.quote);
  if (!quote) throw new Error(stale);
  const match = checkFollowUp(session, draft.prompt, draft.mode);
  if (!match || 'issue' in match || !sameRange(quote, match.range)) throw new Error(stale);
  // A previously successful preview cannot authorize a send after the file expires.
  const issue = await checkIssue(session, quote, match);
  const { draft: now, session: active } = latest();
  if (
    now.promptRevision !== draft.promptRevision ||
    now.sourceQuotes?.[0]?.id !== quote.id ||
    now.mode !== draft.mode ||
    !eligibleCheckDraft(now)
  )
    return;
  if (active && active.id !== session.id) return;
  if (issue) throw new Error(issue);
  // The session may receive a replacement result while its hash is pending.
  if (active !== session) {
    const live = active && checkFollowUp(active, now.prompt, now.mode);
    if (
      !live ||
      'issue' in live ||
      live.payload !== match.payload ||
      live.previousPayload !== match.previousPayload ||
      live.previousDigest !== match.previousDigest
    )
      throw new Error(stale);
  }
  return quote;
}
