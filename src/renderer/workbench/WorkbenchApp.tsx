import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentSession,
  AppSettings,
  AppSkillDefinition,
  ChatMessage,
  ClipboardHistoryItem,
  ControlledBrowserState,
  DemoRecorderState,
  DisplayInfo,
  ExecutionMode,
  KnowledgeBaseStatus,
  KnowledgeChunkHit,
  LocalPluginManifest,
  MCPServerConfig,
  MCPServerRuntimeStatus,
  ParallelBoardState,
  PetPresenceState,
  RealtimeCompanionState,
  SystemPermissions,
  ToolCallEntry,
  UpdaterState
} from '../../shared/types';
import { commandChoices, ComposerCommands, type ComposerChoice } from './components/ComposerCommands';
import { PersonalConnectionSettings } from './components/PersonalConnectionSettings';
import { TaskOperationsPanel } from './components/TaskOperationsPanel';
import { RichMarkdownView, type PreviewArtifact } from './components/RichMarkdownView';
import { ArtifactSandboxPane, UnifiedDiffBlock } from './components/InspectorWidgets';
import PersonalHubTab from './tabs/PersonalHubTab';

const ParallelBoardTab = React.lazy(() => import('./tabs/ParallelBoardTab'));
const VoiceCompanionTab = React.lazy(() => import('./tabs/VoiceCompanionTab'));
import { ControlledBrowserBar } from './ControlledBrowserBar';
import { WorkbenchIcon } from './WorkbenchIcon';
import type { WorkbenchIconName } from './WorkbenchIcon';
import { clipboardImageFiles, PastedImage, storePastedImage } from '../shared/pastedImages';
import { RealtimeVadSession } from '../shared/realtimeVadSession';
import { WavVoiceRecorder } from '../shared/wavRecorder';

declare global {
  interface Window {
    pilotAPI: any;
    PetCatalog: any;
    webkitSpeechRecognition?: any;
    SpeechRecognition?: any;
  }
}

// Human-friendly semantic formatting for Tool Call headers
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

const SCRIPT_TEMPLATES: Record<'node' | 'python3' | 'sh' | 'powershell', string> = {
  node: "const args = JSON.parse(process.env.PETPILOT_ARGS_JSON || '{}');\nconsole.log(JSON.stringify({ ok: true, input: args.input || '', now: new Date().toLocaleString() }, null, 2));",
  python3: "import os, json, platform\nargs = json.loads(os.environ.get('PETPILOT_ARGS_JSON', '{}'))\nprint(json.dumps({'ok': True, 'python': platform.python_version(), 'args': args}, ensure_ascii=False, indent=2))",
  sh: "#!/bin/sh\necho \"Workspace: $PETPILOT_WORKSPACE\"\necho \"Args: $PETPILOT_ARGS_JSON\"",
  powershell: "$argsObj = $env:PETPILOT_ARGS_JSON | ConvertFrom-Json\nWrite-Output \"PowerShell Plugin Executed: $($argsObj.input)\""
};

function ToolbarButton({ icon, label, onClick, expanded, controls, disabled }: {
  icon: WorkbenchIconName;
  label: string;
  onClick: () => void;
  expanded?: boolean;
  controls?: string;
  disabled?: boolean;
}) {
  return (
    <button type="button" className="icon-button toolbar-button" aria-label={label} title={label}
      aria-expanded={expanded} aria-controls={controls} disabled={disabled} onClick={onClick}>
      <WorkbenchIcon name={icon} />
    </button>
  );
}

const navigation = [
  { id: 'tasks', label: '工作台' },
  { id: 'parallel_board', label: '并行看板' },
  { id: 'voice_companion', label: '实时伴读' },
  { id: 'knowledge_base', label: '知识库' },
  { id: 'plugins', label: '插件与 MCP' },
  { id: 'memory_cron', label: '记忆与定时任务' },
  { id: 'app_skills', label: '技能与录制' },
  { id: 'pet_studio', label: '宠物工坊' },
  { id: 'settings', label: '设置' }
] as const;

type Page = typeof navigation[number]['id'];

interface ComposerDraft {
  prompt: string;
  attachments: string[];
  images: PastedImage[];
  mode: ExecutionMode;
  skillId?: string;
  error: string;
}

const emptyDraft: ComposerDraft = { prompt: '', attachments: [], images: [], mode: 'auto', error: '' };

