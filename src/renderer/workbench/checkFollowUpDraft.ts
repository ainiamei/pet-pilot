import { useEffect, useMemo, useState } from 'react';
import {
  checkFollowUp,
  checkQuestion,
  linkedCheckIntent,
  sameCheckRange,
  type CheckFollowUp
} from '../../shared/checkFollowUp';
import type { TerminalQuote, TurnQuote } from '../../shared/sourceQuote';
import { detailUnavailable } from '../../shared/terminalDetail';
import { terminalQuoteVersion, type TerminalRange } from '../../shared/terminalQuote';
import type { AgentSession } from '../../shared/types';
import { previewTerminalQuote } from './components/terminalSelection';
import { digest } from './components/messageSelection';
import type { ComposerDraft } from './useDraftArchive';

type LinkedQuote = TerminalQuote & { followUp: true };

export interface PendingCheck {
  ranges: TerminalRange[];
  quotes: Promise<LinkedQuote[] | undefined>;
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

function sameRanges(pinned: TerminalRange[], match: CheckFollowUp) {
  return (
    pinned.length === match.items.length &&
    pinned.every((range, index) => sameCheckRange(range, match.items[index].range))
  );
}

function pin(
  session: AgentSession,
  match: CheckFollowUp,
  prior?: LinkedQuote[] | PendingCheck['quotes']
): PendingCheck {
  const create = async () => {
    // Only a user edit can resize the group. Every original command has to
    // match before switching ranges, even when narrowing to one member.
    if (prior) {
      const originals = await prior;
      if (!originals) return;
      for (const quote of originals)
        if ((await digest(terminalQuoteVersion(session, quote))) !== quote.digest) return;
    }
    return Promise.all(
      match.items.map(
        async ({ range, payload }): Promise<LinkedQuote> => ({
          kind: 'terminal',
          followUp: true,
          id: crypto.randomUUID(),
          ...range,
          digest: await digest(payload)
        })
      )
    );
  };
  return { ranges: match.items.map((item) => item.range), quotes: create().catch(() => undefined) };
}

/** Session updates and restoring saved text must never retarget a pending question. */
export function reviseLinkedCheck(
  current: ComposerDraft,
  next: ComposerDraft,
  session: AgentSession | undefined,
  origin?: 'typing' | 'restore'
) {
  const linked = next.sourceQuotes?.filter(isLinkedCheck);
  if (!next.prompt.trim()) next.followUpDismissed = undefined;
  else if (!linked?.length && current.sourceQuotes?.some(isLinkedCheck)) next.followUpDismissed = true;
  if (!eligibleCheckDraft(next)) {
    if (linked?.length) next.sourceQuotes = undefined;
    next.pendingCheck = undefined;
    return;
  }
  if (!origin || !session) return;
  if (origin === 'typing' && next.followUpDismissed) return;
  const match = checkFollowUp(session, next.prompt, next.mode);
  if (!match || 'issue' in match) return;
  const pinned = linked?.length ? linked : next.pendingCheck?.ranges;
  if (pinned) {
    if (sameRanges(pinned, match)) return;
    const before = checkFollowUp(session, current.prompt, current.mode);
    if (
      !before ||
      'issue' in before ||
      !sameRanges(pinned, before) ||
      match.items[0].range.messageId !== pinned[0].messageId
    )
      return;
  }
  next.followUpDismissed = undefined;
  next.pendingCheck = pin(session, match, linked?.length ? linked : next.pendingCheck?.quotes);
  next.sourceQuotes = undefined;
}

async function checkIssue(session: AgentSession, quotes: LinkedQuote[], match: CheckFollowUp) {
  try {
    for (const prior of match.prior) if ((await digest(prior.payload)) !== prior.digest) return stale;
    for (const [index, quote] of quotes.entries()) {
      if (terminalQuoteVersion(session, quote) !== match.items[index].payload) return stale;
      await previewTerminalQuote(session, quote);
    }
  } catch (error) {
    return error instanceof Error && error.message === detailUnavailable
      ? detailUnavailable + '请移除引用，在执行记录中重新选择。'
      : stale;
  }
}

function diagnosisHint(quotes: readonly LinkedQuote[]) {
  const count = quotes.filter((quote) => quote.end > quote.start).length;
  const skipped = quotes.length - count;
  const preview = quotes.length > 1 ? '可逐项预览或整组移除。' : '可预览或移除。';
  if (!count) return '失败检查没有输出，证据不足。仅在本机核对，不调用模型或执行命令。' + preview;
  const missing = skipped ? `另有 ${skipped} 项没有输出，仅在本机核对。` : '';
  const requests = count === 1 ? '将向模型发送' : `最多分 ${count} 次向模型发送`;
  return `${requests} ${count} 项失败检查的类别、报错片段和退出状态，含已有用例统计。仅解释，不执行命令。${missing}${preview}`;
}

interface LinkedCheckState {
  issue?: string;
  restore?: string;
  commands?: string[];
  hint?: string;
  pending?: boolean;
}

export function useLinkedCheckState(
  session: AgentSession | null,
  draft: ComposerDraft
): LinkedCheckState | undefined {
  const quotes = useMemo(() => draft.sourceQuotes?.filter(isLinkedCheck), [draft.sourceQuotes]);
  const pinned = quotes?.length ? quotes : draft.pendingCheck?.ranges;
  const { prompt, mode } = draft;
  const eligible = eligibleCheckDraft(draft);
  const match = useMemo(
    () => (session && eligible ? checkFollowUp(session, prompt, mode) : undefined),
    [session, prompt, mode, eligible]
  );
  const proof = quotes?.length && match && 'items' in match && sameRanges(quotes, match) ? match : undefined;
  const [verified, setVerified] = useState<{ quotes: LinkedQuote[]; proof: CheckFollowUp; issue?: string }>();
  useEffect(() => {
    if (!quotes || !session || !proof) {
      setVerified(undefined);
      return;
    }
    let active = true;
    void checkIssue(session, quotes, proof).then((issue) => {
      if (active) setVerified({ quotes, proof, issue });
    });
    return () => {
      active = false;
    };
  }, [quotes, session, proof]);
  if (!match) return pinned ? { issue: stale } : undefined;
  if ('issue' in match) return match;
  const commands = match.items.map((item) => item.command);
  if (!pinned) return { issue: '未关联检查，请选择原命令或改写问题。', restore: commands.join('、') };
  if (!sameRanges(pinned, match)) return { issue: stale };
  if (!quotes?.length) return { pending: true };
  if (verified?.proof !== match || verified.quotes !== quotes) return { hint: '正在核对关联检查…' };
  if (verified.issue) return { issue: verified.issue };
  if (match.intent === 'explain' && quotes[0].diagnosis) return { commands, hint: diagnosisHint(quotes) };
  const hint = {
    status: '仅在本机核对检查结果，不运行命令。',
    explain: '将向模型发送报错片段和退出状态，仅解释原因。',
    rerun: '仅在本机按原参数重跑，仍按当前设置审批。',
    repair:
      quotes.length > 1
        ? '先按原参数复现全部检查，确认失败后向模型发送本轮结果，修改后逐项复验。'
        : '将向模型发送报错片段和退出状态，修改后按原参数复验。'
  }[match.intent];
  const [first] = quotes;
  return {
    commands,
    hint: first.detail ? `已从详细输出自动选取 ${first.end - first.start} 字符，可预览或移除。${hint}` : hint
  };
}

/** Enter can arrive before Web Crypto or a draft save completes. Verify the whole
 * group again before creating a submission receipt. */
export async function confirmLinkedCheck(
  session: AgentSession,
  draft: ComposerDraft,
  latest: () => { draft: ComposerDraft; session: AgentSession | null }
) {
  const quotes = draft.pendingCheck
    ? await draft.pendingCheck.quotes
    : draft.sourceQuotes?.filter(isLinkedCheck);
  const match = checkFollowUp(session, draft.prompt, draft.mode);
  if (!quotes?.length || !match || 'issue' in match || !sameRanges(quotes, match)) throw new Error(stale);
  const issue = await checkIssue(session, quotes, match);
  const { draft: now, session: active } = latest();
  if (
    now.promptRevision !== draft.promptRevision ||
    now.mode !== draft.mode ||
    !eligibleCheckDraft(now) ||
    now.sourceQuotes?.length !== quotes.length ||
    quotes.some((q, i) => now.sourceQuotes?.[i]?.id !== q.id)
  )
    return;
  if (active && active.id !== session.id) return;
  if (issue) throw new Error(issue);
  if (active !== session) {
    const live = active && checkFollowUp(active, now.prompt, now.mode);
    if (
      !live ||
      'issue' in live ||
      !sameRanges(quotes, live) ||
      live.items.some(({ payload }, i) => payload !== match.items[i].payload) ||
      live.prior.length !== match.prior.length ||
      live.prior.some(
        ({ payload, digest }, i) => payload !== match.prior[i].payload || digest !== match.prior[i].digest
      )
    )
      throw new Error(stale);
  }
  return quotes;
}
