import { useId, useRef, useState } from 'react';
import {
  extractQuoteText,
  parseSourceQuotes,
  sourceQuoteLabel,
  type SourceQuote
} from '../../../shared/sourceQuote';
import { WorkbenchIcon } from '../WorkbenchIcon';
import './sourceQuotes.css';

interface Props {
  sessionId: string;
  quotes: SourceQuote[];
  remove?: (id: string) => void;
}

function QuotePreview({ quote }: { quote: SourceQuote }) {
  const [preview, setPreview] = useState<{ text: string } | { error: string }>();
  const generation = useRef(0);
  const { sessionId, messageId, referenceId, line, endLine } = quote;
  const load = async () => {
    const current = ++generation.current;
    try {
      const page = await window.pilotAPI.previewSource({ sessionId, messageId, referenceId, line, endLine });
      if (current !== generation.current) return;
      if (!page.ok) {
        setPreview({ error: page.message });
        return;
      }
      if (page.path !== quote.path) throw new Error('文件位置已变化。');
      setPreview({ text: extractQuoteText(page.lines, page.firstLine, quote) });
    } catch {
      if (current !== generation.current) return;
      setPreview({ error: '无法核对原文，请重新选择代码。' });
    }
  };
  // A preview exists only while the user has explicitly opened this excerpt.
  const [open, setOpen] = useState(false);
  const id = useId();
  const label = sourceQuoteLabel(quote);
  return (
    <>
      <button
        type="button"
        className="quote-label"
        aria-expanded={open}
        aria-controls={id}
        title={label + ' · 查看引用内容'}
        onClick={() => {
          if (!open) {
            setPreview(undefined);
            void load();
          } else generation.current++;
          setOpen(!open);
        }}
      >
        <WorkbenchIcon name={open ? 'up' : 'down'} />
        <bdi>{label}</bdi>
      </button>
      <div id={id} className="quote-preview" hidden={!open}>
        {open &&
          (preview ? (
            'text' in preview ? (
              <pre>
                <code>{preview.text}</code>
              </pre>
            ) : (
              <span role="alert">{preview.error}</span>
            )
          ) : (
            <span role="status">正在核对文件…</span>
          ))}
      </div>
    </>
  );
}

export function SourceQuotes({ sessionId, quotes, remove }: Props) {
  let valid: SourceQuote[] | undefined;
  try {
    valid = parseSourceQuotes(quotes, sessionId);
  } catch {
    return <span role="alert">原引用无法核对。</span>;
  }
  if (!valid) return null;
  return (
    <div
      className={'source-quotes ' + (remove ? 'draft-quotes' : 'sent-quotes')}
      role="group"
      aria-label="引用的代码"
    >
      {valid.map((quote) => (
        <div key={quote.id} className={remove ? 'composer-source-quote' : 'sent-source-quote'}>
          <QuotePreview quote={quote} />
          {remove && (
            <button
              type="button"
              className="source-remove"
              aria-label={'移除引用 ' + sourceQuoteLabel(quote)}
              onClick={() => remove(quote.id)}
            >
              <WorkbenchIcon name="close" />
            </button>
          )}
        </div>
      ))}
      {remove && <span className="quote-caption">随问题发送所选代码</span>}
    </div>
  );
}