export const WorkbenchApp: React.FC = () => {
  const desktopAvailable = Boolean(window.pilotAPI);
  const [activeNav, setActiveNav] = useState<Page>('tasks');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<'semantic' | 'terminal' | 'diffs' | 'artifacts'>('semantic');
  const [showInspector, setShowInspector] = useState(() => window.innerWidth >= 1280);

  const [activeArtifact, setActiveArtifact] = useState<{ sessionId: string; item: PreviewArtifact }>();
  const [clipboardHistory, setClipboardHistory] = useState<ClipboardHistoryItem[]>([]);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [builtinSkills, setBuiltinSkills] = useState<AppSkillDefinition[]>([]);
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [currentSessionId, setCurrentSessionId] = useState<string>('');
  const [presence, setPresence] = useState<PetPresenceState>({ phase: 'idle', statusText: '' });
  const [permissions, setPermissions] = useState<SystemPermissions>({
    platform: 'darwin',
    accessibility: false,
    screenRecording: false
  });

  const [drafts, setDrafts] = useState<Record<string, ComposerDraft>>({});
  const draft = drafts[currentSessionId] ?? emptyDraft;
  const { prompt: promptInput, attachments, images: pastedImages, mode: execMode, error: composerError } = draft;
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const [commandIndex, setCommandIndex] = useState(0);
  const [commandsDismissed, setCommandsDismissed] = useState(false);
  const availableSkills = [...builtinSkills, ...(settings?.customSkills ?? [])];
  const commandOptions = commandsDismissed ? [] : commandChoices(promptInput, availableSkills, permissions.platform === 'darwin');
  const selectedSkill = availableSkills.find((item) => item.id === draft.skillId);
  const submitting = useRef(false);
  const voiceSession = useRef('');
  const updateDraft = (
    change: Partial<ComposerDraft> | ((value: ComposerDraft) => Partial<ComposerDraft>),
    sessionId = currentSessionId
  ) => {
    setDrafts((all) => {
      const current = all[sessionId] ?? emptyDraft;
      return { ...all, [sessionId]: { ...current, ...(typeof change === 'function' ? change(current) : change) } };
    });
  };
  const [browserState, setBrowserState] = useState<ControlledBrowserState>();
  const [pastingImages, setPastingImages] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [connectionError, setConnectionError] = useState('');
  const [checkingModel, setCheckingModel] = useState(false);
  const [turnNow, setTurnNow] = useState(Date.now);
  const [replayingSkill, setReplayingSkill] = useState('');
  const [macroFeedback, setMacroFeedback] = useState<{ id: string; text: string } | null>(null);
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [detectedModels, setDetectedModels] = useState<string[]>([]);
  const [saveBanner, setSaveBanner] = useState('');
  const [isRecordingVoice, setIsRecordingVoice] = useState(false);

  // Memory & Cron drafts

  // App Skill draft
  const [newSkillDraft, setNewSkillDraft] = useState({
    appName: '',
    keywords: '',
    icon: '🚀',
    playbook: ''
  });

  // Plugin & MCP Marketplace state
  const [pluginState, setPluginState] = useState<{
    mcpStatuses: MCPServerRuntimeStatus[];
    localPlugins: LocalPluginManifest[];
    featuredMcp: any[];
    pluginsDir: string;
  }>({ mcpStatuses: [], localPlugins: [], featuredMcp: [], pluginsDir: '' });
  const [showJsonImport, setShowJsonImport] = useState(false);
  const [mcpJsonDraft, setMcpJsonDraft] = useState('');
  const [isSyncingMcp, setIsSyncingMcp] = useState(false);
  const [newMcpDraft, setNewMcpDraft] = useState<{
    name: string;
    transport: 'stdio' | 'sse' | 'http';
    command: string;
    argsText: string;
    url: string;
    envText: string;
  }>({
    name: '',
    transport: 'stdio',
    command: 'npx',
    argsText: '-y @modelcontextprotocol/server-memory',
    url: '',
    envText: ''
  });
  const [localPluginDraft, setLocalPluginDraft] = useState<{
    name: string;
    toolName: string;
    description: string;
    runner: 'node' | 'python3' | 'sh' | 'powershell';
    scriptContent: string;
  }>({
    name: '',
    toolName: 'my_custom_tool',
    description: '',
    runner: 'node',
    scriptContent: SCRIPT_TEMPLATES.node
  });

  // Pet Studio drafts
  const diyCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [diyDraft, setDiyDraft] = useState({
    name: '星云奶兔',
    emoji: '🐰',
    baseShape: 'bunny',
    accessory: 'crown',
    primary: '#FFAEC9',
    belly: '#FFF7FA',
    earInner: '#FF7597',
    eyeColor: '#381626',
    outline: '#4A2033'
  });

  const [spriteDraft, setSpriteDraft] = useState({
    name: '外部像素精灵',
    emoji: '👾',
    imageDataUrl: '',
    rows: 4,
    cols: 4,
    fps: 7,
    spriteScale: 2.75
  });

  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const voiceRecRef = useRef<WavVoiceRecorder | null>(null);

  // Local RAG Knowledge Base state
  const [kbStatus, setKbStatus] = useState<KnowledgeBaseStatus>({
    sources: [],
    totalDocs: 0,
    totalChunks: 0,
    vectorCount: 0,
    indexing: false
  });
  const [kbQuery, setKbQuery] = useState('');
  const [kbHits, setKbHits] = useState<KnowledgeChunkHit[]>([]);

  // Teach-by-Demonstration Recorder state
  const [demoState, setDemoState] = useState<DemoRecorderState>({
    recording: false,
    events: []
  });
  const [demoHint, setDemoHint] = useState('');
  const [demoNoteInput, setDemoNoteInput] = useState('');

  // Auto-Updater & Packaging state
  const [updaterState, setUpdaterState] = useState<UpdaterState>({
    currentVersion: '1.0.0',
    platformArch: 'darwin-arm64',
    checking: false,
    updateAvailable: false,
    statusMessage: ''
  });
  const [updateFeedInput, setUpdateFeedInput] = useState('');

  // P2-A: Codex Parallel Task Board state
  const [parallelBoard, setParallelBoard] = useState<ParallelBoardState>({
    tasks: [],
    maxConcurrency: 4,
    runningCount: 0
  });
  const [parallelGoalSeed, setParallelGoalSeed] = useState('');

  // P2-B: Muse Full-Duplex Realtime Voice + Screen Co-Reading state
  const [displays, setDisplays] = useState<DisplayInfo[]>([]);
  const [realtimeState, setRealtimeState] = useState<RealtimeCompanionState>({
    active: false,
    phase: 'idle',
    muted: false,
    coReadScreen: true,
    displayIndex: 0,
    ttsEnabled: true,
    ttsRate: 1.05,
    statusText: '实时伴读待命',
    turns: [],
    bargeInCount: 0
  });
  const [micLevel, setMicLevel] = useState(0);
  const [isUserVoicing, setIsUserVoicing] = useState(false);
  const realtimeVadRef = useRef<RealtimeVadSession | null>(null);
  const realtimePhaseRef = useRef<RealtimeCompanionState['phase']>('idle');
  const realtimeActiveRef = useRef(false);
  realtimePhaseRef.current = realtimeState.phase;
  realtimeActiveRef.current = realtimeState.active;

  const vadCallbacksRef = useRef({
    isAssistantSpeakingOrThinking: () =>
      realtimePhaseRef.current === 'speaking' || realtimePhaseRef.current === 'thinking',
    onLevelChange: (lvl: number, voicing: boolean) => {
      setMicLevel(lvl);
      setIsUserVoicing(voicing);
    },
    onBargeIn: () => {
      if ('speechSynthesis' in window) window.speechSynthesis.cancel();
      void window.pilotAPI?.realtimeInterrupt(true);
    },
    onUtteranceWav: (wavB64: string) => {
      void window.pilotAPI?.realtimeUtteranceWav(wavB64);
    },
    onError: (msg: string) => {
      setSaveBanner(msg);
      setTimeout(() => setSaveBanner(''), 3200);
    }
  });

  const toggleRealtimeCompanion = async (forceActive?: boolean) => {
    const nextActive = typeof forceActive === 'boolean' ? forceActive : !realtimeActiveRef.current;
    if (nextActive) {
      try {
        if (!realtimeVadRef.current) {
          realtimeVadRef.current = new RealtimeVadSession();
        }
        await realtimeVadRef.current.start(vadCallbacksRef.current);
        const st = await window.pilotAPI.realtimeStart();
        if (st) setRealtimeState(st);
      } catch (err: any) {
        setSaveBanner(err?.message || '开启麦克风失败，请检查系统麦克风权限');
        setTimeout(() => setSaveBanner(''), 3200);
      }
    } else {
      await realtimeVadRef.current?.stop();
      setMicLevel(0);
      setIsUserVoicing(false);
      const st = await window.pilotAPI.realtimeStop();
      if (st) setRealtimeState(st);
    }
  };

  useEffect(() => {
    window.pilotAPI?.getInitState().then((init: any) => {
      if (init.settings) setSettings(init.settings);
      if (init.presence) setPresence(init.presence);
      if (init.controlledBrowser) setBrowserState(init.controlledBrowser);
      if (Array.isArray(init.clipboardHistory)) setClipboardHistory(init.clipboardHistory);
      if (Array.isArray(init.builtinSkills)) setBuiltinSkills(init.builtinSkills);
      if (Array.isArray(init.sessions)) {
        setSessions(init.sessions);
        setCurrentSessionId((current) => current || init.sessions[0]?.id || '');
      }
      if (init.permissions) setPermissions(init.permissions);
      if (Array.isArray(init.displays)) setDisplays(init.displays);
      if (init.pluginState) setPluginState(init.pluginState);
      if (init.kbStatus) setKbStatus(init.kbStatus);
      if (init.demoState) setDemoState(init.demoState);
      if (init.updaterState) setUpdaterState(init.updaterState);
      if (init.parallelBoard) setParallelBoard(init.parallelBoard);
      if (init.realtimeCompanion) setRealtimeState(init.realtimeCompanion);
    });

    const unsubPresence = window.pilotAPI?.onPresenceUpdate((p: PetPresenceState) => {
      setPresence(p);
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

    const unsubClipboard = window.pilotAPI?.onClipboardUpdate(setClipboardHistory);
    const unsubBrowser = window.pilotAPI?.onControlledBrowserUpdate(setBrowserState);
    const unsubParallel = window.pilotAPI?.onParallelUpdate((st: ParallelBoardState) => {
      if (st) setParallelBoard(st);
    });
    const unsubRealtime = window.pilotAPI?.onRealtimeUpdate((st: RealtimeCompanionState) => {
      if (st) {
        setRealtimeState(st);
        realtimeVadRef.current?.setMuted(Boolean(st.muted));
      }
    });

    const unsubCmd = window.pilotAPI?.onPetCommand((cmd: any) => {
      if (cmd?.type === 'switchWorkbenchTab' && cmd.tab) {
        setActiveNav(cmd.tab);
        if (cmd.sessionId) setCurrentSessionId(cmd.sessionId);
        if (cmd.autoToggleLive) {
          void toggleRealtimeCompanion();
        }
      }
    });

    return () => {
      void realtimeVadRef.current?.stop();
      unsubPresence?.();
      unsubSession?.();
      unsubSettings?.();
      unsubPlugins?.();
      unsubKb?.();
      unsubDemo?.();
      unsubCmd?.();
      unsubBrowser?.();
      unsubClipboard?.();
      unsubParallel?.();
      unsubRealtime?.();
    };
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = settings?.workbenchTheme ?? 'light';
  }, [settings?.workbenchTheme]);

  useEffect(() => {
    if (activeNav === 'settings') {
      window.pilotAPI?.checkPermissions().then((result: SystemPermissions) => {
        if (result) setPermissions(result);
      });
    }
  }, [activeNav]);

  const currentSession = sessions.find((s) => s.id === currentSessionId) || null;
  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [currentSession?.messages.length, currentSession?.messages.at(-1)?.content]);

  useEffect(() => {
    if (activeNav !== 'pet_studio') return;
    let raf = 0;
    const cv = diyCanvasRef.current;
    if (!cv || !window.PetCatalog) return;
    const dpr = Math.max(2, window.devicePixelRatio || 2);
    cv.width = 200 * dpr;
    cv.height = 200 * dpr;
    const c = cv.getContext('2d')!;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);

    const start = performance.now();
    const render = (now: number) => {
      const t = (now - start) / 1000;
      c.clearRect(0, 0, 200, 200);
      window.PetCatalog.drawCharacter(
        c,
        {
          type: 'procedural',
          ...diyDraft,
          secondary: diyDraft.primary,
          accent: diyDraft.earInner,
          blush: 'rgba(255, 112, 148, 0.48)'
        },
        100,
        178,
        {
          time: t,
          mode: 'roam',
          motion: 'idle',
          facing: 1,
          lookX: Math.sin(t * 1.4) * 0.45,
          lookY: 0.1
        }
      );
      raf = requestAnimationFrame(render);
    };
    raf = requestAnimationFrame(render);
    return () => cancelAnimationFrame(raf);
  }, [activeNav, diyDraft]);

  const isBusy = ['planning', 'coding', 'browsing', 'computer_use', 'approval_needed'].includes(
    presence.phase
  );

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
        updateDraft(({ prompt }) => ({ prompt: prompt ? `${prompt} ${res.text}` : res.text }), voiceSession.current);
        flashBanner(`✅ 语音识别完成 (${res.engine || 'offline'})`);
      } else {
        flashBanner(`⚠️ ${res?.error || '未识别到清晰人声'}`);
      }
      return;
    }

    try {
      voiceSession.current = currentSessionId;
      await rec.start();
      setIsRecordingVoice(true);
      flashBanner('🎙️ 正在录音，说完再次点击「聆听中…」即可离线转写');
    } catch {
      flashBanner('⚠️ 无法开启麦克风，请在系统隐私设置中允许麦克风权限');
    }
  };

  const useSession = (session: AgentSession) => {
    setSessions((all) => [session, ...all.filter((item) => item.id !== session.id)]);
    setCurrentSessionId(session.id);
    setActiveNav('tasks');
  };

  const compactConversation = async () => {
    if (!currentSession || currentSession.messages.length < 4) throw new Error('当前上下文无需压缩。');
    setCompacting(true);
    try {
      const result = await window.pilotAPI.compactSession(currentSession.id);
      if (!result.ok) throw new Error(result.error);
      flashBanner(result.compacted ? '上下文已压缩' : '当前上下文无需压缩');
    } finally { setCompacting(false); }
  };

  const handleSend = async (overridePrompt?: string) => {
    if (!desktopAvailable || compacting || pastingImages || replayingSkill || submitting.current) return;
    const files = overridePrompt ? [] : [...attachments, ...pastedImages.map((image) => image.path)];
    let text = (overridePrompt ?? promptInput).trim() || (files.length ? '请分析这些附件。' : '');
    if (!text) return;
    if (turnRunning && execMode !== 'background' && execMode !== 'deep_research' && !/^\/research\s/i.test(text)) return;
    submitting.current = true;
    updateDraft({ error: '' });
    try {
      let activeMode = execMode;
      const slash = text.match(/^\/(goal|skill|research|new|compact|brief)(?:\s+([\s\S]+))?$/i);
      if (slash) {
        const action = slash[1].toLowerCase();
        const value = slash[2]?.trim() ?? '';
        if (action === 'goal') {
          if (!value) throw new Error('在 /goal 后输入会话要达到的目标。');
          useSession(await window.pilotAPI.setSessionGoal({ sessionId: currentSessionId || undefined, goal: value }));
          updateDraft({ prompt: '' });
          return;
        }
        if (action === 'skill') throw new Error('在 /skill 后搜索技能，选择后再输入任务。');
        if (action === 'new') {
          await handleNewSession();
          updateDraft({ prompt: '' });
          return;
        }
        if (action === 'compact') {
          await compactConversation();
          updateDraft({ prompt: '' });
          return;
        }
        if (action === 'brief') {
          const result = await window.pilotAPI.runMorningBrief();
          if (!result.ok) throw new Error(result.error);
          useSession(result.session);
          updateDraft({ prompt: '' });
          return;
        }
        if (!value) throw new Error('在 /research 后输入想研究的问题。');
        activeMode = 'deep_research';
        text = value;
      }
      if (activeMode === 'deep_research' && files.length) throw new Error('深度研究使用公开网页来源。请先移除附件或改用普通任务。');
      const result = await window.pilotAPI.sendAgentPrompt({
        sessionId: currentSessionId || undefined, prompt: text, attachments: files, mode: activeMode,
        skillId: selectedSkill?.id, browserProfile: browserState?.profile
      });
      if (!result.ok) throw new Error(result.error);
      if (!overridePrompt) {
        updateDraft((current) => ({
          prompt: current.prompt === draft.prompt ? '' : current.prompt,
          skillId: undefined,
          attachments: current.attachments.filter((file) => !draft.attachments.includes(file)),
          images: current.images.filter((image) => !draft.images.includes(image))
        }));
      }
      if (result.sessionId && result.sessionId !== currentSessionId) setCurrentSessionId(result.sessionId);
    } catch (error) {
      updateDraft({ error: (error as Error).message });
    } finally {
      submitting.current = false;
    }
  };

  const chooseCommand = (item: ComposerChoice) => {
    setCommandIndex(0);
    setCommandsDismissed(false);
    if (item.skill) {
      updateDraft({ prompt: '', skillId: item.id, error: '' });
    } else if (item.insert.endsWith(' ')) {
      updateDraft({ prompt: item.insert, error: '' });
    } else {
      void handleSend(item.insert);
    }
    composerInput.current?.focus();
    requestAnimationFrame(() => composerInput.current?.setSelectionRange(composerInput.current.value.length, composerInput.current.value.length));
  };

  const handleNewSession = async () => {
    if (!desktopAvailable) return;
    try {
      const created: AgentSession = await window.pilotAPI.createSession('新助手任务');
      setSessions((prev) => [created, ...prev]);
      setCurrentSessionId(created.id);
      setActiveNav('tasks');
    } catch (error) {
      flashBanner((error as Error).message);
    }
  };

  const restorePrompt = (message: ChatMessage) => {
    if (promptInput.trim() || attachments.length || pastedImages.length) {
      updateDraft({ error: '当前输入框已有草稿，请先处理草稿，再恢复这条指令。' });
      return;
    }
    updateDraft({ prompt: message.content, attachments: message.attachments ?? [], mode: message.executionMode ?? execMode, error: '' });
    document.querySelector<HTMLTextAreaElement>('.composer-textarea')?.focus();
  };

  const flashBanner = (msg: string) => {
    setSaveBanner(msg);
    setTimeout(() => setSaveBanner(''), 2600);
  };

  const exportReply = async (markdown: string, format: 'docx' | 'pdf' | 'csv' | 'pptx') => {
    try {
      const result = await window.pilotAPI.exportDocument({
        title: currentSession?.title || '灵爪助手报告', markdown, format
      });
      if (result?.ok) flashBanner(`已导出 ${format.toUpperCase()} 文档`);
      else if (result?.error) flashBanner(result.error);
    } catch (error) {
      flashBanner((error as Error).message);
    }
  };

  const builtinChars = window.PetCatalog ? Object.values(window.PetCatalog.BUILTIN_CHARACTERS) : [];
  useEffect(() => {
    if (!isBusy) return;
    setTurnNow(Date.now());
    const timer = window.setInterval(() => setTurnNow(Date.now()), 200);
    return () => window.clearInterval(timer);
  }, [isBusy]);

  const turnRunning = isBusy && Boolean(currentSession && presence.sessionId === currentSession.id);
  const runningElsewhere = isBusy && presence.sessionId && presence.sessionId !== currentSessionId;
  const latestTurn = currentSession?.messages.at(-1);
  const activePlan = currentSession?.plan || (turnRunning ? presence.plan : undefined) || [];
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

  const workspacePath = currentSession?.currentCwd || settings?.workspaceDir || '~';
  const workspaceName = workspacePath.split(/[\\/]/).filter(Boolean).at(-1) || workspacePath;
  const toolbarNavigation = (
    <div className="toolbar-navigation" role="group" aria-label="工作台操作">
      <ToolbarButton icon="sidebar" label={sidebarOpen ? '收起侧栏' : '展开侧栏'}
        controls="workbench-sidebar" expanded={sidebarOpen} onClick={() => setSidebarOpen((open) => !open)} />
      <ToolbarButton icon="compose" label="新建会话" disabled={!desktopAvailable} onClick={handleNewSession} />
    </div>
  );

  return (
    <div className={`wb-shell ${activeNav !== 'tasks' || !showInspector ? 'no-inspector' : ''} ${sidebarOpen ? '' : 'sidebar-closed'}`}>
      <aside className="wb-sidebar" id="workbench-sidebar" aria-label="PetPilot 侧栏" hidden={!sidebarOpen}>
        <div className="wb-brand">
          <span className="wb-brand-logo"><WorkbenchIcon name="pet_studio" /></span>
          <span className="wb-brand-title">PetPilot</span>
          <span className={`presence-dot ${isBusy ? 'busy' : ''}`} title={isBusy ? '正在运行' : '空闲'} />
        </div>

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

        <div className="thread-list-label" id="thread-list-label">会话</div>
        <div className="thread-list" aria-labelledby="thread-list-label">
          {sessions.length === 0 && <span className="thread-empty">暂无会话</span>}
          {sessions.map((sess) => (
            <div key={sess.id} className={`thread-item ${activeNav === 'tasks' && sess.id === currentSessionId ? 'active' : ''}`}>
              <button type="button" className="thread-title" title={sess.title}
                aria-current={activeNav === 'tasks' && sess.id === currentSessionId ? 'true' : undefined}
                onClick={() => { setCurrentSessionId(sess.id); setActiveNav('tasks'); }}>
                {sess.title}
              </button>
              <button type="button" className="thread-del" aria-label={`删除会话 ${sess.title}`}
                onClick={async () => {
                  if (!await window.pilotAPI.deleteSession(sess.id)) return;
                  setSessions((prev) => prev.filter((item) => item.id !== sess.id));
                  if (currentSessionId === sess.id) setCurrentSessionId('');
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
                  const saved = await window.pilotAPI.updateSettings({ ai: settings.ai });
                  setSettings(saved);
                  flashBanner('设置已保存');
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
        {activeNav === 'tasks' && (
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
                currentSession.messages.map((msg, index) => (
                  <div className="msg-block" key={msg.id}>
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
                  </div>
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
        )}
        {activeNav === 'knowledge_base' && settings && (
          <div className="page-scroll">
            <div className="panel-card">
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: 8
                }}
              >
                <div>
                  <h3
                    style={{
                      margin: 0
                    }}
                  >
                    {'📚 本地个人知识库混合检索引擎 (Local RAG · BM25 + Vector)'}
                  </h3>
                  <div
                    style={{
                      color: 'var(--muted)',
                      fontSize: 12,
                      marginTop: 4
                    }}
                  >
                    {'支持直接挂载整个文件夹（如 '}
                    <code>{'~/Documents'}</code>
                    {'）或单篇 '}
                    <strong>{'PDF / Word (.docx/.doc/.rtf) / Markdown / TXT / CSV / 代码文件'}</strong>
                    {'；采用中文双字分词 BM25 + 稠密语义向量混合重排，毫秒级跨文档精准引用溯源。'}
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
                    disabled={kbStatus.indexing}
                    onClick={async () => {
                      const st2 = await window.pilotAPI.kbPickSource('folder');
                      if (st2) setKbStatus(st2);
                    }}
                  >
                    {'📂 挂载文件夹'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={kbStatus.indexing}
                    onClick={async () => {
                      const st2 = await window.pilotAPI.kbPickSource('file');
                      if (st2) setKbStatus(st2);
                    }}
                  >
                    {'📄 添加 PDF / Word / 文档'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={kbStatus.indexing}
                    onClick={async () => {
                      const target = currentSession?.currentCwd || settings.workspaceDir;
                      const st2 = await window.pilotAPI.kbAddPath(target);
                      if (st2) setKbStatus(st2);
                      flashBanner(`✅ 已完成当前工作区知识索引`);
                    }}
                  >
                    {'⚡ 索引当前工作区'}
                  </button>
                </div>
              </div>
              {kbStatus.indexing && (
                <div
                  style={{
                    marginTop: 12,
                    padding: '10px 12px',
                    borderRadius: 9,
                    background: 'rgba(56, 189, 248, 0.14)',
                    border: '1px solid rgba(56, 189, 248, 0.4)',
                    color: 'var(--accent-text)',
                    fontSize: 12.5
                  }}
                >
                  {'⏳ '}
                  {kbStatus.progressText || '正在构建本地混合检索索引…'}
                </div>
              )}
              <div
                style={{
                  display: 'flex',
                  gap: 12,
                  marginTop: 12,
                  flexWrap: 'wrap'
                }}
              >
                <span className="phase-badge">
                  {'已挂载数据源：'}
                  {kbStatus.sources.length}
                  {' 个'}
                </span>
                <span className="phase-badge">
                  {'已解析文档：'}
                  {kbStatus.totalDocs}
                  {' 份'}
                </span>
                <span className="phase-badge">
                  {'知识切片总数：'}
                  {kbStatus.totalChunks}
                  {' 段'}
                </span>
                <span className="phase-badge">
                  {'稠密向量切片：'}
                  {kbStatus.vectorCount}
                  {' 段'}
                </span>
              </div>
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                  marginTop: 12
                }}
              >
                {kbStatus.sources.length === 0 ? (
                  <div
                    style={{
                      color: 'var(--muted)',
                      fontSize: 12,
                      padding: '8px 0'
                    }}
                  >
                    {
                      '尚未挂载本地知识库目录，点击上方「📂 挂载文件夹」或「📄 添加 PDF / Word / 文档」即可建立索引。'
                    }
                  </div>
                ) : (
                  kbStatus.sources.map((src) => (
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        background: 'var(--canvas)',
                        padding: '10px 12px',
                        borderRadius: 10,
                        border: '1px solid var(--line)'
                      }}
                      key={src.id}
                    >
                      <div>
                        <strong>
                          {src.kind === 'folder' ? '📂' : '📄'} {src.name}
                        </strong>
                        <span
                          className="tier-tag"
                          style={{
                            marginLeft: 8
                          }}
                        >
                          {src.docCount}
                          {' 份文档 · '}
                          {src.chunkCount}
                          {' 个切片'}
                        </span>
                        <span
                          style={{
                            marginLeft: 8,
                            fontSize: 11.5,
                            color: 'var(--success-text)'
                          }}
                        >
                          {src.hasVectors ? '🧬 向量+BM25混合索引' : '⚡ BM25全文索引'}
                        </span>
                        <div
                          style={{
                            fontSize: 11.5,
                            color: 'var(--muted)',
                            marginTop: 3
                          }}
                        >
                          {src.path}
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
                          className="btn btn-ghost"
                          disabled={kbStatus.indexing}
                          onClick={async () => {
                            const st2 = await window.pilotAPI.kbAddPath(src.path);
                            if (st2) setKbStatus(st2);
                          }}
                        >
                          {'🔄 重建索引'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger"
                          onClick={async () => {
                            const st2 = await window.pilotAPI.kbRemoveSource(src.id);
                            if (st2) setKbStatus(st2);
                          }}
                        >
                          {'移除'}
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
            <div className="panel-card">
              <h3>{'🔍 知识库毫秒级混合召回实测（带文件章节溯源）'}</h3>
              <div
                style={{
                  display: 'flex',
                  gap: 8
                }}
              >
                <input
                  type="text"
                  placeholder="输入任意问题或关键词测试本地文档召回效果…"
                  value={kbQuery}
                  onChange={(e) => setKbQuery(e.target.value)}
                  onKeyDown={async (e) => {
                    if (e.key === 'Enter' && kbQuery.trim()) {
                      const res = await window.pilotAPI.kbSearch(kbQuery.trim());
                      setKbHits(res || []);
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={async () => {
                    if (!kbQuery.trim()) return;
                    const res = await window.pilotAPI.kbSearch(kbQuery.trim());
                    setKbHits(res || []);
                  }}
                >
                  {'🔍 检索片段'}
                </button>
                {kbQuery.trim() && (
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => {
                      setActiveNav('tasks');
                      handleSend(
                        `请调用 knowledge_base_search 检索我的本地知识库并回答（务必注明引用的来源文件名）：${kbQuery.trim()}`
                      );
                    }}
                  >
                    {'↗ 去主对话基于知识库问答'}
                  </button>
                )}
              </div>
              {kbHits.length > 0 && (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    marginTop: 12
                  }}
                >
                  {kbHits.map((h2) => (
                    <div
                      style={{
                        background: 'var(--canvas)',
                        border: '1px solid rgba(56, 189, 248, 0.25)',
                        borderRadius: 10,
                        padding: '10px 12px'
                      }}
                      key={h2.chunkId}
                    >
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          fontSize: 12
                        }}
                      >
                        <strong
                          style={{
                            color: 'var(--accent-text)'
                          }}
                        >
                          {'📄 '}
                          {h2.fileName}
                          {' · '}
                          {h2.heading}
                        </strong>
                        <span className="tier-tag">
                          {'相关性 '}
                          {h2.score}
                          {' ('}
                          {h2.matchMode}
                          {')'}
                        </span>
                      </div>
                      <pre
                        className="semantic-pre"
                        style={{
                          marginTop: 6
                        }}
                      >
                        {h2.snippet}
                      </pre>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
        {activeNav === 'plugins' && settings && (
          <div className="page-scroll">
            <div className="panel-card">
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: 8
                }}
              >
                <div>
                  <h3
                    style={{
                      margin: 0
                    }}
                  >
                    {'🔌 MCP (Model Context Protocol) 开放协议中心'}
                  </h3>
                  <div
                    style={{
                      color: 'var(--muted)',
                      fontSize: 12,
                      marginTop: 4
                    }}
                  >
                    {'原生兼容 Claude Desktop / Cursor / Windsurf 的全部 MCP 生态插件（支持 '}
                    <code>{'stdio'}</code>
                    {'、'}
                    <code>{'sse'}</code>
                    {'、'}
                    <code>{'http'}</code>
                    {' 三种协议传输），连接后工具自动注入大模型调用循环。'}
                  </div>
                </div>
                <div
                  style={{
                    display: 'flex',
                    gap: 8,
                    alignItems: 'center'
                  }}
                >
                  {saveBanner && <span className="phase-badge">{saveBanner}</span>}
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => setShowJsonImport((v2) => !v2)}
                  >
                    {showJsonImport ? '收起 JSON 导入 ▲' : '📋 粘贴导入 mcpServers JSON'}
                  </button>
                </div>
              </div>
              {showJsonImport && (
                <div
                  style={{
                    marginTop: 12,
                    padding: 12,
                    borderRadius: 10,
                    background: 'var(--canvas)',
                    border: '1px solid rgba(56, 189, 248, 0.35)'
                  }}
                >
                  <div
                    style={{
                      fontSize: 12,
                      color: 'var(--accent-text)',
                      marginBottom: 6
                    }}
                  >
                    {'直接粘贴 '}
                    <code>{'claude_desktop_config.json'}</code>
                    {' 或 Cursor 的 '}
                    <code>{`{"mcpServers": { ... }}`}</code>
                    {' 配置片段，支持批量合并连接：'}
                  </div>
                  <textarea
                    rows={6}
                    style={{
                      fontFamily: 'monospace',
                      fontSize: 12
                    }}
                    placeholder={`{
      "mcpServers": {
        "memory": {
          "command": "npx",
          "args": ["-y", "@modelcontextprotocol/server-memory"]
        }
      }
    }`}
                    value={mcpJsonDraft}
                    onChange={(e) => setMcpJsonDraft(e.target.value)}
                  />
                  <div
                    style={{
                      marginTop: 8,
                      display: 'flex',
                      gap: 8
                    }}
                  >
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={isSyncingMcp || !mcpJsonDraft.trim()}
                      onClick={async () => {
                        setIsSyncingMcp(true);
                        const res = await window.pilotAPI.importMcpJson(mcpJsonDraft.trim());
                        setIsSyncingMcp(false);
                        if (res?.ok) {
                          if (res.settings) setSettings(res.settings);
                          if (res.pluginState) setPluginState(res.pluginState);
                          setMcpJsonDraft('');
                          setShowJsonImport(false);
                          flashBanner(`✅ 成功导入并连接 ${res.importedCount} 个 MCP 服务`);
                        } else {
                          flashBanner(`⚠️ 导入失败：${res?.error || 'JSON 格式错误'}`);
                        }
                      }}
                    >
                      {isSyncingMcp ? '⏳ 正在连接并握手…' : '🚀 一键解析导入并连接'}
                    </button>
                  </div>
                </div>
              )}
              <div
                style={{
                  marginTop: 14
                }}
              >
                <div
                  style={{
                    fontSize: 12.5,
                    fontWeight: 700,
                    color: 'var(--secondary)',
                    marginBottom: 8
                  }}
                >
                  {'已配置的 MCP 服务 ('}
                  {(settings.mcpServers || []).length}
                  {')'}
                </div>
                {(settings.mcpServers || []).length === 0 ? (
                  <div
                    style={{
                      padding: '12px 14px',
                      borderRadius: 9,
                      background: 'var(--canvas)',
                      color: 'var(--muted)',
                      fontSize: 12
                    }}
                  >
                    {
                      '当前暂未挂载外部 MCP 服务，可点击下方「🌟 精选 MCP 一键安装」或粘贴 JSON 秒级接入。'
                    }
                  </div>
                ) : (
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8
                    }}
                  >
                    {(settings.mcpServers || []).map((srv) => {
                      const runtime = pluginState.mcpStatuses.find((s) => s.id === srv.id);
                      const status = runtime?.status || (srv.enabled ? 'connecting' : 'disabled');
                      const dot =
                        status === 'connected'
                          ? '🟢 已连接'
                          : status === 'connecting'
                            ? '🟡 连接握手中…'
                            : status === 'error'
                              ? '🔴 连接异常'
                              : '⚪ 已停用';
                      return (
                        <div
                          style={{
                            background: 'var(--canvas)',
                            border: '1px solid var(--line)',
                            borderRadius: 10,
                            padding: '10px 12px'
                          }}
                          key={srv.id}
                        >
                          <div
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              gap: 8
                            }}
                          >
                            <div>
                              <strong
                                style={{
                                  fontSize: 13.5
                                }}
                              >
                                {srv.name}
                              </strong>
                              <span
                                className="tier-tag"
                                style={{
                                  marginLeft: 8
                                }}
                              >
                                {srv.transport.toUpperCase()}
                              </span>
                              <span
                                style={{
                                  marginLeft: 8,
                                  fontSize: 11.5,
                                  color: 'var(--accent-text)'
                                }}
                              >
                                {dot}
                              </span>
                            </div>
                            <div
                              style={{
                                display: 'flex',
                                gap: 8
                              }}
                            >
                              <button
                                type="button"
                                className="btn btn-ghost"
                                disabled={isSyncingMcp}
                                onClick={async () => {
                                  setIsSyncingMcp(true);
                                  const nextList = (settings.mcpServers || []).map((x) =>
                                    x.id === srv.id
                                      ? {
                                          ...x,
                                          enabled: !x.enabled
                                        }
                                      : x
                                  );
                                  const res = await window.pilotAPI.saveMcpServers(nextList);
                                  setIsSyncingMcp(false);
                                  if (res?.settings) setSettings(res.settings);
                                  if (res?.pluginState) setPluginState(res.pluginState);
                                }}
                              >
                                {srv.enabled ? '停用' : '启用连接'}
                              </button>
                              <button
                                type="button"
                                className="btn btn-danger"
                                disabled={isSyncingMcp}
                                onClick={async () => {
                                  setIsSyncingMcp(true);
                                  const nextList = (settings.mcpServers || []).filter(
                                    (x) => x.id !== srv.id
                                  );
                                  const res = await window.pilotAPI.saveMcpServers(nextList);
                                  setIsSyncingMcp(false);
                                  if (res?.settings) setSettings(res.settings);
                                  if (res?.pluginState) setPluginState(res.pluginState);
                                }}
                              >
                                {'移除'}
                              </button>
                            </div>
                          </div>
                          <div
                            style={{
                              fontSize: 11.5,
                              color: 'var(--muted)',
                              marginTop: 4,
                              fontFamily: 'monospace'
                            }}
                          >
                            {srv.transport === 'stdio'
                              ? `$ ${srv.command || ''} ${(srv.args || []).join(' ')}`
                              : srv.url}
                          </div>
                          {runtime?.error && (
                            <div
                              style={{
                                fontSize: 11.5,
                                color: 'var(--danger-text)',
                                marginTop: 4
                              }}
                            >
                              {'⚠️ 错误详情：'}
                              {runtime.error}
                            </div>
                          )}
                          {runtime?.tools && runtime.tools.length > 0 && (
                            <div
                              className="attach-pills"
                              style={{
                                marginTop: 6
                              }}
                            >
                              {runtime.tools.map((t) => (
                                <span className="attach-pill" title={t.description} key={t.name}>
                                  {'🔧 '}
                                  {t.name}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
              <div
                style={{
                  marginTop: 18
                }}
              >
                <div
                  style={{
                    fontSize: 12.5,
                    fontWeight: 700,
                    color: 'var(--secondary)',
                    marginBottom: 8
                  }}
                >
                  {'🌟 精选热门 MCP 市场（一键接入）'}
                </div>
                <div className="starter-grid">
                  {(pluginState.featuredMcp || []).map((tpl) => {
                    const alreadyAdded = (settings.mcpServers || []).some((s) => s.name === tpl.name);
                    const needsEnv = tpl.envPlaceholder && Object.keys(tpl.envPlaceholder).length > 0;
                    return (
                      <div
                        className="starter-card"
                        style={{
                          cursor: 'default'
                        }}
                        key={tpl.id}
                      >
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center'
                          }}
                        >
                          <strong>
                            {tpl.icon} {tpl.name}
                          </strong>
                          <button
                            type="button"
                            className="btn btn-primary"
                            style={{
                              padding: '4px 10px',
                              fontSize: 11.5
                            }}
                            disabled={isSyncingMcp || alreadyAdded}
                            onClick={async () => {
                              if (needsEnv) {
                                const envLines = Object.keys(tpl.envPlaceholder)
                                  .map((k) => `${k}=在此填入你的密钥`)
                                  .join('\n');
                                setNewMcpDraft({
                                  name: tpl.name,
                                  transport: tpl.transport || 'stdio',
                                  command: tpl.command || 'npx',
                                  argsText: (tpl.args || []).join(' '),
                                  url: '',
                                  envText: envLines
                                });
                                flashBanner('👇 已自动预填到下方表单，请补充密钥后点击添加连接');
                                return;
                              }
                              setIsSyncingMcp(true);
                              const item = {
                                id: `mcp_${tpl.id}_${Date.now().toString(36)}`,
                                name: tpl.name,
                                transport: tpl.transport || 'stdio',
                                command: tpl.command,
                                args: tpl.args || [],
                                enabled: true
                              };
                              const res = await window.pilotAPI.saveMcpServers([
                                ...(settings.mcpServers || []),
                                item
                              ]);
                              setIsSyncingMcp(false);
                              if (res?.settings) setSettings(res.settings);
                              if (res?.pluginState) setPluginState(res.pluginState);
                              flashBanner(`✅ 已安装并启动连接：${tpl.name}`);
                            }}
                          >
                            {alreadyAdded ? '✓ 已添加' : needsEnv ? '⚙️ 配置接入' : '＋ 一键安装'}
                          </button>
                        </div>
                        <span
                          style={{
                            marginTop: 4
                          }}
                        >
                          {tpl.description}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
              <div
                style={{
                  marginTop: 18,
                  paddingTop: 14,
                  borderTop: '1px solid var(--line)'
                }}
              >
                <div
                  style={{
                    fontSize: 12.5,
                    fontWeight: 700,
                    color: 'var(--secondary)',
                    marginBottom: 8
                  }}
                >
                  {'➕ 手动添加自定义 MCP 服务（本地 Stdio / 远程 SSE / Streamable HTTP）'}
                </div>
                <div className="grid-3">
                  <div className="form-field">
                    <label>{'服务显示名称'}</label>
                    <input
                      type="text"
                      placeholder="如 公司内部数据库 MCP"
                      value={newMcpDraft.name}
                      onChange={(e) =>
                        setNewMcpDraft({
                          ...newMcpDraft,
                          name: e.target.value
                        })
                      }
                    />
                  </div>
                  <div className="form-field">
                    <label>{'传输协议类型'}</label>
                    <select
                      value={newMcpDraft.transport}
                      onChange={(e) =>
                        setNewMcpDraft({
                          ...newMcpDraft,
                          transport: e.target.value as MCPServerConfig['transport']
                        })
                      }
                    >
                      <option value="stdio">{'stdio（本地进程 npx / uvx / python / 二进制）'}</option>
                      <option value="sse">{'sse（远程 Server-Sent Events URL）'}</option>
                      <option value="http">{'http（远程 Streamable HTTP URL）'}</option>
                    </select>
                  </div>
                  {newMcpDraft.transport === 'stdio' ? (
                    <div className="form-field">
                      <label>{'启动命令 (command)'}</label>
                      <input
                        type="text"
                        placeholder="npx 或 uvx 或 python3"
                        value={newMcpDraft.command}
                        onChange={(e) =>
                          setNewMcpDraft({
                            ...newMcpDraft,
                            command: e.target.value
                          })
                        }
                      />
                    </div>
                  ) : (
                    <div className="form-field">
                      <label>{'远程端点 URL'}</label>
                      <input
                        type="text"
                        placeholder="https://example.com/mcp"
                        value={newMcpDraft.url}
                        onChange={(e) =>
                          setNewMcpDraft({
                            ...newMcpDraft,
                            url: e.target.value
                          })
                        }
                      />
                    </div>
                  )}
                </div>
                <div
                  className="grid-2"
                  style={{
                    marginTop: 8
                  }}
                >
                  {newMcpDraft.transport === 'stdio' && (
                    <div className="form-field">
                      <label>{'启动参数 (空格分隔)'}</label>
                      <input
                        type="text"
                        placeholder="-y @modelcontextprotocol/server-memory"
                        value={newMcpDraft.argsText}
                        onChange={(e) =>
                          setNewMcpDraft({
                            ...newMcpDraft,
                            argsText: e.target.value
                          })
                        }
                      />
                    </div>
                  )}
                  <div className="form-field">
                    <label>
                      {newMcpDraft.transport === 'stdio'
                        ? '环境变量 (可选，每行 KEY=VALUE)'
                        : '请求头 Headers (可选，每行 Authorization=Bearer xxx)'}
                    </label>
                    <textarea
                      rows={2}
                      placeholder="API_TOKEN=xxx"
                      value={newMcpDraft.envText}
                      onChange={(e) =>
                        setNewMcpDraft({
                          ...newMcpDraft,
                          envText: e.target.value
                        })
                      }
                    />
                  </div>
                </div>
                <div
                  style={{
                    marginTop: 10
                  }}
                >
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={isSyncingMcp || !newMcpDraft.name.trim()}
                    onClick={async () => {
                      const kvMap: Record<string, string> = {};
                      for (const line of newMcpDraft.envText.split('\n')) {
                        const trimmed = line.trim();
                        if (!trimmed || !trimmed.includes('=')) continue;
                        const eq = trimmed.indexOf('=');
                        const k = trimmed.slice(0, eq).trim();
                        const v2 = trimmed.slice(eq + 1).trim();
                        if (k) kvMap[k] = v2;
                      }
                      const created = {
                        id: `mcp_custom_${Date.now().toString(36)}`,
                        name: newMcpDraft.name.trim(),
                        transport: newMcpDraft.transport,
                        command:
                          newMcpDraft.transport === 'stdio' ? newMcpDraft.command.trim() : void 0,
                        args:
                          newMcpDraft.transport === 'stdio'
                            ? newMcpDraft.argsText
                                .split(/\s+/)
                                .map((s) => s.trim())
                                .filter(Boolean)
                            : void 0,
                        env:
                          newMcpDraft.transport === 'stdio' && Object.keys(kvMap).length > 0
                            ? kvMap
                            : void 0,
                        url: newMcpDraft.transport !== 'stdio' ? newMcpDraft.url.trim() : void 0,
                        headers:
                          newMcpDraft.transport !== 'stdio' && Object.keys(kvMap).length > 0
                            ? kvMap
                            : void 0,
                        enabled: true
                      };
                      setIsSyncingMcp(true);
                      const res = await window.pilotAPI.saveMcpServers([
                        ...(settings.mcpServers || []),
                        created
                      ]);
                      setIsSyncingMcp(false);
                      if (res?.settings) setSettings(res.settings);
                      if (res?.pluginState) setPluginState(res.pluginState);
                      setNewMcpDraft({
                        ...newMcpDraft,
                        name: '',
                        envText: ''
                      });
                      flashBanner(`✅ 已添加并触发连接：${created.name}`);
                    }}
                  >
                    {isSyncingMcp ? '⏳ 正在连接 MCP…' : '➕ 保存并立即连接 MCP 服务'}
                  </button>
                </div>
              </div>
            </div>
            <div className="panel-card">
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: 8
                }}
              >
                <div>
                  <h3
                    style={{
                      margin: 0
                    }}
                  >
                    {'🧩 本地免编译脚本插件库 (Local Script Plugins)'}
                  </h3>
                  <div
                    style={{
                      color: 'var(--muted)',
                      fontSize: 12,
                      marginTop: 4
                    }}
                  >
                    {'无需发布 npm 包，在插件目录下放置一个文件夹（'}
                    <code>{'plugin.json'}</code>
                    {
                      ' + JS/Python/Shell 脚本）即可热加载为 AI 专属工具；Node 插件直接复用客户端内置运行时，电脑没装 Node 也能跑！'
                    }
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
                    className="btn btn-ghost"
                    onClick={() => window.pilotAPI.openPluginsFolder()}
                  >
                    {'📂 打开插件目录'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={async () => {
                      const ps = await window.pilotAPI.reloadLocalPlugins();
                      if (ps) setPluginState(ps);
                      flashBanner('🔄 本地插件目录已完成热重载');
                    }}
                  >
                    {'🔄 热重载'}
                  </button>
                </div>
              </div>
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                  marginTop: 12
                }}
              >
                {pluginState.localPlugins.map((plug) => (
                  <div
                    style={{
                      background: 'var(--canvas)',
                      border: '1px solid var(--line)',
                      borderRadius: 10,
                      padding: '10px 12px'
                    }}
                    key={plug.id}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 8
                      }}
                    >
                      <div>
                        <strong
                          style={{
                            fontSize: 13.5
                          }}
                        >
                          {plug.icon || '🧩'} {plug.name}
                        </strong>
                        <span
                          style={{
                            marginLeft: 8,
                            fontSize: 11,
                            color: 'var(--muted)'
                          }}
                        >
                          {'v'}
                          {plug.version}
                        </span>
                        <span
                          style={{
                            marginLeft: 8,
                            fontSize: 11.5,
                            color: plug.enabled ? 'var(--success-text)' : 'var(--muted)'
                          }}
                        >
                          {plug.enabled ? '🟢 已挂载' : '⚪ 已停用'}
                        </span>
                      </div>
                      <div
                        style={{
                          display: 'flex',
                          gap: 8
                        }}
                      >
                        {plug.enabled && plug.tools[0] && (
                          <button
                            type="button"
                            className="btn btn-primary"
                            style={{
                              padding: '4px 10px',
                              fontSize: 11.5
                            }}
                            onClick={() => {
                              setActiveNav('tasks');
                              handleSend(
                                `请调用已安装的本地插件「${plug.name}」（工具 ${plug.tools[0].name}），并将返回的真实结果整理展示给我`
                              );
                            }}
                          >
                            {'⚡ 去对话实测'}
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-ghost"
                          onClick={async () => {
                            const ps = await window.pilotAPI.toggleLocalPlugin(plug.id, !plug.enabled);
                            if (ps) setPluginState(ps);
                          }}
                        >
                          {plug.enabled ? '停用' : '启用'}
                        </button>
                        {plug.id !== 'sys-network-inspector' && (
                          <button
                            type="button"
                            className="btn btn-danger"
                            onClick={async () => {
                              const ps = await window.pilotAPI.deleteLocalPlugin(plug.id);
                              if (ps) setPluginState(ps);
                            }}
                          >
                            {'删除'}
                          </button>
                        )}
                      </div>
                    </div>
                    <div
                      style={{
                        fontSize: 12,
                        color: 'var(--muted)',
                        marginTop: 4
                      }}
                    >
                      {plug.description}
                    </div>
                    <div
                      className="attach-pills"
                      style={{
                        marginTop: 6
                      }}
                    >
                      {plug.tools.map((t) => (
                        <span className="attach-pill" key={t.name}>
                          {'🧩 '}
                          {t.name}
                          {' ('}
                          {t.runner}
                          {')'}
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
            <div className="panel-card">
              <h3>{'🛠️ 可视化编写新本地插件（保存即生效）'}</h3>
              <div className="grid-3">
                <div className="form-field">
                  <label>{'插件名称'}</label>
                  <input
                    type="text"
                    placeholder="如 内网工单查询器 / 汇率换算工具"
                    value={localPluginDraft.name}
                    onChange={(e) =>
                      setLocalPluginDraft({
                        ...localPluginDraft,
                        name: e.target.value
                      })
                    }
                  />
                </div>
                <div className="form-field">
                  <label>{'暴露给大模型的工具英文名'}</label>
                  <input
                    type="text"
                    placeholder="如 query_internal_ticket"
                    value={localPluginDraft.toolName}
                    onChange={(e) =>
                      setLocalPluginDraft({
                        ...localPluginDraft,
                        toolName: e.target.value
                      })
                    }
                  />
                </div>
                <div className="form-field">
                  <label>{'脚本运行器'}</label>
                  <select
                    value={localPluginDraft.runner}
                    onChange={(e) => {
                      const nextRunner = e.target.value as keyof typeof SCRIPT_TEMPLATES;
                      setLocalPluginDraft({
                        ...localPluginDraft,
                        runner: nextRunner,
                        scriptContent: SCRIPT_TEMPLATES[nextRunner]
                      });
                    }}
                  >
                    <option value="node">{'Node.js（内置免安装环境）'}</option>
                    <option value="python3">{'Python 3'}</option>
                    <option value="sh">{'Shell (/bin/sh)'}</option>
                    <option value="powershell">{'PowerShell (Windows)'}</option>
                  </select>
                </div>
              </div>
              <div
                className="form-field"
                style={{
                  marginTop: 8
                }}
              >
                <label>{'工具用途描述（大模型将根据此说明判断何时自动调用）'}</label>
                <input
                  type="text"
                  placeholder="例如：根据输入的工单号或关键字查询内部服务状态并返回 JSON"
                  value={localPluginDraft.description}
                  onChange={(e) =>
                    setLocalPluginDraft({
                      ...localPluginDraft,
                      description: e.target.value
                    })
                  }
                />
              </div>
              <div
                className="form-field"
                style={{
                  marginTop: 8
                }}
              >
                <label>
                  {'脚本源码（通过环境变量 '}
                  <code>{'PETPILOT_ARGS_JSON'}</code>
                  {' 读取大模型入参，'}
                  <code>{'stdout'}</code>
                  {' 打印结果即回传给大模型）'}
                </label>
                <textarea
                  rows={6}
                  style={{
                    fontFamily: 'monospace',
                    fontSize: 12
                  }}
                  value={localPluginDraft.scriptContent}
                  onChange={(e) =>
                    setLocalPluginDraft({
                      ...localPluginDraft,
                      scriptContent: e.target.value
                    })
                  }
                />
              </div>
              <div
                style={{
                  marginTop: 10
                }}
              >
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!localPluginDraft.name.trim() || !localPluginDraft.toolName.trim()}
                  onClick={async () => {
                    const ps = await window.pilotAPI.createLocalPlugin(localPluginDraft);
                    if (ps) setPluginState(ps);
                    setLocalPluginDraft({
                      name: '',
                      toolName: 'my_custom_tool',
                      description: '',
                      runner: 'node',
                      scriptContent: SCRIPT_TEMPLATES.node
                    });
                    flashBanner('✅ 新本地插件已创建并实时挂载到 Agent！');
                  }}
                >
                  {'💾 创建插件并挂载至 Agent'}
                </button>
              </div>
            </div>
          </div>
        )}

        {activeNav === 'memory_cron' && settings && (
          <>
          <PersonalHubTab
            settings={settings}
            setSettings={setSettings}
            clipboardHistory={clipboardHistory}
            setClipboardHistory={setClipboardHistory}
            flashBanner={flashBanner}
            onJumpAsk={(prompt) => { setActiveNav('tasks'); void handleSend(prompt); }}
          >
            {desktopAvailable && <TaskOperationsPanel macOS={permissions.platform === 'darwin'} rules={settings.eventRules ?? []}
              openSession={(id) => { const session = sessions.find((entry) => entry.id === id); if (session) useSession(session); }} notify={flashBanner} />}
          </PersonalHubTab>
          </>
        )}

        {/* App Skills & Teach-by-Demonstration Recorder Tab */}
        {activeNav === 'app_skills' && settings && (
          <div className="page-scroll">
            <div
              className="panel-card"
              style={{
                border: demoState.recording
                  ? '1.5px solid var(--danger-text)'
                  : '1px solid rgba(56, 189, 248, 0.35)'
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <h3 style={{ margin: 0 }}>
                    🎬「看一遍就会」人类操作示范录制器 (Teach-by-Demonstration · Option+R)
                  </h3>
                  <div style={{ color: 'var(--muted)', fontSize: 12, marginTop: 4 }}>
                    面对冷门自研客户端，无需手写 SOP！点击「开始录制示范」后直接去目标软件亲手操作一遍，录制器会自动追踪你切换的窗口、点击的底层无障碍控件 <code>@u</code> 与剪贴板动作，结束后由大模型一键提炼为永久可复用的应用技能卡！
                  </div>
                </div>
                <div>
                  {!demoState.recording ? (
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={demoState.synthesizing}
                      style={{ background: 'linear-gradient(135deg, var(--danger-text), var(--danger-text))' }}
                      onClick={async () => {
                        const st = await window.pilotAPI.demoStart();
                        if (st) setDemoState(st);
                      }}
                    >
                      {demoState.synthesizing
                        ? '🧠 大模型正在提炼技能卡…'
                        : '🔴 开始录制人类操作示范 (Option+R)'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={async () => {
                        const res = await window.pilotAPI.demoStop(demoHint);
                        if (res?.state) setDemoState(res.state);
                        if (res?.ok && res.skill) {
                          flashBanner(`🎉 已成功提炼并保存技能卡：${res.skill.appName}`);
                          setDemoHint('');
                        } else if (res?.error) {
                          flashBanner(`⚠️ ${res.error}`);
                        }
                      }}
                    >
                      ⏹ 结束录制并提炼技能卡 ({demoState.events.length} 步轨迹)
                    </button>
                  )}
                </div>
              </div>

              <div className="grid-2" style={{ marginTop: 10 }}>
                <div className="form-field">
                  <label>本次示范的目标用途说明（可选，帮助大模型更精准命名与提炼）</label>
                  <input
                    type="text"
                    placeholder="例如：打开企业内部 OA 系统查询今日考勤报表"
                    value={demoHint}
                    onChange={(e) => setDemoHint(e.target.value)}
                  />
                </div>
                {demoState.macroStatus && <p className="macro-status">{demoState.macroStatus}</p>}
                {demoState.recording && (
                  <div className="form-field">
                    <label>录制中补充步骤备注（回车插入时间轴）</label>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        type="text"
                        placeholder="例如：这里按了 Cmd+F 调出搜索框"
                        value={demoNoteInput}
                        onChange={(e) => setDemoNoteInput(e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn btn-ghost"
                        onClick={async () => {
                          if (!demoNoteInput.trim()) return;
                          const st = await window.pilotAPI.demoAddNote(demoNoteInput.trim());
                          if (st) setDemoState(st);
                          setDemoNoteInput('');
                        }}
                      >
                        ＋ 记一笔
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {demoState.events.length > 0 && (
                <div style={{ marginTop: 10 }}>
                  <div style={{ fontSize: 12, color: 'var(--danger-text)', fontWeight: 700, marginBottom: 4 }}>
                    {demoState.recording ? '🔴 实时捕获的人类操作轨迹：' : '📋 最近一次捕获的操作轨迹：'}
                  </div>
                  <pre className="semantic-pre" style={{ maxHeight: 160, overflowY: 'auto' }}>
                    {demoState.events
                      .map(
                        (ev, idx) =>
                          `${idx + 1}. [${new Date(ev.timestamp).toLocaleTimeString()}] [${ev.app}] ${ev.detail}`
                      )
                      .join('\n')}
                  </pre>
                </div>
              )}
            </div>

            <div className="panel-card">
              <h3>⚡ 高频国民软件「专属快捷键技能包 (App Skills)」</h3>
              <p style={{ color: 'var(--muted)', fontSize: 12, marginBottom: 12 }}>
                当指令提及对应软件名或触发词时，自动注入高手快捷键连招 SOP 并调用 <code>execute_gui_macro</code> 极速完成！
              </p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {[...builtinSkills, ...(settings.customSkills || [])].map((sk) => (
                  <div
                    key={sk.id}
                    style={{
                      background: 'var(--canvas)',
                      border: '1px solid var(--line)',
                      borderRadius: 10,
                      padding: '10px 12px'
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <div>
                        <strong style={{ fontSize: 13.5 }}>
                          {sk.icon} {sk.appName}
                        </strong>
                        <span style={{ marginLeft: 8, fontSize: 11, color: 'var(--accent)' }}>
                          触发词: {sk.keywords.join(' / ')}
                        </span>
                      </div>
                      {!sk.builtin && (
                        <button
                          type="button"
                          className="link-btn"
                          style={{ color: 'var(--danger-text)' }}
                          onClick={async () => {
                            const filtered = (settings.customSkills || []).filter((x) => x.id !== sk.id);
                            const next = await window.pilotAPI.updateSettings({ customSkills: filtered });
                            setSettings(next);
                          }}
                        >
                          删除
                        </button>
                      )}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3 }}>{sk.summary}</div>
                    {sk.macroSteps?.length ? (
                      <div className="macro-actions">
                        <button type="button" className="btn btn-primary"
                          disabled={isBusy || demoState.recording || demoState.synthesizing || Boolean(replayingSkill) || sk.macroPlatform !== permissions.platform}
                          onClick={async () => {
                            setReplayingSkill(sk.id);
                            try {
                              const result = await window.pilotAPI.demoReplay(sk.id);
                              setMacroFeedback({ id: sk.id, text: result.ok
                                ? `已回放 ${result.completed} 个动作`
                                : `已完成 ${result.completed} 个动作。 ${result.error}` });
                            } catch (error) {
                              setMacroFeedback({ id: sk.id, text: (error as Error).message });
                            } finally {
                              setReplayingSkill('');
                            }
                          }}>
                          {replayingSkill === sk.id ? '正在回放…' : '▶ 零 Token 极速重放'}
                        </button>
                        {replayingSkill === sk.id && (
                          <button type="button" className="btn btn-ghost" onClick={() => window.pilotAPI.stopAgentRun()}>停止</button>
                        )}
                        <span>{sk.macroSteps.length} 个动作 · {sk.macroPlatform === 'darwin' ? 'macOS' : 'Windows'}</span>
                        {macroFeedback?.id === sk.id && <span role="status">{macroFeedback.text}</span>}
                      </div>
                    ) : null}
                    <pre className="semantic-pre" style={{ marginTop: 6 }}>
                      {permissions.platform === 'win32' ? sk.winPlaybook : sk.macPlaybook}
                    </pre>
                  </div>
                ))}
              </div>
            </div>

            <div className="panel-card">
              <h3>➕ 新增自定义软件快捷键技能（如公司内部 ERP / IM / IDE）</h3>
              <div className="grid-2">
                <div className="form-field">
                  <label>软件名称</label>
                  <input
                    type="text"
                    placeholder="如 企业微信 / Notion / Cursor"
                    value={newSkillDraft.appName}
                    onChange={(e) => setNewSkillDraft({ ...newSkillDraft, appName: e.target.value })}
                  />
                </div>
                <div className="form-field">
                  <label>自动触发关键词（逗号分隔）</label>
                  <input
                    type="text"
                    placeholder="如 企微, wecom, 内部群"
                    value={newSkillDraft.keywords}
                    onChange={(e) => setNewSkillDraft({ ...newSkillDraft, keywords: e.target.value })}
                  />
                </div>
              </div>
              <div className="form-field" style={{ marginTop: 8 }}>
                <label>快捷键操作 SOP 指引</label>
                <textarea
                  rows={3}
                  placeholder="例如：调起窗口 focus_app '企业微信' -> hotkey 'cmd+f' -> paste_text 搜索联系人 -> hotkey 'enter'"
                  value={newSkillDraft.playbook}
                  onChange={(e) => setNewSkillDraft({ ...newSkillDraft, playbook: e.target.value })}
                />
              </div>
              <div style={{ marginTop: 10 }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={async () => {
                    if (!newSkillDraft.appName.trim() || !newSkillDraft.playbook.trim()) return;
                    const created: AppSkillDefinition = {
                      id: `custom_sk_${Date.now()}`,
                      appName: newSkillDraft.appName.trim(),
                      keywords: newSkillDraft.keywords
                        .split(/[,，]/)
                        .map((s) => s.trim())
                        .filter(Boolean),
                      icon: newSkillDraft.icon || '🚀',
                      summary: '用户自定义快捷键 SOP 技能包',
                      macPlaybook: newSkillDraft.playbook.trim(),
                      winPlaybook: newSkillDraft.playbook.trim()
                    };
                    const next = await window.pilotAPI.updateSettings({
                      customSkills: [...(settings.customSkills || []), created]
                    });
                    setSettings(next);
                    setNewSkillDraft({ appName: '', keywords: '', icon: '🚀', playbook: '' });
                  }}
                >
                  💾 保存至应用技能库
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Embedded Pet Studio Tab */}
        {activeNav === 'pet_studio' && settings && (
          <div className="page-scroll">
            <div className="panel-card">
              <h3>🎭 切换桌面宠物化身（支持语音播报任务结果）</h3>
              <div className="char-grid">
                {[...builtinChars, ...(settings.pet.customCharacters || [])].map((c: any) => (
                  <div
                    key={c.id}
                    className={`char-tile ${settings.pet.currentCharacter === c.id ? 'active' : ''}`}
                    onClick={async () => {
                      const next = await window.pilotAPI.updateSettings({
                        pet: { ...settings.pet, currentCharacter: c.id }
                      });
                      setSettings(next);
                    }}
                  >
                    <span style={{ fontSize: 22 }}>{c.emoji || '🐾'}</span>
                    <div>
                      <div style={{ fontWeight: 700 }}>{c.name}</div>
                      <div style={{ fontSize: 11, color: 'var(--muted)' }}>
                        {c.type === 'sprite' ? '像素精灵图集' : c.subtitle || '自定义萌宠'}
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              <div className="grid-3" style={{ marginTop: 12 }}>
                <div className="form-field">
                  <label>日常待机行为模式</label>
                  <select
                    value={settings.pet.behaviorMode}
                    onChange={async (e) => {
                      const next = await window.pilotAPI.updateSettings({
                        pet: { ...settings.pet, behaviorMode: e.target.value as any }
                      });
                      setSettings(next);
                    }}
                  >
                    <option value="roam">🚶 自由溜达</option>
                    <option value="chase">🖱️ 跟随鼠标</option>
                    <option value="coding">💻 专注番茄钟陪工</option>
                    <option value="sleep">💤 安静趴睡</option>
                    <option value="pin">📌 原地悬停驻留</option>
                  </select>
                </div>
                <div className="form-field">
                  <label>宠物语音播报汇报</label>
                  <select
                    value={settings.pet.voiceSpeakEnabled ? 'on' : 'off'}
                    onChange={async (e) => {
                      const next = await window.pilotAPI.updateSettings({
                        pet: { ...settings.pet, voiceSpeakEnabled: e.target.value === 'on' }
                      });
                      setSettings(next);
                    }}
                  >
                    <option value="off">🔇 仅气泡文字汇报</option>
                    <option value="on">🔊 开启萌音 TTS 播报结论</option>
                  </select>
                </div>
                <div className="form-field">
                  <label>伴敲手速同步</label>
                  <select
                    value={settings.pet.keySyncEnabled ? 'on' : 'off'}
                    onChange={async (e) => {
                      const next = await window.pilotAPI.updateSettings({
                        pet: { ...settings.pet, keySyncEnabled: e.target.value === 'on' }
                      });
                      setSettings(next);
                    }}
                  >
                    <option value="on">⌨️ 开启伴敲</option>
                    <option value="off">关闭伴敲</option>
                  </select>
                </div>
              </div>

              <div className="grid-3" style={{ marginTop: 12 }}>
                <div className="form-field">
                  <label>👻 鼠标穿透模式（幽灵防遮挡 · Option+G）</label>
                  <select
                    value={settings.pet.ghostMode ? 'on' : 'off'}
                    onChange={async (e) => {
                      const nextGhost = e.target.value === 'on';
                      const next = await window.pilotAPI.updateSettings({
                        pet: { ...settings.pet, ghostMode: nextGhost }
                      });
                      setSettings(next);
                      flashBanner(
                        nextGhost
                          ? '👻 已开启鼠标穿透（随时可在此处、侧边栏顶部或按 Option+G 恢复！）'
                          : '✨ 已关闭鼠标穿透，桌面宠物恢复点击拖拽！'
                      );
                    }}
                  >
                    <option value="off">✨ 正常互动模式（可点击/拖拽/右键/投喂）</option>
                    <option value="on">👻 幽灵鼠标穿透模式（半透明防遮挡）</option>
                  </select>
                </div>

                <div className="settings-field">
                  <label htmlFor="proactive-clipboard">剪贴板智能提示</label>
                  <select id="proactive-clipboard" value={settings.pet.proactiveHintsEnabled === false ? 'off' : 'on'}
                    onChange={async (event) => {
                      setSettings(await window.pilotAPI.updateSettings({
                        pet: { ...settings.pet, proactiveHintsEnabled: event.target.value === 'on' }
                      }));
                    }}>
                    <option value="on">开启</option>
                    <option value="off">关闭</option>
                  </select>
                </div>
                <div className="form-field">
                  <label>✨ 全局划词灵爪悬浮伴侣（Option+Q）</label>
                  <select
                    value={settings.pet.selectionCompanionEnabled !== false ? 'on' : 'off'}
                    onChange={async (e) => {
                      const next = await window.pilotAPI.updateSettings({
                        pet: {
                          ...settings.pet,
                          selectionCompanionEnabled: e.target.value === 'on'
                        }
                      });
                      setSettings(next);
                    }}
                  >
                    <option value="on">✨ 选中外部文字自动弹出（翻译/润色/解释/存记忆）</option>
                    <option value="off">仅按 Option+Q 手动唤醒</option>
                  </select>
                </div>

                <div className="form-field">
                  <label>📐 桌面宠物缩放尺寸 ({Math.round((settings.pet.petScale || 1) * 100)}%)</label>
                  <select
                    value={String(settings.pet.petScale || 1)}
                    onChange={async (e) => {
                      const next = await window.pilotAPI.updateSettings({
                        pet: { ...settings.pet, petScale: Number(e.target.value) || 1 }
                      });
                      setSettings(next);
                    }}
                  >
                    <option value="0.8">紧凑 80%</option>
                    <option value="1">标准 100%</option>
                    <option value="1.2">大号 120%</option>
                    <option value="1.35">特大 135%</option>
                  </select>
                </div>
              </div>
            </div>

            <div className="panel-card">
              <h3>🎨 可视化捏脸定制新形象</h3>
              <div className="studio-row">
                <div style={{ textAlign: 'center', background: 'var(--canvas)', borderRadius: 12, padding: 8 }}>
                  <canvas ref={diyCanvasRef} style={{ width: 200, height: 200 }} />
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div className="grid-3">
                    <div className="form-field">
                      <label>形象名称</label>
                      <input
                        type="text"
                        value={diyDraft.name}
                        onChange={(e) => setDiyDraft({ ...diyDraft, name: e.target.value })}
                      />
                    </div>
                    <div className="form-field">
                      <label>基础体型</label>
                      <select
                        value={diyDraft.baseShape}
                        onChange={(e) => setDiyDraft({ ...diyDraft, baseShape: e.target.value })}
                      >
                        <option value="bunny">🐰 垂耳兔</option>
                        <option value="cat">🐱 小猫咪</option>
                        <option value="fox">🦊 小狐狸</option>
                        <option value="shiba">🐶 小柴犬</option>
                        <option value="capybara">🦫 卡皮巴拉</option>
                        <option value="slime">👾 果冻史莱姆</option>
                      </select>
                    </div>
                    <div className="form-field">
                      <label>头顶配饰</label>
                      <select
                        value={diyDraft.accessory}
                        onChange={(e) => setDiyDraft({ ...diyDraft, accessory: e.target.value })}
                      >
                        <option value="crown">👑 金色小皇冠</option>
                        <option value="headset">🎧 霓虹耳机</option>
                        <option value="tangerine">🍊 幸运小橘子</option>
                        <option value="wizard">🧙 魔法尖帽</option>
                        <option value="halo">😇 天使光环</option>
                        <option value="ribbon">🎀 蝴蝶结</option>
                        <option value="none">无配饰</option>
                      </select>
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 14, alignItems: 'center' }}>
                    <label>
                      主毛色{' '}
                      <input
                        type="color"
                        value={diyDraft.primary}
                        onChange={(e) => setDiyDraft({ ...diyDraft, primary: e.target.value })}
                      />
                    </label>
                    <label>
                      肚皮色{' '}
                      <input
                        type="color"
                        value={diyDraft.belly}
                        onChange={(e) => setDiyDraft({ ...diyDraft, belly: e.target.value })}
                      />
                    </label>
                    <label>
                      点缀色{' '}
                      <input
                        type="color"
                        value={diyDraft.earInner}
                        onChange={(e) => setDiyDraft({ ...diyDraft, earInner: e.target.value })}
                      />
                    </label>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={async () => {
                        const newChar = {
                          id: `diy_${Date.now()}`,
                          type: 'procedural',
                          ...diyDraft,
                          secondary: diyDraft.primary,
                          accent: diyDraft.earInner,
                          blush: 'rgba(255, 112, 148, 0.48)'
                        };
                        const next = await window.pilotAPI.updateSettings({
                          pet: {
                            ...settings.pet,
                            customCharacters: [...(settings.pet.customCharacters || []), newChar],
                            currentCharacter: newChar.id
                          }
                        });
                        setSettings(next);
                      }}
                    >
                      ✨ 保存并立即变身
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <div className="panel-card">
              <h3>👾 导入外部 PNG 像素精灵图集</h3>
              <div className="grid-3">
                <div className="form-field">
                  <label>选择 PNG 精灵图集文件</label>
                  <input
                    type="file"
                    accept="image/png,image/webp,image/gif"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (!f) return;
                      const reader = new FileReader();
                      reader.onload = (ev) => {
                        if (typeof ev.target?.result === 'string') {
                          setSpriteDraft((d) => ({
                            ...d,
                            name: f.name.replace(/\.[^.]+$/, '').slice(0, 14) || d.name,
                            imageDataUrl: ev.target!.result as string
                          }));
                        }
                      };
                      reader.readAsDataURL(f);
                    }}
                  />
                </div>
                <div className="form-field">
                  <label>角色名称</label>
                  <input
                    type="text"
                    value={spriteDraft.name}
                    onChange={(e) => setSpriteDraft({ ...spriteDraft, name: e.target.value })}
                  />
                </div>
                <div className="form-field">
                  <label>图集行数 × 列数</label>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      type="number"
                      min={1}
                      value={spriteDraft.rows}
                      onChange={(e) =>
                        setSpriteDraft({ ...spriteDraft, rows: Number(e.target.value) || 1 })
                      }
                    />
                    <input
                      type="number"
                      min={1}
                      value={spriteDraft.cols}
                      onChange={(e) =>
                        setSpriteDraft({ ...spriteDraft, cols: Number(e.target.value) || 1 })
                      }
                    />
                  </div>
                </div>
              </div>
              <div style={{ marginTop: 10 }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!spriteDraft.imageDataUrl}
                  onClick={async () => {
                    const r = spriteDraft.rows;
                    const c = spriteDraft.cols;
                    const spriteChar = {
                      id: `sprite_${Date.now()}`,
                      type: 'sprite',
                      name: spriteDraft.name,
                      emoji: spriteDraft.emoji,
                      imageDataUrl: spriteDraft.imageDataUrl,
                      rows: r,
                      cols: c,
                      fps: spriteDraft.fps,
                      spriteScale: spriteDraft.spriteScale,
                      animMap: {
                        idle: { row: 0, frames: c },
                        walk: { row: Math.min(r - 1, 1), frames: c },
                        tap: { row: Math.min(r - 1, 2), frames: c },
                        happy: { row: Math.min(r - 1, 3), frames: c }
                      }
                    };
                    const next = await window.pilotAPI.updateSettings({
                      pet: {
                        ...settings.pet,
                        customCharacters: [...(settings.pet.customCharacters || []), spriteChar],
                        currentCharacter: spriteChar.id
                      }
                    });
                    setSettings(next);
                  }}
                >
                  🚀 导入并切换为该像素宠物
                </button>
              </div>
            </div>
          </div>
        )}

        {activeNav === 'settings' && settings && (
          <div className="page-scroll settings-page">
            <nav className="settings-sections" aria-label="设置分组">
              {[['settings-appearance', '外观'], ['settings-model', '模型服务'], ['settings-access', '权限与安全'], ['settings-connections', '远程与日程'], ['settings-app', '应用与更新']].map(([id, label]) => (
                <button key={id} className="btn btn-ghost" type="button"
                  onClick={() => document.getElementById(id)?.scrollIntoView({ block: 'start' })}>{label}</button>
              ))}
            </nav>
            <section id="settings-appearance" className="panel-card settings-appearance">
              <div>
                <h2 id="theme-title">外观</h2>
                <p className="settings-hint">选择工作台的颜色主题。</p>
              </div>
              <div className="theme-choices" role="group" aria-labelledby="theme-title">
                {(['light', 'dark'] as const).map((theme) => (
                  <button key={theme} type="button" className="btn theme-choice"
                    aria-pressed={(settings.workbenchTheme ?? 'light') === theme}
                    onClick={async () => {
                      if ((settings.workbenchTheme ?? 'light') === theme) return;
                      const saved = await window.pilotAPI.updateSettings({ workbenchTheme: theme });
                      setSettings((current) => current ? { ...current, workbenchTheme: saved.workbenchTheme } : saved);
                    }}>
                    <WorkbenchIcon name={theme === 'light' ? 'sun' : 'moon'} />
                    {theme === 'light' ? '浅色' : '深色'}
                  </button>
                ))}
              </div>
            </section>
            <section id="settings-model" className="panel-card">
              <h2>模型服务</h2>
              <p className="settings-hint">配置聊天、视觉和知识库使用的模型。</p>
              <div className="grid-2" style={{ marginTop: 8 }}>
                <div className="form-field">
                  <label>接口协议</label>
                  <select
                    value={settings.ai.provider}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        ai: {
                          ...settings.ai,
                          provider: e.target.value as AppSettings['ai']['provider'],
                          baseUrl: e.target.value === 'ollama' ? 'http://127.0.0.1:11434' : 'https://dashscope.aliyuncs.com/compatible-mode/v1'
                        }
                      })
                    }
                  >
                    <option value="openai">OpenAI 兼容接口</option>
                    <option value="ollama">本地 Ollama</option>
                  </select>
                </div>
                <div className="form-field">
                  <label>Base URL</label>
                  <input
                    type="text"
                    value={settings.ai.baseUrl}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        ai: { ...settings.ai, baseUrl: e.target.value }
                      })
                    }
                  />
                </div>
              </div>

              <div className="grid-2" style={{ marginTop: 10 }}>
                <div className="form-field">
                  <label>API Key</label>
                  <input
                    type="password"
                    value={settings.ai.apiKey}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        ai: { ...settings.ai, apiKey: e.target.value }
                      })
                    }
                  />
                </div>
                <div className="form-field">
                  <label>百炼工作空间 ID（选填）</label>
                  <input
                    type="text"
                    value={settings.ai.workspaceId || ''}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        ai: { ...settings.ai, workspaceId: e.target.value }
                      })
                    }
                  />
                </div>
              </div>

              <div className="grid-2" style={{ marginTop: 10 }}>
                <div className="form-field">
                  <label>主模型</label>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      type="text"
                      value={settings.ai.mainModel}
                      onChange={(e) =>
                        setSettings({
                          ...settings,
                          ai: { ...settings.ai, mainModel: e.target.value }
                        })
                      }
                    />
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={checkingModel}
                      onClick={async () => {
                        setCheckingModel(true);
                        setConnectionError('');
                        setDetectedModels([]);
                        try {
                          const result = await window.pilotAPI.detectModels(settings.ai);
                          if (!result.ok) setConnectionError(result.error);
                          else if (result.models.length) {
                            setDetectedModels(result.models);
                            flashBanner(`已检测到 ${result.models.length} 个模型`);
                          } else {
                            setConnectionError('服务已连接，模型列表为空。可手动填写可用模型名称。');
                          }
                        } catch (error) {
                          setConnectionError((error as Error).message);
                        } finally {
                          setCheckingModel(false);
                        }
                      }}
                    >
                      {checkingModel ? '检测中…' : '检测连接'}
                    </button>
                  </div>
                  {connectionError && <p className="composer-feedback" role="alert">{connectionError}</p>}
                  {detectedModels.length > 0 && (
                    <select
                      style={{ marginTop: 6 }}
                      value={settings.ai.mainModel}
                      onChange={(e) =>
                        setSettings({
                          ...settings,
                          ai: { ...settings.ai, mainModel: e.target.value }
                        })
                      }
                    >
                      {detectedModels.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                <div className="form-field">
                  <label>视觉模型</label>
                  <input
                    type="text"
                    value={settings.ai.visionModel}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        ai: { ...settings.ai, visionModel: e.target.value }
                      })
                    }
                  />
                </div>
              </div>

              <div className="grid-2" style={{ marginTop: 10 }}>
                <div className="form-field">
                  <label>语音识别引擎</label>
                  <select
                    value={settings.ai.asrEngine || 'native'}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        ai: { ...settings.ai, asrEngine: e.target.value as any }
                      })
                    }
                  >
                    <option value="native">
                      Apple Silicon / Windows 原生端侧语音引擎（免下载离线即用）
                    </option>
                    <option value="whisper_cli">
                      本地 Whisper CLI / mlx_whisper（自动探测本机命令，离线高精度）
                    </option>
                    <option value="openai_whisper">
                      Whisper / SenseVoice 兼容接口 (/audio/transcriptions)
                    </option>
                  </select>
                </div>

                <div className="form-field">
                  <label>知识库向量模型</label>
                  <input
                    type="text"
                    placeholder="text-embedding-v3"
                    value={settings.ai.embeddingModel || ''}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        ai: { ...settings.ai, embeddingModel: e.target.value }
                      })
                    }
                  />
                </div>
              </div>

            </section>
            <section id="settings-access" className="panel-card">
              <h2>权限与安全</h2>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 12 }}>
                <label style={{ display: 'flex', gap: 8, alignItems: 'center', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={Boolean(settings.ai.enableOsSandbox)}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        ai: { ...settings.ai, enableOsSandbox: e.target.checked }
                      })
                    }
                  />
                  <span>
                    限制终端命令的写入范围（macOS 工作目录与临时目录）
                  </span>
                </label>

                <label style={{ display: 'flex', gap: 8, alignItems: 'center', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={settings.ai.requireApprovalForSensitive}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        ai: { ...settings.ai, requireApprovalForSensitive: e.target.checked }
                      })
                    }
                  />
                  <span>敏感操作需要手动确认</span>
                </label>

                <label style={{ display: 'flex', gap: 8, alignItems: 'center', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={settings.ai.shakeToTakeover}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        ai: { ...settings.ai, shakeToTakeover: e.target.checked }
                      })
                    }
                  />
                  <span>晃动鼠标时停止桌面操作</span>
                </label>
              </div>

              <h3 className="settings-subhead">系统授权</h3>
              <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
                <span className="phase-badge">
                  辅助功能 (AXPress 语义直控): {permissions.accessibility ? '✅ 已授权' : '⚠️ 待开启'}
                </span>
                <span className="phase-badge">
                  录屏权限 (SoM 视觉兜底): {permissions.screenRecording ? '✅ 已授权' : '可选'}
                </span>
                {permissions.platform === 'darwin' && (
                  <span className="phase-badge">输入监控（宏录制） · {permissions.inputMonitoring ? '已授权' : '待开启'}</span>
                )}
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => window.pilotAPI.requestPermissions()}
                >
                  🔓 打开系统辅助功能授权
                </button>
                {permissions.platform === 'darwin' && (
                  <button type="button" className="btn btn-ghost"
                    onClick={() => window.pilotAPI.openInputMonitoringSettings()}>打开输入监控</button>
                )}
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={async () => {
                    const p = await window.pilotAPI.checkPermissions();
                    if (p) setPermissions(p);
                  }}
                >
                  🔄 刷新状态
                </button>
              </div>
            </section>

            <PersonalConnectionSettings macOS={permissions.platform === 'darwin'} morning={settings.morningBrief}
              openSession={useSession} />
            <section className="panel-card" id="settings-app">
              <h2>应用与更新</h2>
              <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 }}>
                <span className="phase-badge">
                  当前版本：v{updaterState.currentVersion} ({updaterState.platformArch})
                </span>
                <span style={{ fontSize: 12, color: 'var(--accent-text)' }}>
                  {updaterState.statusMessage}
                </span>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  type="text"
                  placeholder="更新清单 JSON 地址"
                  value={updateFeedInput}
                  onChange={(e) => setUpdateFeedInput(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={updaterState.checking}
                  onClick={async () => {
                    const st = await window.pilotAPI.checkForUpdates(updateFeedInput);
                    if (st) setUpdaterState(st);
                  }}
                >
                  {updaterState.checking ? '检查中…' : '🔄 检查更新'}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => window.pilotAPI.openDistFolder()}
                >
                  📂 打开安装包目录 (release/)
                </button>
              </div>
            </section>
          </div>
        )}
      </main>

      {/* Right Multi-Dimensional Inspector (with Time-Machine File Revert!) */}
      {activeNav === 'tasks' && showInspector && (
        <aside className="wb-inspector" id="workbench-inspector" aria-label="任务检视器">
          <div className="inspector-heading">
            <strong>检视器</strong>
            <button className="icon-button" type="button" aria-label="关闭检视器" onClick={() => setShowInspector(false)}>
              <WorkbenchIcon name="close" />
            </button>
          </div>
          <div className="insp-tabs">
            <button
              type="button"
              className={`insp-tab ${inspectorTab === 'semantic' ? 'active' : ''}`}
              onClick={() => setInspectorTab('semantic')}
            >
              🧭 语义/浏览器 ({currentSession?.screenActions.length || 0})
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
              ⏪ 时光机 ({currentSession?.fileDiffs.length || 0})
            </button>
            <button type="button" className={`insp-tab ${inspectorTab === 'artifacts' ? 'active' : ''}`}
              onClick={() => setInspectorTab('artifacts')}>
              预览
            </button>
          </div>

          <div className="insp-body">
            {inspectorTab === 'artifacts' && (
              <ArtifactSandboxPane
                artifact={activeArtifact && activeArtifact.sessionId === currentSessionId ? activeArtifact.item : null}
                onNotify={flashBanner}
              />
            )}

            {inspectorTab === 'semantic' &&
              (!currentSession || currentSession.screenActions.length === 0 ? (
                <div style={{ color: 'var(--muted)', textAlign: 'center', marginTop: 40, fontSize: 12 }}>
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
                      {act.semanticDump && (
                        <pre className="semantic-pre">{act.semanticDump}</pre>
                      )}
                    </div>
                  </div>
                ))
              ))}

            {inspectorTab === 'terminal' &&
              (!currentSession?.terminalLogs || currentSession.terminalLogs.length === 0 ? (
                <div style={{ color: 'var(--muted)', textAlign: 'center', marginTop: 40, fontSize: 12 }}>
                  有状态终端执行的每条命令与输出将实时记录在此 💻
                </div>
              ) : (
                currentSession.terminalLogs.map((log) => (
                  <div key={log.id} className="shot-card" style={{ padding: 10 }}>
                    <div style={{ fontSize: 11, color: 'var(--accent)', fontFamily: 'monospace' }}>
                      $ {log.command}
                    </div>
                    <div style={{ fontSize: 10.5, color: 'var(--muted)', marginTop: 2 }}>
                      cwd: {log.cwd} · exit {log.exitCode} · {log.durationMs}ms
                      {log.sandboxed ? ' · 🛡️沙箱保护' : ''}
                    </div>
                    <pre className="semantic-pre">{log.output}</pre>
                  </div>
                ))
              ))}

            {inspectorTab === 'diffs' &&
              (!currentSession || currentSession.fileDiffs.length === 0 ? (
                <div style={{ color: 'var(--muted)', textAlign: 'center', marginTop: 40, fontSize: 12 }}>
                  AI 写入或修改的任何文件都会自动备份快照，支持在此处一键时光机无损还原 ⏪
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
                          color: 'var(--accent-text)',
                          wordBreak: 'break-all'
                        }}
                      >
                        📄 {d.filePath.split(/[\\/]/).pop()}
                      </div>
                      {d.reverted ? (
                        <span style={{ fontSize: 11, color: 'var(--danger-text)' }}>已回滚 ✓</span>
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
                    <div style={{ fontSize: 10.5, color: 'var(--muted)', marginTop: 2 }}>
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
