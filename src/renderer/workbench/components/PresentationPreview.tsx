import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import type {
  PresentationPreview as Preview,
  PresentationTarget,
  PresentationFile,
  SlideContent,
  SlideDeck
} from '../../../shared/presentation';
import { SlideChartPreview } from './SlideChartPreview';
import { WorkbenchIcon } from '../WorkbenchIcon';
import './presentationPreview.css';

function SlideCanvas({ aspect, slide }: { aspect: number; slide: SlideContent }) {
  if (slide.textOnly)
    return (
      <div className="slide-text-view">
        <span>文字预览 · 图表和图片请查看原文件</span>
        {slide.paragraphs.map((line, index) => (
          <p key={index}>{line}</p>
        ))}
      </div>
    );
  return (
    <div className="slide-canvas" style={{ aspectRatio: aspect, backgroundColor: slide.background }}>
      {slide.chart && <SlideChartPreview chart={slide.chart} />}
      {slide.blocks.map((block, i) => (
        <span
          key={i}
          aria-hidden={!block.text}
          style={{
            left: block.x * 100 + '%',
            top: block.y * 100 + '%',
            width: block.width * 100 + '%',
            height: block.height * 100 + '%',
            color: block.color,
            backgroundColor: block.background,
            borderRadius: block.geometry === 'ellipse' ? '50%' : undefined,
            clipPath:
              block.geometry === 'chevron'
                ? 'polygon(0 0,50% 0,100% 50%,50% 100%,0 100%,50% 50%)'
                : undefined,
            fontWeight: block.bold ? 700 : 400,
            fontSize: block.size * 100 + 'cqw',
            textAlign: block.align,
            justifyContent: block.vertical
          }}
        >
          {block.text}
        </span>
      ))}
    </div>
  );
}

interface Props extends PresentationTarget {
  initialSlide?: number;
  revisedFrom?: PresentationFile['revisedFrom'];
  onReady: () => void;
  onEdit: (prompt: string) => void;
}

