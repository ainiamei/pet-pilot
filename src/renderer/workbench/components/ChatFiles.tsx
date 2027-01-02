import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { SlidePage } from '../../../shared/SlidePage';
import type { ChatPreview, PreviewTarget } from '../../../shared/chatPreview';
import { storePastedImage } from '../../shared/pastedImages';
import { WorkbenchIcon } from '../WorkbenchIcon';
import type { WorkbenchState } from '../useWorkbenchState';
import { hasTextSelection } from './textSelection';
import './chatFiles.css';

export function displayName(file: string) {
  return (
    file
      .split(/[\\/]/)
      .pop()
      ?.replace(/^截图-[0-9a-f-]+\.png$/, '剪贴板截图') || file
  );
}
export function FileButton({
  file,
  preview,
  image,
  label
}: {
  file: string;
  preview: (file: string) => void;
  image?: string;
  label?: string;
}) {
  const name = label || displayName(file);
  const icon = /\.(?:png|jpe?g|bmp|gif|svg|webp|avif)$/i.test(file)
    ? 'image'
    : /\.(?:csv|tsv|xlsx)$/i.test(file)
      ? 'table'
      : 'file';
  return (
    <button
      type="button"
      className="chat-file"
      aria-label={'预览 ' + name}
      title={file}
      onClick={(event) => {
        if (!event.detail || !hasTextSelection(event.currentTarget)) preview(file);
      }}
    >
      {image ? <img src={image} alt="" /> : <WorkbenchIcon name={icon} />}
      <bdi>{name}</bdi>
    </button>
  );
}

