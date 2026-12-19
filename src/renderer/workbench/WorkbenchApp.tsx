import React, { useEffect, useState } from 'react';
import { WorkbenchIcon } from './WorkbenchIcon';
import ConversationTab from './components/ConversationTab';
import { CommandPaletteModal } from './components/CommandPaletteModal';
import type { TranscriptJump } from './components/ChatFind';
import { ActivationGateModal } from './components/ActivationGateModal';
import { useWorkbenchState, navigation } from './useWorkbenchState';

const ParallelBoardTab = React.lazy(() => import('./tabs/ParallelBoardTab'));
const VoiceCompanionTab = React.lazy(() => import('./tabs/VoiceCompanionTab'));
const CanvasStudioTab = React.lazy(() => import('./tabs/CanvasStudioTab'));
const KnowledgeBaseTab = React.lazy(() => import('./tabs/KnowledgeBaseTab'));
const PluginsTab = React.lazy(() => import('./tabs/PluginsTab'));
const PersonalHubRoute = React.lazy(() => import('./tabs/PersonalHubRoute'));
const SkillsRecorderTab = React.lazy(() => import('./tabs/SkillsRecorderTab'));
const PetStudioTab = React.lazy(() => import('./tabs/PetStudioTab'));
const SettingsTab = React.lazy(() => import('./tabs/SettingsTab'));
const SessionInspector = React.lazy(() => import('./components/SessionInspector'));

