import { useCallback, useEffect, useState } from 'react';
import type { WorkbenchState } from '../useWorkbenchState';

interface GitChangedFileEntry {
  path: string;
  status: 'M' | 'A' | 'D' | 'R' | '?';
  staged: boolean;
  unstaged: boolean;
  additions: number;
  deletions: number;
}

interface WorkspaceGitSnapshot {
  ok: boolean;
  isGitRepo: boolean;
  repoRoot?: string;
  branch?: string;
  scope: 'all' | 'unstaged' | 'staged' | 'base';
  files: GitChangedFileEntry[];
  totalAdditions: number;
  totalDeletions: number;
  error?: string;
}

interface GitDiffHunk {
  header: string;
  oldStart: number;
  newStart: number;
  lines: Array<{ type: 'add' | 'del' | 'ctx'; oldLine?: number; newLine?: number; text: string }>;
}

interface GitFileDiffResult {
  ok: boolean;
  file: string;
  diff: string;
  hunks: GitDiffHunk[];
  truncated?: boolean;
  error?: string;
}

export function GitDiffReviewerPane({ model }: { model: WorkbenchState }) {
  const { currentSession, flashBanner, handleSend, settings } = model;
  const repoDir = currentSession?.currentCwd || currentSession?.workspaceDir || settings?.workspaceDir || '';

  const [scope, setScope] = useState<'all' | 'unstaged' | 'staged'>('all');
  const [snapshot, setSnapshot] = useState<WorkspaceGitSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedFile, setSelectedFile] = useState<string>('');
  const [fileDiff, setFileDiff] = useState<GitFileDiffResult | null>(null);
  const [commentLine, setCommentLine] = useState<number | undefined>(undefined);
  const [commentText, setCommentText] = useState('');

  const refresh = useCallback(async () => {
    if (!repoDir || !window.pilotAPI?.listWorkspaceGitChanges) return;
    setLoading(true);
    try {
      const res: WorkspaceGitSnapshot = await window.pilotAPI.listWorkspaceGitChanges({ cwd: repoDir, scope });
      setSnapshot(res);
      if (selectedFile && !res.files.some((f) => f.path === selectedFile)) {
        setSelectedFile('');
        setFileDiff(null);
      }
    } finally {
      setLoading(false);
    }
  }, [repoDir, scope, selectedFile]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const loadFileDiff = useCallback(
    async (relPath: string) => {
      setSelectedFile(relPath);
      setCommentLine(undefined);
      if (!repoDir || !window.pilotAPI?.getWorkspaceFileGitDiff) return;
      const res: GitFileDiffResult = await window.pilotAPI.getWorkspaceFileGitDiff({
        cwd: repoDir,
        file: relPath,
        scope
      });
      setFileDiff(res);
    },
    [repoDir, scope]
  );

  const sendReviewComment = async () => {
    if (!selectedFile || !commentText.trim()) return;
    const loc = commentLine ? `${selectedFile}:${commentLine}` : selectedFile;
    const excerpt = fileDiff?.diff ? `\n\n相关变更片段：\n\`\`\`diff\n${fileDiff.diff.slice(0, 1200)}\n\`\`\`` : '';
    const prompt = `【🔍 代码审查批注返工】\n目标位置：\`${loc}\`\n审查意见：${commentText.trim()}${excerpt}\n\n请使用 read_file 和 apply_patch 精准修复上述审查意见，并在修改后运行 verify_project 复验。`;
    setCommentText('');
    setCommentLine(undefined);
    flashBanner(`📨 已发送审查批注（${loc}）给 Agent 返工…`);
    void handleSend(prompt, undefined, 'safe_code');
  };

  if (!snapshot?.isGitRepo && !loading) {
    return (
      <div style={{ color: 'var(--muted)', textAlign: 'center', marginTop: 40, fontSize: 12, padding: 12 }}>
        {snapshot?.error || '当前工作区不是 Git 仓库，无法加载实时变更审查台。'}
        <div style={{ marginTop: 10 }}>
          <button type="button" className="btn btn-ghost" style={{ fontSize: 11 }} onClick={() => void refresh()}>
            🔄 重试扫描
          </button>
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5 }}>
          <span style={{ fontWeight: 700 }}>🌿 {snapshot?.branch || 'HEAD'}</span>
          <span style={{ color: '#22c55e', fontFamily: 'monospace' }}>+{snapshot?.totalAdditions ?? 0}</span>
          <span style={{ color: '#ef4444', fontFamily: 'monospace' }}>-{snapshot?.totalDeletions ?? 0}</span>
        </div>
        <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
          <select
            className="input"
            style={{ fontSize: 11, padding: '2px 6px', height: 24 }}
            value={scope}
            onChange={(e) => setScope(e.target.value as 'all' | 'unstaged' | 'staged')}
          >
            <option value="all">全部改动</option>
            <option value="unstaged">未暂存</option>
            <option value="staged">已暂存</option>
          </select>
          <button type="button" className="btn btn-ghost" style={{ fontSize: 11, padding: '2px 8px' }} onClick={() => void refresh()}>
            {loading ? '…' : '🔄'}
          </button>
        </div>
      </div>

      {snapshot && snapshot.files.length === 0 ? (
        <div style={{ color: 'var(--muted)', textAlign: 'center', marginTop: 28, fontSize: 12 }}>
          工作区当前干净，无未提交变更 ✨
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {snapshot?.files.map((f) => {
            const isSelected = selectedFile === f.path;
            return (
              <div
                key={f.path}
                className="shot-card"
                style={{
                  padding: 8,
                  border: isSelected ? '1px solid var(--accent)' : undefined
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                  <button
                    type="button"
                    className="link-btn"
                    style={{
                      textAlign: 'left',
                      fontSize: 11.5,
                      fontWeight: 600,
                      wordBreak: 'break-all',
                      flex: 1
                    }}
                    onClick={() => void (isSelected ? setSelectedFile('') : loadFileDiff(f.path))}
                  >
                    <span
                      style={{
                        display: 'inline-block',
                        minWidth: 16,
                        fontFamily: 'monospace',
                        color: f.status === 'A' || f.status === '?' ? '#22c55e' : f.status === 'D' ? '#ef4444' : '#f59e0b'
                      }}
                    >
                      {f.status}
                    </span>{' '}
                    {f.path}
                  </button>
                  <span style={{ fontSize: 10.5, fontFamily: 'monospace', whiteSpace: 'nowrap' }}>
                    <span style={{ color: '#22c55e' }}>+{f.additions}</span>{' '}
                    <span style={{ color: '#ef4444' }}>-{f.deletions}</span>
                  </span>
                </div>
                <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ fontSize: 10.5, padding: '2px 7px' }}
                    onClick={async () => {
                      const res = await window.pilotAPI.stageWorkspaceFile({
                        cwd: repoDir,
                        file: f.path,
                        unstage: f.staged && !f.unstaged
                      });
                      flashBanner(res?.message || '已更新暂存状态');
                      void refresh();
                    }}
                  >
                    {f.staged && !f.unstaged ? '取消暂存' : '＋ 暂存'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ fontSize: 10.5, padding: '2px 7px', color: 'var(--danger-text)' }}
                    onClick={async () => {
                      const res = await window.pilotAPI.revertWorkspaceFile({ cwd: repoDir, file: f.path });
                      flashBanner(res?.message || '已还原文件');
                      if (selectedFile === f.path) {
                        setSelectedFile('');
                        setFileDiff(null);
                      }
                      void refresh();
                    }}
                  >
                    ⏪ 还原文件
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ fontSize: 10.5, padding: '2px 7px' }}
                    onClick={() => void loadFileDiff(f.path)}
                  >
                    {isSelected ? '收起 Diff' : '审查 Diff'}
                  </button>
                </div>

                {isSelected && fileDiff && fileDiff.file === f.path && (
                  <div style={{ marginTop: 8, borderTop: '1px solid var(--border-subtle, rgba(128,128,128,0.2))', paddingTop: 6 }}>
                    <div
                      style={{
                        maxHeight: 280,
                        overflow: 'auto',
                        fontFamily: 'monospace',
                        fontSize: 11,
                        lineHeight: 1.45,
                        background: 'var(--bg-subtle, rgba(0,0,0,0.06))',
                        borderRadius: 6,
                        padding: 6
                      }}
                    >
                      {fileDiff.hunks.length === 0 ? (
                        <div style={{ color: 'var(--muted)' }}>（无可展示文本 Diff）</div>
                      ) : (
                        fileDiff.hunks.map((hunk, hIdx) => (
                          <div key={hIdx} style={{ marginBottom: 6 }}>
                            <div style={{ color: 'var(--accent)', fontWeight: 600 }}>{hunk.header}</div>
                            {hunk.lines.map((ln, lIdx) => {
                              const lineNum = ln.newLine ?? ln.oldLine;
                              const bg =
                                ln.type === 'add'
                                  ? 'rgba(34,197,94,0.14)'
                                  : ln.type === 'del'
                                    ? 'rgba(239,68,68,0.14)'
                                    : 'transparent';
                              return (
                                <div
                                  key={lIdx}
                                  title="点击选中此行写审查批注"
                                  onClick={() => setCommentLine(lineNum)}
                                  style={{
                                    display: 'flex',
                                    gap: 6,
                                    background: commentLine && commentLine === lineNum ? 'rgba(99,102,241,0.25)' : bg,
                                    cursor: 'pointer',
                                    padding: '0 4px',
                                    whiteSpace: 'pre-wrap',
                                    wordBreak: 'break-all'
                                  }}
                                >
                                  <span style={{ minWidth: 28, opacity: 0.55, userSelect: 'none' }}>
                                    {lineNum ?? ''}
                                  </span>
                                  <span>
                                    {ln.type === 'add' ? '+' : ln.type === 'del' ? '-' : ' '}
                                    {ln.text}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        ))
                      )}
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 8 }}>
                      <div style={{ fontSize: 10.5, color: 'var(--muted)' }}>
                        💬 审查批注：{f.path}{commentLine ? `:${commentLine}` : '（点击上方代码行可定位行号）'}
                      </div>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <input
                          type="text"
                          className="input"
                          style={{ flex: 1, fontSize: 11.5, padding: '4px 8px' }}
                          placeholder="写下修改建议，直接交给 Agent 返工…"
                          value={commentText}
                          onChange={(e) => setCommentText(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && commentText.trim()) void sendReviewComment();
                          }}
                        />
                        <button
                          type="button"
                          className="btn btn-primary"
                          style={{ fontSize: 11, padding: '4px 10px' }}
                          disabled={!commentText.trim()}
                          onClick={() => void sendReviewComment()}
                        >
                          📨 返工
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
