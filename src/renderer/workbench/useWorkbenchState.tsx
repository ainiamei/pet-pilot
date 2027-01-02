import { confirmLinkedCheck, isLinkedCheck, reviseLinkedCheck, useLinkedCheckState } from './checkFollowUpDraft';
import { mentionsIn } from '../../shared/contextMention';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { TaskInbox } from './components/TaskInbox';
import { collectResults, readTargets, resultCandidates, threadActivity, type TaskResult } from './taskResults';
import { collectInbox, taskKey, type InboxTask } from './taskInbox';
import type {
AgentSession,
AppSettings,
AppSkillDefinition,
BackgroundTask,
ChatMessage,
ClipboardHistoryItem,
ControlledBrowserState,
CustomPetDraft,
CustomPetProgress,
DemoRecorderState,
DisplayInfo,
ExecutionMode,
KnowledgeBaseStatus,
KnowledgeChunkHit,
LocalPluginManifest, MCPServerRuntimeStatus,
ParallelBoardState,
PetPresenceState,
RealtimeCompanionState,
SystemPermissions,
ToolCallEntry,
UpdaterState
} from '../../shared/types';
import { commandChoices, type ComposerChoice } from './components/ComposerCommands';


import { type ResearchSelection } from './components/ResearchOptionsPanel';

import { type PreviewArtifact } from './components/RichMarkdownView';
import { hasDraft, isBlankDraftId, type PendingSteering, type PendingSubmission } from '../../shared/workbenchDrafts';
import { assertQuoteMode, parseSourceQuotes } from '../../shared/sourceQuote';
import type { TaskStopTarget } from '../../shared/turnQueue';
import { isSessionChangeResult, type SessionChange } from '../../shared/sessionHistory';
import { branchDraft, editableMessage, isBranchOf, visiblePrompt, type BranchKind } from '../../shared/conversationBranch';
import { isSteeringRequest } from '../../shared/steeringReceipt';
import { consumeSubmission, emptyDraft, matchesSubmission, settleSteering, steeringReceipt, useDraftArchive, type ComposerDraft } from './useDraftArchive';







