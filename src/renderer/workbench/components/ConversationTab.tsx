import React from 'react';
import type {
ExecutionMode
} from '../../../shared/types';
import { ComposerCommands } from './ComposerCommands';
import { ResearchOptionsPanel } from './ResearchOptionsPanel';
import { RichMarkdownView } from './RichMarkdownView';
import { ControlledBrowserBar } from '../ControlledBrowserBar';
import { WorkbenchIcon } from '../WorkbenchIcon';
import { clipboardImageFiles, storePastedImage } from '../../shared/pastedImages';
import type { WorkbenchState } from '../useWorkbenchState';
import { ToolbarButton, describeToolCall } from '../useWorkbenchState';
import { WindowedMessage } from './WindowedMessage';

export default function ConversationTab({ model }: { model: WorkbenchState }) {
  const {
    activePlan, attachments, browserState, chatEndRef, chooseCommand, commandIndex, commandOptions,
    compactConversation, compacting, composerError, composerInput, currentSession, currentSessionId,
    desktopAvailable, execMode, expandedTools, exportReply, flashBanner, handleSend, isBusy,
    isRecordingVoice, latestTurn, pastedImages, pastingImages, presence, promptInput, replayingSkill,
    researchPlan, researchSelection, restorePrompt, runningElsewhere, saveBanner, selectedSkill,
    setActiveArtifact, setCommandIndex, setCommandsDismissed, setCurrentSessionId, setExpandedTools,
    setInspectorTab, setPastingImages, setResearchPlan, setResearchSelection, setSettings,
    setShowInspector, settings, showInspector, toggleVoiceInput, toolbarNavigation, turnNow,
    turnRunning, updateDraft, useSession,
  } = model;

  return (
    <>
      <header className="wb-topbar">
        <div className="topbar-start">
          {toolbarNavigation}
          <div className="topbar-title">
            <span title={currentSession?.title}>{currentSession?.title || '工作台'}</span>
            {saveBanner && <span className="phase-badge" role="status">{saveBanner}</span>}
            {presence.phase !== 'idle' && presence.sessionId === currentSessionId && (
              <span className="phase-badge" title={presence.statusText}>{presence.statusText || presence.phase}</span>
            )}
          </div>
        </div>
        <div className="topbar-actions" role="group" aria-label="窗口工具">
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
      {activePlan.length > 0 && (
        <div className="plan-banner">
          <div className="plan-banner-title">{'📋 任务执行计划 (Codex Plan Tracker)'}</div>
          <div className="plan-steps-row">
            {activePlan.map((step, i) => (
              <span className={`plan-chip ${step.status}`} key={i}>
                {step.status === 'done' ? '✓ ' : step.status === 'in_progress' ? '⏳ ' : '○ '}
                {step.title}
              </span>
            ))}
          </div>
        </div>
      )}
      {turnRunning && presence.swarmWorkers && presence.swarmWorkers.length > 0 && (
        <div
          className="plan-banner"
          style={{
            borderColor: 'rgba(167, 139, 250, 0.45)'
          }}
        >
          <div
            className="plan-banner-title"
            style={{
              color: 'var(--accent-text)'
            }}
          >
            {'🐝 多智能体并行协同集群 ('}
            {presence.swarmWorkers.filter((w) => w.status === 'done').length}
            {'/'}
            {presence.swarmWorkers.length}
            {' 完成 · 桌面宠物同步展示进度条)'}
          </div>
          <div className="plan-steps-row">
            {presence.swarmWorkers.map((w) => (
              <span
                className={`plan-chip ${w.status === 'done' ? 'done' : w.status === 'error' ? 'failed' : 'in_progress'}`}
                key={w.id}
              >
                {w.status === 'done' ? '✓ ' : w.status === 'error' ? '✕ ' : '⏳ '}
                {w.title}
                {' · '}
                {w.stepText}
              </span>
            ))}
          </div>
        </div>
      )}
      {currentSession?.checkpoint && currentSession.messages.some((message) =>
        message.id === currentSession.checkpoint?.assistantMessageId && message.runStatus === 'awaiting_user') && !turnRunning && (
        <section className="takeover-banner" aria-label="需要接管">
          <div role="status">{currentSession.checkpoint.reason || '请协助完成目标界面操作。'}</div>
          {(currentSession.checkpoint.browserTabId || currentSession.checkpoint.takeoverGate?.tabId || currentSession.checkpoint.takeoverGate?.appName) && <button type="button" className="btn btn-ghost" onClick={async () => {
            const result = await window.pilotAPI.reopenCheckpointPage(currentSession.id, currentSession.checkpoint!.assistantMessageId);
            if (!result.ok) flashBanner(result.error);
          }}>唤起目标窗口</button>}
          <button type="button" className="btn btn-primary" onClick={async () => {
            const result = await window.pilotAPI.resumeTask(currentSession.id, currentSession.checkpoint!.assistantMessageId);
            if (!result.ok) flashBanner(result.error);
          }}>我已完成，立即继续</button>
        </section>
      )}
      <div
        className="chat-scroll"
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
        {!currentSession || currentSession.messages.length === 0 ? (
          <div className="empty-hero">
            <h2>今天想处理什么？</h2>
            <p>写下任务，拖入文件，或粘贴截图后提问。</p>
            <div className="starter-grid">
              {[
                ['tasks', '计算结果', '用系统计算器计算 256 × 64，并告诉我结果。'],
                ['settings', '查看系统状态', '用表格整理当前系统音量、外观和前台应用。'],
                ['globe', '总结网页', '打开 Hacker News，概括首页第一条新闻的要点。'],
                ['folder', '梳理工作目录', '列出当前工作目录的主要文件夹，概括各自用途。']
              ].map(([icon, label, hint]) => (
                <button key={label} type="button" className="starter-card" onClick={() => {
                  updateDraft({ prompt: hint });
                  document.querySelector<HTMLTextAreaElement>('.composer-textarea')?.focus();
                }}>
                  <WorkbenchIcon name={icon as 'tasks' | 'settings' | 'globe' | 'folder'} />
                  <span><strong>{label}</strong><span>{hint}</span></span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          currentSession.messages.map((msg, index, history) => (
            <WindowedMessage key={msg.id} defer={history.length > 80 && index < history.length - 12}
              estimate={Math.min(320, 42 + Math.round(msg.content.length / 80) * 19 + (msg.toolCalls?.length ?? 0) * 32)}>
            {() => <>
              {msg.role === 'user' ? (
                <div className="msg-user">
                  <div>{msg.content}</div>
                  {msg.sourceContext && <details><summary>已授权的事件资料</summary><pre>{msg.sourceContext}</pre></details>}
                  {msg.attachments && msg.attachments.length > 0 && (
                    <div className="attach-pills">
                      {msg.attachments.map((p) => (
                        <span className="attach-pill" key={p}>
                          {'📎 '}
                          {p.split(/[\\/]/).pop()?.replace(/^截图-[0-9a-f-]+\.png$/, '剪贴板截图')}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <div className="msg-assistant">
                  {msg.content && (
                    <RichMarkdownView text={msg.content} onOpenPreview={(item) => {
                      setActiveArtifact({ sessionId: currentSession.id, item });
                      setInspectorTab('artifacts');
                      setShowInspector(true);
                    }} />
                  )}
                  {desktopAvailable && msg.content && msg.runStatus !== 'running' && (
                    <button type="button" className="link-btn" onClick={async () => {
                      try {
                        await window.pilotAPI.changeCanvas({ type: 'pin', card: { kind: 'answer', title: currentSession.title,
                          source: '工作台回复', text: msg.content } });
                        flashBanner('已钉入灵感画布。');
                      } catch (error) { flashBanner((error as Error).message); }
                    }}>钉入灵感画布</button>
                  )}
                  {desktopAvailable && Boolean(msg.morningActions?.length) && <div className="chat-artifact-links" aria-label="晨间简报操作">
                    {msg.morningActions?.map((action) => <button type="button" key={action.id} className="btn btn-ghost"
                      disabled={turnRunning} onClick={() => void handleSend(action.prompt)}>{action.label}</button>)}
                  </div>}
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
                  {msg.content && msg.runStatus !== 'running' && desktopAvailable && (
                    <div className="reply-actions" role="group" aria-label="导出回复">
                      <button type="button" className="link-btn" onClick={() => void exportReply(msg.content, 'docx')}>导出 Word</button>
                      <button type="button" className="link-btn" onClick={() => void exportReply(msg.content, 'pdf')}>导出 PDF</button>
                      <button type="button" className="link-btn" onClick={() => void exportReply(msg.content, 'csv')}>导出 CSV</button>
                      <button type="button" className="link-btn" onClick={() => void exportReply(msg.content, 'pptx')}>导出 PPT</button>
                    </div>
                  )}
                  {msg.toolCalls && msg.toolCalls.length > 0 && (
                    <div className="tool-list">
                      {msg.toolCalls.map((tc) => {
                        const open = Boolean(expandedTools[tc.id]);
                        const { badge, summary } = describeToolCall(tc);
                        const statusIcon =
                          tc.status === 'running'
                            ? '⏳'
                            : tc.status === 'awaiting_approval'
                              ? '⚠️'
                              : tc.status === 'error'
                                ? '❌'
                                : '✅';
                        return (
                          <div
                            className={`tool-card ${tc.name === 'desktop_app_control' || tc.name === 'browser_control' || tc.name === 'execute_gui_macro' || tc.name.startsWith('mcp__') || tc.name.startsWith('plugin__') ? 'computer' : ''}`}
                            key={tc.id}
                          >
                            <div
                              className="tool-header"
                              onClick={() =>
                                setExpandedTools((p) => ({
                                  ...p,
                                  [tc.id]: !open
                                }))
                              }
                            >
                              <div
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  minWidth: 0
                                }}
                              >
                                <span
                                  style={{
                                    marginRight: 6
                                  }}
                                >
                                  {statusIcon}
                                </span>
                                <span className="tool-badge-pill">{badge}</span>
                                <span
                                  className="tool-summary-arg"
                                  style={{
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap'
                                  }}
                                >
                                  {summary}
                                </span>
                              </div>
                              <span
                                className="tool-meta"
                                style={{
                                  flexShrink: 0
                                }}
                              >
                                {tc.durationMs !== void 0 ? `${tc.durationMs}ms · ` : ''}
                                {open ? '收起 ▲' : '详情 ▼'}
                              </span>
                            </div>
                            {open && (
                              <div className="tool-body">
                                <div
                                  style={{
                                    color: 'var(--muted)'
                                  }}
                                >
                                  {'调用参数: '}
                                  {JSON.stringify(tc.args, null, 2)}
                                </div>
                                {tc.result && (
                                  <div
                                    style={{
                                      marginTop: 8,
                                      color: 'var(--accent-text)'
                                    }}
                                  >
                                    {'执行返回:'}
                                    <div
                                      style={{
                                        marginTop: 4
                                      }}
                                    >
                                      {tc.result}
                                    </div>
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {desktopAvailable && Boolean(msg.toolCalls?.length) && msg.runStatus !== 'running' && (
                    <div className="turn-recovery">
                      <button type="button" className="link-btn" aria-pressed={Boolean(msg.wrongAction)}
                        onClick={() => void window.pilotAPI.flagWrongAction(currentSession.id, msg.id, !msg.wrongAction)}>
                        {msg.wrongAction ? '取消误操作标注' : '标记误操作'}
                      </button>
                      {msg.wrongAction && !msg.regressionCase && <button type="button" className="link-btn" onClick={async () => {
                        const result = await window.pilotAPI.recordRegression(currentSession.id, msg.id);
                        flashBanner(result.ok ? '已保存匿名回归类别和用例编号。' : result.error);
                      }}>加入匿名回归</button>}
                      {msg.regressionCase && <span className="tier-tag">已加入匿名回归</span>}
                    </div>
                  )}
                  {!turnRunning && msg.runStatus !== 'running' && currentSession.checkpoint?.assistantMessageId === msg.id && (
                    <div className="turn-recovery">
                      {currentSession.checkpoint.browserTabId && currentSession.checkpoint.browserUrl && currentSession.checkpoint.browserProfile && (
                        <button type="button" className="link-btn" onClick={async () => {
                          try {
                            const result = await window.pilotAPI.reopenCheckpointPage(currentSession.id, msg.id);
                            if (!result.ok) flashBanner(result.error);
                          } catch (error) { flashBanner((error as Error).message); }
                        }}>打开检查点网页</button>
                      )}
                      <button type="button" className="btn btn-ghost" onClick={async () => {
                        try {
                          const result = await window.pilotAPI.resumeTask(currentSession.id, msg.id);
                          if (!result.ok) flashBanner(result.error);
                        } catch (error) { flashBanner((error as Error).message); }
                      }}>
                        {msg.runStatus === 'awaiting_user' ? '我已处理，继续任务' : '从检查点继续'}
                      </button>
                    </div>
                  )}
                  {(msg.failed || msg.runStatus === 'stopped') && currentSession.messages[index - 1]?.role === 'user' && (
                    <div className="turn-recovery">
                      <button type="button" className="link-btn" onClick={() => restorePrompt(currentSession.messages[index - 1])}>
                        恢复指令到输入框
                      </button>
                    </div>
                  )}
                  {presence.phase === 'approval_needed' &&
                    presence.pendingApproval &&
                    presence.sessionId === currentSession.id && (
                      <div className="inline-approval">
                        <div>
                          <strong>
                            {'⚠️ '}
                            {presence.pendingApproval.title}
                          </strong>
                          <div
                            style={{
                              fontSize: 12,
                              color: 'var(--secondary)', whiteSpace: 'pre-wrap'
                            }}
                          >
                            {presence.pendingApproval.detail}
                          </div>
                        </div>
                        <div
                          style={{
                            display: 'flex',
                            gap: 8
                          }}
                        >
                          <button
                            type="button"
                            className="btn btn-primary"
                            onClick={() =>
                              window.pilotAPI.resolveApproval(presence.pendingApproval!.id, true)
                            }
                          >
                            {'✅ 批准执行'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger"
                            onClick={() =>
                              window.pilotAPI.resolveApproval(presence.pendingApproval!.id, false)
                            }
                          >
                            {'✕ 拦截'}
                          </button>
                        </div>
                      </div>
                    )}
                </div>
              )}
            </>}
            </WindowedMessage>
          ))
        )}
        <div ref={chatEndRef} />
      </div>
      <div className="composer-wrap">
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
            placeholder={selectedSkill ? '输入要交给该技能的任务…' : '下达任务，或输入 / 查看命令…'}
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
              updateDraft({ prompt: e.target.value });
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
                if (commandOptions.length) chooseCommand(commandOptions[Math.min(commandIndex, commandOptions.length - 1)]);
                else void handleSend();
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
                value={execMode}
                onChange={(e) => updateDraft({ mode: e.target.value as ExecutionMode })}
              >
                <option value="auto">全能操控</option>
                <option value="safe_code">代码与受控浏览器</option>
                <option value="background">后台文件任务</option>
                <option value="deep_research">深度研究</option>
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
            <div>
              {turnRunning && execMode !== 'background' && execMode !== 'deep_research' && !/^\/research\s/i.test(promptInput.trimStart()) ? (
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => window.pilotAPI.stopAgentRun()}
                >
                  {'⏹ 停止执行 (Cmd+.)'}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!desktopAvailable || pastingImages || compacting || Boolean(replayingSkill)}
                  onClick={() => handleSend()}
                >
                  <span>发送</span>
                  <WorkbenchIcon name="send" />
                </button>
              )}
            </div>
          </div>
        </div>
        {composerError && (
          <div className="composer-feedback" role="alert">
            {composerError}
          </div>
        )}
        {currentSession && currentSession.messages.length > 0 && (
          <div className="conversation-usage">
            <div className="usage-numbers" aria-label="Token 用量">
              {latestTurn?.usage && (
                <span
                  title={latestTurn.usage.estimated ? '部分用量由客户端估算' : '服务商返回的用量'}
                >
                  本轮 {latestTurn.usage.estimated ? '约 ' : ''}
                  {latestTurn.usage.promptTokens.toLocaleString()} 输入 /{' '}
                  {latestTurn.usage.completionTokens.toLocaleString()} 输出
                </span>
              )}
              {latestTurn && (turnRunning || latestTurn.durationMs !== undefined) && (
                <span>{((turnRunning ? Math.max(0, turnNow - latestTurn.createdAt) : latestTurn.durationMs ?? 0) / 1000).toFixed(1)} 秒</span>
              )}
              {currentSession.tokenStats && (
                <span>
                  累计 {currentSession.tokenStats.estimated ? '约 ' : ''}
                  {currentSession.tokenStats.totalTokens.toLocaleString()} Token
                </span>
              )}
            </div>
            <button
              type="button"
              className="link-btn"
              disabled={isBusy || compacting || currentSession.messages.length < 4}
              onClick={() => {
                updateDraft({ error: '' });
                void compactConversation().catch((error) => updateDraft({ error: (error as Error).message }));
              }}
            >
              {compacting ? '正在压缩…' : '压缩上下文'}
            </button>
          </div>
        )}
      </div>
    </>
  );
}
