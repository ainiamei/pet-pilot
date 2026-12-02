import React, { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentSession,
  AppSettings,
  AppSkillDefinition,
  ClipboardHistoryItem,
  DemoRecorderState,
  ExecutionMode,
  KnowledgeBaseStatus,
  LocalPluginManifest,
  MCPServerRuntimeStatus,
  PetPresenceState,
  SystemPermissions,
  ToolCallEntry,
  UpdaterState
} from '../../shared/types';
import { WavVoiceRecorder } from '../shared/wavRecorder';
import { ArtifactSandboxPane, UnifiedDiffBlock } from './components/InspectorWidgets';
import {
  extractLatestArtifact,
  PreviewArtifact,
  RichMarkdownView
} from './components/RichMarkdownView';

const KnowledgeBaseTab = React.lazy(() => import('./tabs/KnowledgeBaseTab'));
const PluginsTab = React.lazy(() => import('./tabs/PluginsTab'));
const PersonalHubTab = React.lazy(() => import('./tabs/PersonalHubTab'));
const SkillsRecorderTab = React.lazy(() => import('./tabs/SkillsRecorderTab'));
const PetStudioTab = React.lazy(() => import('./tabs/PetStudioTab'));
const SettingsTab = React.lazy(() => import('./tabs/SettingsTab'));

declare global {
  interface Window {
    pilotAPI: any;
    PetCatalog: any;
  }
}

function describeToolCall(tc: ToolCallEntry): { badge: string; summary: string } {
  const a = tc.args || {};
  switch (tc.name) {
    case 'update_plan':
      return {
        badge: '📋 更新计划',
        summary: `共 ${Array.isArray(a.steps) ? a.steps.length : 0} 个执行步骤`
      };
    case 'run_shell':
      return { badge: '💻 终端执行', summary: `$ ${String(a.command || '').slice(0, 68)}` };
    case 'os_script':
      return { badge: '⚡ 系统原生脚本', summary: `${String(a.language || 'script')}` };
    case 'execute_gui_macro':
      return {
        badge: '🚀 快捷键连招宏',
        summary: `${String(a.app || '前台应用')} (${Array.isArray(a.steps) ? a.steps.length : 0} 步连招)`
      };
    case 'browser_control':
      return {
        badge: '🌐 受控浏览器',
        summary: `${String(a.action || '')} ${String(a.url || a.ref || '')}`.trim()
      };
    case 'desktop_app_control':
      return {
        badge: '🎯 桌面语义直控',
        summary: `${String(a.app || '')} · ${String(a.action || '')} ${String(a.selector || '')}`.trim()
      };
    case 'visual_screen_fallback':
      return {
        badge: '👁️ SoM 视觉操控',
        summary: `${String(a.action || '')} ${String(a.target || '')}`.trim()
      };
    case 'read_file':
      return { badge: '📖 读取文件', summary: String(a.path || '') };
    case 'write_file':
      return { badge: '📝 写入文件', summary: String(a.path || '') };
    case 'edit_file':
      return { badge: '✏️ 修改文件', summary: String(a.path || '') };
    case 'find_files':
      return { badge: '🔍 查找文件', summary: String(a.keyword || a.dir || '工作区') };
    case 'grep_search':
      return { badge: '🔎 全文搜索', summary: String(a.query || '') };
    case 'memory_ops':
      return { badge: '🧠 长期记忆', summary: `${String(a.action || '')} ${String(a.content || '').slice(0, 36)}` };
    case 'schedule_automation':
      return { badge: '⏰ 定时值守', summary: `${String(a.action || '')} ${String(a.name || '')}` };
    case 'knowledge_base_search':
      return { badge: '📚 本地知识库检索', summary: String(a.query || '') };
    case 'web_search_and_read':
      return { badge: '🌐 极速联网检索', summary: String(a.query || a.url || '') };
    case 'todo_ops':
      return { badge: '📋 个人待办闹钟', summary: `${String(a.action || '')} ${String(a.title || '')}`.trim() };
    case 'export_office_document':
      return { badge: '📄 导出正式文档', summary: `${String(a.format || '').toUpperCase()} · ${String(a.title || '')}` };
    case 'dispatch_subagents':
      return {
        badge: '🐝 并行子智能体集群',
        summary: `并发派生 ${Array.isArray(a.tasks) ? a.tasks.length : 0} 个子智能体协同工作`
      };
    default:
      if (tc.name.startsWith('mcp__')) {
        return {
          badge: '🔌 MCP 插件',
          summary: tc.name.replace(/^mcp__/, '').replace(/__/g, ' · ')
        };
      }
      if (tc.name.startsWith('plugin__')) {
        return {
          badge: '🧩 本地插件',
          summary: tc.name.replace(/^plugin__/, '').replace(/__/g, ' · ')
        };
      }
      return { badge: `🔧 ${tc.name}`, summary: '' };
  }
}