import { WorkbenchIcon } from './WorkbenchIcon';
import type { WorkbenchIconName } from './WorkbenchIcon';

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
    case 'wechat_send':
      return {
        badge: '💬 微信核验发信',
        summary: `收件人: ${String(a.recipient || '')} · ${String(a.text || '').slice(0, 32)}`
      };
    case 'im_messenger':
      return {
        badge: '💬 即时通讯助手',
        summary: `${String(a.app || 'wechat')} · ${String(a.action || '')} ${String(a.recipient || '')}`.trim()
      };
    case 'read_active_context':
      return {
        badge: '🧭 本机环境感知',
        summary: '读取当前真实浏览器标签页与 Finder 选中文件'
      };
    case 'system_quick_tools':
      return {
        badge: '🧰 系统与文件百宝箱',
        summary: String(a.action || '')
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

function ToolbarButton({ icon, label, onClick, expanded, controls, disabled, shortcut }: {
  icon: WorkbenchIconName;
  label: string;
  onClick: () => void;
  expanded?: boolean;
  controls?: string;
  disabled?: boolean;
  shortcut?: 'Meta+F' | 'Control+F';
}) {
  return (
    <button type="button" className="icon-button toolbar-button" aria-label={label}
      title={shortcut ? label + (shortcut === 'Meta+F' ? ' (⌘F)' : ' (Ctrl+F)') : label} aria-keyshortcuts={shortcut}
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
  { id: 'canvas', label: '灵感画布' },
  { id: 'plugins', label: '插件与 MCP' },
  { id: 'memory_cron', label: '记忆与定时任务' },
  { id: 'app_skills', label: '技能与录制' },
  { id: 'pet_studio', label: '宠物工坊' },
  { id: 'settings', label: '设置' }
] as const;

type Page = typeof navigation[number]['id'];

interface SubmittedTurn {
  prompt: string;
  attachments: string[];
  executionId?: string;
}

export function createReplyExporter(title: string | undefined, notify: (message: string) => void) {
  return async (markdown: string, format: 'docx' | 'pdf' | 'csv' | 'pptx' | 'xlsx', tableIndex?: number) => {
    const documentName = format === 'xlsx' ? 'Excel 工作簿' : `${format.toUpperCase()} 文档`;
    const failure = `导出 ${documentName} 失败，请重试。`;
    try {
      const result: unknown = await window.pilotAPI.exportDocument({
        title: title || 'Intovo 报告',
        markdown,
        format,
        ...(tableIndex !== undefined && { tableIndex })
      });
      if (result && typeof result === 'object' && 'ok' in result) {
        if (result.ok === true) return notify(`已导出 ${documentName}`);
        if (result.ok === false && 'canceled' in result && result.canceled === true) {
          return notify(`已取消导出 ${documentName}`);
        }
        if ('error' in result && typeof result.error === 'string' && result.error) return notify(result.error);
      }
      notify(failure);
    } catch (error) {
      notify(error instanceof Error && error.message ? error.message : failure);
    }
  };
}

export function useWorkbenchState() {

  const desktopAvailable = Boolean(window.pilotAPI);
  const [activeNav, setActiveNav] = useState<Page>('tasks');
  const [fromConversation, setFromConversation] = useState(false);
  useEffect(() => {
    if (activeNav !== 'settings') setFromConversation(false);
  }, [activeNav]);
  const [sidebarOpen, setSidebarOpen] = useState(() => window.localStorage.getItem('petpilot-sidebar-open') !== 'false');
  useEffect(() => {
    window.localStorage.setItem('petpilot-sidebar-open', String(sidebarOpen));
  }, [sidebarOpen]);
  const [inspectorTab, setInspectorTab] = useState<'semantic' | 'terminal' | 'diffs' | 'git' | 'artifacts'>('semantic');
  const [showInspector, setShowInspector] = useState(() => window.innerWidth >= 1280);

  const [activeArtifact, setActiveArtifact] = useState<{ sessionId: string; item: PreviewArtifact }>();
  const [clipboardHistory, setClipboardHistory] = useState<ClipboardHistoryItem[]>([]);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [builtinSkills, setBuiltinSkills] = useState<AppSkillDefinition[]>([]);
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [currentSessionId, selectSession] = useState('');
  const [blankDraftId, setBlankDraftId] = useState(() => 'draft-' + Date.now());
  const nextBlank = useRef(Number(blankDraftId.slice(6)));
  const selectionRevision = useRef(0);
  const branching = useRef(false);
  useEffect(() => {
    if (activeNav !== 'tasks') selectionRevision.current++;
  }, [activeNav]);
  const [branchAnchor, setBranchAnchor] = useState<{ sessionId: string; messageId: string }>();
  const [taskFocus, setTaskFocus] = useState<InboxTask>();
  useEffect(() => {
    if (activeNav !== 'tasks') setTaskFocus(undefined);
  }, [activeNav]);
  const draftTouched = useRef(false);
  const [submittedTurns, setSubmittedTurns] = useState<Record<string, SubmittedTurn>>({});
  const [backgroundTasks, setBackgroundTasks] = useState<BackgroundTask[]>([]);
  const taskRevision = useRef(0);
  const [presence, setPresence] = useState<PetPresenceState>({ phase: 'idle', statusText: '' });
  const inbox = useMemo(() => collectInbox(sessions, backgroundTasks, presence), [sessions, backgroundTasks, presence]);
  const candidates = useMemo(() => resultCandidates(backgroundTasks), [backgroundTasks]);
  const results = useMemo(() => collectResults(sessions, candidates), [sessions, candidates]);
  const threadTasks = useMemo(() => threadActivity(inbox, results), [inbox, results]);
  const [activityRequest, requestActivity] = useState(0);
  const markResultsRead = useCallback(async (items: readonly TaskResult[]) => {
    const targets = readTargets(items);
    if (!targets.length) return true;
    try {
      return await window.pilotAPI.markTaskResultsRead(targets) === true;
    } catch {
      return false;
    }
  }, []);
  const [permissions, setPermissions] = useState<SystemPermissions>({
    platform: 'darwin',
    accessibility: false,
    screenRecording: false
  });

  // Each notice gets its full lifetime, even when the same text is shown
  // twice. A timeout already queued for an older notice must not clear it.
  const [banner, setBanner] = useState<{ text: string; duration: number }>();
  const saveBanner = banner?.text ?? '';
  const flashBanner = useCallback((text: string, duration = 2600) => {
    setBanner({ text, duration });
  }, []);
  useEffect(() => {
    if (!banner) return;
    const timer = window.setTimeout(() => {
      setBanner((current) => (current === banner ? undefined : current));
    }, banner.duration);
    return () => window.clearTimeout(timer);
  }, [banner]);

  const draftId = currentSessionId || blankDraftId;
  const restoredActive = useRef('');
  const restoreSelection = useCallback((id: string) => {
    if (draftTouched.current || selectionRevision.current !== 0) return;
    restoredActive.current = id;
    if (isBlankDraftId(id)) {
      nextBlank.current = Math.max(nextBlank.current, Number(id.slice(6)));
      setBlankDraftId(id);
    }
    selectSession(isBlankDraftId(id) ? '' : id);
  }, []);
  const onRecovery = useCallback((id: string, destination: string) => {
    if (restoredActive.current !== id || draftTouched.current || selectionRevision.current !== 0) return;
    restoredActive.current = destination;
    selectSession(destination);
    flashBanner('已找回上次提交的任务，未重复发送。', 3200);
  }, [flashBanner]);
  const { drafts, readDraft, setDrafts, removeDraft, status: draftStorage, resetUnreadable, checking: checkingDraft } =
    useDraftArchive(draftId, restoreSelection, onRecovery);
  const draft = drafts[draftId] ?? emptyDraft;
  const sourceQuotes = draft.sourceQuotes ?? [];
  const { prompt: promptInput, attachments, images: pastedImages, mode: execMode, error: composerError } = draft;
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const [commandIndex, setCommandIndex] = useState(0);
  const [commandsDismissed, setCommandsDismissed] = useState(false);
  const [claudeCommands, setClaudeCommands] = useState<Array<{ name: string; description: string; scope: 'user' | 'project' }>>([]);
  const availableSkills = [...builtinSkills, ...(settings?.customSkills ?? [])];
  const commandOptions = commandsDismissed
    ? []
    : commandChoices(promptInput, availableSkills, permissions.platform === 'darwin', settings?.slashWorkflows, claudeCommands);
  const selectedSkill = availableSkills.find((item) => item.id === draft.skillId);
  const submitting = useRef(new Set<string>());
  const steeringRequests = useRef(new Set<string>());
  const voiceSession = useRef('');
  // Image storage and dictation can finish after a blank composer becomes a real session.
  const draftDestinations = useRef(new Map<string, string>());
  const updateDraft = (
    change: Partial<ComposerDraft> | ((value: ComposerDraft) => Partial<ComposerDraft>),
    id = draftId,
    origin?: 'typing' | 'restore'
  ) => {
    draftTouched.current = true;
    const target = draftDestinations.current.get(id) ?? id;
    void setDrafts((all) => {
      const current = all[target] ?? emptyDraft;
      const patch = typeof change === 'function' ? change(current) : change;
      const next = { ...current, ...patch };
      if (!hasDraft(current) && isBlankDraftId(target)) next.workspaceDir = settings?.workspaceDir;
      if (patch.prompt !== undefined && mentionsIn(patch.prompt) && !mentionsIn(current.prompt) && target === draftId && !isBlankDraftId(target)) {
        next.workspaceDir = currentSession?.currentCwd || currentSession?.workspaceDir;
      }
      // Replacing text with the same words while IPC is in flight still creates a new draft.
      if (patch.prompt !== undefined) next.promptRevision = (current.promptRevision ?? 0) + 1;
      const session = currentSession?.id === target ? currentSession : undefined;
      reviseLinkedCheck(current, next, session, origin);
      const pending = next.pendingCheck;
      if (pending && pending !== current.pendingCheck) {
        void pending.quotes.then((quotes) => setDrafts((latest) => {
          const active = latest[target];
          if (active?.pendingCheck !== pending) return latest;
          const confirmed = quotes ? { sourceQuotes: quotes } : {
            error: '无法核对上一轮检查，请在执行记录中引用。', followUpDismissed: true
          };
          return { ...latest, [target]: { ...active, pendingCheck: undefined, ...confirmed } };
        }));
      }
      return { ...all, [target]: next };
    });
  };
  const [browserState, setBrowserState] = useState<ControlledBrowserState>();
  const [researchSelection, setResearchSelection] = useState<ResearchSelection>({ reviewPlan: false, includeKnowledge: false, tabIds: [] });
  const [researchPlan, setResearchPlan] = useState<{ question: string; queries: string }>();
  const setCurrentSessionId = useCallback((id: string) => {
    selectionRevision.current++;
    setBranchAnchor(undefined);
    setTaskFocus(undefined);
    selectSession(id);
    setResearchPlan(undefined);
    setCommandIndex(0);
    setCommandsDismissed(false);
  }, []);

  const openBlankDraft = useCallback((id: string) => {
    if (!desktopAvailable) return;
    setBlankDraftId(id);
    setCurrentSessionId('');
    setActiveNav('tasks');
    requestAnimationFrame(() => composerInput.current?.focus());
  }, [desktopAvailable, setCurrentSessionId]);
  const handleNewSession = useCallback(() => {
    nextBlank.current = Math.max(nextBlank.current + 1, Date.now());
    openBlankDraft('draft-' + nextBlank.current);
  }, [openBlankDraft]);
  const startLocalDraft = (prompt: string) => {
    if (!desktopAvailable) return;
    handleNewSession();
    updateDraft({ prompt, mode: 'auto' }, 'draft-' + nextBlank.current);
  };
  useEffect(() => {
    void window.pilotAPI?.selectSession?.(currentSessionId);
  }, [currentSessionId]);

  const manageSession = async (change: SessionChange) => {
    const { action, id } = change;
    const revision = selectionRevision.current;
    if ((action === 'delete' || action === 'archive') &&
        (submitting.current.has(id) || steeringRequests.current.has(id) || drafts[id]?.pastingImages ||
          drafts[id]?.unconfirmed || drafts[id]?.pendingSteering?.length || checkingDraft || (isRecordingVoice && voiceSession.current === id))) {
      throw new Error('正在处理输入或核对提交，请稍后重试。');
    }
    const result: unknown = await window.pilotAPI.manageSession(change);
    if (!isSessionChangeResult(result, change)) throw new Error('未能确认会话状态，请检查列表。');
    if (!result.ok) throw new Error(result.error);
    const { session } = result;
    if (session) {
      setSessions((previous) => {
        // An in-flight turn can publish a newer response before this IPC returns.
        const current = previous.find((item) => item.id === id);
        if (!current) return [session, ...previous];
        if (current.updatedAt > session.updatedAt) return previous;
        return previous.map((item) => item.id === id ? session : item);
      });
    } else if (action === 'delete' || action === 'archive') {
      if (action === 'delete') removeDraft(id);
      setSessions((previous) => previous.filter((item) => item.id !== id));
      if (currentSessionId === id && selectionRevision.current === revision) handleNewSession();
    }
  };
  const savedDrafts = Object.entries(drafts).flatMap(([id, value]) => {
    if (id === draftId || !isBlankDraftId(id)) return [];
    const files = value.attachments.length + value.images.length;
    const prompt = value.prompt.trim();
    if (!prompt && !files && !value.skillId && !value.unconfirmed) return [];
    return [{ id, label: (prompt || value.unconfirmed?.input.prompt || '').slice(0, 40) || (files ? `${files} 个附件` : '已选技能'),
      failed: Boolean(value.error), pending: Boolean(submittedTurns[id] && !submittedTurns[id].executionId) }];
  });

  useEffect(() => {
    if (!desktopAvailable) return;
    let alive = true;
    void window.pilotAPI?.listClaudeCommands?.().then((list: any) => {
      if (alive && Array.isArray(list)) setClaudeCommands(list);
    }).catch(() => {});
    return () => { alive = false; };
  }, [desktopAvailable, settings?.workspaceDir]);

  useEffect(() => {
    if (!desktopAvailable) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.shiftKey ||
        (!event.metaKey && !event.ctrlKey) || event.key.toLowerCase() !== 'n') return;
      event.preventDefault();
      handleNewSession();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [desktopAvailable, handleNewSession]);

  const pastingImages = Boolean(draft.pastingImages);
  const setPastingImages = (value: boolean) => updateDraft({ pastingImages: value });
  const [compacting, setCompacting] = useState(false);
  const [connectionError, setConnectionError] = useState('');
  const [checkingModel, setCheckingModel] = useState(false);
  const [replayingSkill, setReplayingSkill] = useState('');
  const [macroParameters, setMacroParameters] = useState<{ id: string; values: Record<string, string> }>();
  const [macroFeedback, setMacroFeedback] = useState<{ id: string; text: string } | null>(null);
  const [detectedModels, setDetectedModels] = useState<string[]>([]);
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
  const [petCreation, setPetCreation] = useState<{
    prompt: string;
    name: string;
    draft?: CustomPetDraft;
    status: 'idle' | 'generating' | 'saving';
    request?: { id: string; startedAt: number; source: 'generated' | 'imported'; progress?: CustomPetProgress; cancelling?: boolean };
    error?: string;
    notice?: string;
  }>({ prompt: '', name: '', status: 'idle' });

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
    onError: (msg: string) => flashBanner(msg, 3200)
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
      } catch (err) {
        flashBanner(err instanceof Error && err.message ? err.message : '开启麦克风失败，请检查系统麦克风权限', 3200);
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
    let livePresence = false;
    let loading = true;
    let mounted = true;
    const changedSessions = new Map<string, AgentSession | null>();
    window.pilotAPI?.getInitState().then((init: any) => {
      if (!mounted) return;
      loading = false;
      if (init.settings) setSettings(init.settings);
      if (!livePresence && init.presence) setPresence(init.presence);
      if (init.controlledBrowser) setBrowserState(init.controlledBrowser);
      if (Array.isArray(init.clipboardHistory)) setClipboardHistory(init.clipboardHistory);
      if (Array.isArray(init.builtinSkills)) setBuiltinSkills(init.builtinSkills);
      if (Array.isArray(init.sessions)) {
        const initial = [
          ...[...changedSessions.values()].filter((item) => item !== null),
          ...init.sessions.filter((item: AgentSession) => !changedSessions.has(item.id))
        ];
        setSessions(initial);
        changedSessions.clear();
        if (!restoredActive.current && selectionRevision.current === 0 && !draftTouched.current) selectSession(initial[0]?.id || '');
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
      livePresence = true;
      setPresence(p);
    });

    const unsubArchived = window.pilotAPI?.onSessionsArchived?.((ids: string[]) => {
      if (loading) ids.forEach((id) => changedSessions.set(id, null));
      const moved = new Set(ids);
      setSessions((previous) => previous.filter(({ id }) => !moved.has(id)));
    });
    const unsubSession = window.pilotAPI?.onSessionUpdate((updated: AgentSession) => {
      if (loading) changedSessions.set(updated.id, updated);
      setSessions((prev) => {
        const idx = prev.findIndex((s) => s.id === updated.id);
        if (idx >= 0) {
          const copy = [...prev];
          copy[idx] = updated;
          return copy;
        }
        return [updated, ...prev];
      });
      setSubmittedTurns((all) => {
        const turn = all[updated.id];
        if (!turn?.executionId || !updated.messages.some((message) => message.executionId === turn.executionId)) return all;
        const next = { ...all };
        delete next[updated.id];
        return next;
      });
    });

    let tasksChanged = false;
    const unsubTasks = window.pilotAPI?.onBackgroundTasks?.((tasks: BackgroundTask[]) => {
      tasksChanged = true;
      taskRevision.current++;
      setBackgroundTasks(tasks);
    });
    void window.pilotAPI?.backgroundTasks?.().then((tasks: BackgroundTask[]) => {
      if (mounted && !tasksChanged) setBackgroundTasks(tasks);
    }).catch(() => {});

    const unsubSettings = window.pilotAPI?.onSettingsUpdate((next: AppSettings) => {
      setSettings(next);
    });

    const unsubPetProgress = window.pilotAPI?.onCustomPetProgress?.((progress: CustomPetProgress) => {
      setPetCreation((current) => current.request?.id === progress.requestId && !current.request.cancelling
        ? { ...current, request: { ...current.request, progress } } : current);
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
      if (cmd?.type === 'openTaskActivity') requestActivity((n) => n + 1);
      if (cmd?.type === 'toggleWorkbenchSidebar') setSidebarOpen((open) => !open);
      if (cmd?.type === 'switchWorkbenchTab' && cmd.tab) {
        setActiveNav(cmd.tab);
        if (cmd.sessionId) setCurrentSessionId(cmd.sessionId);
        if (cmd.autoToggleLive) {
          void toggleRealtimeCompanion();
        }
      }
    });

    return () => {
      mounted = false;
      void realtimeVadRef.current?.stop();
      unsubPresence?.();
      unsubSession?.();
      unsubArchived?.();
      unsubTasks?.();
      unsubSettings?.();
      unsubPetProgress?.();
      unsubPlugins?.();
      unsubKb?.();
      unsubDemo?.();
      unsubCmd?.();
      unsubBrowser?.();
      unsubClipboard?.();
      unsubParallel?.();
      unsubRealtime?.();
    };
  }, [setCurrentSessionId]);

  useEffect(() => {
    document.documentElement.dataset.theme = settings?.workbenchTheme ?? 'light';
  }, [settings?.workbenchTheme]);

  useEffect(() => {
    if (activeNav !== 'settings') return;
    let active = true;
    const refresh = () => void window.pilotAPI?.checkPermissions().then((result: SystemPermissions) => {
      if (active && result) setPermissions(result);
    }).catch(() => {});
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      window.removeEventListener('focus', refresh);
    };
  }, [activeNav]);

  const currentSession = sessions.find((s) => s.id === currentSessionId) || null;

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
      const target = voiceSession.current;
      setIsRecordingVoice(false);
      flashBanner('🎧 正在端侧离线转写你的语音…');
      const wavB64 = await rec.stopAndEncodeWavBase64();
      if (!wavB64) return;
      const res = await window.pilotAPI?.transcribeAudio(wavB64);
      if (res?.ok && res.text) {
        updateDraft(({ prompt }) => ({ prompt: prompt ? `${prompt} ${res.text}` : res.text }), target);
        flashBanner(`✅ 语音识别完成 (${res.engine || 'offline'})`);
      } else {
        flashBanner(`⚠️ ${res?.error || '未识别到清晰人声'}`);
      }
      return;
    }

    try {
      voiceSession.current = draftId;
      await rec.start();
      setIsRecordingVoice(true);
      flashBanner('🎙️ 正在录音，说完再次点击「聆听中…」即可离线转写');
    } catch {
      flashBanner('⚠️ 无法开启麦克风，请在系统隐私设置中允许麦克风权限');
    }
  };

  const useSession = (session: AgentSession, revision = selectionRevision.current) => {
    setSessions((all) => [session, ...all.filter((item) => item.id !== session.id)]);
    if (revision !== selectionRevision.current) return;
    setCurrentSessionId(session.id);
    setActiveNav('tasks');
  };

  const compactConversation = async (focus?: string) => {
    if (!currentSession || currentSession.messages.length < 4) throw new Error('当前上下文无需压缩。');
    setCompacting(true);
    try {
      const cleanFocus = focus?.trim();
      if (cleanFocus && window.pilotAPI?.compactSessionFocused) {
        const result = await window.pilotAPI.compactSessionFocused({
          sessionId: currentSession.id,
          focus: cleanFocus
        });
        if (!result.ok) throw new Error(result.error || '定向压缩失败');
        flashBanner(
          result.compacted
            ? `🗜️ 已定向压缩上下文（保留重点：${cleanFocus.slice(0, 24)}）`
            : '当前上下文无需压缩'
        );
        return;
      }
      const result = await window.pilotAPI.compactSession(currentSession.id);
      if (!result.ok) throw new Error(result.error);
      flashBanner(result.compacted ? '上下文已压缩' : '当前上下文无需压缩');
    } finally { setCompacting(false); }
  };

  const exportSessionHtml = async () => {
    if (!currentSession) return;
    const res = await window.pilotAPI?.exportSessionHtml?.({ sessionId: currentSession.id, reveal: true });
    if (!res?.ok) {
      flashBanner(`导出回放失败：${res?.error || '未知错误'}`);
      return;
    }
    flashBanner(`📄 已导出交互式 HTML 回放：${res.filePath}`);
  };

  const matchingSteering = draft.pendingSteering?.find(({ request }) => request.instruction === promptInput.trim());
  const retryingPrompt = matchesSubmission(draft, draft.unconfirmed);
  const linkedCheck = useLinkedCheckState(currentSession, draft);
  const latestSession = useRef(currentSession);
  useLayoutEffect(() => {
    latestSession.current = currentSession;
  }, [currentSession]);
  const restoreLinkedCheck = () => {
    updateDraft({ error: '' }, draftId, 'restore');
    composerInput.current?.focus();
  };
  const workspacePath = currentSession?.currentCwd || currentSession?.workspaceDir || settings?.workspaceDir || '~';
  const needsWorkspace = Boolean((!currentSessionId || mentionsIn(promptInput)) && draft.workspaceDir &&
    workspacePath !== '~' && draft.workspaceDir !== workspacePath);

  const submitPrompt = async (submission: PendingSubmission, revision: number, checkOnly: boolean) => {
    const { input, key, draft: sent, requestId } = submission;
    const { prompt, attachments: files } = input;
    const recover = draft.unconfirmed?.requestId === requestId;
    setSubmittedTurns((all) => ({ ...all, [draftId]: { prompt, attachments: files } }));
    if (!recover) {
      // The receipt can be lost as soon as the IPC crosses into the main process.
      // Flush its ID and exact payload first, even when the debounce hasn't fired.
      try {
        await setDrafts((all) => ({
          ...all,
          [draftId]: { ...(all[draftId] ?? emptyDraft), unconfirmed: submission }
        }), true);
      } catch (error) {
        updateDraft({ unconfirmed: draft.unconfirmed });
        throw error;
      }
    }
    const result = await window.pilotAPI.sendAgentPrompt(input, key, checkOnly, { requestId, recover });

    if (result?.ok === false) {
      if (!result.uncertain && !recover) updateDraft({ unconfirmed: draft.unconfirmed });
      throw new Error(result.error || '提交失败，请稍后重试。');
    }
    const isolated = input.mode === 'background' || input.mode === 'deep_research';
    if (result?.ok !== true || typeof result.sessionId !== 'string' || !result.sessionId.trim() ||
        typeof result.executionId !== 'string' || !result.executionId.trim() ||
        (currentSessionId && !isolated && result.sessionId !== currentSessionId)) {
      throw new Error('未收到匹配的任务回执，请先核对会话记录，避免重复发送。');
    }
    const stillSelected = selectionRevision.current === revision;
    const destination = result.sessionId;
    const handoff = stillSelected && destination !== currentSessionId;
    if (result.recovered) {
      const snapshot: AgentSession | undefined = result.session;
      if (snapshot?.id === destination && Array.isArray(snapshot?.messages)) {
        setSessions((all) => {
          const current = all.find((item) => item.id === destination);
          if (current && current.updatedAt > snapshot.updatedAt) return all;
          return current ? all.map((item) => item === current ? snapshot : item) : [snapshot, ...all];
        });
      }
      // The task may already have finished before this window received a single event.
      const sequence = taskRevision.current;
      void window.pilotAPI.backgroundTasks().then((tasks: BackgroundTask[]) => {
        if (taskRevision.current === sequence && Array.isArray(tasks)) setBackgroundTasks(tasks);
      }).catch(() => {});
      if (stillSelected) {
        const states: Record<string, string> = {
          completed: '已结束', waiting: '等待确认', failed: '执行未成功', cancelled: '已取消',
          queued: '正在排队', running: '正在执行'
        };
        const status = result.steeredTo ? '已转为本轮补充' :
          result.queueHeld ? '排队已暂停' : states[result.status] || '请核对执行记录';
        flashBanner('已找回原任务，' + status + '，未重复提交。');
      }
    }
    if (input.research?.approvedQueries && stillSelected) setResearchPlan(undefined);
    if (handoff && !currentSessionId && sent) draftDestinations.current.set(draftId, destination);
    void setDrafts((all) => {
      const current = all[draftId];
      if (!current || current.unconfirmed?.requestId !== requestId) return all;
      const next = consumeSubmission(current, submission);
      if (sent && handoff && !currentSessionId && !(all[destination] && hasDraft(all[destination]))) {
        return { ...all, [draftId]: emptyDraft, [destination]: next };
      }
      return { ...all, [draftId]: next };
    });
    setSubmittedTurns((all) => {
      const next = { ...all };
      delete next[draftId];
      if (!result.recovered && !next[destination]) {
        next[destination] = { prompt, attachments: files, executionId: result.executionId };
      }
      return next;
    });
    if (handoff) setCurrentSessionId(destination);
  };

  const handleSend = async (overridePrompt?: string, approvedQueries?: string[], overrideMode?: ExecutionMode, checkOnly = false, sourcePlanId?: string) => {
    if (checkingDraft || draftStorage === 'loading' || !desktopAvailable || compacting || pastingImages || replayingSkill || submitting.current.has(draftId) ||
        steeringRequests.current.has(draftId)) return;
    if (!overridePrompt && !checkOnly && matchingSteering) return reviewSteering(matchingSteering);
    const action = Boolean(overridePrompt && !approvedQueries);
    const files = overridePrompt ? [] : [...attachments, ...pastedImages.map((image) => image.path)];
    let text = (overridePrompt ?? promptInput).trim() || (files.length ? '请分析这些附件。' : '');
    if (checkOnly ? !draft.unconfirmed : !text) return;
    const revision = selectionRevision.current;
    submitting.current.add(draftId);
    const clearSubmittedPrompt = () => updateDraft((current) =>
      current.promptRevision === draft.promptRevision ? { prompt: '' } : {});
    updateDraft({ error: '' });
    try {
      if (draft.unconfirmed && (checkOnly || (retryingPrompt && !overridePrompt))) {
        const profileChanged = browserState?.profile !== draft.unconfirmed.input.browserProfile;
        await submitPrompt(draft.unconfirmed, revision, checkOnly || profileChanged || needsWorkspace || Boolean(linkedCheck?.issue));
        return;
      }
      if (needsWorkspace) throw new Error('工作目录已切换，请先确认草稿要使用的目录。');
      if (draft.skillId && !selectedSkill) throw new Error('原先选择的技能暂不可用。请重新选择或移除技能。');
      let activeMode: ExecutionMode = approvedQueries ? 'deep_research' : (overrideMode ?? execMode);
      if (/^\/plan(?:\s|$)/i.test(text)) {
        if (!text.replace(/^\/plan\s*/i, '').trim()) throw new Error('请在 /plan 后输入要规划的任务。');
        activeMode = 'plan';
      }
      const planIndex = sourcePlanId ? currentSession?.messages.findIndex(item => item.id === sourcePlanId) : undefined;
      const planSource = planIndex && planIndex > 0 ? currentSession?.messages[planIndex - 1] : undefined;
      let references = action ? planSource?.sourceQuotes : sourceQuotes;
      if (!overridePrompt) {
        if (linkedCheck?.issue) throw new Error(linkedCheck.issue);
        if (draft.pendingCheck || sourceQuotes.some(isLinkedCheck)) {
          if (!currentSession) throw new Error('找不到原检查记录，请重新选择。');
          const linkedQuotes = await confirmLinkedCheck(currentSession, draft, () => ({
            draft: readDraft(draftId), session: latestSession.current
          }));
          if (!linkedQuotes || revision !== selectionRevision.current) return;
          references = linkedQuotes;
        }
      }
      const quotes = parseSourceQuotes(references, currentSessionId);
      if (sourcePlanId && !quotes && !planSource?.mentionPin) throw new Error('计划引用已失效，请重新规划。');
      if (mentionsIn(text) && (activeMode === 'deep_research' || activeMode === 'background' || /^\/(?:image|search|research)(?:\s|$)/i.test(text))) {
        throw new Error('工作区引用只用于当前会话，请切换为对话、自动或编程模式。');
      }
      if (quotes) {
        if (!action && !promptInput.trim()) throw new Error('请填写与引用内容相关的问题。');
        assertQuoteMode(activeMode, text);
      }
      const slash = text.match(/^\/(goal|skill|research|new|compact|brief|image|search)(?:\s+([\s\S]+))?$/i);
      if (slash) {
        const action = slash[1].toLowerCase();
        const value = slash[2]?.trim() ?? '';
        if (activeMode === 'plan' && ['image', 'research', 'search', 'brief'].includes(action)) {
          throw new Error('只读规划不会直接执行这条命令。请描述要规划的任务，或先切换回复模式。');
        }
        if (action === 'goal') {
          if (!value) throw new Error('在 /goal 后输入会话要达到的目标。');
          useSession(await window.pilotAPI.setSessionGoal({ sessionId: currentSessionId || undefined, goal: value }), revision);
          clearSubmittedPrompt();
          return;
        }
        if (action === 'skill') throw new Error('在 /skill 后搜索技能，选择后再输入任务。');
        if (action === 'new') {
          clearSubmittedPrompt();
          handleNewSession();
          return;
        }
        if (action === 'compact') {
          await compactConversation(value);
          clearSubmittedPrompt();
          return;
        }
        if (action === 'brief') {
          const result = await window.pilotAPI.runMorningBrief();
          if (!result.ok) throw new Error(result.error);
          useSession(result.session, revision);
          clearSubmittedPrompt();
          return;
        }
        if (action === 'image' || action === 'search') {
          if (!value) throw new Error(action === 'image' ? '在 /image 后输入画面描述。' : '在 /search 后输入搜索词。');
          if (files.length) throw new Error('请移除附件后再执行这条命令。');
          activeMode = 'auto';
        } else {
          if (!value) throw new Error('在 /research 后输入想研究的问题。');
          activeMode = 'deep_research';
          text = value;
        }
      }
      if (activeMode === 'chat' && selectedSkill) throw new Error('请切换到自动模式后使用所选技能。');
      if (activeMode === 'deep_research' && files.length) throw new Error('请先将研究资料挂载到本地知识库，再选择「联合本地知识库」。');
      const research = activeMode === 'deep_research' ? {
        includeKnowledge: researchSelection.includeKnowledge, tabIds: researchSelection.tabIds, approvedQueries
      } : undefined;
      if (research && researchSelection.reviewPlan && !approvedQueries) {
        const result = await window.pilotAPI.planResearch(text);
        if (!result.ok) throw new Error(result.error);
        if (selectionRevision.current === revision) setResearchPlan({ question: text, queries: result.queries.join('\n') });
        return;
      }
      const key = 'workbench:' + draftId + (action ? ':action' : ':composer');
      const input = { sessionId: currentSessionId || undefined, prompt: text, attachments: files, mode: activeMode,
        skillId: sourcePlanId ? undefined : selectedSkill?.id, browserProfile: browserState?.profile, research,
        ...(mentionsIn(text) && {mentionCwd:workspacePath}),
        ...(quotes && { sourceQuotes: quotes }), ...(sourcePlanId && {sourcePlanId}) };
      const pending = draft.unconfirmed;
      if (action && pending && pending.key === key && pending.input.prompt === input.prompt &&
          pending.input.mode === input.mode && pending.input.skillId === input.skillId && pending.input.sourcePlanId === sourcePlanId) {
        await submitPrompt(pending, revision, pending.input.browserProfile !== input.browserProfile);
        return;
      }
      const { promptRevision, images, attachments: paths, skillId, mode } = draft;
      const snapshot = action ? undefined : {
        promptRevision, images, attachments: paths, skillId, mode, ...(quotes && { sourceQuotes: quotes })
      };
      await submitPrompt({ requestId: crypto.randomUUID(), key, input, draft: snapshot }, revision, false);
    } catch (error) {
      setSubmittedTurns((all) => {
        const next = { ...all };
        delete next[draftId];
        return next;
      });
      updateDraft({ error: (error as Error).message });
    } finally {
      submitting.current.delete(draftId);
    }
  };

  const replaySkill = async (skill: AppSkillDefinition, values?: Record<string, string>) => {
    setReplayingSkill(skill.id);
    try {
      const result = await window.pilotAPI.demoReplay(skill.id, values);
      setMacroFeedback({ id: skill.id, text: result.ok
        ? `已回放 ${result.completed} 个动作${result.adapted ? '，技能已自动适应新版界面布局。' : '。'}`
        : `已完成 ${result.completed} 个动作。${result.error}` });
      if (result.ok) setMacroParameters(undefined);
    } catch (error) {
      setMacroFeedback({ id: skill.id, text: (error as Error).message });
    } finally {
      setReplayingSkill('');
    }
  };

  const chooseCommand = (item: ComposerChoice) => {
    setCommandIndex(0);
    setCommandsDismissed(false);
    if (item.skill) {
      updateDraft({ prompt: '', skillId: item.id, mode: execMode === 'chat' ? 'auto' : execMode, error: '' });
    } else if (item.insert.endsWith(' ')) {
      updateDraft({ prompt: item.insert, error: '' });
    } else if (sourceQuotes.length) {
      updateDraft({ error: '请移除引用后再执行这条命令。' });
    } else {
      void handleSend(item.insert);
    }
    composerInput.current?.focus();
    requestAnimationFrame(() => composerInput.current?.setSelectionRange(composerInput.current.value.length, composerInput.current.value.length));
  };

  const restorePrompt = (message: ChatMessage, mode?: ExecutionMode) => {
    if (hasDraft(draft)) {
      updateDraft({ error: '当前输入框已有草稿，请先处理草稿，再恢复这条指令。' });
      return;
    }
    try {
      const quotes = parseSourceQuotes(message.sourceQuotes, currentSessionId);
      updateDraft({
        prompt: visiblePrompt(message),
        attachments: message.attachments ?? [],
        sourceQuotes: quotes?.map((quote) => ({ ...quote, id: crypto.randomUUID() })),
        mode: mode ?? message.inputContext?.mode ?? message.executionMode ?? execMode,
        error: ''
      });
    } catch (error) {
      updateDraft({ error: error instanceof Error ? error.message : '无法核对原指令的引用。' });
      return;
    }
    composerInput.current?.focus();
  };

  const openRelatedSession = async (id: string, messageId?: string) => {
    const revision = selectionRevision.current;
    if (!sessions.some((item) => item.id === id)) await manageSession({ action: 'restore', id });
    if (revision !== selectionRevision.current) return;
    setCurrentSessionId(id);
    if (messageId) setBranchAnchor({ sessionId: id, messageId });
  };

  const branchConversation = async (message: ChatMessage, kind: BranchKind) => {
    if (!currentSession || branching.current || !desktopAvailable) return;
    if (checkingDraft || draftStorage === 'loading' || draftStorage === 'unreadable') {
      flashBanner('请等草稿恢复或处理完成后再新建分支。');
      return;
    }
    const index = currentSession.messages.indexOf(message);
    if (index < 0 || (kind === 'edit' && !editableMessage(message))) return;
    const revision = selectionRevision.current;
    const request = { sessionId: currentSession.id, upToMessageId: message.id, kind };
    branching.current = true;
    try {
      const branch = await window.pilotAPI.forkSession(request);
      if (!isBranchOf(branch, request) || branch.messages.length !== index + Number(kind === 'reply')) {
        throw new Error('原会话已变化，请核对分支位置。');
      }
      const navigate = selectionRevision.current === revision;
      useSession(branch, revision);
      if (navigate) {
        setCommandsDismissed(true);
        requestAnimationFrame(() => {
          if (selectionRevision.current !== revision + 1) return;
          composerInput.current?.focus();
        });
      }
      if (kind === 'edit') {
        await setDrafts((all) => all[branch.id] ? all : { ...all, [branch.id]: branchDraft(message) }, true);
      }
    } catch (error) {
      flashBanner(error instanceof Error ? error.message : '新建分支失败，请重试。');
    } finally {
      branching.current = false;
    }
  };

  const exportReply = createReplyExporter(currentSession?.title, flashBanner);

  const builtinChars = window.PetCatalog ? Object.values(window.PetCatalog.BUILTIN_CHARACTERS) : [];
  const sessionTasks = backgroundTasks.filter((task) => task.sessionId === currentSessionId);
  const queuedTurns = sessionTasks.filter((task) => task.source === 'chat' && task.status === 'queued');
  const scheduledTurn = sessionTasks.find((task) => task.status === 'running');
  const runningElsewhere = isBusy && presence.sessionId && presence.sessionId !== currentSessionId;
  const lastMessage = currentSession?.messages.at(-1);
  const latestTurn = lastMessage?.role === 'assistant' ? lastMessage : undefined;
  const latestTask = sessionTasks.find((task) => task.id === latestTurn?.executionId);
  const latestRunning = latestTurn?.runStatus === 'running' && (!latestTask || latestTask.status === 'running');
  // Steering is text-only. Never strip files or reinterpret a slash command as a note.
  const steeringTarget = desktopAvailable && currentSessionId && latestRunning && !retryingPrompt &&
    latestTurn.acceptsSteering === true && !linkedCheck && !attachments.length && !pastedImages.length && !sourceQuotes.length && !selectedSkill &&
    !researchPlan && !mentionsIn(promptInput) && !promptInput.trimStart().startsWith('/') ? latestTurn.id : undefined;
  const deliverSteering = async (note: PendingSteering, action: 'send' | 'check' | 'retry') => {
    const { request } = note;
    const initial = action === 'send';
    if (request.sessionId !== draftId || checkingDraft || draftStorage === 'loading' ||
        submitting.current.has(draftId) || steeringRequests.current.has(draftId)) return;
    if (!initial && !draft.pendingSteering?.some((item) => item.request.requestId === request.requestId)) return;
    if (action === 'retry' && (!draft.missingReceipts?.includes(request.requestId) ||
        !latestRunning || latestTurn?.id !== request.assistantMessageId || !latestTurn.acceptsSteering)) return;
    steeringRequests.current.add(draftId);
    const revision = selectionRevision.current;
    try {
      await setDrafts((all) => {
        const current = all[draftId] ?? emptyDraft;
        return { ...all, [draftId]: {
          ...current, error: '', steeringPending: true,
          pendingSteering: initial ? [...(current.pendingSteering ?? []), note] : current.pendingSteering
        } };
      }, initial);
      const result = await steeringReceipt(note, action === 'check');
      updateDraft((current) => {
        const { prompt, ...rest } = settleSteering(current, note, result, initial);
        return current.prompt === prompt ? rest : { ...rest, prompt };
      });
      if (result.ok && result.recovered && revision === selectionRevision.current && (result.applied || result.active))
        flashBanner(result.applied ? '原任务已收到并开始处理这条补充。' : '原任务已收到这条补充，正在等待处理。');
    } catch (error) {
      // A failed draft flush must not dispatch anything.
      updateDraft((current) => ({
        error: error instanceof Error ? error.message : '补充保存失败，请重试。',
        ...(initial && { pendingSteering: current.pendingSteering?.filter((entry) => entry.request.requestId !== request.requestId) })
      }));
    } finally {
      steeringRequests.current.delete(draftId);
      updateDraft({ steeringPending: false });
    }
  };
  const reviewSteering = (note: PendingSteering) => deliverSteering(note, 'check');
  const steerCurrentTurn = async () => {
    if (matchingSteering) return reviewSteering(matchingSteering);
    if (!steeringTarget || compacting || pastingImages || replayingSkill) return;
    const request = { sessionId: currentSessionId, instruction: promptInput.trim(),
      assistantMessageId: steeringTarget, requestId: crypto.randomUUID() };
    if (!isSteeringRequest(request)) return updateDraft({ error: '补充内容需为 1 至 4000 个字符。' });
    if ((draft.pendingSteering?.length ?? 0) >= 24) return updateDraft({ error: '请先核对之前的补充。' });
    await deliverSteering({ request, promptRevision: draft.promptRevision ?? 0 }, 'send');
  };
  const dismissSteering = (requestId: string) => {
    if (steeringRequests.current.has(draftId) || checkingDraft) return;
    updateDraft((current) => ({
      pendingSteering: current.pendingSteering?.filter((item) => item.request.requestId !== requestId),
      missingReceipts: current.missingReceipts?.filter((id) => id !== requestId),
      error: ''
    }));
  };
  const pendingEntry = submittedTurns[draftId];
  const pendingTurn = pendingEntry && (!pendingEntry.executionId || (
    !currentSession?.messages.some((message) => message.executionId === pendingEntry.executionId) &&
    !sessionTasks.some((task) => task.id === pendingEntry.executionId && task.status !== 'running')
  )) ? pendingEntry : undefined;
  const turnRunning = latestRunning || Boolean(scheduledTurn || pendingTurn);
  const activePlan = presence.sessionId === currentSessionId ? presence.plan || currentSession?.plan || [] : currentSession?.plan || [];
  // A queued prompt can only be withdrawn through its versioned queue action.
  const stopExecutionId = scheduledTurn?.id || (latestRunning ? latestTurn.executionId : undefined);
  // Resume retains the task ID. Bind both the UI lock and IPC to this launch only.
  const stopVersion = scheduledTurn?.queueVersion;
  const runningReply = latestRunning && latestTurn.executionId === stopExecutionId ? latestTurn.id : undefined;
  const stopTurnId = stopVersion || (stopExecutionId || (isBusy && presence.sessionId === currentSessionId)
    ? runningReply : undefined);
  const stopTurn = stopTurnId ? async () => {
    try {
      if (!stopExecutionId) return (await window.pilotAPI.stopAgentRun(currentSessionId, stopTurnId)) === true;
      const target: TaskStopTarget = stopVersion
        ? { sessionId: currentSessionId, queueVersion: stopVersion }
        : { sessionId: currentSessionId, assistantMessageId: stopTurnId };
      return (await window.pilotAPI.cancelBackgroundTask(stopExecutionId, target)) === true;
    } catch (error) {
      flashBanner((error as Error).message);
      return false;
    }
  } : undefined;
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

  const workspaceName = workspacePath.split(/[\\/]/).filter(Boolean).at(-1) || workspacePath;
  const openTask = (selected: InboxTask) => {
    const rows = selected.outcomeId ? results : inbox;
    const target = rows.find((item) => taskKey(item) === taskKey(selected));
    if (target?.outcomeId && !target.messageId) return requestActivity((n) => n + 1);
    if (!target) return flashBanner('任务状态已变化，请重新查看任务动态。');
    if (target.sessionId !== currentSessionId) setCurrentSessionId(target.sessionId);
    else {
      selectionRevision.current++;
      setBranchAnchor(undefined);
    }
    setTaskFocus({ ...target, queue: target.queue && { ...target.queue } });
    setActiveNav('tasks');
  };
  const finishQueueFocus = (request: NonNullable<InboxTask['queue']>, found: boolean) => {
    if (taskFocus?.queue !== request) return;
    setTaskFocus(undefined);
    if (!found) flashBanner('未定位到该排队消息，请查看当前队列。');
  };
  const toolbarNavigation = (
    <div className="toolbar-navigation" role="group" aria-label="工作台操作">
      <ToolbarButton icon="sidebar" label={sidebarOpen ? '隐藏侧边栏' : '显示侧边栏'}
        controls="workbench-sidebar" expanded={sidebarOpen} onClick={() => setSidebarOpen((open) => !open)} />
      {desktopAvailable && <TaskInbox items={inbox} results={results} markRead={markResultsRead} request={activityRequest} onSelect={openTask} />}
      {!sidebarOpen && <button type="button" className="new-chat-button" disabled={!desktopAvailable} aria-label="新聊天"
        aria-keyshortcuts={permissions.platform === 'darwin' ? 'Meta+N' : 'Control+N'} onClick={handleNewSession}>
        <WorkbenchIcon name="compose" /><span>新聊天</span>
      </button>}
    </div>
  );
  return {
    activeArtifact, activeNav, activePlan, attachments, browserState, builtinChars, builtinSkills,
    checkingModel, chooseCommand, clipboardHistory, commandIndex, commandOptions,
    compactConversation, compacting, composerError, composerInput, connectionError, currentSession,
    currentSessionId, demoHint, demoNoteInput, demoState, desktopAvailable, detectedModels, displays,
    diyCanvasRef, diyDraft, execMode, exportReply, exportSessionHtml, flashBanner, handleNewSession, handleSend,
    inspectorTab, isBusy, isRecordingVoice, isSyncingMcp, isUserVoicing, kbHits, kbQuery, kbStatus,
    latestTurn, localPluginDraft, macroFeedback, macroParameters, mcpJsonDraft, micLevel,
    newMcpDraft, newSkillDraft, parallelBoard, parallelGoalSeed, pastedImages, pastingImages, pendingTurn,
    permissions, petCreation, pluginState, presence, promptInput, realtimeState, realtimeVadRef, replaySkill,
    replayingSkill, researchPlan, researchSelection, restorePrompt, runningElsewhere, saveBanner,
    openPermissionSettings: () => { setFromConversation(true); setActiveNav('settings'); },
    backToDraft: fromConversation ? () => {
      setActiveNav('tasks');
      requestAnimationFrame(() => composerInput.current?.focus({ preventScroll: true }));
    } : undefined,
    openBlankDraft, startLocalDraft, savedDrafts, retryingPrompt, checkingDraft, draftStorage, resetUnreadable,
    manageSession, removeDraft, hasCurrentDraft: hasDraft(draft),
    branchAnchor, branchConversation, openRelatedSession,
    inbox, results, markResultsRead, threadTasks, backgroundTasks, taskFocus, openTask, finishQueueFocus,
    savedSessionDrafts: new Set(Object.keys(drafts).filter(id => !isBlankDraftId(id) && hasDraft(drafts[id]))),
    clearCurrentDraft: () => { removeDraft(draftId); setResearchPlan(undefined); composerInput.current?.focus(); },
    missingSkill: Boolean(draft.skillId && !selectedSkill),
    needsWorkspace, acceptWorkspace: () => updateDraft({ workspaceDir: workspacePath, error: '' }),
    unconfirmedPrompt: pendingEntry && !pendingEntry.executionId ? undefined : draft.unconfirmed?.input.prompt, checkSubmission: () => handleSend(undefined, undefined, undefined, true),
    queuedTurnCount: queuedTurns.length, queuedTurns, queueEdit: draft.queueEdit,
    scheduledTurn, selectedSkill, sessions, setActiveArtifact, setActiveNav, setCheckingModel, setClipboardHistory,
    setCommandIndex, setCommandsDismissed, setConnectionError, setCurrentSessionId, setDemoHint,
    setDemoNoteInput, setDemoState, setDetectedModels, setDiyDraft,
    setInspectorTab, setIsSyncingMcp, setKbHits, setKbQuery, setKbStatus, setLocalPluginDraft,
    setMacroParameters, setMcpJsonDraft, setNewMcpDraft, setNewSkillDraft, setParallelBoard, setPetCreation,
    setParallelGoalSeed, setPastingImages, setPermissions, setPluginState, setResearchPlan,
    setResearchSelection, setSessions, setSettings, setShowInspector, setShowJsonImport,
    setSpriteDraft, setUpdateFeedInput, setUpdaterState, settings, showInspector, showJsonImport,
    sidebarOpen, sourceQuotes, linkedCheck, restoreLinkedCheck, spriteDraft, steerCurrentTurn: steeringTarget ? steerCurrentTurn : undefined,
    matchingSteering, pendingSteering: draft.pendingSteering, missingReceipts: draft.missingReceipts,
    reviewSteering, dismissSteering, retrySteering: (note: PendingSteering) => deliverSteering(note, 'retry'),
    steeringPending: draft.steeringPending, stopTurn, stopTurnId, tierLabelMap, toggleRealtimeCompanion, toggleVoiceInput,
    toolbarNavigation, totalPluginTools, turnRunning, updateDraft, updateFeedInput,
    updaterState, useSession, vadCallbacksRef, workspaceName, workspacePath,
  };
}

export type WorkbenchState = ReturnType<typeof useWorkbenchState>;
export { navigation, ToolbarButton, describeToolCall, SCRIPT_TEMPLATES, emptyDraft };
