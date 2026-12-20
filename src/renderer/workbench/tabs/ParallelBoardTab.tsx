import React, { useEffect, useMemo, useState } from 'react';
import type {
  ParallelBoardState,
  ParallelTaskCreateItem,
  ParallelTaskItem,
  WorktreeFileDiff
} from '../../../shared/types';
import { ProjectChecks } from '../components/ProjectChecks';
import { RichMarkdownView } from '../components/RichMarkdownView';
import { InteractiveTerminalDrawer } from '../components/InteractiveTerminalDrawer';

interface InlineLineComment {
  key: string;
  filePath: string;
  line: number;
  code: string;
  comment: string;
}

interface ParallelBoardTabProps {
  boardState: ParallelBoardState;
  setBoardState: (next: ParallelBoardState) => void;
  workspaceDir: string;
  initialGoalSeed?: string;
  onConsumeGoalSeed?: () => void;
  flashBanner: (msg: string) => void;
}

const STATUS_META: Record<
  ParallelTaskItem['status'],
  { label: string; color: string; bg: string }
> = {
  queued: { label: '⏳ 排队等待', color: 'var(--muted)', bg: 'var(--raised)' },
  running: { label: '⚡ 并行执行中', color: '#93c5fd', bg: 'rgba(59, 130, 246, 0.16)' },
  testing: { label: '🧪 测试与自愈中', color: '#fcd34d', bg: 'rgba(245, 158, 11, 0.18)' },
  review: { label: '🔍 待审查 Diff', color: '#c4b5fd', bg: 'rgba(139, 92, 246, 0.18)' },
  committed: { label: '📦 分支已提交', color: '#6ee7b7', bg: 'rgba(16, 185, 129, 0.16)' },
  merged: { label: '🎉 已合入工作区', color: '#34d399', bg: 'rgba(5, 150, 105, 0.2)' },
  failed: { label: '❌ 执行异常', color: 'var(--danger-text)', bg: 'rgba(244, 63, 94, 0.15)' },
  cancelled: { label: '⏹ 已取消', color: 'var(--muted)', bg: 'var(--raised)' }
};

function makeEmptySlot(idx: number): ParallelTaskCreateItem {
  return {
    title: '',
    role: idx === 0 ? '前端/功能专员' : idx === 1 ? '测试/重构专员' : '文档/巡检专员',
    prompt: '',
    useWorktree: true,
    autoTestHeal: true,
    testCommand: ''
  };
}