export const WorkbenchApp: React.FC = () => {
  const [activeNav, setActiveNav] = useState<
    'tasks' | 'knowledge_base' | 'plugins' | 'memory_cron' | 'app_skills' | 'pet_studio' | 'settings'
  >('tasks');
  const [inspectorTab, setInspectorTab] = useState<'preview' | 'semantic' | 'terminal' | 'diffs'>('semantic');
  const [showInspector, setShowInspector] = useState(true);
  const [activeArtifact, setActiveArtifact] = useState<PreviewArtifact | null>(null);

  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [keychainAvailable, setKeychainAvailable] = useState(false);
  const [builtinSkills, setBuiltinSkills] = useState<AppSkillDefinition[]>([]);
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [currentSessionId, setCurrentSessionId] = useState<string>('');
  const [sessionSearch, setSessionSearch] = useState('');
  const [presence, setPresence] = useState<PetPresenceState>({ phase: 'idle', statusText: '' });
  const [permissions, setPermissions] = useState<SystemPermissions>({
    platform: 'darwin',
    accessibility: false,
    screenRecording: false
  });

  const [promptInput, setPromptInput] = useState('');
  const [attachments, setAttachments] = useState<string[]>([]);
  const [execMode, setExecMode] = useState<ExecutionMode>('auto');
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [saveBanner, setSaveBanner] = useState('');
  const [isRecordingVoice, setIsRecordingVoice] = useState(false);
  const [isCompacting, setIsCompacting] = useState(false);

  const [pluginState, setPluginState] = useState<{
    mcpStatuses: MCPServerRuntimeStatus[];
    localPlugins: LocalPluginManifest[];
    featuredMcp: any[];
    pluginsDir: string;
  }>({ mcpStatuses: [], localPlugins: [], featuredMcp: [], pluginsDir: '' });

  const [kbStatus, setKbStatus] = useState<KnowledgeBaseStatus>({
    sources: [],
    totalDocs: 0,
    totalChunks: 0,
    vectorCount: 0,
    indexing: false
  });

  const [demoState, setDemoState] = useState<DemoRecorderState>({
    recording: false,
    events: []
  });

  const [updaterState, setUpdaterState] = useState<UpdaterState>({
    currentVersion: '1.0.0',
    platformArch: 'darwin-arm64',
    checking: false,
    updateAvailable: false,
    statusMessage: ''
  });

  const [clipboardHistory, setClipboardHistory] = useState<ClipboardHistoryItem[]>([]);

  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const voiceRecRef = useRef<WavVoiceRecorder | null>(null);

  useEffect(() => {
    window.pilotAPI?.getInitState().then((init: any) => {
      if (init.settings) setSettings(init.settings);
      if (typeof init.keychainAvailable === 'boolean') setKeychainAvailable(init.keychainAvailable);
      if (Array.isArray(init.builtinSkills)) setBuiltinSkills(init.builtinSkills);
      if (Array.isArray(init.sessions)) {
        setSessions(init.sessions);
        if (init.sessions[0]) setCurrentSessionId(init.sessions[0].id);
      }
      if (init.permissions) setPermissions(init.permissions);
      if (init.pluginState) setPluginState(init.pluginState);
      if (init.kbStatus) setKbStatus(init.kbStatus);
      if (init.demoState) setDemoState(init.demoState);
      if (init.updaterState) setUpdaterState(init.updaterState);
      if (Array.isArray(init.clipboardHistory)) setClipboardHistory(init.clipboardHistory);
    });

    const unsubPresence = window.pilotAPI?.onPresenceUpdate((p: PetPresenceState) => {
      setPresence(p);
      if (p.sessionId) setCurrentSessionId(p.sessionId);
    });

    const unsubSession = window.pilotAPI?.onSessionUpdate((updated: AgentSession) => {
      setSessions((prev) => {
        const idx = prev.findIndex((s) => s.id === updated.id);
        if (idx >= 0) {
          const copy = [...prev];
          copy[idx] = updated;
          return copy;
        }
        return [updated, ...prev];
      });
      setCurrentSessionId((cur) => cur || updated.id);

      const lastMsg = updated.messages.at(-1);
      if (lastMsg?.role === 'assistant' && lastMsg.content) {
        const detected = extractLatestArtifact(lastMsg.content);
        if (detected) {
          setActiveArtifact(detected);
        }
      }
    });

    const unsubSettings = window.pilotAPI?.onSettingsUpdate((next: AppSettings) => {
      setSettings(next);
    });

    const unsubPlugins = window.pilotAPI?.onPluginsUpdate((ps: any) => {
      if (ps) setPluginState(ps);
    });

    const unsubKb = window.pilotAPI?.onKbUpdate((st: KnowledgeBaseStatus) => {
      if (st) setKbStatus(st);
    });

    const unsubDemo = window.pilotAPI?.onDemoUpdate((st: DemoRecorderState) => {
      if (st) setDemoState(st);
    });

    const unsubClip = window.pilotAPI?.onClipboardUpdate((items: ClipboardHistoryItem[]) => {
      if (Array.isArray(items)) setClipboardHistory(items);
    });

    const unsubCmd = window.pilotAPI?.onPetCommand((cmd: any) => {
      if (cmd?.type === 'switchWorkbenchTab' && cmd.tab) {
        setActiveNav(cmd.tab);
        if (cmd.sessionId) setCurrentSessionId(cmd.sessionId);
      }
    });

    return () => {
      unsubPresence?.();
      unsubSession?.();
      unsubSettings?.();
      unsubPlugins?.();
      unsubKb?.();
      unsubDemo?.();
      unsubClip?.();
      unsubCmd?.();
    };
  }, []);

  const currentSession = sessions.find((s) => s.id === currentSessionId) || null;

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [currentSession?.messages.length, currentSession?.messages.at(-1)?.content]);

  // Full-text session filter (searches both session title and message history!)
  const filteredSessions = useMemo(() => {
    const q = sessionSearch.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.messages.some((m) => (m.content || '').toLowerCase().includes(q))
    );
  }, [sessions, sessionSearch]);

  const isBusy = ['planning', 'coding', 'browsing', 'computer_use', 'approval_needed'].includes(
    presence.phase
  );

  const flashBanner = (msg: string) => {
    setSaveBanner(msg);
    setTimeout(() => setSaveBanner(''), 2800);
  };

  const toggleVoiceInput = async () => {
    if (!voiceRecRef.current) {
      voiceRecRef.current = new WavVoiceRecorder();
    }
    const rec = voiceRecRef.current;
    if (rec.isRecording()) {
      setIsRecordingVoice(false);
      flashBanner('🎧 正在端侧离线转写你的语音…');
      const wavB64 = await rec.stopAndEncodeWavBase64();
      if (!wavB64) return;
      const res = await window.pilotAPI?.transcribeAudio(wavB64);
      if (res?.ok && res.text) {
        setPromptInput((prev) => (prev ? `${prev} ${res.text}` : res.text));
        flashBanner(`✅ 语音识别完成 (${res.engine || 'offline'})`);
      } else {
        flashBanner(`⚠️ ${res?.error || '未识别到清晰人声'}`);
      }
      return;
    }

    try {
      await rec.start();
      setIsRecordingVoice(true);
      flashBanner('🎙️ 正在录音，说完再次点击「聆听中…」即可离线转写');
    } catch {
      flashBanner('⚠️ 无法开启麦克风，请在系统隐私设置中允许麦克风权限');
    }
  };

  const handleSend = async (overridePrompt?: string) => {
    const text = (overridePrompt ?? promptInput).trim();
    if (!text) return;
    if (!overridePrompt) setPromptInput('');
    const attachCopy = [...attachments];
    setAttachments([]);

    let targetId = currentSessionId;
    if (!targetId) {
      const created: AgentSession = await window.pilotAPI.createSession(text.slice(0, 24));
      targetId = created.id;
      setSessions((prev) => [created, ...prev]);
      setCurrentSessionId(targetId);
    }

    await window.pilotAPI.sendAgentPrompt({
      sessionId: targetId,
      prompt: text,
      attachments: attachCopy.length ? attachCopy : undefined,
      mode: execMode
    });
  };

  const handleNewSession = async () => {
    const created: AgentSession = await window.pilotAPI.createSession('新助手任务');
    setSessions((prev) => [created, ...prev]);
    setCurrentSessionId(created.id);
    setActiveNav('tasks');
  };

  const handleJumpAsk = (prompt: string) => {
    setActiveNav('tasks');
    handleSend(prompt);
  };

  const handleExportReply = async (markdown: string, format: 'docx' | 'pdf' | 'csv') => {
    const res = await window.pilotAPI?.exportDocument({
      title: currentSession?.title || '灵爪助手分析报告',
      markdown,
      format
    });
    if (res?.ok) {
      flashBanner(`📄 已导出 ${format.toUpperCase()} 至 ${res.filePath.split(/[\\/]/).pop()}`);
    } else if (res?.error) {
      flashBanner(`⚠️ 导出失败：${res.error}`);
    }
  };

  const activePlan = currentSession?.plan || presence.plan || [];
  const activeMcpToolCount = pluginState.mcpStatuses
    .filter((s) => s.status === 'connected')
    .reduce((acc, s) => acc + (s.tools?.length || 0), 0);
  const activeLocalToolCount = pluginState.localPlugins
    .filter((p) => p.enabled)
    .reduce((acc, p) => acc + (p.tools?.length || 0), 0);
  const totalPluginTools = activeMcpToolCount + activeLocalToolCount;

  const tierLabelMap: Record<string, string> = {
    tier1_os_script: '⚡ 第1层：系统脚本 / 快捷键宏直控',
    tier2_browser_dom: '🌐 第2层：全穿透浏览器 @b 语义 DOM',
    tier3_ax_press: '🎯 第3层：免鼠标 AXPress 桌面语义树',
    tier4_vision: '👁️ 第4层：SoM 精密标尺与悬停视觉'
  };

  return (
    <div className={`wb-shell ${activeNav !== 'tasks' || !showInspector ? 'no-inspector' : ''}`}>
      {/* Left Sidebar */}
      <aside className="wb-sidebar">
        <div className="wb-brand">
          <div className="wb-brand-left">
            <span className="wb-brand-logo">🐾</span>
            <div>
              <div className="wb-brand-title">PetPilot 灵爪</div>
              <div className="wb-brand-sub">宠助一体 · 全能超级助手</div>
            </div>
          </div>
          <span className={`presence-dot ${isBusy ? 'busy' : ''}`} title={presence.phase} />
        </div>

        {settings?.pet.ghostMode && (
          <button
            type="button"
            className="btn btn-primary"
            style={{
              width: '100%',
              marginBottom: 10,
              background: 'linear-gradient(135deg, #f59e0b, #ea580c)',
              color: '#fff',
              fontWeight: 700
            }}
            onClick={async () => {
              const next = await window.pilotAPI.updateSettings({
                pet: { ...settings.pet, ghostMode: false }
              });
              setSettings(next);
              flashBanner('👻 已关闭幽灵穿透模式，桌面宠物恢复点击互动！');
            }}
          >
            👻 幽灵穿透中 · 点击恢复互动
          </button>
        )}

        <div className="ws-box">
          <div className="ws-label">
            <span>📂 工作目录</span>
            <button
              type="button"
              className="link-btn"
              onClick={async () => {
                const updated = await window.pilotAPI.pickWorkspaceDir();
                if (updated) setSettings(updated);
              }}
            >
              切换
            </button>
          </div>
          <div className="ws-path" title={currentSession?.currentCwd || settings?.workspaceDir}>
            {currentSession?.currentCwd || settings?.workspaceDir || '~'}
          </div>
        </div>

        <div className="nav-tabs">
          <button
            type="button"
            className={`nav-tab ${activeNav === 'tasks' ? 'active' : ''}`}
            onClick={() => setActiveNav('tasks')}
          >
            <span>⚡</span> 任务工作台 (Codex)
          </button>
          <button
            type="button"
            className={`nav-tab ${activeNav === 'knowledge_base' ? 'active' : ''}`}
            onClick={() => setActiveNav('knowledge_base')}
          >
            <span>📚</span> 本地个人知识库 ({kbStatus.totalChunks})
          </button>
          <button
            type="button"
            className={`nav-tab ${activeNav === 'plugins' ? 'active' : ''}`}
            onClick={() => setActiveNav('plugins')}
          >
            <span>🔌</span> 插件与 MCP 市场 ({totalPluginTools})
          </button>
          <button
            type="button"
            className={`nav-tab ${activeNav === 'memory_cron' ? 'active' : ''}`}
            onClick={() => setActiveNav('memory_cron')}
          >
            <span>🧠</span> 待办、记忆与百宝箱 ({(settings?.todos || []).filter((t) => !t.done).length})
          </button>
          <button
            type="button"
            className={`nav-tab ${activeNav === 'app_skills' ? 'active' : ''}`}
            onClick={() => setActiveNav('app_skills')}
          >
            <span>🎬</span> 软件技能与操作录制
          </button>
          <button
            type="button"
            className={`nav-tab ${activeNav === 'pet_studio' ? 'active' : ''}`}
            onClick={() => setActiveNav('pet_studio')}
          >
            <span>🎨</span> 桌面宠物工坊
          </button>
          <button
            type="button"
            className={`nav-tab ${activeNav === 'settings' ? 'active' : ''}`}
            onClick={() => {
              setActiveNav('settings');
              window.pilotAPI?.checkPermissions().then((p: any) => p && setPermissions(p));
            }}
          >
            <span>⚙️</span> 模型、钥匙串与权限
          </button>
        </div>

        <button type="button" className="new-thread-btn" onClick={handleNewSession}>
          ＋ 新建助手任务线程
        </button>

        {/* Full-Text Session History Search */}
        <input
          type="text"
          placeholder="🔍 搜索历史会话标题或内容…"
          value={sessionSearch}
          onChange={(e) => setSessionSearch(e.target.value)}
          style={{
            marginBottom: 6,
            padding: '6px 10px',
            fontSize: 11.5,
            borderRadius: 8,
            background: '#0b1120',
            border: '1px solid rgba(148,163,184,0.18)',
            color: '#e2e8f0'
          }}
        />

        <div className="thread-list">
          {filteredSessions.map((sess) => (
            <div
              key={sess.id}
              className={`thread-item ${sess.id === currentSessionId ? 'active' : ''}`}
              onClick={() => {
                setCurrentSessionId(sess.id);
                setActiveNav('tasks');
              }}
            >
              <span className="thread-title">💬 {sess.title}</span>
              <button
                type="button"
                className="thread-del"
                onClick={(e) => {
                  e.stopPropagation();
                  window.pilotAPI.deleteSession(sess.id);
                  setSessions((prev) => prev.filter((x) => x.id !== sess.id));
                  if (currentSessionId === sess.id) setCurrentSessionId('');
                }}
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      </aside>

      {/* Main Column */}
      <main className="wb-main">
        {activeNav === 'tasks' && (
          <>
            <header className="wb-topbar">
              <div className="topbar-title">
                <span>{currentSession?.title || '灵爪超级助手工作台'}</span>
                {currentSession?.tokenStats && (
                  <span
                    className="tier-tag"
                    title={`输入 ${currentSession.tokenStats.promptTokens} / 输出 ${currentSession.tokenStats.completionTokens} Tokens`}
                  >
                    ⚡ {currentSession.tokenStats.totalTokens.toLocaleString()} Tokens
                    {currentSession.tokenStats.compactedCount
                      ? ` · 已浓缩x${currentSession.tokenStats.compactedCount}`
                      : ''}
                  </span>
                )}
                {saveBanner && <span className="phase-badge">{saveBanner}</span>}
                {presence.phase !== 'idle' && (
                  <span className="phase-badge">{presence.statusText || presence.phase}</span>
                )}
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                {currentSession && currentSession.messages.length >= 4 && (
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={isCompacting || isBusy}
                    onClick={async () => {
                      setIsCompacting(true);
                      await window.pilotAPI.compactSession(currentSession.id);
                      setIsCompacting(false);
                      flashBanner('🧹 已将早期对话浓缩为高密度滚动摘要！');
                    }}
                  >
                    {isCompacting ? '⏳ 浓缩中…' : '🧹 浓缩上下文'}
                  </button>
                )}
                {settings?.pet.ghostMode && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ background: '#ea580c' }}
                    onClick={async () => {
                      const next = await window.pilotAPI.updateSettings({
                        pet: { ...settings.pet, ghostMode: false }
                      });
                      setSettings(next);
                      flashBanner('👻 已退出幽灵穿透模式');
                    }}
                  >
                    👻 恢复宠物点击
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => window.pilotAPI.openControlledBrowser()}
                >
                  🌐 受控浏览器
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => setShowInspector((v) => !v)}
                >
                  {showInspector ? '隐藏检视器' : '展开检视器'}
                </button>
              </div>
            </header>

            {activePlan.length > 0 && (
              <div className="plan-banner">
                <div className="plan-banner-title">📋 任务执行计划 (Codex Plan Tracker)</div>
                <div className="plan-steps-row">
                  {activePlan.map((step, i) => (
                    <span key={i} className={`plan-chip ${step.status}`}>
                      {step.status === 'done'
                        ? '✓ '
                        : step.status === 'in_progress'
                          ? '⏳ '
                          : '○ '}
                      {step.title}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {presence.swarmWorkers && presence.swarmWorkers.length > 0 && (
              <div className="plan-banner" style={{ borderColor: 'rgba(167, 139, 250, 0.45)' }}>
                <div className="plan-banner-title" style={{ color: '#ddd6fe' }}>
                  🐝 多智能体并行协同集群 ({presence.swarmWorkers.filter((w) => w.status === 'done').length}/
                  {presence.swarmWorkers.length} 完成)
                </div>
                <div className="plan-steps-row">
                  {presence.swarmWorkers.map((w) => (
                    <span
                      key={w.id}
                      className={`plan-chip ${
                        w.status === 'done' ? 'done' : w.status === 'error' ? 'failed' : 'in_progress'
                      }`}
                    >
                      {w.status === 'done' ? '✓ ' : w.status === 'error' ? '✕ ' : '⏳ '}
                      {w.title} · {w.stepText}
                    </span>
                  ))}
                </div>
              </div>
            )}

            <div
              className="chat-scroll"
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const dropped = Array.from(e.dataTransfer.files)
                  .map((f) => window.pilotAPI.getFilePath(f))
                  .filter(Boolean);
                if (dropped.length) setAttachments((prev) => [...prev, ...dropped]);
              }}
            >
              {!currentSession || currentSession.messages.length === 0 ? (
                <div className="empty-hero">
                  <h2>🐾 四层语义优先 · 全能个人超级助手</h2>
                  <p>
                    融合免截图 AXPress 桌面直控、跨框架浏览器、本地知识库 RAG、Artifacts 实时预览、一键导出 Word/PDF/Excel 与多智能体并行协同。
                  </p>
                  <div className="starter-grid">
                    <div
                      className="starter-card"
                      onClick={() =>
                        handleSend(
                          '请为我生成一个包含可交互图表与筛选卡片的「个人月度效率与任务统计看板」单页 HTML 代码块，方便我在右侧预览舱直接运行体验'
                        )
                      }
                    >
                      <strong>🎨 Artifacts 实时交互预览舱</strong>
                      <span>生成的 HTML 数据看板、SVG 图形或 Mermaid 架构图可一键在右侧沙盒运行并导出文件</span>
                    </div>
                    <div
                      className="starter-card"
                      onClick={() =>
                        handleSend(
                          '请使用 desktop_app_control 启动系统计算器（Calculator），免鼠标点击计算 256 × 64，并用对比表格汇报（方便我一键导出为 Word/Excel）'
                        )
                      }
                    >
                      <strong>🎯 免截图 AXPress 秒控软件 + 导出文档</strong>
                      <span>不抢占物理鼠标直控应用，回复底部支持一键直出 Word / PDF / Excel 正式文档</span>
                    </div>
                    <div
                      className="starter-card"
                      onClick={() =>
                        handleSend(
                          '请调用 web_search_and_read 极速搜索今日最新科技热点，提炼前 5 条核心动态并附来源链接'
                        )
                      }
                    >
                      <strong>🌐 毫秒级联网检索与资讯提炼</strong>
                      <span>免弹窗极速搜索实时网页并清洗正文，查资料与写报告一气呵成</span>
                    </div>
                    <div
                      className="starter-card"
                      onClick={() =>
                        handleSend(
                          '请调用 dispatch_subagents 派生 3 个并行子智能体，同时完成：(1) 检查本机网络信息，(2) 盘点当前工作区目录，(3) 汇总一份系统体检对比表'
                        )
                      }
                    >
                      <strong>🐝 多智能体并行协同集群 (Sub-Agents)</strong>
                      <span>并发派生多个后台子智能体（支持 Git Worktree 隔离），桌宠同步展示进度条</span>
                    </div>
                  </div>
                </div>
              ) : (
                currentSession.messages.map((msg) => (
                  <div key={msg.id} className="msg-block">
                    {msg.role === 'user' ? (
                      <div className="msg-user">
                        <div>{msg.content}</div>
                        {msg.attachments && msg.attachments.length > 0 && (
                          <div className="attach-pills">
                            {msg.attachments.map((p) => (
                              <span key={p} className="attach-pill">
                                📎 {p.split(/[\\/]/).pop()}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="msg-assistant">
                        {msg.content && (
                          <RichMarkdownView
                            text={msg.content}
                            onOpenPreview={(art) => {
                              setActiveArtifact(art);
                              setShowInspector(true);
                              setInspectorTab('preview');
                            }}
                          />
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
                                  key={tc.id}
                                  className={`tool-card ${
                                    tc.name === 'desktop_app_control' ||
                                    tc.name === 'browser_control' ||
                                    tc.name === 'execute_gui_macro' ||
                                    tc.name.startsWith('mcp__') ||
                                    tc.name.startsWith('plugin__')
                                      ? 'computer'
                                      : ''
                                  }`}
                                >
                                  <div
                                    className="tool-header"
                                    onClick={() =>
                                      setExpandedTools((p) => ({ ...p, [tc.id]: !open }))
                                    }
                                  >
                                    <div style={{ display: 'flex', alignItems: 'center', minWidth: 0 }}>
                                      <span style={{ marginRight: 6 }}>{statusIcon}</span>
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
                                    <span className="tool-meta" style={{ flexShrink: 0 }}>
                                      {tc.durationMs !== undefined ? `${tc.durationMs}ms · ` : ''}
                                      {open ? '收起 ▲' : '详情 ▼'}
                                    </span>
                                  </div>
                                  {open && (
                                    <div className="tool-body">
                                      <div style={{ color: '#94a3b8' }}>
                                        调用参数: {JSON.stringify(tc.args, null, 2)}
                                      </div>
                                      {tc.result && (
                                        <div style={{ marginTop: 8, color: '#93c5fd' }}>
                                          执行返回:
                                          <div style={{ marginTop: 4 }}>{tc.result}</div>
                                        </div>
                                      )}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}

                        {/* One-Click Office Document Export Bar */}
                        {msg.content && msg.content.trim().length > 20 && (
                          <div
                            style={{
                              display: 'flex',
                              gap: 10,
                              marginTop: 8,
                              paddingTop: 6,
                              borderTop: '1px solid rgba(148,163,184,0.12)',
                              fontSize: 11.5
                            }}
                          >
                            <button
                              type="button"
                              className="link-btn"
                              onClick={() => handleExportReply(msg.content, 'docx')}
                            >
                              📄 导出 Word (.docx)
                            </button>
                            <button
                              type="button"
                              className="link-btn"
                              onClick={() => handleExportReply(msg.content, 'pdf')}
                            >
                              📑 导出 PDF
                            </button>
                            {msg.content.includes('|') && (
                              <button
                                type="button"
                                className="link-btn"
                                onClick={() => handleExportReply(msg.content, 'csv')}
                              >
                                📊 导出 Excel (.csv)
                              </button>
                            )}
                          </div>
                        )}

                        {presence.phase === 'approval_needed' &&
                          presence.pendingApproval &&
                          presence.sessionId === currentSession.id && (
                            <div className="inline-approval">
                              <div>
                                <strong>⚠️ {presence.pendingApproval.title}</strong>
                                <div style={{ fontSize: 12, color: '#cbd5e1' }}>
                                  {presence.pendingApproval.detail}
                                </div>
                              </div>
                              <div style={{ display: 'flex', gap: 8 }}>
                                <button
                                  type="button"
                                  className="btn btn-primary"
                                  onClick={() =>
                                    window.pilotAPI.resolveApproval(
                                      presence.pendingApproval!.id,
                                      true
                                    )
                                  }
                                >
                                  ✅ 批准执行
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-danger"
                                  onClick={() =>
                                    window.pilotAPI.resolveApproval(
                                      presence.pendingApproval!.id,
                                      false
                                    )
                                  }
                                >
                                  ✕ 拦截
                                </button>
                              </div>
                            </div>
                          )}
                      </div>
                    )}
                  </div>
                ))
              )}
              <div ref={chatEndRef} />
            </div>

            {/* Bottom Composer */}
            <div className="composer-wrap">
              <div className="composer-box">
                {attachments.length > 0 && (
                  <div className="attach-pills" style={{ marginBottom: 6 }}>
                    {attachments.map((p, idx) => (
                      <span key={p + idx} className="attach-pill">
                        📎 {p.split(/[\\/]/).pop()}{' '}
                        <strong
                          style={{ cursor: 'pointer', marginLeft: 4 }}
                          onClick={() =>
                            setAttachments((prev) => prev.filter((_, i) => i !== idx))
                          }
                        >
                          ×
                        </strong>
                      </span>
                    ))}
                  </div>
                )}
                <textarea
                  className="composer-textarea"
                  placeholder="下达任意电脑或日常助理任务（支持 Cmd/Ctrl+V 直接粘贴截图看图问答、拖入文件、Option+V 离线语音、设提醒与联网检索）…"
                  value={promptInput}
                  onChange={(e) => setPromptInput(e.target.value)}
                  onPaste={(e) => {
                    const items = Array.from(e.clipboardData?.items || []);
                    for (const item of items) {
                      if (item.type.startsWith('image/')) {
                        const blob = item.getAsFile();
                        if (!blob) continue;
                        e.preventDefault();
                        const reader = new FileReader();
                        reader.onload = async (ev) => {
                          const dataUrl = ev.target?.result;
                          if (typeof dataUrl !== 'string') return;
                          const saved = await window.pilotAPI?.savePastedImage(dataUrl);
                          if (saved?.ok && saved.filePath) {
                            setAttachments((prev) => [...prev, saved.filePath]);
                            flashBanner('🖼️ 已粘贴剪贴板截图，发送后将自动调用多模态视觉引擎看图解答！');
                          }
                        };
                        reader.readAsDataURL(blob);
                      }
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      handleSend();
                    }
                  }}
                />
                <div className="composer-bar">
                  <div className="composer-left">
                    <select
                      className="mode-select"
                      value={execMode}
                      onChange={(e) => setExecMode(e.target.value as ExecutionMode)}
                    >
                      <option value="auto">🚀 全能语义操控模式（四层引擎全开）</option>
                      <option value="safe_code">🛡️ 纯代码文件与受控浏览器模式</option>
                    </select>
                    <button
                      type="button"
                      className={`btn btn-ghost mic-btn ${isRecordingVoice ? 'recording' : ''}`}
                      onClick={toggleVoiceInput}
                    >
                      {isRecordingVoice ? '🎙️ 聆听中…' : '🎙️ 语音'}
                    </button>
                  </div>
                  <div>
                    {isBusy ? (
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => window.pilotAPI.stopAgentRun()}
                      >
                        ⏹ 停止执行 (Cmd+.)
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => handleSend()}
                      >
                        发送执行 ➤
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </>
        )}

        {/* Lazy-Loaded Secondary Feature Tabs */}
        {activeNav !== 'tasks' && settings && (
          <Suspense
            fallback={
              <div className="page-scroll" style={{ color: '#94a3b8', padding: 24 }}>
                ⏳ 正在按需加载模块…
              </div>
            }
          >
            {activeNav === 'knowledge_base' && (
              <KnowledgeBaseTab
                settings={settings}
                currentCwd={currentSession?.currentCwd}
                kbStatus={kbStatus}
                setKbStatus={setKbStatus}
                flashBanner={flashBanner}
                onJumpAsk={handleJumpAsk}
              />
            )}
            {activeNav === 'plugins' && (
              <PluginsTab
                settings={settings}
                setSettings={setSettings}
                pluginState={pluginState}
                setPluginState={setPluginState}
                saveBanner={saveBanner}
                flashBanner={flashBanner}
                onJumpAsk={handleJumpAsk}
              />
            )}
            {activeNav === 'memory_cron' && (
              <PersonalHubTab
                settings={settings}
                setSettings={setSettings}
                clipboardHistory={clipboardHistory}
                setClipboardHistory={setClipboardHistory}
                flashBanner={flashBanner}
                onJumpAsk={handleJumpAsk}
              />
            )}
            {activeNav === 'app_skills' && (
              <SkillsRecorderTab
                settings={settings}
                setSettings={setSettings}
                builtinSkills={builtinSkills}
                demoState={demoState}
                setDemoState={setDemoState}
                permissions={permissions}
                flashBanner={flashBanner}
              />
            )}
            {activeNav === 'pet_studio' && (
              <PetStudioTab
                settings={settings}
                setSettings={setSettings}
                flashBanner={flashBanner}
              />
            )}
            {activeNav === 'settings' && (
              <SettingsTab
                settings={settings}
                setSettings={setSettings}
                permissions={permissions}
                setPermissions={setPermissions}
                updaterState={updaterState}
                setUpdaterState={setUpdaterState}
                keychainAvailable={keychainAvailable}
                saveBanner={saveBanner}
                flashBanner={flashBanner}
              />
            )}
          </Suspense>
        )}
      </main>

      {/* Right Multi-Dimensional Inspector (Artifacts Preview + Semantic + Terminal + Red/Green Time-Machine Diff!) */}
      {activeNav === 'tasks' && showInspector && (
        <aside className="wb-inspector">
          <div className="insp-tabs">
            <button
              type="button"
              className={`insp-tab ${inspectorTab === 'preview' ? 'active' : ''}`}
              onClick={() => setInspectorTab('preview')}
            >
              🎨 预览舱 {activeArtifact ? '●' : ''}
            </button>
            <button
              type="button"
              className={`insp-tab ${inspectorTab === 'semantic' ? 'active' : ''}`}
              onClick={() => setInspectorTab('semantic')}
            >
              🧭 语义 ({currentSession?.screenActions.length || 0})
            </button>
            <button
              type="button"
              className={`insp-tab ${inspectorTab === 'terminal' ? 'active' : ''}`}
              onClick={() => setInspectorTab('terminal')}
            >
              💻 终端 ({currentSession?.terminalLogs?.length || 0})
            </button>
            <button
              type="button"
              className={`insp-tab ${inspectorTab === 'diffs' ? 'active' : ''}`}
              onClick={() => setInspectorTab('diffs')}
            >
              ⏪ Diff ({currentSession?.fileDiffs.length || 0})
            </button>
          </div>

          <div className="insp-body">
            {inspectorTab === 'preview' && (
              <ArtifactSandboxPane artifact={activeArtifact} onNotify={flashBanner} />
            )}

            {inspectorTab === 'semantic' &&
              (!currentSession || currentSession.screenActions.length === 0 ? (
                <div style={{ color: '#64748b', textAlign: 'center', marginTop: 40, fontSize: 12 }}>
                  实时展示系统脚本、浏览器 `@b` DOM 树、桌面 `@u` 无障碍树及 SoM 标尺轨迹 🧭
                </div>
              ) : (
                currentSession.screenActions.map((act) => (
                  <div key={act.id} className="shot-card">
                    {act.screenshotDataUrl && (
                      <div className="shot-img-wrap">
                        <img src={act.screenshotDataUrl} alt={act.description} />
                      </div>
                    )}
                    <div className="shot-caption">
                      <div className="tier-tag">{tierLabelMap[act.tier] || act.tier}</div>
                      <div style={{ fontWeight: 600 }}>{act.description}</div>
                      {act.semanticDump && <pre className="semantic-pre">{act.semanticDump}</pre>}
                    </div>
                  </div>
                ))
              ))}

            {inspectorTab === 'terminal' &&
              (!currentSession?.terminalLogs || currentSession.terminalLogs.length === 0 ? (
                <div style={{ color: '#64748b', textAlign: 'center', marginTop: 40, fontSize: 12 }}>
                  有状态终端执行的每条命令与输出将实时记录在此 💻
                </div>
              ) : (
                currentSession.terminalLogs.map((log) => (
                  <div key={log.id} className="shot-card" style={{ padding: 10 }}>
                    <div style={{ fontSize: 11, color: '#38bdf8', fontFamily: 'monospace' }}>
                      $ {log.command}
                    </div>
                    <div style={{ fontSize: 10.5, color: '#64748b', marginTop: 2 }}>
                      cwd: {log.cwd} · exit {log.exitCode} · {log.durationMs}ms
                      {log.sandboxed ? ' · 🛡️沙箱保护' : ''}
                    </div>
                    <pre className="semantic-pre">{log.output}</pre>
                  </div>
                ))
              ))}

            {inspectorTab === 'diffs' &&
              (!currentSession || currentSession.fileDiffs.length === 0 ? (
                <div style={{ color: '#64748b', textAlign: 'center', marginTop: 40, fontSize: 12 }}>
                  AI 修改的文件将在此展示红绿 `+ / -` 行级代码对比，并支持一键时光机无损还原 ⏪
                </div>
              ) : (
                currentSession.fileDiffs.map((d) => (
                  <div key={d.id} className="shot-card" style={{ padding: 10 }}>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 6
                      }}
                    >
                      <div
                        style={{
                          fontWeight: 700,
                          fontSize: 11.5,
                          color: '#93c5fd',
                          wordBreak: 'break-all'
                        }}
                      >
                        📄 {d.filePath.split(/[\\/]/).pop()}
                      </div>
                      {d.reverted ? (
                        <span style={{ fontSize: 11, color: '#fca5a5' }}>已回滚 ✓</span>
                      ) : (
                        d.snapshotId && (
                          <button
                            type="button"
                            className="btn btn-ghost"
                            style={{ padding: '2px 8px', fontSize: 11 }}
                            onClick={async () => {
                              const res = await window.pilotAPI.revertFileSnapshot(
                                currentSession.id,
                                d.id
                              );
                              flashBanner(res?.message || '已执行回滚');
                            }}
                          >
                            ⏪ 一键回滚
                          </button>
                        )
                      )}
                    </div>
                    <div style={{ fontSize: 10.5, color: '#64748b', marginTop: 2 }}>
                      {d.filePath}
                    </div>
                    <UnifiedDiffBlock before={d.beforeSnippet} after={d.afterSnippet} />
                  </div>
                ))
              ))}
          </div>
        </aside>
      )}
    </div>
  );
};
