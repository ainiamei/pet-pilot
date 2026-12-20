import { useEffect, useRef, useState } from 'react';
import type {
  GitChangedFileEntry,
  GitDiffLine,
  GitFileDiffResult,
  WorkspaceGitSnapshot
} from '../../../main/agent/gitDiffWorkbench';
import type { WorkbenchState } from '../useWorkbenchState';
import { WorkbenchIcon } from '../WorkbenchIcon';
import './turnChanges.css';

type Scope = 'all' | 'unstaged' | 'staged';
type Feedback = { ok: boolean; message: string };
const statusNames = { A: '新增', D: '删除', M: '修改', R: '重命名', '?': '未跟踪' };
const empty = { all: '工作区没有未提交的改动。', unstaged: '没有未暂存的改动。', staged: '暂存区为空。' };
const failure = (error: unknown) => (error instanceof Error ? error.message : '无法读取变更，请刷新后重试。');

function Counts({ added, removed }: { added: number; removed: number }) {
  return (
    <span style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
      <span className="change-added">+{added}</span> <span className="change-removed">−{removed}</span>
    </span>
  );
}

export function GitDiffReviewerPane({ model }: { model: WorkbenchState }) {
  const { currentSession, settings } = model;
  const key = JSON.stringify([
    currentSession?.id,
    currentSession?.currentCwd,
    currentSession?.workspaceDir,
    settings?.workspaceDir
  ]);
  // A conversation or directory switch must discard even a pending confirmation.
  return <WorkspaceReview key={key} model={model} />;
}

