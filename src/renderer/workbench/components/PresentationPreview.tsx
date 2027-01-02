import { useId, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type {
  ChartEvidence,
  ChartMatch,
  SlideSeries,
  PresentationPreview as Preview,
  PresentationTarget,
  PresentationFile,
  SlideTable,
  SlideTableMatch,
  SlideContent,
  SlideDeck
} from '../../../shared/presentation';
import {
  compactSlideRanges,
  slideCellAddress,
  slideCellRange,
  slideCellOwner,
  slideCellText,
  slideCellLocation
} from '../../../shared/slideTables';
import type { ChatMessage } from '../../../shared/types';
import { chartValue } from '../../../shared/slideSeries';
import { matchesSlideOrder } from '../../../shared/presentation';
import { SlidePage } from '../../../shared/SlidePage';
import { WorkbenchIcon } from '../WorkbenchIcon';
import './presentationPreview.css';

type CellPick = (table: number, address: string) => void;

function useMatchedCell(match: ChartMatch | SlideTableMatch[] | undefined, data: SlideTable | SlideSeries[]) {
  const table = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const area = table.current;
    const cell = area?.querySelector<HTMLElement>('[data-matched]');
    const viewport = area?.closest<HTMLElement>('.slide-text-view');
    if (!area || !cell || !viewport) return;
    const rect = cell.getBoundingClientRect();
    area.scrollLeft += rect.left - area.getBoundingClientRect().left - (area.clientWidth - rect.width) / 2;
    viewport.scrollTop +=
      rect.top - viewport.getBoundingClientRect().top - (viewport.clientHeight - rect.height) / 2;
  }, [match, data]);
  return table;
}

