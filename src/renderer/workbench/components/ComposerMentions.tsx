import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject
} from 'react';
import { formatMention, insertMention, mentionAt, type ContextMention } from '../../../shared/contextMention';
import { WorkbenchIcon } from '../WorkbenchIcon';
import './composerMentions.css';

interface Choice {
  kind: ContextMention['kind'];
  title: string;
  subtitle: string;
  token: string;
}
interface Props {
  editor: RefObject<HTMLTextAreaElement | null>;
  text: string;
  enabled: boolean;
  sessionId: string;
  directory: string;
  replace: (text: string) => void;
}
function choices(files: unknown, skills: unknown, query: string): Choice[] {
  const results: Choice[] = [];
  if (Array.isArray(files)) {
    for (const path of files.slice(0, 8)) {
      if (typeof path !== 'string' || !path) continue;
      const slash = path.lastIndexOf('/');
      results.push({
        kind: 'file',
        title: path.slice(slash + 1),
        subtitle: slash < 0 ? '当前目录' : path.slice(0, slash + 1),
        token: formatMention('file', path)
      });
    }
  }
  const q = query.toLowerCase();
  if (['diff', 'git-diff'].some((label) => label.startsWith(q))) {
    results.unshift({ kind: 'diff', title: '@diff', subtitle: '当前目录的 Git 改动', token: '@diff' });
  }
  if (Array.isArray(skills)) {
    let remaining = 4;
    for (const entry of skills) {
      if (
        !entry ||
        typeof entry.name !== 'string' ||
        !entry.name.trim() ||
        !('skill:' + entry.name).toLowerCase().includes(q)
      )
        continue;
      results.push({
        kind: 'skill',
        title: entry.name,
        subtitle: (typeof entry.description === 'string' && entry.description) || 'SKILL.md',
        token: formatMention('skill', entry.name)
      });
      if (--remaining === 0) break;
    }
  }
  return results;
}

export function useComposerMentions({ editor, text, enabled, sessionId, directory, replace }: Props) {
  const id = useId();
  const [selection, setSelection] = useState<{
    text: string;
    caret: number;
    sessionId: string;
    directory: string;
  }>();
  const [matches, setMatches] = useState<{ key: string; items: Choice[]; failed: boolean }>();
  const [index, setIndex] = useState(0);
  const inserted = useRef<typeof selection>(undefined);
  const pendingCaret = useRef<{ text: string; sessionId: string; caret: number } | undefined>(undefined);
  const cursor =
    enabled &&
    selection?.sessionId === sessionId &&
    selection.text === text &&
    selection.directory === directory
      ? mentionAt(text, selection.caret)
      : undefined;
  const query = cursor?.query;
  const key = query === undefined ? '' : JSON.stringify([sessionId, directory, query]);
  const ready = matches?.key === key;
  const items = ready ? matches.items : [];
  const active = Math.min(index, items.length - 1);
  const activeId = active >= 0 ? id + '-' + active : undefined;
  const sync = (input: HTMLTextAreaElement) => {
    const prior = inserted.current;
    if (
      prior &&
      input.value === prior.text &&
      input.selectionStart === input.selectionEnd &&
      input.selectionEnd === prior.caret &&
      prior.sessionId === sessionId &&
      prior.directory === directory
    )
      return;
    inserted.current = undefined;
    if (input.selectionStart !== input.selectionEnd || !input.value.includes('@')) {
      setSelection(undefined);
      return;
    }
    const caret = input.selectionEnd;
    setSelection({ text: input.value, caret, sessionId, directory });
  };
  useLayoutEffect(() => {
    setMatches(undefined);
    setIndex(0);
  }, [key]);
  useEffect(() => {
    if (query === undefined) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      const scope = { sessionId: sessionId || undefined, cwd: directory };
      const [files, skills] = await Promise.allSettled([
        /^skill:/i.test(query) ? [] : window.pilotAPI.listMentionFiles({ ...scope, query }),
        /^file:/i.test(query) ? [] : window.pilotAPI.discoverAgentSkills(scope)
      ]);
      if (!cancelled)
        setMatches({
          key,
          items: choices(
            files.status === 'fulfilled' ? files.value : [],
            skills.status === 'fulfilled' ? skills.value : [],
            query
          ),
          failed: files.status === 'rejected' || skills.status === 'rejected'
        });
    }, 90);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, key, sessionId, directory]);
  useLayoutEffect(() => {
    const pending = pendingCaret.current;
    pendingCaret.current = undefined;
    if (!pending || pending.text !== text || pending.sessionId !== sessionId) return;
    editor.current?.focus();
    editor.current?.setSelectionRange(pending.caret, pending.caret);
  }, [editor, sessionId, text]);
  useLayoutEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' });
  }, [activeId, key]);
  const choose = (item: Choice) => {
    const input = editor.current;
    if (
      !cursor ||
      !selection ||
      !input ||
      input.value !== text ||
      input.selectionStart !== selection.caret ||
      input.selectionEnd !== selection.caret
    )
      return;
    const next = insertMention(text, cursor, item.token);
    inserted.current = { ...next, sessionId, directory };
    setSelection(undefined);
    if (next.text === text) {
      input.focus();
      input.setSelectionRange(next.caret, next.caret);
    } else {
      pendingCaret.current = { ...next, sessionId };
      replace(next.text);
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!cursor || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return false;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setSelection(undefined);
      return true;
    }
    if (!['ArrowDown', 'ArrowUp', 'Enter', 'Tab'].includes(event.key)) return false;
    if (ready && !items.length) return false;
    event.preventDefault();
    if (!items.length) return true;
    if (event.key === 'Enter' || event.key === 'Tab') {
      if (!event.repeat) choose(items[active]);
    } else setIndex((active + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length);
    return true;
  };
  return {
    sync,
    onKeyDown,
    activeId,
    listId: cursor ? id : undefined,
    dismiss: () => setSelection(undefined),
    menu: cursor && (
      <div className="composer-commands mention-menu">
        <div id={id} role="listbox" aria-label="上下文引用补全" aria-busy={!ready}>
          {items.map((item, n) => (
            <button
              type="button"
              role="option"
              key={item.token}
              tabIndex={-1}
              className="composer-command"
              id={id + '-' + n}
              aria-selected={n === active}
              title={item.token}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(item)}
            >
              <WorkbenchIcon
                name={item.kind === 'file' ? 'folder' : item.kind === 'skill' ? 'app_skills' : 'tasks'}
              />
              <span>
                <bdi>{item.title}</bdi>
                <small>{item.subtitle}</small>
              </span>
              <code>{item.kind === 'file' ? '文件' : item.kind === 'skill' ? '技能' : '改动'}</code>
            </button>
          ))}
        </div>
        <div role="status" className="mention-hint">
          {!ready
            ? '正在查找…'
            : items.length
              ? '↑ ↓ 选择 · Enter 或 Tab 插入 · Esc 关闭'
              : matches.failed
                ? '无法读取当前目录，请重新选择工作目录'
                : '没有匹配项，请调整关键词'}
        </div>
      </div>
    )
  };
}