function SlideReader({
  deck,
  file,
  initialSlide,
  sessionId,
  messageId,
  revisedFrom,
  onEdit
}: { deck: SlideDeck } & Props) {
  const reader = useRef<HTMLElement>(null);
  const [index, setIndex] = useState((initialSlide ?? 1) - 1);
  const [expanded, setExpanded] = useState(false);
  const [notes, setNotes] = useState(false);
  const modal = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (expanded) modal.current?.showModal();
  }, [expanded]);
  const count = deck.slides.length;
  const slide = deck.slides[index];
  const title = file.split(/[\\/]/).pop() || '演示文稿';
  const move = (value: number) => setIndex(Math.max(0, Math.min(count - 1, value)));
  const navigate = (event: KeyboardEvent) => {
    if (
      event.target instanceof HTMLSelectElement ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    if (event.key === 'ArrowLeft') move(index - 1);
    else if (event.key === 'ArrowRight') move(index + 1);
    else if (event.key === 'Home') move(0);
    else if (event.key === 'End') move(count - 1);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  if (!slide) return <p role="status">无法打开指定页。</p>;
  const view = (large: boolean) => (
    <section
      ref={large ? undefined : reader}
      className="slide-reader"
      onKeyDown={navigate}
      aria-label={title + ' 幻灯片预览'}
      tabIndex={0}
    >
      <header>
        <span className="slide-type" aria-hidden="true">
          P
        </span>
        <strong title={title}>{title}</strong>
        {large ? (
          <button type="button" aria-label="关闭大图" onClick={() => modal.current?.close()}>
            <WorkbenchIcon name="close" />
          </button>
        ) : (
          <button type="button" title="放大预览" aria-label="放大预览" onClick={() => setExpanded(true)}>
            <WorkbenchIcon name="popup" />
          </button>
        )}
      </header>
      <SlideCanvas slide={slide} aspect={deck.aspect} />
      <div className="slide-tools">
        <div className="slide-pages">
          <button type="button" aria-label="上一页" disabled={index === 0} onClick={() => move(index - 1)}>
            <WorkbenchIcon name="back" />
          </button>
          <select
            aria-label="跳至幻灯片"
            value={index}
            onChange={(event) => move(Number(event.target.value))}
          >
            {deck.slides.map((_, i) => (
              <option key={i} value={i}>
                {i + 1} / {count}
              </option>
            ))}
          </select>
          <button
            type="button"
            aria-label="下一页"
            disabled={index === count - 1}
            onClick={() => move(index + 1)}
          >
            <WorkbenchIcon name="forward" />
          </button>
        </div>
        <div className="slide-actions">
          {slide.notes && (
            <button type="button" aria-expanded={notes} onClick={() => setNotes(!notes)}>
              备注 <WorkbenchIcon name={notes ? 'up' : 'down'} />
            </button>
          )}
          {(!slide.textOnly || Boolean(slide.editing?.paragraphs.length)) && (
            <button
              type="button"
              onClick={() => {
                if (large) modal.current?.close();
                onEdit('修改《' + title + '》第 ' + (index + 1) + ' 页，');
              }}
            >
              <WorkbenchIcon name="edit" />
              修改此页
            </button>
          )}
        </div>
      </div>
      <span className="slide-announce" aria-live="polite">
        第 {index + 1} 页，共 {count} 页。{slide.paragraphs[(slide.editing?.title ?? 1) - 1]}
      </span>
      {notes && slide.notes && (
        <div className="slide-notes" tabIndex={0} aria-label="演讲者备注">
          {slide.notes}
        </div>
      )}
    </section>
  );
  return (
    <>
      {view(false)}
      <dialog
        className="slide-modal"
        ref={modal}
        aria-label={'放大预览 ' + title}
        onClose={() => setExpanded(false)}
      >
        {expanded && view(true)}
      </dialog>
      {revisedFrom && (
        <SlideComparison
          sessionId={sessionId}
          messageId={messageId}
          file={file}
          original={revisedFrom}
          onPick={(page) => {
            move(page - 1);
            reader.current?.focus({ preventScroll: true });
            reader.current?.scrollIntoView({ block: 'nearest' });
          }}
        />
      )}
    </>
  );
}

type ComparisonProps = PresentationTarget & {
  original: NonNullable<PresentationFile['revisedFrom']>;
  onPick: (page: number) => void;
};
interface SlideChange {
  page: number;
  paragraph: number;
  before: string;
  after: string;
}

function ChangedText({ sessionId, messageId, file, original, onPick }: ComparisonProps) {
  const [result, setResult] = useState<SlideChange[] | string>();
  const list = useRef<HTMLDivElement>(null);
  const { messageId: priorId, file: priorFile, slide } = original;
  const pages = (original.slides ?? [slide]).join(',');
  useEffect(() => {
    let active = true;
    async function load() {
      const [before, after]: [Preview, Preview] = await Promise.all([
        window.pilotAPI.previewPresentation({ sessionId, messageId: priorId, file: priorFile }),
        window.pilotAPI.previewPresentation({ sessionId, messageId, file })
      ]);
      if (!active) return;
      if (!before.ok || !after.ok) {
        setResult('原稿或修订版已不可用，请重新核对这两份文件。');
        return;
      }
      const changes: SlideChange[] = [];
      for (const page of pages.split(',').map(Number)) {
        const base = before.deck.slides[page - 1]?.paragraphs;
        const changed = after.deck.slides[page - 1]?.paragraphs;
        if (!base || !changed || base.length !== changed.length) {
          setResult('页面结构不一致，无法逐条对照。');
          return;
        }
        base.forEach((line, index) => {
          if (line !== changed[index])
            changes.push({ page, paragraph: index + 1, before: line, after: changed[index] });
        });
      }
      setResult(changes);
    }
    void load().catch(() => {
      if (active) setResult('无法读取对照内容，请稍后重试。');
    });
    return () => {
      active = false;
    };
  }, [sessionId, messageId, file, priorFile, priorId, pages]);

  useLayoutEffect(() => {
    const view = list.current;
    if (result && view?.previousElementSibling === document.activeElement)
      view.parentElement?.scrollIntoView({ block: 'nearest' });
  }, [result]);
  return (
    <div
      className="slide-compare-body"
      ref={list}
      tabIndex={0}
      aria-label={original.slides ? '多页文字对照' : '本页文字对照'}
    >
      {!result || typeof result === 'string' ? (
        <p role="status">{result ?? '正在核对原稿与修订版…'}</p>
      ) : !result.length ? (
        <p role="status">本页文字没有变化。</p>
      ) : (
        <ol>
          {result.map((item) => (
            <li key={item.page + '-' + item.paragraph}>
              {original.slides && (
                <button className="slide-compare-link" type="button" onClick={() => onPick(item.page)}>
                  查看第 {item.page} 页
                </button>
              )}
              <div>
                <span>原文</span>
                <del>{item.before}</del>
              </div>
              <div>
                <span>改为</span>
                <ins>{item.after}</ins>
              </div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function SlideComparison(props: ComparisonProps) {
  const [open, setOpen] = useState(false);
  const name = props.original.file.split(/[\\/]/).pop();
  return (
    <details className="slide-compare" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        {props.original.slides
          ? '对照 ' + props.original.slides.length + ' 页修改'
          : '对照第 ' + props.original.slide + ' 页修改'}
        <span title={name}>{name}</span>
      </summary>
      {open && <ChangedText {...props} />}
    </details>
  );
}

export function PresentationPreview(props: Props) {
  const { sessionId, messageId, file } = props;
  const [result, setResult] = useState<Preview>();
  const { onReady } = props;
  useLayoutEffect(() => {
    if (result) onReady();
  }, [result, onReady]);
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let active = true;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting) || !active) return;
        observer.disconnect();
        void window.pilotAPI
          .previewPresentation({ sessionId, messageId, file })
          .then((response: Preview) => {
            if (active) setResult(response);
          })
          .catch(() => {
            if (active) setResult({ ok: false, message: '预览暂时不可用，请在本地查看。' });
          });
      },
      { root: container.current?.closest('.chat-scroll'), rootMargin: '200px' }
    );
    if (container.current) observer.observe(container.current);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [sessionId, messageId, file]);
  return (
    <div className="slide-preview" ref={container}>
      {!result ? (
        <div role="status" className="slide-loading">
          正在读取演示文稿…
        </div>
      ) : result.ok ? (
        <SlideReader {...props} deck={result.deck} />
      ) : (
        <p role="status">{result.message}</p>
      )}
    </div>
  );
}