function TablePreview({
  table,
  number,
  slide,
  matches,
  onCell
}: {
  table: SlideTable;
  matches?: SlideTableMatch[];
  number: number;
  slide: SlideContent;
  onCell: CellPick;
}) {
  const name = '第 ' + number + ' 张表';
  const area = useMatchedCell(matches, table);
  const moveCell = (event: KeyboardEvent<HTMLButtonElement>, row: number, column: number) => {
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const direction = event.key;
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(direction)) return;
    event.preventDefault();
    event.stopPropagation();
    const button = event.currentTarget;
    const start = table.rows[row][column];
    const width = table.rows[0].length;
    const stepRow = direction === 'ArrowUp' ? -1 : direction === 'ArrowDown' ? 1 : 0;
    const stepColumn = stepRow ? 0 : direction === 'ArrowLeft' || direction === 'End' ? -1 : 1;
    let r = row + stepRow;
    let c = direction === 'Home' ? 0 : direction === 'End' ? width - 1 : column + stepColumn;
    while (table.rows[r]?.[c]) {
      const cell = slideCellOwner(table, table.rows[r][c]);
      if (cell.editable && (cell !== start || direction === 'Home' || direction === 'End')) {
        const ref = number + ':' + slideCellRange(cell, r + 1, c + 1);
        button
          .closest('table')
          ?.querySelector<HTMLButtonElement>('[data-slide-cell="' + ref + '"]')
          ?.focus();
        return;
      }
      r += stepRow;
      c += stepColumn;
    }
  };
  const editable = table.rows.some((row) => row.some((cell) => cell.editable));
  return (
    <div className="slide-table-wrap" ref={area}>
      <table className="slide-table">
        <caption>
          {name}
          {editable && <span>点击单元格，或用方向键选中后按回车，在聊天框输入新值</span>}
        </caption>
        <thead>
          <tr>
            <td />
            {table.rows[0].map((_, index) => (
              <th key={index} scope="col">
                {slideCellAddress(1, index + 1).slice(0, -1)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((cells, i) => (
            <tr key={i}>
              <th scope="row">{i + 1}</th>
              {cells.map((cell, j) => {
                const rect = cell.merge;
                if (rect && (rect.row !== i + 1 || rect.column !== j + 1)) return null;
                const address = slideCellRange(cell, i + 1, j + 1);
                const value = slideCellText(cell, slide.paragraphs);
                const selected = matches?.some((m) => m.table === number && m.range === address);
                const label =
                  (selected ? '答案所在单元格，' : '') + name + (rect ? ' 合并区域 ' : ' ') + address;
                return (
                  <td
                    key={j}
                    rowSpan={rect?.rows}
                    colSpan={rect?.columns}
                    data-matched={selected || undefined}
                  >
                    {cell.editable ? (
                      <button
                        type="button"
                        title={'修改' + label}
                        aria-label={'修改' + label + '，' + (value || '空白')}
                        data-slide-cell={number + ':' + address}
                        onKeyDown={(event) => moveCell(event, i, j)}
                        onClick={() => onCell(number, address)}
                      >
                        {value || <span>空白</span>}
                      </button>
                    ) : (
                      <span title={label + '，只读'}>{value || '—'}</span>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ChartDataTable({
  series,
  number,
  match
}: {
  series: SlideSeries[];
  number: number;
  match?: ChartMatch;
}) {
  const table = useMatchedCell(match, series);
  const rows = [...new Set(series.flatMap((s) => s.labels))];
  const indices = series.map((s) => new Map(s.labels.map((label, i) => [label, i])));
  return (
    <div
      ref={table}
      className="slide-table-wrap"
      tabIndex={0}
      role="region"
      aria-label={'图表 ' + number + ' 数据'}
    >
      <table className="slide-table verified-chart">
        <caption>图表 {number} · 已核对内嵌 Excel</caption>
        <thead>
          <tr>
            <th scope="col">分类</th>
            {series.map((s, i) => (
              <th key={i} scope="col">
                {s.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((label) => (
            <tr key={label}>
              <th scope="row">{label}</th>
              {series.map((s, i) => {
                const index = indices[i].get(label);
                const selected = match?.series === i && index !== undefined && match.rows.includes(index);
                return (
                  <td key={i} data-matched={selected || undefined}>
                    {selected && <span className="slide-announce">回答引用的数值</span>}
                    {index === undefined ? '—' : chartValue(s.values[index], s.format)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function TextPreview({
  slide,
  onCell,
  matches,
  match
}: {
  slide: SlideContent;
  matches?: SlideTableMatch[];
  onCell: CellPick;
  match?: ChartMatch;
}) {
  const tables = slide.editing?.tables ?? [];
  const positions = new Map<number, number>();
  const first = new Set<number>();
  tables.forEach((table, index) => {
    if (!table.available) return;
    const ids = table.rows.flatMap((row) => row.flatMap((cell) => cell.paragraphs));
    ids.forEach((id) => positions.set(id, index));
    first.add(ids[0]);
  });
  const groups = slide.editing?.groups ?? [];
  return (
    <div className="slide-text-view">
      {slide.verifiedCharts?.length ? (
        slide.verifiedCharts.map((series, i) => (
          <ChartDataTable
            key={i}
            series={series}
            number={i + 1}
            match={match?.chart === i ? match : undefined}
          />
        ))
      ) : (
        <span>
          {slide.chartIssue ??
            (matches?.length
              ? '已标出回答引用的单元格'
              : slide.table
                ? '可编辑表格'
                : (positions.size ? '文字与表格预览' : '文字预览') + ' · 图表和图片请查看原文件')}
        </span>
      )}
      {tables.some((t) => t.invalidMerge) && (
        <p role="status">检测到合并区域冲突，相关表格仅显示文字。请在原文件中检查合并范围。</p>
      )}
      {slide.paragraphs.map((line, index) => {
        const id = index + 1;
        const table = positions.get(id);
        if (table !== undefined)
          return first.has(id) ? (
            <TablePreview
              key={id}
              table={tables[table]}
              number={table + 1}
              slide={slide}
              onCell={onCell}
              matches={matches}
            />
          ) : null;
        const names = groups
          .filter((group) => group.name && group.paragraphs[0] === id)
          .map((group) => group.name);
        if (slide.table && id !== slide.editing?.title) return null;
        return (
          <p key={id}>
            {names.length > 0 && <small>组合 · {names.join(' / ')}</small>}
            {line}
          </p>
        );
      })}
    </div>
  );
}

function SlideCanvas({
  aspect,
  slide,
  onCell,
  showTable,
  matches,
  match
}: {
  aspect: number;
  showTable?: boolean;
  matches?: SlideTableMatch[];
  slide: SlideContent;
  onCell: CellPick;
  match?: ChartMatch;
}) {
  if (slide.textOnly || (showTable && slide.table))
    return <TextPreview slide={slide} onCell={onCell} match={match} matches={matches} />;
  return <SlidePage aspect={aspect} slide={slide} />;
}

interface Props extends PresentationTarget {
  onPreviewPage?: (index: number) => void;
  initialSlide?: number;
  match?: ChartMatch;
  matches?: SlideTableMatch[];
  revisedFrom?: PresentationFile['revisedFrom'];
  onReady: () => void;
  onEdit: (prompt: string) => void;
}

function SlideReader({
  deck,
  file,
  initialSlide,
  match,
  matches,
  sessionId,
  messageId,
  revisedFrom,
  onPreviewPage,
  onEdit
}: { deck: SlideDeck } & Props) {
  const reader = useRef<HTMLElement>(null);
  const [index, setIndex] = useState((initialSlide ?? 1) - 1);
  const [expanded, setExpanded] = useState(false);
  const [notes, setNotes] = useState(false);
  const [compare, setCompare] = useState(false);
  const [showTable, setShowTable] = useState(!!matches?.length);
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
        {!large && onPreviewPage && (
          <button
            type="button"
            title="在文件预览中查看当前页"
            aria-label="预览当前页版式"
            onClick={() => onPreviewPage(index)}
          >
            <WorkbenchIcon name="panel" />
            {slide.textOnly && '看版式'}
          </button>
        )}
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
      {compare && revisedFrom?.design ? (
        <ComparedSlides
          sessionId={sessionId}
          messageId={messageId}
          file={file}
          original={revisedFrom}
          index={index}
          onPick={(n) => move(n - 1)}
        />
      ) : (
        <SlideCanvas
          slide={slide}
          aspect={deck.aspect}
          showTable={showTable}
          matches={index + 1 === initialSlide ? matches : undefined}
          match={index + 1 === initialSlide ? match : undefined}
          onCell={(table, address) => {
            if (large) modal.current?.close();
            onEdit(
              '修改《' + title + '》第 ' + (index + 1) + ' 页，第 ' + table + ' 张表 ' + address + ' 改为'
            );
          }}
        />
      )}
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
          {slide.table && !compare && (
            <button type="button" aria-pressed={showTable} onClick={() => setShowTable(!showTable)}>
              {showTable ? '查看版式' : '查看表格'}
            </button>
          )}
          {revisedFrom?.design && (
            <button
              type="button"
              aria-pressed={compare}
              className="slide-layout-toggle"
              title={'与原稿对照版式 · ' + revisedFrom.file.split(/[\\/]/).pop()}
              onClick={() => setCompare(!compare)}
            >
              对照原稿
            </button>
          )}
          {slide.notes && (
            <button type="button" aria-expanded={notes} onClick={() => setNotes(!notes)}>
              备注 <WorkbenchIcon name={notes ? 'up' : 'down'} />
            </button>
          )}
          {(!slide.textOnly ||
            Boolean(
              slide.editing?.paragraphs.length ||
              slide.editing?.groups.length ||
              slide.editing?.tables.some((t) => t.available)
            )) && (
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
      {revisedFrom && !revisedFrom.design && (
        <SlideComparison
          sessionId={sessionId}
          messageId={messageId}
          file={file}
          original={revisedFrom}
          index={index}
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
  index: number;
  onPick: (page: number) => void;
};
interface SlideChange {
  page: number;
  paragraph: number;
  location?: string;
  before: string;
  after: string;
}

interface LayoutPair {
  before: SlideDeck;
  after: SlideDeck;
}

function CompareLayouts({ pair, index }: { pair: LayoutPair; index: number }) {
  return (
    <div className="slide-layout-pair" aria-live="polite">
      {[pair.before, pair.after].map((deck, i) => (
        <figure key={i}>
          <figcaption>
            {i ? '新版' : '原稿'} · 第 {index + 1} 页
          </figcaption>
          <SlideCanvas aspect={deck.aspect} slide={deck.slides[index]} onCell={() => {}} />
        </figure>
      ))}
    </div>
  );
}

function ComparedSlides({ sessionId, messageId, file, original, index, onPick }: ComparisonProps) {
  const [result, setResult] = useState<SlideChange[] | LayoutPair | string>();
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
      if (original.pageOrder) {
        if (!matchesSlideOrder(before.deck, after.deck, original.pageOrder)) {
          setResult('页序与原稿无法对应，无法显示对照。');
          return;
        }
        setResult({ before: before.deck, after: after.deck });
        return;
      }
      if (original.design) {
        if (
          before.deck.slides.length !== after.deck.slides.length ||
          before.deck.slides.some(
            (s, i) =>
              s.textOnly ||
              after.deck.slides[i].textOnly ||
              s.notes !== after.deck.slides[i].notes ||
              JSON.stringify(s.paragraphs) !== JSON.stringify(after.deck.slides[i].paragraphs)
          )
        ) {
          setResult('两份文件的内容或页数不一致，无法对照版式。');
          return;
        }
        setResult({ before: before.deck, after: after.deck });
        return;
      }
      const changes: SlideChange[] = [];
      for (const page of pages.split(',').map(Number)) {
        const prior = before.deck.slides[page - 1];
        const base = prior?.paragraphs;
        const changed = after.deck.slides[page - 1]?.paragraphs;
        if (!base || !changed || base.length !== changed.length) {
          setResult('页面结构不一致，无法逐条对照。');
          return;
        }
        base.forEach((line, index) => {
          if (line !== changed[index])
            changes.push({
              page,
              paragraph: index + 1,
              before: line,
              after: changed[index],
              location:
                slideCellLocation(prior.editing?.tables ?? [], index + 1) ??
                prior.editing?.groups
                  .filter((g) => g.name && g.paragraphs.includes(index + 1))
                  .map((g) => g.name)
                  .join(' / ')
            });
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
  }, [sessionId, messageId, file, priorFile, priorId, pages, original.design, original.pageOrder]);

  useLayoutEffect(() => {
    const view = list.current;
    if (result && view?.previousElementSibling === document.activeElement)
      view.parentElement?.scrollIntoView({ block: 'nearest' });
  }, [result]);
  return (
    <div
      className={original.design ? 'slide-layout-comparison' : 'slide-compare-body'}
      ref={list}
      tabIndex={0}
      aria-label={
        original.pageOrder
          ? '新旧页序对照'
          : original.design
            ? '新旧版式对照'
            : original.slides
              ? '多页文字对照'
              : '本页文字对照'
      }
    >
      {!result || typeof result === 'string' ? (
        <p role="status">{result ?? '正在核对原稿与修订版…'}</p>
      ) : !Array.isArray(result) ? (
        original.pageOrder ? (
          <ol>
            {original.pageOrder.map((from, i) => {
              const page = result.after.slides[i];
              if (from === i + 1 || !page) return null;
              return (
                <li key={from}>
                  <button
                    type="button"
                    className="slide-compare-link"
                    aria-current={i === index ? 'page' : undefined}
                    onClick={() => onPick(i + 1)}
                  >
                    原第 {from} 页 → 现第 {i + 1} 页
                  </button>
                  <span>{page.paragraphs[(page.editing?.title ?? 1) - 1]}</span>
                </li>
              );
            })}
          </ol>
        ) : (
          <CompareLayouts pair={result} index={index} />
        )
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
              {item.location && <small>{item.location}</small>}
              <div>
                <span>原文</span>
                <del>{item.before || '（空白）'}</del>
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
        {props.original.pageOrder
          ? '对照页序'
          : props.original.slides
            ? '对照 ' + props.original.slides.length + ' 页修改'
            : '对照第 ' + props.original.slide + ' 页修改'}
        <span title={name}>{name}</span>
      </summary>
      {open && <ComparedSlides {...props} />}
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

function citationLabel(matches: SlideTableMatch[]) {
  const ranges = matches.map((m) => m.range);
  const labels = matches.every((m) => m.table === matches[0].table) ? compactSlideRanges(ranges) : ranges;
  if (labels.length > 3) return ' · 共 ' + matches.length + ' 格';
  return labels.map((label) => ' · ' + label).join('');
}

export function ChartEvidencePreview({
  evidence,
  source,
  sessionId,
  onReady,
  onEdit
}: {
  evidence: ChartEvidence;
  source?: ChatMessage;
} & Pick<Props, 'sessionId' | 'onReady' | 'onEdit'>) {
  const [page, setPage] = useState<number>();
  const panel = useId();
  const matches = useMemo(
    () => evidence.table?.matches.filter((item) => item.page === page),
    [evidence, page]
  );
  const file = source?.presentationFiles?.[0];
  if (
    !file ||
    !source ||
    source.id !== evidence.messageId ||
    source.inherited ||
    !evidence.pages.length ||
    file.version.digest !== evidence.digest ||
    (evidence.attachment
      ? source.role !== 'user' ||
        source.id !== file.attachmentId ||
        source.attachments?.length !== 1 ||
        source.attachments[0] !== file.file
      : source.role !== 'assistant' ||
        (!file.chartSource && !evidence.table) ||
        !source.artifacts?.includes(file.file))
  )
    return null;
  return (
    <div className="slide-evidence">
      <div role="group" aria-label={evidence.table ? '查看表格原文' : '查看原图表'}>
        <span>查看依据</span>
        {evidence.pages.map((number) => (
          <button
            type="button"
            key={number}
            aria-expanded={page === number}
            aria-controls={panel}
            onClick={() => setPage(page === number ? undefined : number)}
          >
            第 {number} 页
            {evidence.table && citationLabel(evidence.table.matches.filter((m) => m.page === number))}
          </button>
        ))}
      </div>
      <div id={panel}>
        {page !== undefined && (
          <PresentationPreview
            key={page}
            initialSlide={page}
            match={evidence.attachment?.match}
            matches={matches}
            sessionId={sessionId}
            messageId={source.id}
            file={file.file}
            onReady={onReady}
            onEdit={onEdit}
          />
        )}
      </div>
    </div>
  );
}