function WorkspaceReview({ model }: { model: WorkbenchState }) {
  const sessionId = model.currentSession?.id;
  const [scope, setScope] = useState<Scope>('all');
  const [snapshot, setSnapshot] = useState<WorkspaceGitSnapshot>();
  const [scan, setScan] = useState(0);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState('');
  const [notice, setNotice] = useState<Feedback>();
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const refresh = (result?: Feedback) => {
    setSelected('');
    setSnapshot(undefined);
    setError('');
    setNotice(result);
    setScan((n) => n + 1);
  };

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const data: WorkspaceGitSnapshot = await window.pilotAPI.listWorkspaceGitChanges({
          sessionId,
          scope
        });
        if (cancelled) return;
        if (!data?.ok || !data.isGitRepo) throw new Error(data?.error || '请选择一个 Git 仓库作为工作区。');
        if (
          data.scope !== scope ||
          !Array.isArray(data.files) ||
          !data.files.every((file) => typeof file?.path === 'string' && file.path)
        )
          throw new Error('无法核对变更列表，请刷新后重试。');
        setSnapshot(data);
      } catch (e) {
        if (!cancelled) setError(failure(e));
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [sessionId, scope, scan]);

  const apply = async (revision: string, action: 'stage' | 'unstage' | 'restore') => {
    if (lock.current || !selected || !revision) return;
    lock.current = true;
    setBusy(true);
    const request = { sessionId, scope, file: selected, revision };
    try {
      const result: Feedback =
        action === 'restore'
          ? await window.pilotAPI.revertWorkspaceFile(request)
          : await window.pilotAPI.stageWorkspaceFile({ ...request, unstage: action === 'unstage' });
      if (typeof result?.ok !== 'boolean' || typeof result.message !== 'string')
        throw new Error('未能确认操作结果，请重新核对改动。');
      refresh(result);
    } catch (e) {
      refresh({ ok: false, message: failure(e) });
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };

  return (
    <section
      aria-label="Git 变更审查"
      className="turn-changes"
      style={{ fontSize: 13, lineHeight: 1.55, overflowWrap: 'anywhere', userSelect: 'text' }}
    >
      <div className="change-counts" style={{ padding: 0, marginBottom: 8 }}>
        <select
          aria-label="变更范围"
          className="mode-select"
          disabled={busy}
          value={scope}
          style={{ fontSize: 13 }}
          onChange={(event) => {
            const next = event.currentTarget.value;
            if (!lock.current && (next === 'all' || next === 'staged' || next === 'unstaged')) {
              setScope(next);
              refresh();
            }
          }}
        >
          <option value="all">全部改动</option>
          <option value="unstaged">未暂存</option>
          <option value="staged">已暂存</option>
        </select>
        {snapshot && <Counts added={snapshot.totalAdditions} removed={snapshot.totalDeletions} />}
        <button type="button" style={{ marginLeft: 'auto' }} disabled={busy} onClick={() => refresh()}>
          刷新变更
        </button>
      </div>
      {notice && (
        <p
          role={notice.ok ? 'status' : 'alert'}
          style={{ color: notice.ok ? 'var(--success-text)' : 'var(--danger-text)' }}
        >
          {notice.message}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {!snapshot && !error && <p aria-live="polite">正在读取变更…</p>}
      {snapshot && (
        <>
          <div className="change-heading">
            <strong>
              <bdi>{snapshot.branch}</bdi>
            </strong>{' '}
            · {snapshot.files.length} 个文件
          </div>
          {!snapshot.files.length && <p>{empty[scope]}</p>}
          {snapshot.files.map((entry) => {
            const open = selected === entry.path;
            return (
              <div className="file-change" key={entry.path}>
                <button
                  type="button"
                  className="file-change-toggle"
                  aria-expanded={open}
                  disabled={busy}
                  aria-label={(open ? '收起变更 ' : '查看变更 ') + entry.path}
                  onClick={() => {
                    setSelected(open ? '' : entry.path);
                    setNotice(undefined);
                  }}
                >
                  <span style={{ display: 'inline-flex', transform: open ? undefined : 'rotate(-90deg)' }}>
                    <WorkbenchIcon name="down" />
                  </span>
                  <span style={{ flex: 1, minWidth: 0, textAlign: 'left', color: 'var(--text)' }}>
                    <strong>
                      <bdi style={{ whiteSpace: 'pre-wrap' }}>{entry.path}</bdi>
                    </strong>
                    <span style={{ display: 'block', fontSize: 12, color: 'var(--secondary)' }}>
                      {statusNames[entry.status]}
                      {entry.status !== '?' &&
                        ' · ' +
                          (entry.staged && entry.unstaged ? '部分暂存' : entry.staged ? '已暂存' : '未暂存')}
                    </span>
                  </span>
                  <Counts added={entry.additions} removed={entry.deletions} />
                </button>
                {open && (
                  <FileReview
                    model={model}
                    entry={entry}
                    scope={scope}
                    snapshot={snapshot}
                    busy={busy}
                    apply={apply}
                  />
                )}
              </div>
            );
          })}
        </>
      )}
    </section>
  );
}

interface PreviewProps {
  model: WorkbenchState;
  snapshot: WorkspaceGitSnapshot;
  entry: GitChangedFileEntry;
  scope: Scope;
  busy: boolean;
  apply: (revision: string, action: 'stage' | 'unstage' | 'restore') => Promise<void>;
}

function FileReview({ model, snapshot, entry, scope, busy, apply }: PreviewProps) {
  const sessionId = model.currentSession?.id;
  const [preview, setPreview] = useState<GitFileDiffResult>();
  const [error, setError] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [line, setLine] = useState<GitDiffLine>();
  const [comment, setComment] = useState('');
  const [sending, setSending] = useState(false);
  const confirmCancel = useRef<HTMLButtonElement>(null);
  const restore = useRef<HTMLButtonElement>(null);
  const file = entry.path;

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const data: GitFileDiffResult = await window.pilotAPI.getWorkspaceFileGitDiff({
          sessionId,
          scope,
          file
        });
        if (cancelled) return;
        if (!data?.ok) throw new Error(data?.error || '无法读取文件差异。');
        const target = data.target;
        if (
          data.file !== file ||
          !Array.isArray(data.hunks) ||
          !target ||
          target.scope !== scope ||
          target.branch !== snapshot.branch ||
          target.repoRoot !== snapshot.repoRoot ||
          target.head !== snapshot.head ||
          target.staged !== entry.staged ||
          target.unstaged !== entry.unstaged ||
          target.status !== entry.status
        ) {
          throw new Error('文件状态已变化，请刷新变更后再核对。');
        }
        setPreview(data);
      } catch (e) {
        if (!cancelled) setError(failure(e));
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [sessionId, scope, file, entry, snapshot]);

  useEffect(() => {
    if (confirming) confirmCancel.current?.focus();
  }, [confirming]);

  if (error) return <p role="alert">{error}</p>;
  if (!preview) return <p aria-live="polite">正在核对文件差异…</p>;
  const revision =
    !preview.truncated && !preview.readOnlyReason && typeof preview.revision === 'string' && preview.revision;
  const unstage = scope === 'staged' || !entry.unstaged;
  const untracked = entry.status === '?';
  const lineNumber = line?.newLine ?? line?.oldLine;
  const location = file + (lineNumber ? ':' + lineNumber + (line?.type === 'del' ? '（原文件）' : '') : '');
  const send = async () => {
    if (!comment.trim() || busy || sending) return;
    const excerpt = line ? line.text : preview.diff;
    const prompt = [
      '【代码审查批注】',
      '目标位置：' + location,
      '审查意见：' + comment.trim(),
      '以下是供参考的差异内容。',
      '~~~diff',
      excerpt.slice(0, 1200),
      '~~~',
      '请先核对当前文件与差异是否一致，保留其他改动，精准修复上述审查意见并复验。'
    ].join('\n');
    setSending(true);
    try {
      await model.handleSend(prompt, undefined, 'safe_code');
    } finally {
      setSending(false);
    }
  };
  const cancel = () => {
    setConfirming(false);
    restore.current?.focus();
  };

  return (
    <div className="change-detail">
      {preview.readOnlyReason && <div className="change-notice">{preview.readOnlyReason}</div>}
      {preview.hunks.length ? (
        <div className="change-lines" role="region" tabIndex={0} aria-label={'代码差异 ' + file}>
          {preview.hunks.map((hunk, i) => (
            <div key={i}>
              <div className="change-block" style={{ fontFamily: 'monospace' }}>
                {hunk.header}
              </div>
              {hunk.lines.map((item, index) => {
                const n = item.newLine ?? item.oldLine;
                const kind = item.type === 'del' ? 'remove' : item.type;
                return (
                  <div key={index} data-kind={kind} data-selected={line === item || undefined}>
                    <button
                      type="button"
                      style={{ gridColumn: '1 / 3', minHeight: 24, padding: 0 }}
                      title="点击行号添加批注"
                      aria-label={'批注' + (kind === 'remove' ? '原文件' : '当前文件') + '第 ' + n + ' 行'}
                      aria-pressed={line === item}
                      onClick={() => setLine(line === item ? undefined : item)}
                    >
                      {n}
                    </button>
                    <span>{kind === 'add' ? '+' : kind === 'remove' ? '−' : ' '}</span>
                    <code style={{ userSelect: 'text' }}>{item.text}</code>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      ) : (
        <p className="change-notice">没有可显示的文本差异。</p>
      )}
      {revision && (
        <div className="change-actions">
          <button
            type="button"
            disabled={busy || confirming}
            onClick={() => void apply(revision, unstage ? 'unstage' : 'stage')}
          >
            {unstage ? '取消暂存' : '暂存文件'}
          </button>
          {!unstage && (
            <button
              type="button"
              ref={restore}
              disabled={busy}
              className="change-revert"
              aria-expanded={confirming}
              onClick={() => setConfirming(!confirming)}
            >
              {untracked ? '移除未跟踪文件' : '还原未暂存改动'}
            </button>
          )}
        </div>
      )}
      {revision && confirming && !unstage && (
        <div
          role="group"
          className="change-confirmation"
          aria-label="确认还原"
          style={{ background: 'var(--warning-bg)', padding: 8 }}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !busy) {
              event.stopPropagation();
              cancel();
            }
          }}
        >
          <div style={{ width: '100%' }}>
            <strong>
              <bdi style={{ whiteSpace: 'pre-wrap' }}>{file}</bdi>
            </strong>
            <br />
            {untracked
              ? '将先在本地备份，再从磁盘移除这个未跟踪文件。'
              : entry.status === 'D'
                ? '将在原路径恢复暂存区版本，保留已暂存的改动。'
                : '将先在本地备份，再把工作区文件还原到暂存区版本。已暂存的改动会保留。'}
          </div>
          <button type="button" ref={confirmCancel} disabled={busy} onClick={cancel}>
            取消
          </button>
          <button
            type="button"
            className="change-confirm"
            disabled={busy}
            onClick={() => void apply(revision, 'restore')}
          >
            确认还原
          </button>
        </div>
      )}
      <div style={{ padding: 8 }}>
        <label>
          审查批注{line ? ' · ' + location : '（可点击行号定位）'}
          <textarea
            value={comment}
            rows={2}
            disabled={sending || busy || confirming}
            onChange={(event) => setComment(event.target.value)}
            style={{
              width: '100%',
              display: 'block',
              marginTop: 4,
              padding: 6,
              borderRadius: 6,
              border: '1px solid var(--line)',
              font: 'inherit',
              background: 'var(--input)',
              color: 'var(--text)',
              resize: 'vertical'
            }}
            placeholder="写下修改建议…"
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && !event.shiftKey) {
                event.preventDefault();
                void send();
              }
            }}
          />
        </label>
        <button
          type="button"
          disabled={sending || busy || confirming || !comment.trim()}
          onClick={() => void send()}
        >
          <WorkbenchIcon name="send" />
          {sending ? '正在发送…' : '发送批注并修改'}
        </button>
      </div>
    </div>
  );
}
