import { useEffect, useId, useMemo, useState } from 'react';
import {
  extractQuoteText,
  parseSourceQuotes,
  sameSourceRange,
  sourceQuoteLabel,
  type MessageQuote,
  type TerminalQuote,
  type SourceQuote,
  type TurnQuote
} from '../../../shared/sourceQuote';
import { terminalQuoteVersion, terminalRecord } from '../../../shared/terminalQuote';
import type { AgentSession } from '../../../shared/types';
import { isLinkedCheck } from '../checkFollowUpDraft';
import { WorkbenchIcon } from '../WorkbenchIcon';
import type { WorkbenchState } from '../useWorkbenchState';
import { previewTerminalQuote } from './terminalSelection';
import { digest, previewMessageQuote } from './messageSelection';
import { QuoteActions } from './QuoteActions';
import { isReviewQuote, ReviewComment, ReviewExcerpt } from './ReviewComment';
import './sourceQuotes.css';

interface Props {
  session: AgentSession;
  quotes: TurnQuote[];
  remove?: (id: string) => void;
  draftModel?: WorkbenchState;
  onLocate?: (quote: MessageQuote | TerminalQuote, text: string, origin: HTMLButtonElement) => void;
}

type ExcerptProps<T extends TurnQuote> = Pick<Props, 'session' | 'onLocate'> & { quote: T };

/** Apply to the latest draft, including any edits made while the selection was being checked. */
export function attachSourceQuote(model: WorkbenchState, selection: TurnQuote) {
  if (selection.sessionId !== model.currentSessionId) return;
  model.updateDraft((current) => {
    const existing = current.sourceQuotes?.filter((quote) => !isLinkedCheck(quote)) ?? [];
    if (existing.some((item) => sameSourceRange(item, selection))) {
      return { error: '已引用该位置。如需更新，请先移除原引用。' };
    }
    try {
      const sourceQuotes = parseSourceQuotes([...existing, selection], selection.sessionId);
      return { sourceQuotes, error: '' };
    } catch (error) {
      return { error: error instanceof Error ? error.message : '无法添加引用，请重新选择。' };
    }
  }, selection.sessionId);
  model.composerInput.current?.focus();
}

type Preview = { text: string; outcome?: string; exitCode?: number } | { error: string };

function TextExcerpt({ quote, session, onLocate }: ExcerptProps<MessageQuote | TerminalQuote>) {
  const [result, setResult] = useState<{
    quote: MessageQuote | TerminalQuote;
    session: AgentSession;
    preview: Preview;
  }>();
  const preview = result?.session === session && result.quote === quote ? result.preview : undefined;
  useEffect(() => {
    let current = true;
    const load: Promise<Preview> =
      quote.kind === 'terminal'
        ? previewTerminalQuote(session, quote)
        : previewMessageQuote(quote, session).then((text) => ({ text }));
    void load.then(
      (preview) => {
        if (current) setResult({ quote, session, preview });
      },
      (error: unknown) => {
        if (current)
          setResult({
            quote,
            session,
            preview: { error: error instanceof Error ? error.message : '无法核对原文，请重新选择。' }
          });
      }
    );
    return () => {
      current = false;
    };
  }, [quote, session]);
  if (!preview) return <span role="status">正在核对原文…</span>;
  if ('error' in preview) return <span role="alert">{preview.error}</span>;
  return (
    <>
      {quote.kind === 'terminal' && (
        <div className="quote-caption">
          {preview.outcome} · 退出码 {preview.exitCode}
        </div>
      )}
      <QuoteActions text={preview.text}>
        {onLocate && (
          <button
            type="button"
            className="quote-locate"
            aria-label="定位原文"
            onClick={(event) => onLocate(quote, preview.text, event.currentTarget)}
          >
            <WorkbenchIcon name="search" />
            定位原文
          </button>
        )}
      </QuoteActions>
      <pre dir="auto">{preview.text || '无终端输出'}</pre>
    </>
  );
}

function FileExcerpt({ quote }: { quote: SourceQuote }) {
  const [preview, setPreview] = useState<Preview>();
  const { sessionId, messageId, referenceId, path, line, endLine, startColumn, endColumn } = quote;
  useEffect(() => {
    let current = true;
    const load = async () => {
      try {
        const page = await window.pilotAPI.previewSource({
          sessionId,
          messageId,
          referenceId,
          line,
          endLine
        });
        if (!current) return;
        if (!page.ok) {
          setPreview({ error: page.message });
          return;
        }
        if (page.path !== path) throw new Error('文件位置已变化。');
        const text = extractQuoteText(page.lines, page.firstLine, { line, endLine, startColumn, endColumn });
        setPreview({ text });
      } catch {
        if (current) setPreview({ error: '无法核对原文，请重新选择代码。' });
      }
    };
    void load();
    return () => {
      current = false;
    };
  }, [sessionId, messageId, referenceId, path, line, endLine, startColumn, endColumn]);
  if (!preview) return <span role="status">正在核对文件…</span>;
  if ('error' in preview) return <span role="alert">{preview.error}</span>;
  return (
    <>
      <QuoteActions text={preview.text} />
      <pre>
        <code>{preview.text}</code>
      </pre>
    </>
  );
}

