import { useEffect, useState, type ReactNode } from 'react';
import { copyText } from '../../shared/copyText';
import { WorkbenchIcon } from '../WorkbenchIcon';

/** Copy only the displayed excerpt, without its caption, command or other log lines. */
export function QuoteActions({ text, children }: { text: string; children?: ReactNode }) {
  const [feedback, setFeedback] = useState('');
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(''), 2500);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  const copy = async () => {
    try {
      await copyText(text);
      setFeedback('已复制');
    } catch {
      setFeedback('复制失败，请选中文字手动复制');
    }
  };

  if (!text) return null;
  return (
    <div className="quote-actions">
      <span role="status">{feedback}</span>
      <button type="button" className="quote-copy" onClick={copy}>
        <WorkbenchIcon name="copy" />
        复制片段
      </button>
      {children}
    </div>
  );
}