function FileView({
  target,
  initialPage,
  close,
  editSlide
}: {
  target: PreviewTarget;
  initialPage: number;
  close: () => void;
  editSlide?: (prefix: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [wide, setWide] = useState(false);
  const [full, setFull] = useState(false);
  const [page, setPage] = useState(initialPage);
  const [sheet, setSheet] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [notice, setNotice] = useState('');
  const [preview, setPreview] = useState<ChatPreview>();
  const revision = useRef<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [showText, setShowText] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const side = wide && !full;
  const done = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const parent = dialog.current?.parentElement;
    if (!parent) return;
    const measure = () => setWide(parent.clientWidth >= 900);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(parent);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (side) el.show();
    else el.showModal();
    done.current?.focus({ preventScroll: true });
    const escape = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.isComposing ||
        event.defaultPrevented ||
        !side ||
        document.querySelector('.compose-menu, .composer-commands, dialog:modal')
      )
        return;
      event.preventDefault();
      close();
    };
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('keydown', escape);
      el.close();
    };
  }, [side, close]);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setNotice('');
    body.current?.scrollTo(0, 0);
    async function read() {
      try {
        const result: ChatPreview = await window.pilotAPI.previewChatFile({
          ...target,
          page,
          sheet,
          ...(revision.current && { revision: revision.current })
        });
        if (active) {
          if ('revision' in result) revision.current ??= result.revision;
          setPreview(result);
        }
      } catch {
        if (active) setPreview({ kind: 'error', message: '暂时无法读取文件，请重新打开。' });
      } finally {
        if (active) setLoading(false);
      }
    }
    void read();
    return () => {
      active = false;
    };
  }, [target, page, sheet]);
  const value = preview && 'content' in preview ? preview : undefined;
  const content = loading ? undefined : value?.content;
  const slide = value?.content.kind === 'slide' ? value.content : undefined;
  const move = (index: number) => {
    if (!value || loading || index < 0 || index >= value.pages) return;
    setPage(index);
  };
  const name = displayName(target.file);
  return (
    <dialog
      ref={dialog}
      className={'file-view' + (side ? ' file-side' : '')}
      aria-label={'预览 ' + name}
      onKeyDown={(event) => {
        if (
          !value ||
          value.pages < 2 ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey ||
          event.target instanceof HTMLSelectElement ||
          event.nativeEvent.isComposing
        )
          return;
        const keys = new Map([
          ['PageUp', page - 1],
          ['PageDown', page + 1],
          ['Home', 0],
          ['End', value.pages - 1]
        ]);
        if (slide && (zoom === 1 || showText)) {
          keys.set('ArrowLeft', page - 1);
          keys.set('ArrowRight', page + 1);
        }
        const dest = keys.get(event.key);
        if (dest === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        move(dest);
      }}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <header>
        <strong title={target.file}>{name}</strong>
        <button
          type="button"
          className="icon-button"
          title="在文件夹中显示"
          aria-label="在文件夹中显示"
          onClick={async () => {
            try {
              if (await window.pilotAPI.revealChatFile(target)) return;
            } catch {
              /* Show a local recovery message. */
            }
            setNotice('未能定位文件，请确认原文件还在。');
          }}
        >
          <WorkbenchIcon name="folder" />
        </button>
        {wide && (
          <button
            type="button"
            className="icon-button"
            title={full ? '停靠到右侧' : '放大预览'}
            aria-label={full ? '停靠到右侧' : '放大预览'}
            onClick={() => setFull(!full)}
          >
            <WorkbenchIcon name={full ? 'panel' : 'expand'} />
          </button>
        )}
        <button
          type="button"
          className="icon-button"
          ref={done}
          aria-label="关闭预览"
          title="关闭预览 (Esc)"
          onClick={close}
        >
          <WorkbenchIcon name="close" />
        </button>
      </header>
      {notice && <p role="alert">{notice}</p>}
      {value && (
        <div className="file-tools">
          {content?.kind === 'table' && content.sheets && (
            <select
              aria-label="工作表"
              value={sheet}
              onChange={(event) => {
                setPage(0);
                setSheet(Number(event.target.value));
              }}
            >
              {content.sheets.map((title, index) => (
                <option key={index} value={index}>
                  {title}
                </option>
              ))}
            </select>
          )}
          {(content?.kind === 'text' || content?.kind === 'table') && content.label && (
            <span>{content.label}</span>
          )}
          {slide && slide.text && (
            <button
              type="button"
              className="slide-mode"
              aria-pressed={showText}
              onClick={() => setShowText(!showText)}
            >
              {showText ? '看版式' : '看文字'}
            </button>
          )}
          {(value.content.kind === 'image' ||
            value.content.kind === 'pdf' ||
            (slide && (!showText || !slide.text))) && (
            <select
              aria-label="预览缩放"
              value={zoom}
              onChange={(event) => setZoom(Number(event.target.value))}
            >
              <option value={1}>{slide ? '适合整页' : '适合宽度'}</option>
              <option value={1.5}>150%</option>
              <option value={2}>200%</option>
              <option value={3}>300%</option>
            </select>
          )}
          {value.pages > 1 && (
            <div className="file-pages">
              <button
                type="button"
                className="icon-button"
                disabled={!page}
                aria-label="上一页"
                onClick={() => move(page - 1)}
              >
                <WorkbenchIcon name="back" />
              </button>
              {value.pages <= 500 ? (
                <label className="jump-file-page">
                  <span aria-live="polite">
                    {page + 1} / {value.pages}
                  </span>
                  <WorkbenchIcon name="down" />
                  <select
                    aria-label="跳转到指定页"
                    value={page}
                    onChange={(event) => move(Number(event.target.value))}
                  >
                    {Array.from({ length: value.pages }, (_, index) => (
                      <option value={index} key={index}>
                        第 {index + 1} 页
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <span aria-live="polite">
                  {page + 1} / {value.pages}
                </span>
              )}
              <button
                type="button"
                className="icon-button"
                disabled={page + 1 >= value.pages}
                aria-label="下一页"
                onClick={() => move(page + 1)}
              >
                <WorkbenchIcon name="forward" />
              </button>
            </div>
          )}
        </div>
      )}
      <div
        ref={body}
        className="file-body"
        tabIndex={0}
        role="region"
        aria-label="文件内容"
        aria-busy={loading}
      >
        {loading && <p role="status">正在读取文件…</p>}
        {content?.kind === 'slide' &&
          (showText && content.text ? (
            <pre>{content.text}</pre>
          ) : (
            <div
              className="slide-stage"
              role="group"
              onError={() => setNotice('部分图片无法显示，请核对原件。')}
              aria-label={'幻灯片第 ' + (page + 1) + ' 页'}
            >
              <div
                style={{
                  width: zoom === 1 ? `min(100%, (100cqh - 28px) * ${content.aspect})` : zoom * 100 + '%'
                }}
              >
                <SlidePage slide={content.layout} aspect={content.aspect} />
              </div>
            </div>
          ))}
        {preview && 'message' in preview && <p role="status">{preview.message}</p>}
        {content?.kind === 'text' && <pre>{content.text}</pre>}
        {content?.kind === 'table' &&
          (content.rows.length ? (
            <table>
              <thead>
                <tr>
                  {content.rows[0].map((cell, index) => (
                    <th scope="col" key={index}>
                      {cell}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {content.rows.slice(1).map((row, i) => (
                  <tr key={i}>
                    {row.map((cell, j) => (
                      <td key={j}>{cell}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p>没有可显示的数据。</p>
          ))}
        {(content?.kind === 'pdf' || content?.kind === 'image') && (
          <img
            alt={name}
            src={content.url}
            style={{ width: zoom * 100 + '%' }}
            onError={() => setNotice('图片解码失败，请在文件夹中查看。')}
          />
        )}
        {content?.kind === 'video' && (
          <video controls src={content.url} onError={() => setNotice('此视频编码暂不支持预览。')} />
        )}
        {content?.kind === 'audio' && (
          <audio controls src={content.url} onError={() => setNotice('此音频编码暂不支持预览。')} />
        )}
      </div>
      {slide && (
        <div className="slide-options">
          <span>
            {showText && slide.text
              ? '可复制文字'
              : slide.incomplete
                ? '部分对象未显示，请核对原件'
                : '版式预览'}
          </span>
          {editSlide && (
            <button
              type="button"
              className="slide-mode"
              disabled={loading}
              onClick={() => {
                close();
                editSlide('修改《' + name + '》第 ' + (page + 1) + ' 页，');
              }}
            >
              <WorkbenchIcon name="compose" />
              修改此页
            </button>
          )}
        </div>
      )}
    </dialog>
  );
}

export function useChatFiles(model: WorkbenchState, editSlide: (prefix: string) => void) {
  const {
    composerInput,
    updateDraft,
    currentSessionId,
    desktopAvailable,
    setPastingImages,
    pastingImages,
    pastedImages
  } = model;
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [selected, setSelected] = useState<{ target: PreviewTarget; session: string; page: number }>();
  const close = useCallback(() => {
    setSelected(undefined);
    composerInput.current?.focus({ preventScroll: true });
  }, [composerInput]);
  const preview = (file: string) => setSelected({ target: { file }, session: currentSessionId, page: 0 });
  const history = (file: string, messageId: string, page = 0) =>
    setSelected({
      target: { file, sessionId: currentSessionId, messageId },
      session: currentSessionId,
      page
    });
  const attach = useCallback(
    async (files: File[]) => {
      if (!desktopAvailable || !files.length) return;
      const paths: string[] = [],
        blobs: File[] = [];
      let skipped = 0;
      for (const f of files) {
        const local: string = window.pilotAPI.getFilePath(f);
        if (local) paths.push(local);
        else if (/^image\/(png|jpeg|webp|gif|bmp|tiff)$/i.test(f.type)) blobs.push(f);
        else skipped++;
      }
      composerInput.current?.focus({ preventScroll: true });
      const slots = 4 - pastedImages.length;
      const issues: string[] = [];
      if (skipped) issues.push('部分文件没有本地路径，请从文件夹重新添加。');
      if (blobs.length > slots) issues.push('最多添加 4 张剪贴板截图。');
      if (blobs.length && pastingImages) issues.push('上一张截图正在处理，请稍后再粘贴。');
      updateDraft((current) => {
        const all = [...new Set([...current.attachments, ...paths])];
        return {
          attachments: all.slice(0, 20),
          error: [...issues, all.length > 20 ? '最多添加 20 个文件。' : ''].join(' ').trim()
        };
      });
      if (pastingImages || !blobs.length || slots < 1) return;
      setPastingImages(true);
      try {
        for (const file of blobs.slice(0, slots)) {
          const image = await storePastedImage(file);
          updateDraft((current) => ({ images: [...current.images, image].slice(0, 4) }));
        }
      } catch (error) {
        updateDraft({ error: error instanceof Error ? error.message : '截图未能保存。' });
      } finally {
        setPastingImages(false);
      }
    },
    [composerInput, desktopAvailable, updateDraft, pastedImages.length, pastingImages, setPastingImages]
  );
  useEffect(() => {
    const main = composerInput.current?.closest('main');
    if (!main) return;
    const over = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      setDragging(true);
    };
    const leave = (e: DragEvent) => {
      if (!(e.relatedTarget instanceof Node) || !main.contains(e.relatedTarget)) setDragging(false);
    };
    const reset = () => setDragging(false);
    const drop = (e: DragEvent) => {
      reset();
      if (!e.dataTransfer?.types.includes('Files')) return;
      e.preventDefault();
      const files = Array.from(e.dataTransfer.files);
      const items = Array.from(e.dataTransfer.items).filter((item) => item.kind === 'file');
      if (items.some((item) => item.webkitGetAsEntry?.()?.isDirectory)) {
        updateDraft({ error: '请拖入文件，文件夹请通过工作目录打开。' });
        return;
      }
      void attach(files);
    };
    main.addEventListener('dragover', over);
    main.addEventListener('dragleave', leave);
    main.addEventListener('drop', drop);
    window.addEventListener('dragend', reset);
    window.addEventListener('blur', reset);
    return () => {
      main.removeEventListener('dragover', over);
      main.removeEventListener('dragleave', leave);
      main.removeEventListener('drop', drop);
      window.removeEventListener('dragend', reset);
      window.removeEventListener('blur', reset);
    };
  }, [attach, composerInput, updateDraft]);
  const selectedFile = selected?.target;
  const editable =
    selectedFile?.messageId &&
    model.currentSession?.messages.some(
      (message) =>
        message.id === selectedFile.messageId &&
        message.role === 'assistant' &&
        !message.inherited &&
        message.presentationFiles?.some((item) => item.file === selectedFile.file)
    );
  const inDraft =
    selectedFile &&
    (model.attachments.includes(selectedFile.file) ||
      pastedImages.some((img) => img.path === selectedFile.file));
  useEffect(() => {
    if (selected && (selected.session !== currentSessionId || (!selected.target.sessionId && !inDraft)))
      setSelected(undefined);
  }, [currentSessionId, inDraft, selected]);
  return {
    attach,
    preview,
    history,
    open: () => input.current?.click(),
    elements: (
      <>
        <input
          hidden
          type="file"
          ref={input}
          multiple
          aria-label="选择附件"
          onChange={(e) => {
            const files = Array.from(e.currentTarget.files ?? []);
            e.currentTarget.value = '';
            void attach(files);
          }}
        />
        {dragging && (
          <div className="chat-drop" role="status">
            <WorkbenchIcon name="paperclip" />
            松开以添加到对话
          </div>
        )}
        {selected && selected.session === currentSessionId && (inDraft || selectedFile?.sessionId) && (
          <FileView
            key={JSON.stringify(selected)}
            initialPage={selected.page}
            target={selected.target}
            close={close}
            editSlide={editable ? editSlide : undefined}
          />
        )}
      </>
    )
  };
}
