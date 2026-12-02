export type AgentPhase =
  | 'idle'
  | 'planning'
  | 'coding'
  | 'browsing'
  | 'computer_use'
  | 'approval_needed'
  | 'completed'
  | 'error';

export type ExecutionMode = 'auto' | 'safe_code' | 'computer_use';

export interface PlanStep {
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'failed';
}

export interface SubAgentWorkerStatus {
  id: string;
  title: string;
  role: string;
  status: 'running' | 'done' | 'error';
  stepText: string;
  worktreePath?: string;
  summary?: string;
}

export interface PetPresenceState {
  phase: AgentPhase;
  statusText: string;
  stepProgress?: string;
  sessionId?: string;
  plan?: PlanStep[];
  pendingApproval?: ApprovalRequest | null;
  swarmWorkers?: SubAgentWorkerStatus[];
  isRecordingDemo?: boolean;
}

export interface ApprovalRequest {
  id: string;
  sessionId: string;
  toolName: string;
  title: string;
  detail: string;
  riskLevel: 'medium' | 'high';
  createdAt: number;
}

export interface ScreenActionRecord {
  id: string;
  timestamp: number;
  action: string;
  description: string;
  tier: 'tier1_os_script' | 'tier2_browser_dom' | 'tier3_ax_press' | 'tier4_vision';
  x?: number;
  y?: number;
  displayWidth?: number;
  displayHeight?: number;
  screenshotDataUrl?: string;
  semanticDump?: string;
}

export interface TerminalLogRecord {
  id: string;
  timestamp: number;
  cwd: string;
  command: string;
  output: string;
  exitCode: number;
  durationMs: number;
  sandboxed?: boolean;
}

export interface FileDiffRecord {
  id: string;
  snapshotId?: string;
  existedBefore?: boolean;
  reverted?: boolean;
  timestamp: number;
  filePath: string;
  operation: 'write' | 'edit';
  beforeSnippet: string;
  afterSnippet: string;
}

export interface ToolCallEntry {
  id: string;
  name: string;
  args: Record<string, unknown>;
  status: 'running' | 'awaiting_approval' | 'done' | 'error';
  result?: string;
  durationMs?: number;
  screenshotDataUrl?: string;
  targetPoint?: { x: number; y: number; w: number; h: number };
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: number;
  attachments?: string[];
  toolCalls?: ToolCallEntry[];
}

export interface SessionTokenStats {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  compactedCount?: number;
}

export interface AgentSession {
  id: string;
  title: string;
  workspaceDir: string;
  currentCwd?: string;
  plan?: PlanStep[];
  rollingSummary?: string;
  tokenStats?: SessionTokenStats;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
  screenActions: ScreenActionRecord[];
  terminalLogs?: TerminalLogRecord[];
  fileDiffs: FileDiffRecord[];
}

export interface TodoItem {
  id: string;
  title: string;
  done: boolean;
  dueAt?: number;
  notified?: boolean;
  priority: 'high' | 'normal' | 'low';
  createdAt: number;
}

export interface ClipboardHistoryItem {
  id: string;
  text: string;
  copiedAt: number;
}

export interface MemoryItem {
  id: string;
  category: 'preference' | 'contact' | 'path' | 'workflow' | 'fact';
  content: string;
  updatedAt: number;
}

export interface ScheduledAutomation {
  id: string;
  name: string;
  prompt: string;
  intervalMinutes: number;
  enabled: boolean;
  lastRunAt?: number;
  lastSummary?: string;
}

export interface AIModelConfig {
  provider: 'openai' | 'ollama';
  baseUrl: string;
  apiKey: string;
  workspaceId?: string;
  mainModel: string;
  coderModel: string;
  visionModel: string;
  embeddingModel?: string;
  asrEngine?: 'native' | 'whisper_cli' | 'openai_whisper';
  asrEndpoint?: string;
  asrModel?: string;
  systemPrompt: string;
  requireApprovalForSensitive: boolean;
  shakeToTakeover: boolean;
  enableOsSandbox?: boolean;
}

