import { useState } from 'react';
import { validSourceReferences, type SourceReference } from '../../../shared/sourceReference';
import {
  MAX_SOURCE_QUOTES,
  parseSourceQuotes,
  sameSourceRange,
  type SourceQuote
} from '../../../shared/sourceQuote';
import type { ChatMessage } from '../../../shared/types';
import type { WorkbenchState } from '../useWorkbenchState';
import { RichMarkdownView, type PreviewArtifact, type TableExport } from './RichMarkdownView';
import { SourcePreview } from './SourcePreview';
import './sourceNavigation.css';

interface Props {
  model: WorkbenchState;
  message: ChatMessage;
  sessionId: string;
  logId?: string;
  tableExport?: TableExport;
  onOpenPreview?: (artifact: PreviewArtifact) => void;
}

/** Text and diagnostic links share exactly the same preview and draft insertion. */
export function SourceNavigation({ message, sessionId, model, logId, onOpenPreview, tableExport }: Props) {
  const [selected, setSelected] = useState<SourceReference>();
  const references =
    model.desktopAvailable && !message.inherited && model.currentSession?.id === sessionId
      ? validSourceReferences(message.sourceReferences)
      : undefined;
  const diagnostics = logId && references?.filter((item) => item.logId === logId);
  if (logId && !diagnostics?.length) return null;

  function attach(selection: SourceQuote) {
    model.updateDraft((current) => {
      const existing = current.sourceQuotes ?? [];
      if (existing.length >= MAX_SOURCE_QUOTES) return { error: '每条消息最多引用 4 段代码。' };
      if (existing.some((item) => sameSourceRange(item, selection))) {
        return { error: '已引用该位置。如需更新，请先移除原引用。' };
      }
      const sourceQuotes = parseSourceQuotes([...existing, selection], sessionId);
      return { sourceQuotes, error: '' };
    }, sessionId);
    model.composerInput.current?.focus();
  }

  function quote(text: string) {
    model.updateDraft((current) => ({
      prompt: current.prompt + (current.prompt && !current.prompt.endsWith('\n') ? '\n' : '') + text
    }));
    model.composerInput.current?.focus();
  }

  return (
    <>
      {diagnostics ? (
        <div className="source-diagnostics" aria-label="命令中的文件位置" role="group">
          {diagnostics.map((ref) => (
            <button
              key={ref.id}
              type="button"
              aria-haspopup="dialog"
              className="source-link"
              title={ref.target}
              onClick={() => setSelected(ref)}
            >
              {ref.path}:{ref.line}
              {ref.column ? ':' + ref.column : ''}
            </button>
          ))}
        </div>
      ) : (
        <RichMarkdownView
          text={message.content}
          references={references}
          onSource={setSelected}
          onOpenPreview={onOpenPreview}
          tableExport={tableExport}
        />
      )}
      {selected && references?.some((item) => item.id === selected.id) && (
        <SourcePreview
          sessionId={sessionId}
          messageId={message.id}
          reference={selected}
          onClose={() => setSelected(undefined)}
          onQuote={quote}
          onAttach={attach}
        />
      )}
    </>
  );
}