/** Verify the bound command independently of its retained detail. Updates to
 * unrelated turns need no new digest, and only opening a preview reads detail. */
function SentDiagnosis({
  quote,
  session,
  onLocate,
  position
}: ExcerptProps<TerminalQuote> & { position: number }) {
  const receipt = useMemo(() => {
    try {
      return {
        version: terminalQuoteVersion(session, quote),
        command: terminalRecord(session, quote)?.command
      };
    } catch {
      return undefined;
    }
  }, [session, quote]);
  const version = receipt?.version;
  const [proof, setProof] = useState<{ version: string; checksum?: string }>();
  useEffect(() => {
    if (!version) return;
    let current = true;
    const finish = (checksum?: string) => {
      if (current) setProof({ version, checksum });
    };
    void digest(version).then(finish, () => finish());
    return () => {
      current = false;
    };
  }, [version]);
  // Never reuse the previous label during an asynchronous replacement check.
  const pending = version && proof?.version !== version;
  const command =
    version && proof?.version === version && proof.checksum === quote.digest ? receipt.command : undefined;
  const label = `${position}. ${pending ? '核对中…' : command || '原检查无法核对'}`;
  return <QuotePreview quote={quote} session={session} onLocate={onLocate} label={label} />;
}

function QuotePreview({
  quote,
  session,
  onLocate,
  label = sourceQuoteLabel(quote)
}: ExcerptProps<TurnQuote> & { label?: string }) {
  // A preview exists only while the user has explicitly opened this excerpt.
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <>
      <button
        type="button"
        className="quote-label"
        aria-expanded={open}
        aria-controls={id}
        title={label + ' · 查看引用内容'}
        onClick={() => setOpen(!open)}
      >
        <WorkbenchIcon name={open ? 'up' : 'down'} />
        <bdi>{label}</bdi>
      </button>
      <div id={id} className="quote-preview" hidden={!open}>
        {open &&
          (isReviewQuote(quote) ? (
            <ReviewExcerpt quote={quote} />
          ) : 'kind' in quote ? (
            <TextExcerpt quote={quote} session={session} onLocate={onLocate} />
          ) : (
            <FileExcerpt quote={quote} />
          ))}
      </div>
    </>
  );
}

export function SourceQuotes({ session, quotes, remove, draftModel, onLocate }: Props) {
  // Parsing creates fresh objects. Keep them stable while typing so an open
  // preview does not render the entire quoted Markdown and hash it on every key.
  const valid = useMemo(() => {
    try {
      return parseSourceQuotes(quotes, session.id);
    } catch {
      return null;
    }
  }, [quotes, session.id]);
  if (valid === null) return <span role="alert">原引用无法核对。</span>;
  if (!valid) return null;
  const linked = valid.find(isLinkedCheck);
  const commands = draftModel?.linkedCheck?.commands;
  const includesReview = valid.some(isReviewQuote);
  const includesMessage = valid.some((quote) => 'kind' in quote && quote.kind === 'message');
  const includesTerminal = valid.some((quote) => 'kind' in quote && quote.kind === 'terminal');
  return (
    <div
      className={'source-quotes ' + (remove ? 'draft-quotes' : 'sent-quotes')}
      role="group"
      aria-label={
        includesReview ? '批注与引用' : includesMessage || includesTerminal ? '引用的片段' : '引用的代码'
      }
    >
      {valid.map((quote, index) => (
        <div
          key={quote.id}
          data-quote-kind={'kind' in quote ? quote.kind : 'file'}
          data-follow-up={isLinkedCheck(quote) || undefined}
          className={remove ? 'composer-source-quote' : 'sent-source-quote'}
        >
          {!remove && isLinkedCheck(quote) && quote.diagnosis ? (
            <SentDiagnosis quote={quote} session={session} onLocate={onLocate} position={index + 1} />
          ) : (
            <QuotePreview
              quote={quote}
              session={session}
              onLocate={onLocate}
              label={isLinkedCheck(quote) && commands?.[index] ? '关联检查 · ' + commands[index] : undefined}
            />
          )}
          {isReviewQuote(quote) && <ReviewComment quote={quote} model={draftModel} />}
          {remove && (
            <button
              type="button"
              className="source-remove"
              aria-label={
                linked && valid.length > 1
                  ? '移除整组关联检查'
                  : (isReviewQuote(quote) ? '移除批注 ' : '移除引用 ') + sourceQuoteLabel(quote)
              }
              title={linked && valid.length > 1 ? '移除整组关联检查' : undefined}
              onClick={() => remove(quote.id)}
            >
              <WorkbenchIcon name="close" />
            </button>
          )}
        </div>
      ))}
      {remove && (
        <span className="quote-caption" role={linked ? 'status' : undefined}>
          {linked
            ? draftModel?.linkedCheck?.hint
            : includesReview
              ? '随问题发送批注与所选内容'
              : includesTerminal
                ? '随问题发送所选内容、退出码和命令状态，请先核对隐私信息。'
                : includesMessage
                  ? '随问题发送所选片段'
                  : '随问题发送所选代码'}
        </span>
      )}
    </div>
  );
}
