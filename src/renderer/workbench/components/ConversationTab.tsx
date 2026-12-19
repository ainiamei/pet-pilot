import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AgentSession, ChatMessage, ExecutionMode, PlanStep, SubAgentWorkerStatus, ToolCallEntry } from '../../../shared/types';
import { ComposerCommands } from './ComposerCommands';
import { ResearchOptionsPanel } from './ResearchOptionsPanel';
import { RichMarkdownView } from './RichMarkdownView';
import { ControlledBrowserBar } from '../ControlledBrowserBar';
import { WorkbenchIcon } from '../WorkbenchIcon';
import { clipboardImageFiles, storePastedImage } from '../../shared/pastedImages';
import { copyText } from '../../shared/copyText';
import type { WorkbenchState } from '../useWorkbenchState';
import { ToolbarButton, describeToolCall } from '../useWorkbenchState';
import { WindowedMessage } from './WindowedMessage';
import { HunkApprovalModal } from './HunkApprovalModal';
import { ProjectChecks } from './ProjectChecks';
import { TurnQueue } from './TurnQueue';
import { CommandPanel, commandOutcome, ResponseStatus, TurnProgress } from './TurnProgress';
import { hasTextSelection } from './textSelection';

function extractPatchBlockFromMessage(msg: ChatMessage): string | null {
  const fromTool = msg.toolCalls?.find((tc) => tc.name === 'apply_patch' && typeof tc.args?.patch === 'string');
  if (fromTool && typeof fromTool.args?.patch === 'string' && fromTool.args.patch.trim()) {
    return fromTool.args.patch;
  }
  const text = String(msg.content || '');
  const codexMatch = /\*\*\* Begin Patch[\s\S]*?\*\*\* End Patch/.exec(text);
  if (codexMatch) return codexMatch[0];
  const fencedDiff = /```(?:diff|patch)\s*\n([\s\S]*?)```/i.exec(text);
  if (fencedDiff && /(?:^|\n)@@\s/.test(fencedDiff[1])) return fencedDiff[1].trim();
  return null;
}

function GeneratedImage({ sessionId, file }: { sessionId: string; file: string }) {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    let active = true;
    window.pilotAPI.previewGeneratedImage({ sessionId, file }).then((data: string | null) => {
      if (active && data) setSrc(data);
    }).catch(() => {});
    return () => { active = false; };
  }, [sessionId, file]);
  return src ? <img className="generated-image" src={src} alt="本地生成的图片" loading="lazy" /> : null;
}

