import { useState } from 'react';
import { validSourceReferences, type SourceReference } from '../../../shared/sourceReference';
import type { ChatMessage } from '../../../shared/types';
import type { WorkbenchState } from '../useWorkbenchState';
import { RichMarkdownView, type PreviewArtifact, type TableExport } from './RichMarkdownView';
import { SourcePreview } from './SourcePreview';
import { attachSourceQuote } from './SourceQuotes';
import './sourceNavigation.css';

const noFiles: string[] = [];
interface Props {
  onFile?: (file: string) => void;
  model: WorkbenchState;
  message: ChatMessage;
  sessionId: string;
  logId?: string;
  tableExport?: TableExport;
  onOpenPreview?: (artifact: PreviewArtifact) => void;
}

/** Text and diagnostic links share exactly the same preview and draft insertion. */
export function SourceNavigation({
  message,
  sessionId,
  model,
  logId,
  onFile,
  onOpenPreview,
  tableExport
}: Props) {
  const [selected, setSelected] = useState<SourceReference>();
  const references =
    model.desktopAvailable && !message.inherited && model.currentSession?.id === sessionId
      ? validSourceReferences(message.sourceReferences)
      : undefined;
  const diagnostics = logId && references?.filter((item) => item.logId === logId);
  if (logId && !diagnostics?.length) return null;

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
          files={onFile ? (message.artifacts ?? noFiles) : undefined}
          onFile={async (link) => {
            if (link.action === 'preview') return onFile?.(link.path);
            if (link.action === 'ambiguous')
              return model.flashBanner('有多个同名文件，请在回复下方按完整路径选择。');
            const found = await window.pilotAPI
              .locateDelivery({ sessionId, messageId: message.id, file: link.path })
              .catch(() => false);
            if (!found) model.flashBanner('未能在工作目录中定位唯一文件，请核对文件名和保存位置。');
          }}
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
          onAttach={(quote) => attachSourceQuote(model, quote)}
        />
      )}
    </>
  );
}