export const WorkbenchApp: React.FC = () => {
  const model = useWorkbenchState();
  const [palette, setPalette] = useState<'commands' | 'history'>();
  const [jump, setJump] = useState<TranscriptJump>();

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.altKey || e.repeat || !(e.metaKey || e.ctrlKey)) return;
      const mode = e.shiftKey ? 'history' : 'commands';
      if (e.key.toLowerCase() !== (e.shiftKey ? 'f' : 'k')) return;
      if (!palette && document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
      e.preventDefault();
      setPalette(palette === mode ? undefined : mode);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [palette]);

  const {
    activeNav, currentSessionId, desktopAvailable, displays, flashBanner, handleNewSession, isBusy, isUserVoicing,
    micLevel, parallelBoard, parallelGoalSeed, realtimeState, realtimeVadRef, saveBanner, sessions,
    setActiveNav, setCurrentSessionId, setParallelBoard, setParallelGoalSeed, setSessions,
    permissions, setSettings, settings, showInspector, sidebarOpen, toggleRealtimeCompanion, toolbarNavigation,
    totalPluginTools, vadCallbacksRef, workspaceName, workspacePath,
  } = model;

  return (
    <div className={`wb-shell ${activeNav !== 'tasks' || !showInspector ? 'no-inspector' : ''} ${sidebarOpen ? '' : 'sidebar-closed'}`}>
      <aside className="wb-sidebar" id="workbench-sidebar" aria-label="PetPilot 侧栏" hidden={!sidebarOpen}>
        <div className="wb-brand">
          <span className="wb-brand-logo"><WorkbenchIcon name="pet_studio" /></span>
          <span className="wb-brand-title">PetPilot</span>
          <span className={`presence-dot ${isBusy ? 'busy' : ''}`} title={isBusy ? '正在运行' : '空闲'} />
        </div>

        <button type="button" className="new-chat-button sidebar-new-chat" aria-label="新聊天" title="新聊天"
          aria-keyshortcuts={permissions.platform === 'darwin' ? 'Meta+N' : 'Control+N'}
          disabled={!desktopAvailable} onClick={handleNewSession}>
          <WorkbenchIcon name="compose" />
          <span>新聊天</span>
          <kbd aria-hidden="true">{permissions.platform === 'darwin' ? '⌘ N' : 'Ctrl N'}</kbd>
        </button>
        <button type="button" className="new-chat-button sidebar-new-chat" style={{ marginTop: 4, opacity: 0.9 }}
          aria-label="全局命令面板" title="打开全局命令面板（切换模型、沙箱、Worktree、Diff、会话）"
          aria-keyshortcuts={permissions.platform === 'darwin' ? 'Meta+K' : 'Control+K'}
          onClick={() => setPalette('commands')}>
          <WorkbenchIcon name="tasks" />
          <span>命令面板</span>
          <kbd aria-hidden="true">{permissions.platform === 'darwin' ? '⌘ K' : 'Ctrl K'}</kbd>
        </button>

        <nav className="nav-tabs" aria-label="工作台导航">
          {navigation.filter(({ id }) => id !== 'settings').map(({ id, label }) => (
            <button key={id} type="button" className={`nav-tab ${activeNav === id ? 'active' : ''}`}
              aria-current={activeNav === id ? 'page' : undefined} aria-label={label} title={label}
              disabled={!desktopAvailable && id !== 'tasks'}
              onClick={() => setActiveNav(id)}>
              <WorkbenchIcon name={id} />
              <span className="nav-label">{label}</span>
              {id === 'parallel_board' && parallelBoard.tasks.length > 0 && (
                <span className="nav-count">
                  {parallelBoard.runningCount > 0
                    ? `⚡${parallelBoard.runningCount}`
                    : parallelBoard.tasks.length}
                </span>
              )}
              {id === 'voice_companion' && realtimeState.active && (
                <span className="nav-count">LIVE</span>
              )}
              {id === 'plugins' && totalPluginTools > 0 && <span className="nav-count">{totalPluginTools}</span>}
            </button>
          ))}
        </nav>

        <div className="thread-search">
          <span className="thread-list-label" id="thread-list-label">会话</span>
          <button type="button" className="icon-button" aria-label="搜索历史会话"
            aria-keyshortcuts={permissions.platform === 'darwin' ? 'Meta+Shift+F' : 'Control+Shift+F'}
            title={permissions.platform === 'darwin' ? '搜索历史会话 (⇧⌘F)' : '搜索历史会话 (Ctrl+Shift+F)'}
            onClick={() => setPalette('history')}>
            <WorkbenchIcon name="search" />
          </button>
        </div>
        <div className="thread-list" aria-labelledby="thread-list-label">
          {sessions.length === 0 && <span className="thread-empty">暂无会话</span>}
          {sessions.map((sess) => (
            <div key={sess.id} className={`thread-item ${activeNav === 'tasks' && sess.id === currentSessionId ? 'active' : ''}`}>
              <button type="button" className="thread-title" title={sess.title}
                aria-current={activeNav === 'tasks' && sess.id === currentSessionId ? 'true' : undefined}
                onClick={() => { setCurrentSessionId(sess.id); setActiveNav('tasks'); }}>
                {model.savedSessionDrafts.has(sess.id) && <span className="thread-draft-hint">草稿</span>}
                {sess.title}
              </button>
              <button type="button" className="thread-del" aria-label={`删除会话 ${sess.title}`}
                onClick={async () => {
                  if (!await window.pilotAPI.deleteSession(sess.id)) return;
                  model.removeDraft(sess.id);
                  setSessions((prev) => prev.filter((item) => item.id !== sess.id));
                  if (currentSessionId === sess.id) handleNewSession();
                }}>
                <WorkbenchIcon name="close" />
              </button>
            </div>
          ))}
        </div>
        <div className="sidebar-footer">
          <button type="button" className="nav-tab workspace-button" aria-label="切换工作目录" disabled={!desktopAvailable}
            title={`切换工作目录 · ${workspacePath}`} onClick={async () => {
              const updated = await window.pilotAPI.pickWorkspaceDir();
              if (updated) setSettings(updated);
            }}>
            <WorkbenchIcon name="folder" />
            <span className="nav-label">{workspaceName}</span>
          </button>
          <button type="button" className={`nav-tab settings-nav ${activeNav === 'settings' ? 'active' : ''}`}
            aria-current={activeNav === 'settings' ? 'page' : undefined}
            aria-label="设置" title="设置" disabled={!desktopAvailable} onClick={() => setActiveNav('settings')}>
            <WorkbenchIcon name="settings" />
            <span className="nav-label">设置</span>
          </button>
        </div>
      </aside>

      {/* Main Column */}
      <main className="wb-main">
        {activeNav !== 'tasks' && (
          <header className="wb-topbar section-header">
            <div className="topbar-start">
              {toolbarNavigation}
              <h1>{navigation.find((item) => item.id === activeNav)?.label}</h1>
            </div>
            {activeNav === 'settings' && settings && (
              <div className="topbar-actions">
                {saveBanner && <span className="phase-badge" role="status">{saveBanner}</span>}
                <button type="button" className="btn btn-primary" onClick={async () => {
                  try {
                    const saved = await window.pilotAPI.updateSettings({ ai: settings.ai });
                    setSettings(saved);
                    flashBanner('设置已保存');
                  } catch (error) {
                    flashBanner((error as Error).message);
                  }
                }}>保存设置</button>
              </div>
            )}
            {activeNav !== 'settings' && saveBanner && (
              <div className="topbar-actions">
                <span className="phase-badge" role="status">{saveBanner}</span>
              </div>
            )}
          </header>
        )}
        {activeNav === 'parallel_board' && (
          <React.Suspense fallback={<div className="page-scroll">正在加载并行看板…</div>}>
            <ParallelBoardTab
              boardState={parallelBoard}
              setBoardState={setParallelBoard}
              workspaceDir={workspacePath}
              initialGoalSeed={parallelGoalSeed}
              onConsumeGoalSeed={() => setParallelGoalSeed('')}
              flashBanner={flashBanner}
            />
          </React.Suspense>
        )}
        {activeNav === 'voice_companion' && (
          <React.Suspense fallback={<div className="page-scroll">正在加载全双工实时伴读…</div>}>
            <VoiceCompanionTab
              realtimeState={realtimeState}
              micLevel={micLevel}
              isUserVoicing={isUserVoicing}
              displays={displays}
              onToggleSession={() => void toggleRealtimeCompanion()}
              onToggleMute={() => {
                void window.pilotAPI.realtimeUpdateOptions({ muted: !realtimeState.muted });
              }}
              onInterrupt={() => {
                if ('speechSynthesis' in window) window.speechSynthesis.cancel();
                void window.pilotAPI.realtimeInterrupt(false);
              }}
              onFlushNow={() => {
                realtimeVadRef.current?.flushNow(vadCallbacksRef.current);
              }}
              onSendText={async (text) => {
                await window.pilotAPI.realtimeUtteranceText(text);
              }}
              onSendToParallelBoard={(seed) => {
                setParallelGoalSeed(seed);
                setActiveNav('parallel_board');
                flashBanner('🐝 已将实时伴读结论导入并行任务看板');
              }}
              flashBanner={flashBanner}
            />
          </React.Suspense>
        )}
        {activeNav === 'canvas' && (
          <React.Suspense fallback={<div className="page-scroll" role="status">正在载入画布…</div>}><CanvasStudioTab /></React.Suspense>
        )}
        {activeNav === 'tasks' && <ConversationTab model={model} jump={jump} onJumpHandled={() => setJump(undefined)} />}
        {activeNav === 'knowledge_base' && settings && <React.Suspense fallback={<div className="page-scroll" role="status">正在载入…</div>}><KnowledgeBaseTab model={model} /></React.Suspense>}
        {activeNav === 'plugins' && settings && <React.Suspense fallback={<div className="page-scroll" role="status">正在载入…</div>}><PluginsTab model={model} /></React.Suspense>}

        {activeNav === 'memory_cron' && settings && <React.Suspense fallback={<div className="page-scroll" role="status">正在载入…</div>}><PersonalHubRoute model={model} /></React.Suspense>}

        {/* App Skills & Teach-by-Demonstration Recorder Tab */}
        {activeNav === 'app_skills' && settings && <React.Suspense fallback={<div className="page-scroll" role="status">正在载入…</div>}><SkillsRecorderTab model={model} /></React.Suspense>}

        {/* Embedded Pet Studio Tab */}
        {activeNav === 'pet_studio' && settings && <React.Suspense fallback={<div className="page-scroll" role="status">正在载入…</div>}><PetStudioTab model={model} /></React.Suspense>}

        {activeNav === 'settings' && settings && <React.Suspense fallback={<div className="page-scroll" role="status">正在载入…</div>}><SettingsTab model={model} /></React.Suspense>}
      </main>

      {/* Right Multi-Dimensional Inspector (with Time-Machine File Revert!) */}
      {activeNav === 'tasks' && showInspector && <React.Suspense fallback={<div className="page-scroll" role="status">正在载入…</div>}><SessionInspector model={model} /></React.Suspense>}

      <CommandPaletteModal key={palette} open={Boolean(palette)} historyOnly={palette === 'history'}
        onClose={() => setPalette(undefined)} model={model}
        onOpenHit={({ session, target }) => {
          setCurrentSessionId(session.id);
          setActiveNav('tasks');
          setJump({ sessionId: session.id, target });
        }} />
      {desktopAvailable && (
        <ActivationGateModal onActivated={() => {
          flashBanner('设备已激活');
          model.composerInput.current?.focus();
        }} />
      )}
    </div>
  );
};