const ParallelBoardTab: React.FC<ParallelBoardTabProps> = ({
  boardState,
  setBoardState,
  workspaceDir,
  initialGoalSeed,
  onConsumeGoalSeed,
  flashBanner
}) => {
  const [goalInput, setGoalInput] = useState('');
  const [isSplitting, setIsSplitting] = useState(false);
  const [isDispatching, setIsDispatching] = useState(false);
  const [slots, setSlots] = useState<ParallelTaskCreateItem[]>([makeEmptySlot(0)]);
  const [filterStatus, setFilterStatus] = useState<'all' | 'active' | 'review' | 'done'>('all');

  const [selectedTaskId, setSelectedTaskId] = useState<string>('');
  const [detailTab, setDetailTab] = useState<'diff' | 'logs' | 'summary' | 'terminal'>('diff');
  const [selectedHunks, setSelectedHunks] = useState<Record<string, boolean>>({});
  const [inlineComments, setInlineComments] = useState<Record<string, InlineLineComment>>({});
  const [activeCommentLineKey, setActiveCommentLineKey] = useState<string | null>(null);
  const [commentDraft, setCommentDraft] = useState('');
  const [commitMsgDrafts, setCommitMsgDrafts] = useState<Record<string, string>>({});
  const [testCmdDrafts, setTestCmdDrafts] = useState<Record<string, string>>({});
  const [busyAction, setBusyAction] = useState<string>('');

  useEffect(() => {
    if (initialGoalSeed && initialGoalSeed.trim()) {
      setGoalInput(initialGoalSeed.trim());
      setSlots([
        {
          title: initialGoalSeed.trim().slice(0, 22),
          role: '伴读转化专员',
          prompt: initialGoalSeed.trim(),
          useWorktree: true,
          autoTestHeal: true,
          testCommand: ''
        }
      ]);
      onConsumeGoalSeed?.();
    }
  }, [initialGoalSeed, onConsumeGoalSeed]);

  const selectedTask = useMemo(
    () => boardState.tasks.find((t) => t.id === selectedTaskId) || boardState.tasks[0] || null,
    [boardState.tasks, selectedTaskId]
  );

  // Default select all hunks when opening a task in working_tree diff mode
  useEffect(() => {
    if (!selectedTask) return;
    const allHunkIds = selectedTask.diffs.flatMap((f) => f.hunks.map((h) => h.id));
    if (allHunkIds.length === 0) return;
    setSelectedHunks((prev) => {
      const hasAnyExisting = allHunkIds.some((id) => prev[id] !== undefined);
      if (hasAnyExisting) return prev;
      const next = { ...prev };
      for (const id of allHunkIds) next[id] = true;
      return next;
    });
  }, [selectedTask?.id, selectedTask?.diffs.length]);

  const filteredTasks = useMemo(() => {
    return boardState.tasks.filter((t) => {
      if (filterStatus === 'active') {
        return t.status === 'queued' || t.status === 'running' || t.status === 'testing';
      }
      if (filterStatus === 'review') {
        return t.status === 'review' || t.status === 'committed';
      }
      if (filterStatus === 'done') {
        return t.status === 'merged' || t.status === 'cancelled' || t.status === 'failed';
      }
      return true;
    });
  }, [boardState.tasks, filterStatus]);

  const handleAiSplit = async () => {
    if (!goalInput.trim()) {
      flashBanner('请先输入要拆解的总研发目标');
      return;
    }
    setIsSplitting(true);
    try {
      const res = await window.pilotAPI.parallelAiSplit(goalInput.trim());
      if (res?.ok && Array.isArray(res.tasks) && res.tasks.length > 0) {
        setSlots(res.tasks);
        flashBanner(`✨ 已智能拆解为 ${res.tasks.length} 个独立 Git Worktree 并行子任务`);
      } else {
        flashBanner(res?.error || '拆解失败，可直接在下方任务槽填写');
      }
    } finally {
      setIsSplitting(false);
    }
  };

  const handleDispatch = async () => {
    const valid = slots.filter((s) => s.prompt.trim().length > 0);
    if (valid.length === 0) {
      if (goalInput.trim()) {
        // Direct single-task fast dispatch from goalInput
        setIsDispatching(true);
        try {
          const next = await window.pilotAPI.parallelDispatch([
            {
              title: goalInput.trim().slice(0, 24),
              role: 'Codex 研发专员',
              prompt: goalInput.trim(),
              useWorktree: true,
              autoTestHeal: true
            }
          ]);
          setBoardState(next);
          setGoalInput('');
          if (next.tasks[0]) setSelectedTaskId(next.tasks[0].id);
          flashBanner('🚀 已派发独立 Git Worktree 并行任务');
        } finally {
          setIsDispatching(false);
        }
        return;
      }
      flashBanner('请至少填写一个并行任务的执行指令');
      return;
    }

    setIsDispatching(true);
    try {
      const next = await window.pilotAPI.parallelDispatch(valid);
      setBoardState(next);
      setSlots([makeEmptySlot(0)]);
      setGoalInput('');
      if (next.tasks[0]) setSelectedTaskId(next.tasks[0].id);
      flashBanner(`🚀 已并发启动 ${valid.length} 个独立任务（最大并发槽: ${next.maxConcurrency}）`);
    } finally {
      setIsDispatching(false);
    }
  };

  const toggleFileAllHunks = (fileDiff: WorktreeFileDiff, checked: boolean) => {
    const patch: Record<string, boolean> = {};
    for (const h of fileDiff.hunks) {
      patch[h.id] = checked;
    }
    setSelectedHunks((prev) => ({ ...prev, ...patch }));
  };

  const getChosenHunkIdsForTask = (task: ParallelTaskItem): string[] => {
    return task.diffs
      .flatMap((f) => f.hunks.map((h) => h.id))
      .filter((id) => selectedHunks[id] !== false);
  };

  return (
    <div className="page-scroll" style={{ maxWidth: 1280 }}>
      {/* Top Orchestration Composer */}
      <div className="panel-card" style={{ marginBottom: 14 }}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 12,
            flexWrap: 'wrap',
            marginBottom: 8
          }}
        >
          <div>
            <h3 style={{ margin: 0 }}>
              🐝 并行任务看板 · Git Worktree 隔离审查与测试自愈 (Codex Mode)
            </h3>
            <p style={{ color: 'var(--muted)', fontSize: 12, marginTop: 4 }}>
              每个子任务自动拉起独立 <code>git worktree</code> 分支（零拷贝共享依赖），支持{' '}
              <strong>Edit → Test → AI 自愈修复</strong>、<strong>Hunk 级红绿 Diff 勾选暂存</strong>、
              <strong>一键合入工作区 / 提 PR</strong>。当前工作区：<code>{workspaceDir}</code>
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <span className="tier-tag">
              并发槽 {boardState.runningCount}/{boardState.maxConcurrency}
            </span>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => setSlots((prev) => [...prev, makeEmptySlot(prev.length)].slice(0, 5))}
            >
              ＋ 增加并行任务槽 ({slots.length}/5)
            </button>
          </div>
        </div>

        {/* One-Sentence Smart Goal Splitter */}
        <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
          <input
            type="text"
            placeholder="输入一个综合研发目标（例如：为导出模块补充单元测试、优化错误提示文案、并更新架构说明），可一键拆解为多个并行 Worktree 任务…"
            value={goalInput}
            onChange={(e) => setGoalInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void handleAiSplit();
              }
            }}
          />
          <button
            type="button"
            className="btn btn-ghost"
            disabled={isSplitting || !goalInput.trim()}
            onClick={handleAiSplit}
            style={{ whiteSpace: 'nowrap' }}
          >
            {isSplitting ? '⏳ 正在拆解…' : '✨ AI 拆解并行子任务'}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={isDispatching}
            onClick={handleDispatch}
            style={{ whiteSpace: 'nowrap' }}
          >
            {isDispatching ? '🚀 正在派发…' : '🚀 并发启动任务'}
          </button>
        </div>

        {/* Editable Parallel Task Slots */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: slots.length > 1 ? 'repeat(auto-fit, minmax(300px, 1fr))' : '1fr',
            gap: 10
          }}
        >
          {slots.map((slot, idx) => (
            <div
              key={idx}
              style={{
                background: 'var(--canvas)',
                border: '1px solid var(--line)',
                borderRadius: 10,
                padding: 10,
                display: 'flex',
                flexDirection: 'column',
                gap: 8
              }}
            >
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <span className="tier-tag">槽 #{idx + 1}</span>
                <input
                  type="text"
                  placeholder="子任务标题（可选，默认自动提取）"
                  value={slot.title}
                  onChange={(e) =>
                    setSlots((prev) =>
                      prev.map((s, i) => (i === idx ? { ...s, title: e.target.value } : s))
                    )
                  }
                  style={{ flex: 1 }}
                />
                <input
                  type="text"
                  placeholder="专员角色"
                  value={slot.role || ''}
                  onChange={(e) =>
                    setSlots((prev) =>
                      prev.map((s, i) => (i === idx ? { ...s, role: e.target.value } : s))
                    )
                  }
                  style={{ width: 120 }}
                />
                {slots.length > 1 && (
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ padding: '3px 8px' }}
                    onClick={() => setSlots((prev) => prev.filter((_, i) => i !== idx))}
                    title="移除此任务槽"
                  >
                    ✕
                  </button>
                )}
              </div>

              <textarea
                rows={slots.length > 1 ? 3 : 2}
                placeholder="输入该子任务的具体要求、涉及模块或文件路径…"
                value={slot.prompt}
                onChange={(e) =>
                  setSlots((prev) =>
                    prev.map((s, i) => (i === idx ? { ...s, prompt: e.target.value } : s))
                  )
                }
                style={{ width: '100%', resize: 'vertical' }}
              />

              <div
                style={{
                  display: 'flex',
                  gap: 12,
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  fontSize: 12
                }}
              >
                <label style={{ display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={slot.useWorktree !== false}
                    onChange={(e) =>
                      setSlots((prev) =>
                        prev.map((s, i) =>
                          i === idx ? { ...s, useWorktree: e.target.checked } : s
                        )
                      )
                    }
                  />
                  🌿 独立 Git Worktree 分支隔离
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={Boolean(slot.autoTestHeal)}
                    onChange={(e) =>
                      setSlots((prev) =>
                        prev.map((s, i) =>
                          i === idx ? { ...s, autoTestHeal: e.target.checked } : s
                        )
                      )
                    }
                  />
                  🧪 自动跑单测/编译并 AI 自愈
                </label>
                {slot.autoTestHeal && (
                  <input
                    type="text"
                    placeholder="验证命令（留空自动探测 npm test / tsc）"
                    value={slot.testCommand || ''}
                    onChange={(e) =>
                      setSlots((prev) =>
                        prev.map((s, i) =>
                          i === idx ? { ...s, testCommand: e.target.value } : s
                        )
                      )
                    }
                    style={{ flex: 1, minWidth: 180, fontSize: 11.5 }}
                  />
                )}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Filter Bar */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: 12,
          gap: 8,
          flexWrap: 'wrap'
        }}
      >
        <div style={{ display: 'flex', gap: 6 }}>
          {(
            [
              ['all', `全部 (${boardState.tasks.length})`],
              [
                'active',
                `运行中 (${boardState.tasks.filter((t) => ['queued', 'running', 'testing'].includes(t.status)).length})`
              ],
              [
                'review',
                `待审查/已提交 (${boardState.tasks.filter((t) => ['review', 'committed'].includes(t.status)).length})`
              ],
              [
                'done',
                `已归档 (${boardState.tasks.filter((t) => ['merged', 'cancelled', 'failed'].includes(t.status)).length})`
              ]
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`btn ${filterStatus === key ? 'btn-primary' : 'btn-ghost'}`}
              onClick={() => setFilterStatus(key)}
            >
              {label}
            </button>
          ))}
        </div>

        {boardState.tasks.some((t) => ['merged', 'cancelled', 'failed'].includes(t.status)) && (
          <button
            type="button"
            className="btn btn-ghost"
            onClick={async () => {
              const next = await window.pilotAPI.parallelClearFinished();
              setBoardState(next);
              flashBanner('已清理完结任务及其临时 Worktree');
            }}
          >
            🧹 清理已完结任务与临时分支
          </button>
        )}
      </div>

      {/* Main Split View: Left Task Kanban Cards | Right Worktree Diff & Hunk Review Workbench */}
      {boardState.tasks.length === 0 ? (
        <div
          className="panel-card"
          style={{ textAlign: 'center', padding: '42px 20px', color: 'var(--muted)' }}
        >
          <div style={{ fontSize: 28, marginBottom: 8 }}>🌿</div>
          <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--text)', marginBottom: 4 }}>
            暂无并行研发任务
          </div>
          <div style={{ fontSize: 12.5 }}>
            在上方输入目标并点击「✨ AI 拆解并行子任务」或「🚀 并发启动任务」，即可像 OpenAI Codex
            一样同时挂起多个隔离分支并行改代码、跑测试、审阅 Hunk 并一键合入。
          </div>
        </div>
      ) : (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'minmax(300px, 370px) minmax(0, 1fr)',
            gap: 14,
            alignItems: 'start'
          }}
        >
          {/* Left Column: Task Cards */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {filteredTasks.map((task) => {
              const meta = STATUS_META[task.status];
              const isSelected = selectedTask?.id === task.id;
              const addCount = task.diffs.reduce((a, d) => a + d.additions, 0);
              const delCount = task.diffs.reduce((a, d) => a + d.deletions, 0);

              return (
                <div
                  key={task.id}
                  onClick={() => setSelectedTaskId(task.id)}
                  style={{
                    background: isSelected ? 'var(--accent-bg)' : 'var(--surface)',
                    border: `1px solid ${isSelected ? 'var(--accent-border)' : 'var(--line)'}`,
                    borderRadius: 12,
                    padding: 12,
                    cursor: 'pointer',
                    transition: 'border-color 0.15s ease'
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'flex-start',
                      gap: 8
                    }}
                  >
                    <strong style={{ fontSize: 13.5, lineHeight: 1.35 }}>{task.title}</strong>
                    <span
                      style={{
                        fontSize: 11,
                        padding: '2px 8px',
                        borderRadius: 999,
                        background: meta.bg,
                        color: meta.color,
                        whiteSpace: 'nowrap',
                        fontWeight: 600
                      }}
                    >
                      {meta.label}
                    </span>
                  </div>

                  <div
                    style={{
                      display: 'flex',
                      gap: 6,
                      flexWrap: 'wrap',
                      marginTop: 6,
                      fontSize: 11
                    }}
                  >
                    <span className="tier-tag">{task.role}</span>
                    {task.branchName && (
                      <span className="tier-tag" title={task.worktreePath}>
                        🌿 {task.branchName}
                      </span>
                    )}
                    {task.diffs.length > 0 && (
                      <span className="tier-tag">
                        📄 {task.diffs.length} 文件{' '}
                        <span style={{ color: 'var(--success-text)' }}>+{addCount}</span>{' '}
                        <span style={{ color: 'var(--danger-text)' }}>-{delCount}</span>
                      </span>
                    )}
                    {task.testPassed === true && (
                      <span className="tier-tag" style={{ color: 'var(--success-text)' }}>
                        验证通过{task.healAttempts > 0 ? ` (自愈${task.healAttempts}次)` : ''}
                      </span>
                    )}
                    {task.testPassed === false && (
                      <span className="tier-tag" style={{ color: 'var(--danger-text)' }}>
                        {task.lastCheck?.status === 'stale' ? '需要重新验证' : '验证未通过'}
                      </span>
                    )}
                  </div>

                  <div
                    style={{
                      fontSize: 12,
                      color: 'var(--secondary)',
                      marginTop: 8,
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis'
                    }}
                    title={task.stepText}
                  >
                    {task.stepText}
                  </div>

                  {task.plan && task.plan.length > 0 && (
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 6 }}>
                      {task.plan.slice(0, 4).map((st, idx) => (
                        <span
                          key={idx}
                          style={{
                            fontSize: 10.5,
                            padding: '1px 6px',
                            borderRadius: 6,
                            background: 'var(--canvas)',
                            color:
                              st.status === 'done'
                                ? 'var(--success-text)'
                                : st.status === 'in_progress'
                                  ? 'var(--accent-text)'
                                  : 'var(--muted)'
                          }}
                        >
                          {st.status === 'done' ? '✓ ' : st.status === 'in_progress' ? '⏳ ' : '○ '}
                          {st.title}
                        </span>
                      ))}
                    </div>
                  )}

                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      marginTop: 10,
                      fontSize: 11,
                      color: 'var(--muted)'
                    }}
                  >
                    <span>
                      {new Date(task.createdAt).toLocaleTimeString()}
                      {task.durationMs ? ` · ${(task.durationMs / 1000).toFixed(1)}s` : ''}
                    </span>
                    <div style={{ display: 'flex', gap: 6 }} onClick={(e) => e.stopPropagation()}>
                      {['queued', 'running', 'testing'].includes(task.status) ? (
                        <button
                          type="button"
                          className="btn btn-danger"
                          style={{ padding: '2px 8px', fontSize: 11 }}
                          onClick={async () => {
                            const next = await window.pilotAPI.parallelCancel(task.id);
                            setBoardState(next);
                          }}
                        >
                          停止
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-ghost"
                          style={{ padding: '2px 8px', fontSize: 11 }}
                          onClick={async () => {
                            const next = await window.pilotAPI.parallelDelete(task.id);
                            setBoardState(next);
                          }}
                        >
                          移除
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Right Column: Selected Task Inspector & Hunk Review */}
          {selectedTask && (
            <div className="panel-card" style={{ margin: 0 }}>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'flex-start',
                  gap: 12,
                  flexWrap: 'wrap',
                  paddingBottom: 10,
                  borderBottom: '1px solid var(--line)'
                }}
              >
                <div>
                  <h3 style={{ margin: 0 }}>{selectedTask.title}</h3>
                  <div
                    style={{
                      fontSize: 12,
                      color: 'var(--muted)',
                      marginTop: 4,
                      display: 'flex',
                      gap: 10,
                      flexWrap: 'wrap'
                    }}
                  >
                    <span>角色：{selectedTask.role}</span>
                    {selectedTask.branchName && <span>分支：{selectedTask.branchName}</span>}
                    {selectedTask.commitSha && <span>最新提交：{selectedTask.commitSha}</span>}
                    {selectedTask.prUrl && (
                      <button
                        type="button"
                        className="link-btn"
                        onClick={() => window.pilotAPI.openExternalUrl(selectedTask.prUrl)}
                      >
                        🔗 打开 Pull Request 页面
                      </button>
                    )}
                  </div>
                </div>

                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className={`btn ${detailTab === 'diff' ? 'btn-primary' : 'btn-ghost'}`}
                    onClick={() => setDetailTab('diff')}
                  >
                    🔍 Diff 审查与提交 ({selectedTask.diffs.length})
                  </button>
                  <button
                    type="button"
                    className={`btn ${detailTab === 'summary' ? 'btn-primary' : 'btn-ghost'}`}
                    onClick={() => setDetailTab('summary')}
                  >
                    📝 结论报告
                  </button>
                  <button
                    type="button"
                    className={`btn ${detailTab === 'logs' ? 'btn-primary' : 'btn-ghost'}`}
                    onClick={() => setDetailTab('logs')}
                  >
                    💻 终端与工具流 ({selectedTask.toolCalls.length + selectedTask.terminalLogs.length})
                  </button>
                  <button
                    type="button"
                    className={`btn ${detailTab === 'terminal' ? 'btn-primary' : 'btn-ghost'}`}
                    onClick={() => setDetailTab('terminal')}
                  >
                    🖥️ 交互式 PTY 终端
                  </button>
                </div>
              </div>

              {/* Live Streaming Output Banner while running */}
              {selectedTask.streamingOutput && (
                <div
                  style={{
                    marginTop: 10,
                    padding: 10,
                    borderRadius: 8,
                    background: 'var(--canvas)',
                    border: '1px solid var(--accent-border)',
                    fontSize: 12.5,
                    whiteSpace: 'pre-wrap'
                  }}
                >
                  <div style={{ fontSize: 11, color: 'var(--accent-text)', marginBottom: 4 }}>
                    ⚡ 实时推理流…
                  </div>
                  {selectedTask.streamingOutput}
                </div>
              )}

              {selectedTask.lastCheck && <ProjectChecks checks={[selectedTask.lastCheck]} />}
              <div
                style={{
                  display: 'flex',
                  gap: 8,
                  alignItems: 'center',
                  marginTop: 12,
                  padding: '8px 10px',
                  borderRadius: 8,
                  background: 'var(--canvas)',
                  border: '1px solid var(--line)',
                  flexWrap: 'wrap'
                }}
              >
                <span style={{ fontSize: 12, fontWeight: 600 }}>🧪 验证与 AI 自愈闭环：</span>
                <input
                  type="text"
                  aria-label="验证命令"
                  placeholder="输入测试命令（如 npm test / npx tsc --noEmit）"
                  value={testCmdDrafts[selectedTask.id] ?? selectedTask.testCommand ?? ''}
                  onChange={(e) =>
                    setTestCmdDrafts((prev) => ({ ...prev, [selectedTask.id]: e.target.value }))
                  }
                  style={{ flex: 1, minWidth: 200 }}
                />
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={
                    busyAction === 'test' ||
                    ['running', 'testing', 'queued'].includes(selectedTask.status)
                  }
                  onClick={async () => {
                    setBusyAction('test');
                    try {
                      const cmd =
                        testCmdDrafts[selectedTask.id] ?? selectedTask.testCommand ?? undefined;
                      const res = await window.pilotAPI.parallelTestHeal(selectedTask.id, cmd);
                      if (res?.ok) {
                        flashBanner(
                          res.testPassed
                            ? '验证通过，详见工程核验。'
                            : '验证未通过，详见工程核验。'
                        );
                      } else if (res?.error) {
                        flashBanner(res.error);
                      }
                    } finally {
                      setBusyAction('');
                    }
                  }}
                >
                  {selectedTask.status === 'testing' || busyAction === 'test'
                    ? '⏳ 正在测试自愈…'
                    : '▶ 运行测试 (失败自动自愈)'}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={async () => {
                    await window.pilotAPI.parallelRefreshDiff(selectedTask.id);
                    flashBanner('已刷新 Worktree Git Diff');
                  }}
                >
                  🔄 刷新 Diff
                </button>
              </div>

              {/* TAB 1: Hunk-Level Diff Review + Commit / Merge / PR */}
              {detailTab === 'diff' && (
                <div style={{ marginTop: 12 }}>
                  {selectedTask.diffs.length === 0 ? (
                    <div
                      style={{
                        padding: '28px 16px',
                        textAlign: 'center',
                        color: 'var(--muted)',
                        background: 'var(--canvas)',
                        borderRadius: 10
                      }}
                    >
                      {['running', 'queued', 'testing'].includes(selectedTask.status)
                        ? '⏳ 智能体正在独立工作区执行任务，产生文件修改后将在此实时呈现红绿 Diff…'
                        : '当前任务未产生文件改动（可切换到「📝 结论报告」查看调研或执行结果）。'}
                    </div>
                  ) : (
                    <>
                      {/* Commit / Merge / PR Action Bar */}
                      <div
                        style={{
                          display: 'flex',
                          gap: 8,
                          alignItems: 'center',
                          flexWrap: 'wrap',
                          marginBottom: 12,
                          padding: 10,
                          borderRadius: 10,
                          background: 'var(--raised)',
                          border: '1px solid var(--line)'
                        }}
                      >
                        {selectedTask.diffSource === 'working_tree' ? (
                          <>
                            <input
                              type="text"
                              placeholder={`提交说明 (默认: feat: ${selectedTask.title})`}
                              value={
                                commitMsgDrafts[selectedTask.id] ?? `feat: ${selectedTask.title}`
                              }
                              onChange={(e) =>
                                setCommitMsgDrafts((prev) => ({
                                  ...prev,
                                  [selectedTask.id]: e.target.value
                                }))
                              }
                              style={{ flex: 1, minWidth: 220 }}
                            />
                            <button
                              type="button"
                              className="btn btn-primary"
                              disabled={busyAction !== ''}
                              onClick={async () => {
                                const chosen = getChosenHunkIdsForTask(selectedTask);
                                if (chosen.length === 0) {
                                  flashBanner('请至少勾选一个代码 Hunk 进行提交');
                                  return;
                                }
                                setBusyAction('commit');
                                try {
                                  const msg =
                                    commitMsgDrafts[selectedTask.id] ||
                                    `feat: ${selectedTask.title}`;
                                  const res = await window.pilotAPI.parallelCommitHunks({
                                    taskId: selectedTask.id,
                                    selectedHunkIds: chosen,
                                    commitMessage: msg
                                  });
                                  if (res?.ok) {
                                    flashBanner(`📦 已将选中 Hunk 提交至分支 (${res.commitSha})`);
                                  } else {
                                    flashBanner(res?.error || '提交失败');
                                  }
                                } finally {
                                  setBusyAction('');
                                }
                              }}
                            >
                              📦 提交勾选 Hunk ({getChosenHunkIdsForTask(selectedTask).length})
                            </button>
                          </>
                        ) : (
                          <span style={{ fontSize: 12, color: 'var(--success-text)', flex: 1 }}>
                            ✅ 当前展示独立分支已提交改动（Commit <code>{selectedTask.commitSha}</code>
                            ），可直接合入主工作区或推送 PR
                          </span>
                        )}

                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={busyAction !== '' || selectedTask.status === 'merged'}
                          onClick={async () => {
                            setBusyAction('merge');
                            try {
                              const res = await window.pilotAPI.parallelMerge(selectedTask.id);
                              if (res?.ok) {
                                flashBanner(`🎉 ${res.message || '已合入主工作区'}`);
                              } else {
                                flashBanner(res?.error || '合入主工作区失败');
                              }
                            } finally {
                              setBusyAction('');
                            }
                          }}
                        >
                          {selectedTask.status === 'merged'
                            ? '🎉 已合入主工作区'
                            : '🔀 一键合入主工作区'}
                        </button>

                        {selectedTask.branchName && (
                          <button
                            type="button"
                            className="btn btn-ghost"
                            disabled={busyAction !== '' || !selectedTask.commitSha ||
                              ((selectedTask.autoTestHeal || Boolean(selectedTask.testCommand)) && selectedTask.testPassed !== true)}
                            title="先提交选中的 Hunk，并通过已配置的测试"
                            onClick={async () => {
                              setBusyAction('pr');
                              try {
                                const res = await window.pilotAPI.parallelPushPr({
                                  taskId: selectedTask.id,
                                  title:
                                    commitMsgDrafts[selectedTask.id] ||
                                    `feat: ${selectedTask.title}`,
                                  body: selectedTask.summary
                                });
                                if (res?.ok) {
                                  flashBanner(res.message || '已推送分支');
                                  if (res.prUrl) {
                                    window.pilotAPI.openExternalUrl(res.prUrl);
                                  }
                                } else {
                                  flashBanner(res?.error || '推送远端失败');
                                }
                              } finally {
                                setBusyAction('');
                              }
                            }}
                          >
                            🚀 推送分支 & 创建 PR
                          </button>
                        )}
                      </div>

                      {/* File & Hunk Cards */}
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                        {selectedTask.diffs.map((fileDiff) => {
                          const fileAllSelected = fileDiff.hunks.every(
                            (h) => selectedHunks[h.id] !== false
                          );
                          return (
                            <div
                              key={fileDiff.filePath}
                              style={{
                                border: '1px solid var(--line)',
                                borderRadius: 10,
                                overflow: 'hidden',
                                background: 'var(--canvas)'
                              }}
                            >
                              <div
                                style={{
                                  display: 'flex',
                                  justifyContent: 'space-between',
                                  alignItems: 'center',
                                  padding: '8px 12px',
                                  background: 'var(--raised)',
                                  borderBottom: '1px solid var(--line)',
                                  gap: 8
                                }}
                              >
                                <label
                                  style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: 8,
                                    cursor:
                                      selectedTask.diffSource === 'working_tree'
                                        ? 'pointer'
                                        : 'default',
                                    fontFamily: 'monospace',
                                    fontSize: 12.5,
                                    fontWeight: 600
                                  }}
                                >
                                  {selectedTask.diffSource === 'working_tree' && (
                                    <input
                                      type="checkbox"
                                      checked={fileAllSelected}
                                      onChange={(e) =>
                                        toggleFileAllHunks(fileDiff, e.target.checked)
                                      }
                                    />
                                  )}
                                  <span>{fileDiff.filePath}</span>
                                </label>
                                <div style={{ display: 'flex', gap: 8, fontSize: 11.5 }}>
                                  <span className="tier-tag">
                                    {fileDiff.status === 'added'
                                      ? '新增文件'
                                      : fileDiff.status === 'deleted'
                                        ? '删除文件'
                                        : '修改'}
                                  </span>
                                  <span style={{ color: 'var(--success-text)', fontWeight: 600 }}>
                                    +{fileDiff.additions}
                                  </span>
                                  <span style={{ color: 'var(--danger-text)', fontWeight: 600 }}>
                                    -{fileDiff.deletions}
                                  </span>
                                </div>
                              </div>

                              {fileDiff.hunks.map((hunk, hIdx) => {
                                const isChecked = selectedHunks[hunk.id] !== false;
                                return (
                                  <div
                                    key={hunk.id}
                                    style={{
                                      borderTop: hIdx > 0 ? '1px solid var(--line)' : undefined,
                                      opacity:
                                        selectedTask.diffSource === 'working_tree' && !isChecked
                                          ? 0.52
                                          : 1
                                    }}
                                  >
                                    <div
                                      style={{
                                        display: 'flex',
                                        justifyContent: 'space-between',
                                        alignItems: 'center',
                                        padding: '4px 12px',
                                        background: 'rgba(148, 163, 184, 0.08)',
                                        fontFamily: 'monospace',
                                        fontSize: 11.5,
                                        color: 'var(--accent-text)'
                                      }}
                                    >
                                      <span>{hunk.header}</span>
                                      {selectedTask.diffSource === 'working_tree' && (
                                        <label
                                          style={{
                                            display: 'flex',
                                            alignItems: 'center',
                                            gap: 5,
                                            cursor: 'pointer',
                                            fontFamily: 'sans-serif',
                                            fontSize: 11.5
                                          }}
                                        >
                                          <input
                                            type="checkbox"
                                            checked={isChecked}
                                            onChange={(e) =>
                                              setSelectedHunks((prev) => ({
                                                ...prev,
                                                [hunk.id]: e.target.checked
                                              }))
                                            }
                                          />
                                          暂存此 Hunk
                                        </label>
                                      )}
                                    </div>

                                    <div
                                      style={{
                                        overflowX: 'auto',
                                        fontFamily:
                                          'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                                        fontSize: 12,
                                        lineHeight: 1.5
                                      }}
                                    >
                                      {hunk.lines.slice(0, 180).map((ln, lIdx) => {
                                        const lineNum = ln.newLine ?? ln.oldLine ?? lIdx + 1;
                                        const lineKey = `${fileDiff.filePath}:${hunk.id}:${lIdx}`;
                                        const existingComment = inlineComments[lineKey];
                                        const isEditingThisLine = activeCommentLineKey === lineKey;
                                        const rowBg =
                                          ln.type === 'add'
                                            ? 'rgba(16, 185, 129, 0.14)'
                                            : ln.type === 'del'
                                              ? 'rgba(244, 63, 94, 0.14)'
                                              : 'transparent';
                                        const rowColor =
                                          ln.type === 'add'
                                            ? 'var(--success-text)'
                                            : ln.type === 'del'
                                              ? 'var(--danger-text)'
                                              : 'var(--secondary)';
                                        return (
                                          <React.Fragment key={lIdx}>
                                            <div
                                              style={{
                                                display: 'grid',
                                                gridTemplateColumns: '44px 44px 22px 18px minmax(0, 1fr)',
                                                background: existingComment ? 'rgba(245, 158, 11, 0.14)' : rowBg,
                                                color: rowColor,
                                                padding: '0 8px'
                                              }}
                                            >
                                              <span
                                                style={{
                                                  color: 'var(--muted)',
                                                  textAlign: 'right',
                                                  paddingRight: 6,
                                                  userSelect: 'none',
                                                  fontSize: 11
                                                }}
                                              >
                                                {ln.oldLine ?? ''}
                                              </span>
                                              <span
                                                style={{
                                                  color: 'var(--muted)',
                                                  textAlign: 'right',
                                                  paddingRight: 6,
                                                  userSelect: 'none',
                                                  fontSize: 11
                                                }}
                                              >
                                                {ln.newLine ?? ''}
                                              </span>
                                              <button
                                                type="button"
                                                title="为该行添加行级代码评审批注"
                                                onClick={() => {
                                                  setActiveCommentLineKey(isEditingThisLine ? null : lineKey);
                                                  setCommentDraft(existingComment?.comment || '');
                                                }}
                                                style={{
                                                  border: 'none',
                                                  background: 'transparent',
                                                  color: existingComment ? '#f59e0b' : 'var(--muted)',
                                                  cursor: 'pointer',
                                                  fontSize: 11,
                                                  padding: 0,
                                                  lineHeight: 1.4
                                                }}
                                              >
                                                {existingComment ? '💬' : '+'}
                                              </button>
                                              <span style={{ userSelect: 'none' }}>
                                                {ln.type === 'add'
                                                  ? '+'
                                                  : ln.type === 'del'
                                                    ? '-'
                                                    : ' '}
                                              </span>
                                              <span style={{ whiteSpace: 'pre' }}>{ln.content}</span>
                                            </div>
                                            {existingComment && !isEditingThisLine && (
                                              <div
                                                style={{
                                                  padding: '5px 12px',
                                                  background: 'rgba(245, 158, 11, 0.12)',
                                                  borderTop: '1px solid rgba(245, 158, 11, 0.3)',
                                                  borderBottom: '1px solid rgba(245, 158, 11, 0.3)',
                                                  display: 'flex',
                                                  justifyContent: 'space-between',
                                                  alignItems: 'center',
                                                  gap: 8,
                                                  fontSize: 11.5,
                                                  fontFamily: 'system-ui, sans-serif'
                                                }}
                                              >
                                                <span>
                                                  💬 <strong>{fileDiff.filePath}:{lineNum}</strong> — {existingComment.comment}
                                                </span>
                                                <button
                                                  type="button"
                                                  className="btn btn-ghost"
                                                  style={{ fontSize: 10.5, padding: '1px 6px' }}
                                                  onClick={() => {
                                                    setInlineComments((prev) => {
                                                      const next = { ...prev };
                                                      delete next[lineKey];
                                                      return next;
                                                    });
                                                  }}
                                                >
                                                  删除
                                                </button>
                                              </div>
                                            )}
                                            {isEditingThisLine && (
                                              <div
                                                style={{
                                                  padding: '6px 10px',
                                                  background: 'rgba(99, 102, 241, 0.1)',
                                                  display: 'flex',
                                                  gap: 6,
                                                  alignItems: 'center',
                                                  fontFamily: 'system-ui, sans-serif'
                                                }}
                                              >
                                                <input
                                                  className="input"
                                                  style={{ flex: 1, fontSize: 12 }}
                                                  placeholder={`对 ${fileDiff.filePath}:${lineNum} 添加行级评审意见…`}
                                                  value={commentDraft}
                                                  onChange={(e) => setCommentDraft(e.target.value)}
                                                />
                                                <button
                                                  type="button"
                                                  className="btn btn-primary"
                                                  style={{ fontSize: 11, padding: '3px 9px' }}
                                                  onClick={() => {
                                                    const txt = commentDraft.trim();
                                                    if (txt) {
                                                      setInlineComments((prev) => ({
                                                        ...prev,
                                                        [lineKey]: {
                                                          key: lineKey,
                                                          filePath: fileDiff.filePath,
                                                          line: lineNum,
                                                          code: ln.content,
                                                          comment: txt
                                                        }
                                                      }));
                                                    }
                                                    setActiveCommentLineKey(null);
                                                    setCommentDraft('');
                                                  }}
                                                >
                                                  保存批注
                                                </button>
                                                <button
                                                  type="button"
                                                  className="btn btn-ghost"
                                                  style={{ fontSize: 11, padding: '3px 8px' }}
                                                  onClick={() => setActiveCommentLineKey(null)}
                                                >
                                                  取消
                                                </button>
                                              </div>
                                            )}
                                          </React.Fragment>
                                        );
                                      })}
                                      {hunk.lines.length > 180 && (
                                        <div
                                          style={{
                                            padding: '4px 12px',
                                            fontSize: 11,
                                            color: 'var(--muted)'
                                          }}
                                        >
                                          … 其余 {hunk.lines.length - 180} 行已折叠（完整补丁仍会无损提交）
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          );
                        })}
                      </div>
                      {Object.keys(inlineComments).length > 0 && (
                        <div
                          style={{
                            marginTop: 12,
                            padding: '10px 12px',
                            borderRadius: 10,
                            background: 'rgba(245, 158, 11, 0.12)',
                            border: '1px solid rgba(245, 158, 11, 0.35)',
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: 10,
                            flexWrap: 'wrap'
                          }}
                        >
                          <span style={{ fontSize: 12 }}>
                            💬 已标注 <strong>{Object.keys(inlineComments).length}</strong> 条行级评审批注
                          </span>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <button
                              type="button"
                              className="btn btn-primary"
                              style={{ fontSize: 11.5 }}
                              onClick={() => {
                                const list = Object.values(inlineComments);
                                const fixPrompt = [
                                  `请严格按以下 ${list.length} 条行级代码评审意见定向修改当前工作区代码并运行测试验证：`,
                                  ...list.map(
                                    (c, idx) => `${idx + 1}. ${c.filePath}:${c.line}（原代码：\`${c.code.trim()}\`）→ ${c.comment}`
                                  )
                                ].join('\n');
                                setSlots([
                                  {
                                    title: `按 ${list.length} 条行级批注定向修复`,
                                    role: '代码评审修复专员',
                                    prompt: fixPrompt,
                                    useWorktree: true,
                                    autoTestHeal: true,
                                    testCommand: ''
                                  }
                                ]);
                                setInlineComments({});
                                flashBanner('🤖 已将全部行级批注打包至上方派发槽，点击「派发并行任务」即可自动定向修复！');
                              }}
                            >
                              🤖 按行级批注定向修复
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost"
                              style={{ fontSize: 11.5 }}
                              onClick={() => setInlineComments({})}
                            >
                              清空批注
                            </button>
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {detailTab === 'terminal' && (
                <div style={{ marginTop: 12 }}>
                  <InteractiveTerminalDrawer
                    cwd={selectedTask.worktreePath || workspaceDir}
                    title={`Worktree 交互终端 (${selectedTask.title})`}
                  />
                </div>
              )}

              {/* TAB 2: Summary Markdown */}
              {detailTab === 'summary' && (
                <div
                  style={{
                    marginTop: 12,
                    padding: 14,
                    background: 'var(--canvas)',
                    borderRadius: 10,
                    border: '1px solid var(--line)'
                  }}
                >
                  <div
                    style={{
                      fontSize: 11.5,
                      color: 'var(--muted)',
                      marginBottom: 8,
                      paddingBottom: 8,
                      borderBottom: '1px solid var(--line)'
                    }}
                  >
                    <strong>原始指令：</strong> {selectedTask.prompt}
                  </div>
                  {selectedTask.error && (
                    <div
                      style={{
                        color: 'var(--danger-text)',
                        marginBottom: 10,
                        fontSize: 12.5
                      }}
                    >
                      ❌ 错误信息：{selectedTask.error}
                    </div>
                  )}
                  {selectedTask.summary ? (
                    <RichMarkdownView text={selectedTask.summary} />
                  ) : (
                    <div style={{ color: 'var(--muted)', fontSize: 12.5 }}>
                      任务正在运行或暂无文本总结。
                    </div>
                  )}
                </div>
              )}

              {/* TAB 3: Terminal & Tool Execution Logs */}
              {detailTab === 'logs' && (
                <div
                  style={{
                    marginTop: 12,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    maxHeight: 520,
                    overflowY: 'auto'
                  }}
                >
                  {selectedTask.terminalLogs.map((log) => (
                    <div
                      key={log.id}
                      style={{
                        background: 'var(--canvas)',
                        border: '1px solid var(--line)',
                        borderRadius: 8,
                        padding: 10,
                        fontFamily: 'monospace',
                        fontSize: 12
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          marginBottom: 6,
                          color:
                            log.exitCode === 0 ? 'var(--success-text)' : 'var(--danger-text)'
                        }}
                      >
                        <span>$ {log.command}</span>
                        <span>
                          exit={log.exitCode} · {log.durationMs}ms
                        </span>
                      </div>
                      <pre
                        style={{
                          margin: 0,
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-word',
                          color: 'var(--secondary)',
                          maxHeight: 200,
                          overflowY: 'auto'
                        }}
                      >
                        {log.output || '(无标准输出)'}
                      </pre>
                    </div>
                  ))}

                  {selectedTask.toolCalls.map((tc) => (
                    <div
                      key={tc.id}
                      style={{
                        background: 'var(--canvas)',
                        border: '1px solid var(--line)',
                        borderRadius: 8,
                        padding: '8px 10px',
                        fontSize: 12
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <strong>🔧 {tc.name}</strong>
                        <span style={{ color: 'var(--muted)', fontSize: 11 }}>
                          {tc.status} {tc.durationMs ? `· ${tc.durationMs}ms` : ''}
                        </span>
                      </div>
                      <div
                        style={{
                          color: 'var(--muted)',
                          fontFamily: 'monospace',
                          fontSize: 11,
                          marginTop: 4
                        }}
                      >
                        {JSON.stringify(tc.args).slice(0, 220)}
                      </div>
                    </div>
                  ))}

                  {selectedTask.terminalLogs.length === 0 &&
                    selectedTask.toolCalls.length === 0 && (
                      <div style={{ color: 'var(--muted)', fontSize: 12 }}>暂无终端与工具调用记录</div>
                    )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default ParallelBoardTab;