export interface PetBehaviorConfig {
  currentCharacter: string;
  behaviorMode: 'roam' | 'chase' | 'coding' | 'sleep' | 'pin';
  petScale: number;
  ghostMode: boolean;
  bubblesEnabled: boolean;
  keySyncEnabled: boolean;
  voiceSpeakEnabled?: boolean;
  selectionCompanionEnabled?: boolean;
  proactiveHintsEnabled?: boolean;
  customCharacters: Record<string, unknown>[];
}

export interface DeterministicMacroStep {
  kind: 'focus_app' | 'hotkey' | 'paste_text' | 'type_text' | 'wait_ms' | 'ax_press';
  value: string;
  app?: string;
}

export interface AppSkillDefinition {
  id: string;
  appName: string;
  keywords: string[];
  icon: string;
  summary: string;
  macPlaybook: string;
  winPlaybook: string;
  macroSteps?: DeterministicMacroStep[];
  builtin?: boolean;
}

export interface MCPServerConfig {
  id: string;
  name: string;
  transport: 'stdio' | 'sse' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabled: boolean;
}

export interface MCPServerRuntimeStatus {
  id: string;
  name: string;
  transport: 'stdio' | 'sse' | 'http';
  enabled: boolean;
  status: 'connected' | 'connecting' | 'error' | 'disabled';
  error?: string;
  tools: Array<{ name: string; description: string }>;
}

export interface LocalPluginToolManifest {
  name: string;
  description: string;
  runner: 'node' | 'python3' | 'sh' | 'powershell';
  entry: string;
  parameters?: Record<string, unknown>;
}

export interface LocalPluginManifest {
  id: string;
  name: string;
  version: string;
  icon?: string;
  description: string;
  enabled: boolean;
  dirPath?: string;
  tools: LocalPluginToolManifest[];
}

export interface KnowledgeSource {
  id: string;
  path: string;
  name: string;
  kind: 'folder' | 'file';
  docCount: number;
  chunkCount: number;
  indexedAt: number;
  hasVectors?: boolean;
}

export interface KnowledgeChunkHit {
  chunkId: string;
  sourcePath: string;
  fileName: string;
  heading: string;
  snippet: string;
  score: number;
  matchMode: 'hybrid_vector_bm25' | 'bm25_fts';
}

export interface KnowledgeBaseStatus {
  sources: KnowledgeSource[];
  totalDocs: number;
  totalChunks: number;
  vectorCount: number;
  indexing: boolean;
  progressText?: string;
}

export interface RecordedDemoEvent {
  timestamp: number;
  kind: 'app_focus' | 'ui_element' | 'clipboard' | 'note';
  app: string;
  windowTitle?: string;
  elementRole?: string;
  elementLabel?: string;
  detail: string;
}

export interface DemoRecorderState {
  recording: boolean;
  startedAt?: number;
  events: RecordedDemoEvent[];
  synthesizing?: boolean;
  lastGeneratedSkill?: AppSkillDefinition;
}

export interface UpdaterState {
  currentVersion: string;
  platformArch: string;
  checking: boolean;
  updateAvailable: boolean;
  latestVersion?: string;
  releaseNotes?: string;
  downloadUrl?: string;
  statusMessage: string;
}

export interface AppSettings {
  workspaceDir: string;
  ai: AIModelConfig;
  pet: PetBehaviorConfig;
  customSkills?: AppSkillDefinition[];
  memories?: MemoryItem[];
  todos?: TodoItem[];
  automations?: ScheduledAutomation[];
  mcpServers: MCPServerConfig[];
  knowledgeSources?: string[];
}

export interface DisplayInfo {
  index: number;
  id: number;
  label: string;
  isPrimary: boolean;
  bounds: { x: number; y: number; width: number; height: number };
  scaleFactor: number;
}

export interface SystemPermissions {
  platform: 'darwin' | 'win32' | 'linux';
  accessibility: boolean;
  screenRecording: boolean;
}