function InlineArtifactPreview({
  sessionId,
  file,
  onSendWeChat
}: {
  sessionId: string;
  file: string;
  onSendWeChat: (prompt: string) => void;
}) {
  const [preview, setPreview] = useState<any>(null);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    let active = true;
    window.pilotAPI?.previewArtifactInline?.({ sessionId, file })
      .then((res: any) => { if (active && res) setPreview(res); })
      .catch(() => {});
    return () => { active = false; };
  }, [sessionId, file]);

  if (!preview) return null;
  if (preview.kind === 'interactive_html') {
    return (
      <div style={{ marginTop: 10, borderRadius: 12, border: '1px solid rgba(56,189,248,0.35)', background: 'var(--canvas)', overflow: 'hidden' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 12px', borderBottom: '1px solid var(--line)', fontSize: 12 }}>
          <span>🎨 <strong>交互式活画布</strong> · {preview.title}</span>
          <div style={{ display: 'flex', gap: 10 }}>
            <button type="button" className="link-btn" onClick={() => setExpanded((v) => !v)}>
              {expanded ? '收起高度' : '⤢ 放大视图'}
            </button>
            <button type="button" className="link-btn" onClick={() => onSendWeChat(`请把交互看板文件「${file}」发到微信给`)}>
              💬 发到微信
            </button>
          </div>
        </div>
        <iframe
          title={preview.title}
          sandbox="allow-scripts"
          srcDoc={preview.html}
          style={{
            width: '100%',
            height: expanded ? 560 : 340,
            border: 'none',
            display: 'block',
            background: '#0f172a'
          }}
        />
      </div>
    );
  }
  if (preview.kind === 'svg') {
    return (
      <div style={{ marginTop: 8, padding: 10, borderRadius: 10, border: '1px solid var(--line)', background: 'var(--canvas)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12, marginBottom: 6 }}>
          <span>📊 图表预览：{preview.fileName}</span>
          <button type="button" className="link-btn" onClick={() => onSendWeChat(`请把文件「${file}」发到微信给`)}>
            💬 发到微信
          </button>
        </div>
        <img src={preview.dataUrl} alt={preview.fileName} style={{ maxWidth: '100%', maxHeight: 280, borderRadius: 6, background: '#fff' }} />
      </div>
    );
  }
  if (preview.kind === 'csv') {
    return (
      <div style={{ marginTop: 8, padding: 10, borderRadius: 10, border: '1px solid var(--line)', background: 'var(--canvas)', overflowX: 'auto' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12, marginBottom: 6 }}>
          <span>📋 表格预览：{preview.fileName}（共 {preview.totalRows} 行，展示前 {preview.rows.length} 行）</span>
          <button type="button" className="link-btn" onClick={() => onSendWeChat(`请把表格「${file}」发到微信给`)}>
            💬 发到微信
          </button>
        </div>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11.5 }}>
          <thead>
            <tr>
              {(preview.headers || []).map((h: string, i: number) => (
                <th key={i} style={{ textAlign: 'left', padding: '4px 8px', borderBottom: '1px solid var(--line)', color: 'var(--secondary)' }}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {(preview.rows || []).map((row: string[], rIdx: number) => (
              <tr key={rIdx}>
                {row.map((cell, cIdx) => (
                  <td key={cIdx} style={{ padding: '4px 8px', borderBottom: '1px solid rgba(148,163,184,0.12)' }}>{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  return null;
}

function CopyMessage({ text, label, notify }: { text: string; label: string; notify: WorkbenchState['flashBanner'] }) {
  return <ToolbarButton icon="copy" label={label} onClick={async () => {
    try {
      await copyText(text);
      notify('已' + label);
    } catch {
      notify('复制失败，可选中文字手动复制。');
    }
  }} />;
}

function ChatPrompt({ content, attachments, sourceContext, notify }:
  Pick<ChatMessage, 'content' | 'attachments' | 'sourceContext'> & { notify: WorkbenchState['flashBanner'] }) {
  return <div className="prompt-row">
    {content && <CopyMessage text={content} label="复制提问" notify={notify} />}
    <div className="msg-user">
      <div>{content}</div>
      {sourceContext && <details><summary>已授权的事件资料</summary><pre>{sourceContext}</pre></details>}
      {Boolean(attachments?.length) && <div className="attach-pills">
        {attachments?.map((file) => <span className="attach-pill" key={file}>
          {file.split(/[\\/]/).pop()?.replace(/^截图-[0-9a-f-]+\.png$/, '剪贴板截图')}
        </span>)}
      </div>}
    </div>
  </div>;
}

function ElapsedTime({ startedAt }: { startedAt: number }) {
  const [elapsed, setElapsed] = useState(() => Date.now() - startedAt);
  useEffect(() => {
    const update = () => setElapsed(Date.now() - startedAt);
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);
  return <span>{Math.floor(Math.max(0, elapsed) / 1000)} 秒</span>;
}

function ReplyActions({ message, session, model }: { message: ChatMessage; session: AgentSession; model: WorkbenchState }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const { desktopAvailable, exportReply, flashBanner, useSession } = model;
  const closeMenu = () => {
    if (!menu.current) return;
    menu.current.open = false;
    menu.current.querySelector('summary')?.focus();
  };
  return <div className="reply-actions" role="group" aria-label="回复操作">
    <CopyMessage text={message.content} label={message.runStatus === 'running' ? '复制当前回复' : '复制回复'} notify={flashBanner} />
    {desktopAvailable && message.runStatus !== 'running' && <details ref={menu} className="reply-menu" onKeyDown={(event) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      closeMenu();
    }}>
      <summary className="icon-button" aria-label="更多回复操作" title="更多回复操作"><WorkbenchIcon name="more" /></summary>
      <div className="reply-menu-items">
        <button type="button" className="link-btn" onClick={async () => {
          closeMenu();
          try {
            await window.pilotAPI.changeCanvas({ type: 'pin', card: { kind: 'answer', title: session.title,
              source: '工作台回复', text: message.content } });
            flashBanner('已钉入灵感画布');
          } catch (error) { flashBanner((error as Error).message); }
        }}>钉入灵感画布</button>
        {message.harnessRetained && <button type="button" className="link-btn" onClick={async () => {
          closeMenu();
          try {
            if (await window.pilotAPI.forgetHarnessExperience(session.id, message.id)) flashBanner('已撤销本轮长期核验经验');
          } catch (error) { flashBanner((error as Error).message); }
        }}>撤销本轮核验经验</button>}
        <button type="button" className="link-btn" onClick={async () => {
          closeMenu();
          try {
            const forked = await window.pilotAPI.forkSession?.({
              sessionId: session.id,
              upToMessageId: message.id,
              saveGitCheckpoint: true
            });
            if (forked) {
              useSession(forked);
              flashBanner(`🌿 已从本轮分叉出新会话「${forked.title}」${forked.forkedFrom?.checkpointId ? '（已自动保存 Git 检查点）' : ''}`);
            }
          } catch (error) { flashBanner((error as Error).message); }
        }}>🌿 从此处分叉会话</button>
        {([
          ['both', '⏪ 回溯至此轮（代码 + 对话）'],
          ['code_only', '⏪ 仅回溯工作区代码'],
          ['chat_only', '⏪ 仅回溯对话历史']
        ] as const).map(([rwMode, rwLabel]) => (
          <button key={rwMode} type="button" className="link-btn" onClick={async () => {
            closeMenu();
            try {
              const cps = await window.pilotAPI.listTurnCheckpoints?.({ sessionId: session.id });
              if (!Array.isArray(cps) || cps.length === 0) {
                flashBanner('当前会话暂无已记录的 /rewind 检查点（发起新轮次时会自动记录）。');
                return;
              }
              const msgIdx = session.messages.findIndex((m) => m.id === message.id);
              const matched = [...cps].reverse().find((c: any) => typeof c.messageCount === 'number' && c.messageCount <= Math.max(0, msgIdx)) || cps[cps.length - 1];
              const res = await window.pilotAPI.rewindTurn?.({
                sessionId: session.id,
                turnIndex: matched.turnIndex,
                mode: rwMode
              });
              if (res?.ok) {
                if (res.session) useSession(res.session);
                flashBanner(res.summary || `⏪ 已完成回溯（#${matched.turnIndex}）`);
              } else {
                flashBanner(res?.summary || res?.error || '回溯失败');
              }
            } catch (error) { flashBanner((error as Error).message); }
          }}>{rwLabel}</button>
        ))}
        {([['docx', 'Word'], ['pdf', 'PDF'], ['csv', 'CSV'], ['pptx', 'PPT']] as const).map(([format, label]) => (
          <button key={format} type="button" className="link-btn" onClick={() => {
            closeMenu();
            void exportReply(message.content, format);
          }}>导出 {label}</button>
        ))}
      </div>
    </details>}
  </div>;
}

function ToolRecord({ tool, toolIndex, message, sessionId, model }: {
  tool: ToolCallEntry; toolIndex: number; message: ChatMessage; sessionId: string; model: WorkbenchState;
}) {
  const [open, setOpen] = useState(false);
  const { badge, summary } = describeToolCall(tool);
  const logs = model.currentSession?.id === sessionId ? model.currentSession.terminalLogs?.filter((log) =>
    log.messageId === message.id && log.toolId === tool.id && log.toolIndex === toolIndex) ?? [] : [];
  const command = tool.name === 'run_shell' && logs[0];
  const outcome = command && commandOutcome(command);
  const argumentsText = open && tool.args ? JSON.stringify(tool.args, null, 2) : '';
  const status = message.runStatus === 'running' && tool.status === 'running' ? '执行中' :
    message.runStatus === 'running' && tool.status === 'awaiting_approval' ? '待审批' :
    outcome && outcome !== '完成' ? outcome : tool.status === 'error' ? '失败' :
    tool.status === 'done' || outcome ? '完成' : '未确认';
  return <><details className="tool-card" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="tool-header">
      <WorkbenchIcon name={status === '完成' ? 'check' : status === '执行中' || status === '待审批' ? 'activity' : 'alert'} />
      <span className="tool-name">{badge.replace(/^(?:\p{Extended_Pictographic}|\uFE0F|\s)+/u, '')}</span>
      {!command && summary && <span className="tool-summary-arg" title={summary}>{summary}</span>}
      <span className="tool-meta">{status}{tool.durationMs !== undefined ? ` · ${tool.durationMs} ms` : ''}</span>
      <WorkbenchIcon name="down" />
    </summary>
    {open && <div className="tool-body">
      <div className="tool-section-title">
        <strong>调用参数</strong>
        {argumentsText && <CopyMessage text={argumentsText} label="复制调用参数" notify={model.flashBanner} />}
      </div>
      <pre>{argumentsText}</pre>
      {tool.result && !logs.some((log) => log.output === tool.result) && <>
        <div className="tool-section-title">
          <strong>执行返回</strong>
          <CopyMessage text={tool.result} label="复制执行返回" notify={model.flashBanner} />
        </div>
        <pre>{tool.result}</pre>
      </>}
      {model.desktopAvailable && message.runStatus !== 'running' && (
        <button type="button" className="link-btn" aria-pressed={message.wrongActionToolId === tool.id} onClick={async () => {
          try {
            const flag = message.wrongActionToolId !== tool.id;
            const saved = await window.pilotAPI.flagWrongAction(sessionId, message.id, flag, tool.id);
            if (saved) model.flashBanner(flag ? '已记录这一步的反馈。' : '已撤销这一步的反馈。');
          } catch (error) { model.flashBanner((error as Error).message); }
        }}>{message.wrongActionToolId === tool.id ? '撤销这一步的反馈' : '标记这一步误操作'}</button>
      )}
    </div>}
  </details>
  {logs.map((log) => <CommandPanel key={log.id} record={log} notify={model.flashBanner} />)}
  </>;
}

function TurnActivity({ message, sessionId, plan, workers, model }: {
  message: ChatMessage; sessionId: string; plan: PlanStep[]; workers: SubAgentWorkerStatus[]; model: WorkbenchState;
}) {
  const [open, setOpen] = useState(false);
  const count = message.toolCalls?.length ?? 0;
  const failures = message.toolCalls?.filter((tool) => tool.status === 'error').length ?? 0;
  const running = message.runStatus === 'running';
  if (!count && !plan.length && !workers.length) return null;
  return <details className="turn-activity" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>
      <WorkbenchIcon name="activity" />
      <span>{running ? '查看执行进度' : '执行记录'}</span>
      {count > 0 && <span className="activity-meta">{count} 次工具调用</span>}
      {failures > 0 && <span className="activity-errors">{failures} 次失败</span>}
      <WorkbenchIcon name="down" />
    </summary>
    {open && <div className="activity-details">
      {plan.length > 0 && <ol className="activity-plan" aria-label="执行计划">{plan.map((step, index) => (
        <li key={index}>{step.title} <span>{step.status === 'done' ? '完成' : step.status === 'in_progress' ? '执行中' : step.status === 'failed' ? '失败' : '待执行'}</span></li>
      ))}</ol>}
      {workers.length > 0 && <ul className="activity-workers" aria-label="并行任务">{workers.map((worker) => (
        <li key={worker.id}>{worker.title} <span>{worker.stepText}</span></li>
      ))}</ul>}
      {message.toolCalls?.map((tool, toolIndex) => <ToolRecord key={toolIndex + ':' + tool.id} tool={tool} toolIndex={toolIndex} message={message} sessionId={sessionId} model={model} />)}
      {model.desktopAvailable && count > 0 && !running && <div className="turn-recovery">
        <button type="button" className="link-btn" aria-pressed={Boolean(message.wrongAction)} onClick={async () => {
          try {
            await window.pilotAPI.flagWrongAction(sessionId, message.id, !message.wrongAction);
          } catch (error) { model.flashBanner((error as Error).message); }
        }}>{message.wrongAction ? '取消误操作标注' : '标记误操作'}</button>
        {message.wrongAction && !message.regressionCase && <button type="button" className="link-btn" onClick={async () => {
          try {
            const result = await window.pilotAPI.recordRegression(sessionId, message.id);
            model.flashBanner(result.ok ? '已保存匿名回归类别和用例编号。' : result.error);
          } catch (error) { model.flashBanner((error as Error).message); }
        }}>加入匿名回归</button>}
        {message.regressionCase && <span className="tier-tag">已加入匿名回归</span>}
      </div>}
    </div>}
  </details>;
}

export default function ConversationTab({ model }: { model: WorkbenchState }) {
  const {
    activePlan, attachments, browserState, chooseCommand, commandIndex, commandOptions,
    compactConversation, compacting, composerError, composerInput, currentSession, currentSessionId,
    exportSessionHtml,
    desktopAvailable, execMode, flashBanner, handleSend, isBusy,
    isRecordingVoice, latestTurn, pastedImages, pastingImages, pendingTurn, presence, promptInput, replayingSkill,
    queuedTurnCount, researchPlan, researchSelection, restorePrompt, runningElsewhere, saveBanner, scheduledTurn, selectedSkill,
    setActiveArtifact, setCommandIndex, setCommandsDismissed, setCurrentSessionId,
    setInspectorTab, setPastingImages, setResearchPlan, setResearchSelection, setSettings,
    setShowInspector, settings, showInspector, steerCurrentTurn, steeringPending, stopTurnId, stopTurn,
    toggleVoiceInput, toolbarNavigation,
    turnRunning, updateDraft, useSession,
  } = model;
  const scroller = useRef<HTMLDivElement>(null);
  const followTail = useRef(true);
  const [awayFromTail, setAwayFromTail] = useState(false);
  const [stopping, setStopping] = useState('');
  const pendingResume = useRef(false);
  const [resuming, setResuming] = useState(false);
  const [reviewPatchText, setReviewPatchText] = useState<string | null>(null);
  const [reviewApprovalId, setReviewApprovalId] = useState<string | null>(null);
  const [mentionFiles, setMentionFiles] = useState<string[]>([]);
  const [mentionSkills, setMentionSkills] = useState<Array<{ name: string; description: string }>>([]);
  const mentionMatch = /(?:^|\s)@([^\s]*)$/.exec(promptInput);
  const mentionQuery = mentionMatch ? mentionMatch[1].toLowerCase() : null;

  useEffect(() => {
    if (!desktopAvailable || mentionQuery === null) {
      setMentionFiles([]);
      return;
    }
    let cancelled = false;
    window.pilotAPI
      .listMentionFiles({ query: mentionQuery, cwd: currentSession?.currentCwd || currentSession?.workspaceDir })
      .then((files: string[]) => {
        if (!cancelled) setMentionFiles(Array.isArray(files) ? files.slice(0, 8) : []);
      })
      .catch(() => {});
    if (mentionSkills.length === 0) {
      window.pilotAPI
        .discoverAgentSkills()
        .then((sks: any[]) => {
          if (!cancelled && Array.isArray(sks)) {
            setMentionSkills(sks.map((s) => ({ name: String(s.name || ''), description: String(s.description || '') })).filter((s) => s.name));
          }
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [desktopAvailable, mentionQuery, currentSession?.currentCwd, currentSession?.workspaceDir]);

  const insertMentionToken = (token: string) => {
    const nextPrompt = promptInput.replace(/(^|\s)@[^\s]*$/, `$1${token} `);
    updateDraft({ prompt: nextPrompt });
    composerInput.current?.focus();
  };
  const currentPresence = presence.sessionId === currentSessionId ? presence : undefined;
  const approval = currentPresence?.phase === 'approval_needed' ? currentPresence.pendingApproval : undefined;
  const activeWorkers = currentPresence?.swarmWorkers ?? [];
  const runStatusText = approval ? '等待你的审批' : (isBusy && currentPresence?.statusText) ||
    (latestTurn?.content ? '正在回复…' : '正在准备回复…');
  const submitPending = Boolean(pendingTurn && !pendingTurn.executionId);
  const hasFiles = Boolean(attachments.length || pastedImages.length);
  const submitDisabled = !desktopAvailable || model.draftStorage === 'loading' || model.checkingDraft ||
    model.needsWorkspace || model.missingSkill || submitPending || steeringPending || pastingImages || compacting ||
    Boolean(replayingSkill) || (!promptInput.trim() && !hasFiles) || Boolean(stopTurnId && stopping === stopTurnId);
  const queueNext = (turnRunning || queuedTurnCount > 0) && !promptInput.trimStart().startsWith('/') && !researchPlan;
  const submitComposer = () => {
    if (submitDisabled) return;
    if (steerCurrentTurn) void steerCurrentTurn();
    else void handleSend();
  };
  const checkpoint = currentSession?.checkpoint;
  const resumeTarget = desktopAvailable && checkpoint && currentSession?.messages.some((message) =>
    message.role === 'user' && message.id === checkpoint.userMessageId)
    ? currentSession.messages.find((message) => message.role === 'assistant' &&
        message.id === checkpoint.assistantMessageId && message.runStatus !== 'completed' &&
        message.runStatus !== 'answered' && message.runStatus !== 'running')
    : undefined;

  const resume = async () => {
    if (!currentSession || !resumeTarget || turnRunning || pendingResume.current) return;
    pendingResume.current = true;
    setResuming(true);
    try {
      const result = await window.pilotAPI.resumeTask(currentSession.id, resumeTarget.id);
      if (!result.ok) flashBanner(result.error);
    } catch (error) {
      flashBanner((error as Error).message);
    } finally {
      pendingResume.current = false;
      setResuming(false);
    }
  };

  const followLatest = () => {
    followTail.current = true;
    setAwayFromTail(false);
    const viewport = scroller.current;
    if (viewport) viewport.scrollTop = viewport.scrollHeight;
  };
  useLayoutEffect(followLatest, [currentSessionId]);
  const followProgress = useCallback(() => {
    const viewport = scroller.current;
    if (!viewport || !followTail.current || hasTextSelection(viewport)) return;
    if (viewport.querySelector('.command-panel[data-expanded="true"]:focus-within')) return;
    viewport.scrollTop = viewport.scrollHeight;
  }, []);
  useLayoutEffect(() => {
    if (!followTail.current) return;
    const frame = requestAnimationFrame(followProgress);
    return () => cancelAnimationFrame(frame);
  }, [currentSession?.messages, pendingTurn, scheduledTurn, approval, runStatusText, followProgress]);

  return (
    <>
      <header className="wb-topbar">
        <div className="topbar-start">
          {toolbarNavigation}
          <div className="topbar-title">
            <span title={currentSession?.title}>{currentSession?.title || '新聊天'}</span>
            {saveBanner && <span className="phase-badge" role="status">{saveBanner}</span>}
          </div>
        </div>
        <div className="topbar-actions" role="group" aria-label="窗口工具">
          {desktopAvailable && settings && (
            <>
              <button
                type="button"
                className="btn btn-ghost"
                style={{ fontSize: 11, padding: '4px 9px', borderRadius: 999 }}
                title="点击切换推理路由模式（自动兜底 / 仅本地 Qwen3.5-4B / 仅云端）"
                onClick={async () => {
                  const order: Array<'auto' | 'bundled' | 'configured'> = ['auto', 'bundled', 'configured'];
                  const cur = settings.ai.modelMode || 'auto';
                  const nextMode = order[(order.indexOf(cur) + 1) % order.length];
                  const updated = await window.pilotAPI.updateSettings({ ai: { ...settings.ai, modelMode: nextMode } });
                  setSettings(updated);
                  const labels = { auto: '⚡ 自动模式（云端优先，本地 Qwen3.5-4B 兜底）', bundled: '🟢 仅本地 Qwen3.5-4B 离线模式', configured: '☁️ 仅云端 API 模式' };
                  flashBanner(`已切换：${labels[nextMode]}`);
                }}
              >
                {settings.ai.modelMode === 'bundled' ? '🟢 本地 Qwen3.5-4B' : settings.ai.modelMode === 'configured' ? '☁️ 仅云端' : '⚡ 自动/本地兜底'}
              </button>
              {settings.ai.modelMode !== 'configured' && (
                <button
                  type="button"
                  className={settings.ai.localFastMode ? 'btn btn-primary' : 'btn btn-ghost'}
                  style={{ fontSize: 11, padding: '4px 9px', borderRadius: 999 }}
                  title="开启后关闭本地 4B 冗长思考链，首字响应提速约 3 倍"
                  onClick={async () => {
                    const nextFast = !settings.ai.localFastMode;
                    const updated = await window.pilotAPI.updateSettings({ ai: { ...settings.ai, localFastMode: nextFast } });
                    setSettings(updated);
                    flashBanner(nextFast ? '已开启本地 4B 极速免思考模式' : '已恢复本地 4B 深度思考模式');
                  }}
                >
                  {settings.ai.localFastMode ? '⚡ 极速:开' : '🧠 深度思考'}
                </button>
              )}
              {currentSession?.worktree ? (
                <>
                  <span
                    className="phase-badge"
                    title={`隔离分支：${currentSession.worktree.branch}\n目录：${currentSession.worktree.worktreePath}`}
                    style={{ fontSize: 11, background: 'rgba(34,197,94,0.14)', border: '1px solid rgba(34,197,94,0.35)' }}
                  >
                    🌿 {currentSession.worktree.branch.replace(/^petpilot\//, '')}
                  </span>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ fontSize: 11, padding: '4px 8px', borderRadius: 999 }}
                    disabled={isBusy || turnRunning}
                    title="将当前隔离 Worktree 分支的全部改动安全合入主工作区并清理临时目录"
                    onClick={async () => {
                      const res = await window.pilotAPI.mergeSessionWorktree?.({
                        sessionId: currentSession.id,
                        cleanupAfterMerge: true
                      });
                      if (res?.session) useSession(res.session);
                      flashBanner(res?.summary || 'Worktree 合并完成');
                    }}
                  >
                    🔀 合入主分支
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ fontSize: 11, padding: '4px 8px', borderRadius: 999, color: 'var(--danger-text)' }}
                    disabled={isBusy || turnRunning}
                    title="丢弃并移除此会话的隔离 Worktree"
                    onClick={async () => {
                      const res = await window.pilotAPI.removeSessionWorktree?.({
                        sessionId: currentSession.id,
                        deleteBranch: true
                      });
                      if (res?.session) useSession(res.session);
                      flashBanner(res?.summary || '已移除隔离 Worktree');
                    }}
                  >
                    移除隔离
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ fontSize: 11, padding: '4px 9px', borderRadius: 999 }}
                  title="新建 Codex 风格独立 Git Worktree 隔离线程（不干扰主工作区）"
                  onClick={async () => {
                    const res = await window.pilotAPI.createWorktreeSession?.({});
                    if (res?.ok && res.session) {
                      useSession(res.session);
                      flashBanner(`🌿 已创建隔离 Worktree 线程（分支：${res.session.worktree?.branch}）`);
                    } else {
                      flashBanner(res?.error || '创建隔离 Worktree 失败');
                    }
                  }}
                >
                  🌿 Worktree 线程
                </button>
              )}
            </>
          )}
          {settings?.pet.ghostMode && (
            <ToolbarButton icon="pointer" label="恢复宠物点击" onClick={async () => {
              const next = await window.pilotAPI.updateSettings({ pet: { ...settings.pet, ghostMode: false } });
              setSettings(next);
              flashBanner('已恢复宠物点击');
            }} />
          )}
          <ToolbarButton icon="globe" label="打开受控浏览器" disabled={!desktopAvailable}
            onClick={() => window.pilotAPI.openControlledBrowser()} />
          <ToolbarButton icon="panel" label={showInspector ? '隐藏检视器' : '展开检视器'}
            controls="workbench-inspector" expanded={showInspector} onClick={() => setShowInspector((open) => !open)} />
        </div>
      </header>
      {!desktopAvailable && (
        <div className="workbench-context-note" role="status">网页界面预览。任务执行和受控浏览器在 PetPilot 桌面 App 中可用。</div>
      )}
      {desktopAvailable && model.permissions.platform === 'darwin' && (!model.permissions.accessibility || !model.permissions.screenRecording) && (
        <div className="workbench-context-note desktop-permission-note">
          <span role="status">
            桌面操作需要{[!model.permissions.accessibility && '辅助功能', !model.permissions.screenRecording && '屏幕录制'].filter(Boolean).join('和')}权限
          </span>
          <button type="button" className="link-btn" onClick={model.openPermissionSettings}>管理权限</button>
        </div>
      )}
      {runningElsewhere && (
        <div className="workbench-context-note">
          <span>另一会话正在执行</span>
          <button type="button" className="link-btn" onClick={() => setCurrentSessionId(presence.sessionId!)}>
            查看运行中的会话
          </button>
        </div>
      )}
      {browserState?.open && (
        <ControlledBrowserBar state={browserState} onCommand={(command) => window.pilotAPI.controlledBrowserAction(command)} />
      )}
      {currentSession && checkpoint && resumeTarget?.runStatus === 'awaiting_user' && !turnRunning && (
        <section className="takeover-banner" aria-label="需要接管">
          <div role="status">{checkpoint.reason || '请协助完成目标界面操作。'}</div>
          {(checkpoint.browserTabId || checkpoint.takeoverGate?.tabId || checkpoint.takeoverGate?.appName) && <button type="button" className="btn btn-ghost" onClick={async () => {
            const result = await window.pilotAPI.reopenCheckpointPage(currentSession.id, resumeTarget.id);
            if (!result.ok) flashBanner(result.error);
          }}>唤起目标窗口</button>}
          <button type="button" className="btn btn-primary" disabled={resuming} onClick={resume}>我已完成，立即继续</button>
        </section>
      )}
      <div className="chat-viewport">
      <div ref={scroller}
        className="chat-scroll"
        onScroll={(event) => {
          const viewport = event.currentTarget;
          const nearTail = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 12;
          if (followTail.current === nearTail) return;
          followTail.current = nearTail;
          setAwayFromTail(!nearTail);
        }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          if (!desktopAvailable) return;
          const dropped = Array.from(e.dataTransfer.files)
            .map((f) => window.pilotAPI.getFilePath(f))
            .filter(Boolean);
          if (dropped.length) updateDraft((current) => ({ attachments: [...current.attachments, ...dropped] }));
        }}
      >
        {currentSession?.rollingSummary && (
          <details className="context-summary">
            <summary>早期会话摘要</summary>
            <div>{currentSession.rollingSummary}</div>
          </details>
        )}
        {!currentSession?.messages.length && !pendingTurn && !scheduledTurn && !queuedTurnCount && (
          <div className="empty-hero">
            <h2>今天想处理什么？</h2>
            <div className="starter-grid">
              {([
                ['tasks', '👁️ 看我当前屏幕直接干活', '帮我看看我当前屏幕上的内容，'],
                ['folder', '🧾 /发票汇总 批量入账', '/发票汇总 ~/Downloads'],
                ['globe', '🗂️ /文件归类 一键整理', '/文件归类 ~/Downloads'],
                ['compose', '📝 /日报 一键总结产出', '/日报 '],
                ['tasks', '💻 写脚本算数据画图', '请用脚本把销售额 [120, 180, 260] 算下总和并画一张 SVG 柱状图'],
                ['globe', '🔍 联网搜索并整理', '/search 今天值得关注的 AI 与科技新闻']
              ] as const).map(([icon, label, hint]) => (
                <button key={label} type="button" className="starter-card" onClick={() => {
                  updateDraft({ prompt: hint });
                  composerInput.current?.focus();
                }}>
                  <WorkbenchIcon name={icon} />
                  <span>{label}</span>
                </button>
              ))}
            </div>
            <p className="settings-hint" style={{ marginTop: 12, textAlign: 'center', fontSize: 12 }}>
              💡 随时按 <code>Option+Space</code> 呼出全局悬浮指令条 · 在「个人中枢」存入开票抬头/地址资料卡即可自动填表 · 输入 <code>/</code> 呼出全部工作流
            </p>
          </div>
        )}
        {currentSession?.messages.map((msg, index, history) => (
          <WindowedMessage key={currentSession.id + ':' + msg.id} defer={history.length > 80 && index < history.length - 12}
            estimate={Math.min(320, 42 + Math.round(msg.content.length / 80) * 19)}>
            {() => msg.role === 'user' ? <ChatPrompt {...msg} notify={flashBanner} /> : (
              <div className="msg-assistant">
                {(msg.routeBadge || msg.bundledInference) && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, opacity: 0.72, marginBottom: 4 }}>
                    <span className="tier-tag">{msg.routeBadge || (msg.bundledInference ? '🟢 本地 Qwen3.5-4B' : '')}</span>
                    {msg.durationMs ? <span>{(msg.durationMs / 1000).toFixed(1)}s</span> : null}
                  </div>
                )}
                {msg.runStatus === 'running' && msg.id === latestTurn?.id && (
                  <TurnProgress message={msg} sessionId={currentSession.id} plan={activePlan}
                    fallback={runStatusText} approval={approval?.title} notify={flashBanner} follow={followProgress} />
                )}
                <TurnActivity message={msg} sessionId={currentSession.id} model={model}
                  plan={msg.id === latestTurn?.id && msg.runStatus === 'running' ? activePlan : []}
                  workers={msg.id === latestTurn?.id && msg.runStatus === 'running' ? activeWorkers : []} />
                {msg.steeringNotes?.length ? (
                  <ul className="steering-notes" aria-label="本轮补充" aria-live="polite" aria-relevant="additions text">
                    {msg.steeringNotes.map((note) => {
                      const applied = Number.isFinite(note.appliedAt);
                      const waiting = msg.runStatus === 'running';
                      return <li key={note.id}>
                        <span className={applied ? 'applied' : waiting ? 'pending' : 'unhandled'}>
                          {applied ? '已送入处理' : waiting ? '待处理' : '未处理'}
                        </span>
                        <span>{note.text}</span>
                        <CopyMessage text={note.text} label="复制补充要求" notify={flashBanner} />
                      </li>;
                    })}
                  </ul>
                ) : null}
                {Array.isArray(msg.thinkingBlocks) && msg.thinkingBlocks.length > 0 && (
                  <details
                    className="thinking-disclosure"
                    style={{
                      marginBottom: 8,
                      padding: '6px 10px',
                      borderRadius: 10,
                      background: 'var(--bg-subtle, rgba(99,102,241,0.08))',
                      border: '1px solid var(--border-subtle, rgba(99,102,241,0.22))',
                      fontSize: 12
                    }}
                  >
                    <summary style={{ cursor: 'pointer', fontWeight: 500, userSelect: 'none' }}>
                      💭 思考过程（{msg.thinkingBlocks.length} 段
                      {msg.thinkingBlocks.some((b) => b.signature) ? ' · 签名已保留' : ''}）
                    </summary>
                    <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {msg.thinkingBlocks.map((tb, tbIdx) => (
                        <pre
                          key={tbIdx}
                          style={{
                            margin: 0,
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-word',
                            fontSize: 11.5,
                            lineHeight: 1.5,
                            opacity: 0.88,
                            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace'
                          }}
                        >
                          {tb.type === 'redacted_thinking'
                            ? '[受保护的加密推理块，已无损保留供后续轮次续接]'
                            : tb.thinking || ''}
                        </pre>
                      ))}
                    </div>
                  </details>
                )}
                {msg.content && (
                  <RichMarkdownView text={msg.content} onOpenPreview={(item) => {
                    setActiveArtifact({ sessionId: currentSession.id, item });
                    setInspectorTab('artifacts');
                    setShowInspector(true);
                  }} />
                )}
                {desktopAvailable && (() => {
                  const patchCandidate = extractPatchBlockFromMessage(msg);
                  if (!patchCandidate) return null;
                  return (
                    <div className="chat-artifact-links" style={{ marginTop: 6 }}>
                      <button
                        type="button"
                        className="btn btn-ghost"
                        style={{ fontSize: 11.5, padding: '4px 10px', borderRadius: 999 }}
                        onClick={() => setReviewPatchText(patchCandidate)}
                      >
                        🔍 逐块审阅补丁 (Hunk Review)
                      </button>
                    </div>
                  );
                })()}
                {desktopAvailable && Boolean(msg.morningActions?.length) && <div className="chat-artifact-links" aria-label="晨间简报操作">
                  {msg.morningActions?.map((action) => <button type="button" key={action.id} className="btn btn-ghost"
                    disabled={turnRunning} onClick={() => void handleSend(action.prompt)}>{action.label}</button>)}
                </div>}
                {desktopAvailable && Boolean(msg.quickActions?.length) && (
                  <div className="chat-artifact-links" aria-label="候选消歧与快捷操作" style={{ flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
                    {msg.quickActions?.map((action) => (
                      <button
                        type="button"
                        key={action.id}
                        className="btn btn-primary"
                        style={{ borderRadius: 999, fontSize: 12, padding: '5px 12px' }}
                        disabled={turnRunning || (action.kind === 'approve_plan' && (msg.id !== latestTurn?.id || queuedTurnCount > 0))}
                        onClick={async () => {
                          if (action.kind === 'contact_disambiguate' && action.contactChoice) {
                            const res = await window.pilotAPI.resolveContactChoice(currentSession.id, action.contactChoice);
                            flashBanner(res.ok ? '已选择「' + action.contactChoice.resolvedName + '」，正在排队核对。' : res.error || '选择失败。');
                          } else if (action.kind === 'install_canonical') {
                            const res = await window.pilotAPI.installCanonicalApp({ relaunch: true });
                            flashBanner(res.ok ? '已安装至 /Applications/PetPilot.app，正在重启…' : (res.error || '安装失败'));
                          } else if (action.kind === 'save_workflow' && action.workflowDraft) {
                            const res = await window.pilotAPI.saveDistilledWorkflow(action.workflowDraft);
                            flashBanner(
                              res?.ok
                                ? `✨ 已固化为 /${action.workflowDraft.command} 工作流，下次输入 /${action.workflowDraft.command} 即可一键复现！`
                                : (res?.error || '保存工作流失败')
                            );
                          } else if (action.kind === 'undo_transaction' && action.undoTxId) {
                            const res = await window.pilotAPI.rollbackUndoTransaction?.(action.undoTxId);
                            flashBanner(res?.summary?.split('\n')[0] || (res?.ok ? '↩️ 已撤销本次变更' : '撤销失败'));
                          } else if (action.kind === 'approve_plan' && action.prompt) {
                            // Approval applies to this execution, not the user's next draft.
                            void handleSend(action.prompt, undefined, 'safe_code');
                          } else if (action.prompt) {
                            void handleSend(action.prompt);
                          }
                        }}
                      >
                        {action.label}
                      </button>
                    ))}
                  </div>
                )}
                {desktopAvailable && msg.artifacts?.filter((file) => /(?:^|[\\/])PetPilot-[a-f0-9-]{12}\.png$/.test(file))
                  .map((file) => <GeneratedImage key={file} sessionId={currentSession.id} file={file} />)}
                {desktopAvailable && msg.artifacts?.filter((file) => /\.(?:svg|csv|tsv)$/i.test(file) || /\.petpilot-app\.html$/i.test(file))
                  .slice(0, 3)
                  .map((file) => (
                    <InlineArtifactPreview
                      key={`preview_${file}`}
                      sessionId={currentSession.id}
                      file={file}
                      onSendWeChat={(hint) => {
                        updateDraft({ prompt: hint });
                        composerInput.current?.focus();
                      }}
                    />
                  ))}
                {desktopAvailable && Boolean(msg.artifacts?.length) && (
                  <div className="chat-artifact-links" aria-label="交付文件">
                    {msg.artifacts?.map((file) => <React.Fragment key={file}><button type="button" className="btn btn-ghost"
                      onClick={async () => {
                        const found = await window.pilotAPI.revealArtifact({ sessionId: currentSessionId, file });
                        if (!found) flashBanner('这个文件已移动或不存在。');
                      }}>
                      <WorkbenchIcon name="folder" />{file.split(/[\\/]/).pop()}
                    </button>{/\.(pptx|docx|xlsx)$/i.test(file) && <button type="button" className="btn btn-ghost" onClick={async () => {
                      flashBanner('正在复核 Office 文件。');
                      try {
                        const audited = await window.pilotAPI.auditArtifact(currentSession.id, file);
                        if (!audited.ok) throw new Error(audited.error);
                        const qa = audited.result;
                        flashBanner(qa.issues.length ? qa.issues.slice(0, 3).join('。') : qa.rendered
                          ? `已重开并核验 ${qa.renderedPages} 页。${qa.unresolvedFormulas ? `有 ${qa.unresolvedFormulas} 个公式待重算。` : ''}`
                          : '已通过结构检查。');
                      } catch (error) { flashBanner((error as Error).message); }
                    }}>核验 {file.split(/[\\/]/).pop()}</button>}</React.Fragment>)}
                  </div>
                )}
                <ProjectChecks checks={msg.projectChecks} />
                {Boolean(msg.requirements?.length) && <details className="turn-activity">
                  <summary>
                    <WorkbenchIcon name={msg.requirements?.every((item) => item.passed) ? 'check' : 'alert'} />
                    <span>交付核验 {msg.requirements?.filter((item) => item.passed).length}/{msg.requirements?.length}</span>
                    <WorkbenchIcon name="down" />
                  </summary>
                  <ul className="activity-workers" aria-label="用户原始要求">
                    {msg.requirements?.map((item, index) => <li key={index}>{item.label} <span>{item.passed ? '已核验' : '待核验'}</span></li>)}
                  </ul>
                </details>}
                {msg.content && <ReplyActions message={msg} session={currentSession} model={model} />}
                {checkpoint && !turnRunning && resumeTarget?.id === msg.id && (
                  <div className="turn-recovery">
                    {checkpoint.browserTabId && checkpoint.browserUrl && checkpoint.browserProfile && (
                      <button type="button" className="link-btn" onClick={async () => {
                        try {
                          const result = await window.pilotAPI.reopenCheckpointPage(currentSession.id, msg.id);
                          if (!result.ok) flashBanner(result.error);
                        } catch (error) { flashBanner((error as Error).message); }
                      }}>打开检查点网页</button>
                    )}
                    <button type="button" className="btn btn-ghost" disabled={resuming} onClick={resume}>
                      {checkpoint.weChatDispatch || checkpoint.imDispatches?.some((entry) => !entry.verified)
                        ? '核对原发送记录' : msg.runStatus === 'awaiting_user' ? '我已处理，继续任务' : '从检查点继续'}
                    </button>
                  </div>
                )}
                {(msg.failed || msg.runStatus === 'stopped') && resumeTarget?.id !== msg.id &&
                  currentSession.messages[index - 1]?.role === 'user' && (
                  <div className="turn-recovery">
                    <button type="button" className="link-btn" onClick={() => restorePrompt(currentSession.messages[index - 1])}>
                      恢复指令到输入框
                    </button>
                    {desktopAvailable && settings && !checkpoint && !turnRunning && settings.ai.modelMode !== 'bundled' && (
                      <button type="button" className="link-btn" onClick={async () => {
                        const updated = await window.pilotAPI.updateSettings({ ai: { ...settings.ai, modelMode: 'bundled' } });
                        setSettings(updated);
                        flashBanner('已切换至本地 Qwen3.5-4B，正在重试…');
                        void handleSend(currentSession.messages[index - 1].content);
                      }}>
                        🟢 切本地 Qwen3.5-4B 重试
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </WindowedMessage>
        ))}
        {pendingTurn && !(submitPending && queuedTurnCount > 0) && <div className="msg-block"><ChatPrompt notify={flashBanner} content={pendingTurn.prompt} attachments={pendingTurn.attachments} /></div>}
        {(pendingTurn || (scheduledTurn && latestTurn?.runStatus !== 'running')) && <div className="msg-block">
          <ResponseStatus text={submitPending ? '正在提交…' : '正在准备回复…'} />
        </div>}
        {approval && <div className="inline-approval" aria-label="操作审批">
          <div>
            <strong>{approval.title}</strong>
            <div className="approval-detail">{approval.detail}</div>
          </div>
          <div className="approval-actions">
            {approval.patchText && (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  setReviewApprovalId(approval.id);
                  setReviewPatchText(approval.patchText || '');
                }}
              >
                🔍 逐块审阅 ({approval.hunkCount || 1} 处)
              </button>
            )}
            <button type="button" className={approval.patchText ? 'btn' : 'btn btn-primary'} onClick={() => void window.pilotAPI.resolveApproval(approval.id, true)}>
              {approval.patchText ? '全部批准' : approval.sandboxEscalation ? '仅本次提权放行' : '批准执行'}
            </button>
            {approval.rememberPrefix && (
              <button
                type="button"
                className="btn"
                title={`将前缀 "${approval.rememberPrefix}" 加入项目 ExecPolicy 白名单`}
                onClick={() => void window.pilotAPI.resolveApproval(approval.id, true, { rememberPrefix: true })}
              >
                {approval.sandboxEscalation ? `记住并永久放行 (${approval.rememberPrefix})` : `批准并记住 (${approval.rememberPrefix})`}
              </button>
            )}
            <button type="button" className="btn btn-danger" onClick={() => void window.pilotAPI.resolveApproval(approval.id, false)}>拦截</button>
          </div>
        </div>}
      </div>
      {awayFromTail && <button type="button" className="chat-jump" onClick={followLatest}>
        <WorkbenchIcon name="down" /> 回到最新
      </button>}
      </div>
      <div className="composer-wrap chat-composer">
        {Boolean(model.savedDrafts?.length) && (
          <div className="saved-blank-drafts" role="group" aria-label="其他新聊天草稿">
            {model.savedDrafts.map(({ id, label, failed, pending }) => (
              <button key={id} type="button" className="restore-blank-draft" disabled={pending}
                onClick={() => model.openBlankDraft(id)}>
                {pending ? '正在提交' : failed ? '恢复未发送的草稿' : '恢复草稿'} · {label}
              </button>
            ))}
          </div>
        )}
        {desktopAvailable && currentSessionId && <TurnQueue key={currentSessionId} sessionId={currentSessionId}
          summaries={model.queuedTurns} edit={model.queueEdit} onEdit={(queueEdit) => updateDraft({ queueEdit })} />}
        {model.draftStorage === 'unreadable' && <div className="draft-warning" role="alert">
          无法读取加密草稿。旧内容已保留，当前输入仅在窗口内有效。
          <button type="button" className="link-btn" onClick={() => {
            if (window.confirm('要清除无法读取的全部本地草稿吗？此操作无法撤销。聊天记录和正在运行的任务会保留。')) void model.resetUnreadable();
          }}>清除损坏的草稿</button>
        </div>}
        {model.draftStorage === 'error' && <div className="draft-warning" role="alert">
          草稿没有保存。请检查可用空间，或减少草稿和附件数量。
        </div>}
        {model.needsWorkspace && <div className="draft-warning" role="alert">
          工作目录已更改。确认后才会在当前目录发送。
          <button type="button" className="link-btn" onClick={model.acceptWorkspace}>改用 {model.workspacePath}</button>
        </div>}
        {model.missingSkill && <div className="draft-warning" role="alert">
          草稿中选择的技能暂不可用。
          <button type="button" className="link-btn" onClick={() => updateDraft({ skillId: undefined })}>移除技能</button>
        </div>}
        <div className="composer-box">
          {(attachments.length > 0 || pastedImages.length > 0) && (
            <div className="attach-pills composer-attachments">
              {pastedImages.map((image) => (
                <span key={image.path} className="attach-pill attachment-preview">
                  <img src={image.preview} alt="" />
                  {image.label}
                  <button
                    type="button"
                    aria-label="移除剪贴板截图"
                    onClick={() =>
                      updateDraft((current) => ({ images: current.images.filter((item) => item.path !== image.path) }))
                    }
                  >
                    ×
                  </button>
                </span>
              ))}
              {attachments.map((file, index) => (
                <span key={file + index} className="attach-pill attachment-preview">
                  {file.split(/[\\/]/).pop()}
                  <button
                    type="button"
                    aria-label="移除附件"
                    onClick={() => updateDraft((current) => ({ attachments: current.attachments.filter((_, i) => i !== index) }))}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
          <ComposerCommands choices={commandOptions} selected={Math.min(commandIndex, commandOptions.length - 1)} choose={chooseCommand} />
          {mentionQuery !== null && commandOptions.length === 0 && (
            <div className="composer-commands" role="listbox" aria-label="上下文引用补全">
              {('diff'.includes(mentionQuery) || mentionQuery === '') && (
                <div
                  role="option"
                  className="composer-command"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => insertMentionToken('@diff')}
                >
                  <WorkbenchIcon name="tasks" />
                  <span><b>@diff</b><small>注入当前工作区未提交 Git Diff 上下文</small></span>
                  <code>@diff</code>
                </div>
              )}
              {mentionSkills
                .filter((s) => !mentionQuery || `skill:${s.name}`.toLowerCase().includes(mentionQuery) || s.name.toLowerCase().includes(mentionQuery))
                .slice(0, 4)
                .map((s) => (
                  <div
                    key={`sk:${s.name}`}
                    role="option"
                    className="composer-command"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => insertMentionToken(`@skill:${s.name}`)}
                  >
                    <WorkbenchIcon name="app_skills" />
                    <span><b>@skill:{s.name}</b><small>{s.description || 'SKILL.md 技能规范'}</small></span>
                    <code>SKILL</code>
                  </div>
                ))}
              {mentionFiles.map((rel) => (
                <div
                  key={rel}
                  role="option"
                  className="composer-command"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => insertMentionToken(`@file:${rel}`)}
                >
                  <WorkbenchIcon name="folder" />
                  <span><b>{rel}</b><small>精准注入文件内容到本轮对话</small></span>
                  <code>@file</code>
                </div>
              ))}
            </div>
          )}
          {(currentSession?.goal || selectedSkill) && (
            <div className="composer-intent">
              {currentSession?.goal && <span title={currentSession.goal}>
                <WorkbenchIcon name="tasks" /> 目标 <b>{currentSession.goal}</b>
                <button type="button" className="link-btn" disabled={isBusy}
                  onClick={() => { updateDraft({ prompt: '/goal ' + currentSession.goal }); composerInput.current?.focus(); }}>编辑</button>
                <button type="button" className="link-btn" disabled={isBusy}
                  onClick={async () => useSession(await window.pilotAPI.setSessionGoal({ sessionId: currentSessionId, goal: '' }))}>清除</button>
              </span>}
              {selectedSkill && <span><WorkbenchIcon name="app_skills" />{selectedSkill.appName}
                <button type="button" className="icon-button" aria-label="移除所选技能"
                  onClick={() => updateDraft({ skillId: undefined })}><WorkbenchIcon name="close" /></button>
              </span>}
            </div>
          )}
          <textarea
            ref={composerInput}
            className="composer-textarea"
            placeholder={steerCurrentTurn ? '补充当前任务，按 Enter 发送，或选择排队留到下一轮…' :
              selectedSkill ? '输入要交给该技能的任务…' : '提问、交代任务，输入 / 查看命令，或 @ 引用文件 / diff / skill…'}
            aria-autocomplete="list"
            aria-controls={commandOptions.length ? 'composer-commands' : undefined}
            aria-activedescendant={commandOptions.length ? `composer-command-${Math.min(commandIndex, commandOptions.length - 1)}` : undefined}
            aria-label="任务输入"
            onPaste={async (event) => {
              const files = clipboardImageFiles(event.clipboardData);
              if (!files.length) return;
              event.preventDefault();
              if (!desktopAvailable) return;
              if (pastingImages) return;
              const slots = 4 - pastedImages.length;
              if (slots < 1) {
                updateDraft({ error: '每次最多粘贴 4 张截图。' });
                return;
              }
              setPastingImages(true);
              updateDraft({ error: files.length > slots ? '每次最多粘贴 4 张截图。' : '' });
              try {
                for (const file of files.slice(0, slots)) {
                  const image = await storePastedImage(file);
                  updateDraft((current) => ({ images: [...current.images, image] }));
                }
              } catch (error) {
                updateDraft({ error: (error as Error).message });
              } finally {
                setPastingImages(false);
              }
            }}
            value={promptInput}
            onChange={(e) => {
              updateDraft({ prompt: e.target.value, error: '' });
              setCommandIndex(0);
              setCommandsDismissed(false);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (commandOptions.length && ['ArrowDown', 'ArrowUp', 'Escape', 'Tab'].includes(e.key) && !e.shiftKey) {
                e.preventDefault();
                if (e.key === 'Escape') setCommandsDismissed(true);
                else if (e.key === 'Tab') chooseCommand(commandOptions[Math.min(commandIndex, commandOptions.length - 1)]);
                else setCommandIndex((index) => (index + (e.key === 'ArrowDown' ? 1 : commandOptions.length - 1)) % commandOptions.length);
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                if (e.repeat) return;
                if (commandOptions.length) chooseCommand(commandOptions[Math.min(commandIndex, commandOptions.length - 1)]);
                else submitComposer();
              }
            }}
          />
          {(execMode === 'deep_research' || /^\/research(?:\s|$)/i.test(promptInput.trimStart()) || researchPlan) && (
            <ResearchOptionsPanel selection={researchSelection} onChange={setResearchSelection}
              tabs={(browserState?.tabs ?? []).filter((tab) => tab.profile === browserState?.profile && /^https?:\/\//.test(tab.url))}
              plan={researchPlan?.queries}
              onPlan={(queries) => setResearchPlan((current) => current ? { ...current, queries } : undefined)}
              onCancel={() => setResearchPlan(undefined)}
              onApprove={() => researchPlan && void handleSend(researchPlan.question, researchPlan.queries.split('\n').map((query) => query.trim()).filter(Boolean).slice(0, 6))} />
          )}
          <div className="composer-bar">
            <div className="composer-left">
              <select
                className="mode-select"
                aria-label="回复模式"
                value={execMode}
                onChange={(e) => updateDraft({ mode: e.target.value as ExecutionMode })}
              >
                <option value="auto">自动</option>
                <option value="chat">纯对话</option>
                <option value="plan">🧭 只读规划 (Plan)</option>
                <option value="safe_code">代码与受控浏览器</option>
                <option value="background">后台文件任务</option>
                <option value="deep_research">深度研究</option>
              </select>
              <select
                className="mode-select"
                aria-label="权限模式 (Claude Code 4 档)"
                title="一键切换 Claude Code 4 级权限模式（同步映射到沙箱档位与审批策略）"
                disabled={!desktopAvailable}
                value={
                  settings?.ai?.sandboxMode === 'read-only'
                    ? 'plan'
                    : settings?.ai?.sandboxMode === 'danger-full-access' && settings?.ai?.approvalPolicy === 'never'
                      ? 'bypassPermissions'
                      : settings?.ai?.approvalPolicy === 'on-request' && settings?.ai?.requireApprovalForSensitive === false
                        ? 'acceptEdits'
                        : 'default'
                }
                onChange={async (event) => {
                  const nextMode = event.target.value;
                  try {
                    const mapped = await window.pilotAPI?.mapPermissionMode?.({ mode: nextMode });
                    if (mapped?.ok && mapped.profile && settings) {
                      const p = mapped.profile;
                      const updated = {
                        ...settings,
                        ai: {
                          ...settings.ai,
                          sandboxMode: p.sandboxMode,
                          approvalPolicy: p.approvalPolicy,
                          requireApprovalForSensitive: p.mode === 'default' || p.mode === 'plan'
                        }
                      };
                      await window.pilotAPI?.saveSettings?.(updated);
                      if (p.planOnly) updateDraft({ mode: 'plan' });
                      else if (execMode === 'plan') updateDraft({ mode: 'auto' });
                      flashBanner(`🛡️ 已切换权限模式：${p.label}`);
                    }
                  } catch (error) {
                    flashBanner((error as Error).message);
                  }
                }}
              >
                <option value="default">🛡️ Default（标准）</option>
                <option value="acceptEdits">✏️ AcceptEdits（自动改码）</option>
                <option value="plan">🧭 Plan（只读）</option>
                <option value="bypassPermissions">⚡ Bypass（免审批）</option>
              </select>
              <button
                type="button"
                className={`btn btn-ghost mic-btn ${isRecordingVoice ? 'recording' : ''}`}
                disabled={!desktopAvailable}
                onClick={toggleVoiceInput}
                title="语音输入指令"
              >
                <WorkbenchIcon name="mic" />
                <span>{isRecordingVoice ? '聆听中…' : '语音'}</span>
              </button>
            </div>
            <div className="composer-actions">
              {model.hasCurrentDraft && !submitPending && !steeringPending && !model.checkingDraft && (
                <button type="button" className="draft-clear" aria-label="清空当前草稿"
                  disabled={pastingImages || isRecordingVoice}
                  title={model.draftStorage === 'saved' ? '草稿在本机加密保存。点击清空当前草稿' : '点击清空当前草稿'}
                  onClick={() => {
                    if (!model.unconfirmedPrompt || window.confirm('上次提交还没有核实。清空草稿会移除本次查询入口，已提交的任务仍会执行。确定清空吗？')) model.clearCurrentDraft();
                  }}>
                  <span>{model.draftStorage === 'memory' ? '仅本次保留' : '草稿'}</span>
                  <WorkbenchIcon name="close" />
                </button>
              )}
              {stopTurn && (
                <button
                  type="button"
                  className="btn stop-turn-button"
                  disabled={stopping === stopTurnId}
                  onClick={async () => {
                    composerInput.current?.focus({ preventScroll: true });
                    setStopping(stopTurnId ?? '');
                    if (!await stopTurn()) setStopping('');
                  }}
                >
                  <WorkbenchIcon name="stop" />
                  {stopping === stopTurnId ? '正在停止…' : '停止'}
                </button>
              )}
              {steerCurrentTurn && (
                <button
                  type="button"
                  className="btn btn-ghost queue-turn-button"
                  disabled={submitDisabled}
                  title="当前任务结束后再处理这条消息"
                  aria-label="排队到下一轮"
                  onClick={() => {
                    composerInput.current?.focus({ preventScroll: true });
                    void handleSend();
                  }}
                >
                  排队
                </button>
              )}
              <button
                type="button"
                className="btn btn-primary"
                disabled={submitDisabled}
                aria-keyshortcuts={commandOptions.length ? undefined : 'Enter'}
                title={steerCurrentTurn ? '补充当前任务，下一步处理' : queueNext ? '按排队顺序处理这条消息' : undefined}
                onClick={() => {
                  composerInput.current?.focus({ preventScroll: true });
                  submitComposer();
                }}
              >
                <span>{steeringPending ? '补充中…' : submitPending ? '正在提交…' :
                  model.checkingDraft ? '正在核对…' : model.retryingPrompt ? '核对并重试' : steerCurrentTurn ? '补充当前任务' : queueNext ? '排队' : '发送'}</span>
                <WorkbenchIcon name="send" />
              </button>
            </div>
          </div>
        </div>
        {(composerError || model.unconfirmedPrompt) && (
          <div className="composer-feedback" role="alert">
            {composerError || (submitPending || model.checkingDraft ? '正在核对原任务…' : '上次提交尚未确认。')}
            {model.unconfirmedPrompt && (
              <button type="button" className="btn btn-ghost check-submission" disabled={submitPending || model.checkingDraft || pastingImages || compacting || steeringPending}
                onClick={() => void model.checkSubmission()} title="只读取原任务的状态，不会重新发送">
                只查结果 · {model.unconfirmedPrompt.slice(0, 24)}{model.unconfirmedPrompt.length > 24 ? '…' : ''}
              </button>
            )}
          </div>
        )}
        {currentSession && currentSession.messages.length > 0 && (
          <div className="conversation-usage">
            <div className="usage-numbers" aria-label="Token 用量">
              {latestTurn?.bundledInference && <span>本地推理</span>}
              {latestTurn?.usage && (
                <span
                  title={latestTurn.usage.estimated ? '部分用量由客户端估算' : '服务商返回的用量'}
                >
                  本轮 {latestTurn.usage.estimated ? '约 ' : ''}
                  {latestTurn.usage.promptTokens.toLocaleString()} 输入 /{' '}
                  {latestTurn.usage.completionTokens.toLocaleString()} 输出
                  {latestTurn.usage.cachedTokens && latestTurn.usage.cachedTokens > 0
                    ? ` (⚡ 缓存命中 ${latestTurn.usage.cachedTokens.toLocaleString()} · ${Math.min(100, Math.round((latestTurn.usage.cachedTokens / Math.max(1, latestTurn.usage.promptTokens)) * 100))}%)`
                    : ''}
                </span>
              )}
              {latestTurn?.firstTokenMs !== undefined && <span title="从开始执行到收到首段文字">首字 {(latestTurn.firstTokenMs / 1000).toFixed(1)} 秒</span>}
              {latestTurn?.latency && latestTurn.latency.queueMs > 0 && <span>排队 {(latestTurn.latency.queueMs / 1000).toFixed(1)} 秒</span>}
              {latestTurn?.latency?.firstReadMs !== undefined && <span>首次读取 {(latestTurn.latency.firstReadMs / 1000).toFixed(1)} 秒</span>}
              {latestTurn?.latency?.firstActionMs !== undefined && <span>首次有效动作 {(latestTurn.latency.firstActionMs / 1000).toFixed(1)} 秒</span>}
              {latestTurn?.runStatus === 'running' ? <ElapsedTime startedAt={latestTurn.createdAt} /> :
                latestTurn?.durationMs !== undefined && <span>用时 {(latestTurn.durationMs / 1000).toFixed(1)} 秒</span>}
              {currentSession.tokenStats && (
                <span>
                  累计 {currentSession.tokenStats.estimated ? '约 ' : ''}
                  {currentSession.tokenStats.totalTokens.toLocaleString()} Token
                  {currentSession.tokenStats.costUsd && currentSession.tokenStats.costUsd > 0
                    ? ` · $${currentSession.tokenStats.costUsd.toFixed(4)}`
                    : ''}
                  {currentSession.tokenStats.cacheSavedUsd && currentSession.tokenStats.cacheSavedUsd > 0
                    ? ` (缓存省 $${currentSession.tokenStats.cacheSavedUsd.toFixed(4)})`
                    : ''}
                </span>
              )}
              {latestTurn?.usage?.failoverFrom && (
                <span title={`主模型 ${latestTurn.usage.failoverFrom} 异常，已自动切换至 ${latestTurn.usage.modelUsed || '备选模型'}`}>
                  🔄 已自动容灾切换
                </span>
              )}
              {(() => {
                const boundary = currentSession.compactedThroughMessageId
                  ? currentSession.messages.findIndex((m) => m.id === currentSession.compactedThroughMessageId)
                  : -1;
                const activeMsgs = boundary >= 0 ? currentSession.messages.slice(boundary + 1) : currentSession.messages;
                const estChars = (currentSession.rollingSummary?.length || 0) +
                  activeMsgs.reduce((sum, m) => sum + (m.content?.length || 0) + (m.toolCalls?.reduce((s, t) => s + Math.min(2000, t.result?.length || 0), 0) || 0), 0);
                const estTok = Math.round(estChars / 2.6);
                const maxTok = latestTurn?.bundledInference ? 8192 : 64000;
                const pct = Math.min(100, Math.round((estTok / maxTok) * 100));
                const barColor = pct >= 82 ? '#ef4444' : pct >= 60 ? '#f59e0b' : '#22c55e';
                return (
                  <span
                    title={`当前活跃上下文约 ${estTok.toLocaleString()} / ${maxTok.toLocaleString()} Token (${pct}%)`}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                  >
                    <span>上下文 {pct}%</span>
                    <span
                      style={{
                        display: 'inline-block',
                        width: 44,
                        height: 6,
                        borderRadius: 999,
                        background: 'var(--border-subtle, rgba(128,128,128,0.22))',
                        overflow: 'hidden'
                      }}
                    >
                      <span style={{ display: 'block', width: `${pct}%`, height: '100%', background: barColor }} />
                    </span>
                  </span>
                );
              })()}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <button
                type="button"
                className="link-btn"
                title="导出单文件离线交互式 HTML 回放（含思考折叠、Diff 着色与费用统计）"
                disabled={currentSession.messages.length === 0}
                onClick={() => {
                  void exportSessionHtml().catch((error) => updateDraft({ error: (error as Error).message }));
                }}
              >
                📄 导出 HTML 回放
              </button>
              <button
                type="button"
                className="link-btn"
                title="点击快速压缩，或在输入框运行 /compact <保留焦点> 定向压缩"
                disabled={isBusy || turnRunning || compacting || currentSession.messages.length < 4}
                onClick={() => {
                  updateDraft({ error: '' });
                  void compactConversation().catch((error) => updateDraft({ error: (error as Error).message }));
                }}
              >
                {compacting ? '正在压缩…' : '压缩上下文'}
              </button>
            </div>
          </div>
        )}
      </div>
      <HunkApprovalModal
        open={Boolean(reviewPatchText)}
        patchText={reviewPatchText || ''}
        workspaceDir={currentSession?.currentCwd || currentSession?.workspaceDir}
        onClose={() => {
          setReviewPatchText(null);
          setReviewApprovalId(null);
        }}
        onResolveDecisions={
          reviewApprovalId
            ? async (decisions) => {
                const targetId = reviewApprovalId;
                setReviewApprovalId(null);
                setReviewPatchText(null);
                await window.pilotAPI.resolveApproval(targetId, true, { hunkDecisions: decisions });
                flashBanner('✅ 已提交逐块审批决定，代理继续执行…');
              }
            : undefined
        }
        onApplied={(res) => {
          flashBanner(res.summary || `✅ 已应用 ${res.appliedCount} 处改动，拒绝 ${res.rejectedCount} 处`);
          if (res.reworkFeedbackPrompt) {
            updateDraft({ prompt: res.reworkFeedbackPrompt });
            composerInput.current?.focus();
          }
        }}
      />
    </>
  );
}
