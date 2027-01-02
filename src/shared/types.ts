import type { ImDispatchRecord, ImRequirement, WeChatDispatch } from './imDispatch';
import type { PetActionId } from './petActions';
import type { PetMotionPart } from './petMotion';
export type AgentPhase =
  | 'idle'
  | 'planning'
  | 'coding'
  | 'browsing'
  | 'computer_use'
  | 'approval_needed'
  | 'awaiting_user'
  | 'needs_verification'
  | 'completed'
  | 'error';

export const EXECUTION_MODES = ['auto', 'chat', 'safe_code', 'plan', 'computer_use', 'deep_research', 'background'] as const;
export type ExecutionMode = (typeof EXECUTION_MODES)[number];

export const FOREGROUND_APPROVAL_MESSAGE =
  '这一步需要前台审批，后台任务已停止。请在输入框下方选择「代码与受控浏览器」，发送尚未完成的要求并核对审批内容。';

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
  worktreePatchPath?: string;
  changedFiles?: string[];
  diffStat?: string;
  conflictFree?: boolean;
  merged?: boolean;
  summary?: string;
}

export interface PetPresenceState {
  phase: AgentPhase;
  statusText: string;
  stepProgress?: string;
  sessionId?: string;
  plan?: PlanStep[];
  pendingApproval?: ApprovalRequest | null;
  takeoverMessageId?: string;
  takeoverTargetAvailable?: boolean;
  swarmWorkers?: SubAgentWorkerStatus[];
  isRecordingDemo?: boolean;
  realtimeVoicePhase?: RealtimeVoicePhase;
  parallelRunningCount?: number;
}

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type ApprovalPolicy = 'untrusted' | 'on-request' | 'never';
export type ReasoningEffort = 'low' | 'medium' | 'high';
export type ExecPolicyEffect = 'allow' | 'prompt' | 'deny';

export interface ExecPolicyRule {
  id: string;
  prefix: string;
  effect: ExecPolicyEffect;
  reason?: string;
  createdAt?: number;
  scope?: 'user' | 'project' | 'builtin';
}

export interface ApprovalRequest {
  id: string;
  sessionId: string;
  /** Queue owner, when the approval belongs to a durable execution. */
  executionId?: string;
  toolName: string;
  title: string;
  detail: string;
  riskLevel: 'medium' | 'high';
  createdAt: number;
  rememberPrefix?: string;
  sandboxEscalation?: boolean;
  patchText?: string;
  hunkCount?: number;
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

/** Counts reported by a test runner, independent of the parent process exit code. */
export interface TestSummary {
  passed: number;
  failed: number;
  skipped: number;
  todo: number;
  cancelled: number;
  total: number;
  incomplete?: boolean;
}

export interface TerminalLogRecord {
  /** Only a descriptor crosses session IPC. The longer output is read on demand. */
  detail?: import('./terminalDetail').TerminalDetail;
  /** Binds the original project entry points to this check, without recording another command. */
  checkStamp?: string;
  /** Only set after the user withdrew this particular attempt and its exit was confirmed. */
  withdrawn?: boolean;
  stopConfirmed?: boolean;
  verificationIssue?: string;
  tests?: TestSummary;
  id: string;
  messageId?: string;
  toolId?: string;
  toolIndex?: number;
  aborted?: boolean;
  timedOut?: boolean;
  escalated?: boolean;
  timestamp: number;
  cwd: string;
  command: string;
  output: string;
  exitCode: number;
  durationMs: number;
  firstOutputMs?: number;
  sandboxed?: boolean;
  sandboxMode?: SandboxMode;
  sandboxViolation?: boolean;
}

export interface FileDiffRecord {
  id: string;
  messageId?: string;
  previousPath?: string;
  review?: import('./fileReview').ChangeProof;
  snapshotId?: string;
  existedBefore?: boolean;
  reverted?: boolean;
  revertedBlocks?: string[];
  selectionVersion?: number;
  timestamp: number;
  filePath: string;
  operation: 'write' | 'edit' | 'delete' | 'move';
  beforeSnippet: string;
  afterSnippet: string;
}

export type HarnessVerification = 'readback' | 'artifact' | 'receipt';
export type HarnessFailure = 'observation_required' | 'readback_failed' | 'duplicate_risk' | 'invalid_arguments';

export interface ToolCallEntry {
  id: string;
  name: string;
  args: Record<string, unknown>;
  status: 'running' | 'awaiting_approval' | 'done' | 'error';
  verification?: HarnessVerification;
  harnessFailure?: HarnessFailure;
  harnessRepair?: { id: string; reused: boolean; checks: number };
  harnessBrowserOrigin?: string;
  result?: string;
  durationMs?: number;
  screenshotDataUrl?: string;
  targetPoint?: { x: number; y: number; w: number; h: number };
}

export type BrowserLayout = 'side' | 'popup';
export const BROWSER_PROFILES = ['personal', 'work', 'test'] as const;
export type BrowserProfile = typeof BROWSER_PROFILES[number];

export interface ControlledBrowserTab {
  id: string;
  openerId?: string;
  profile?: BrowserProfile;
  title: string;
  url: string;
  loading: boolean;
}

export interface ResearchOptions {
  approvedQueries?: string[];
  includeKnowledge?: boolean;
  tabs?: Array<{ id: string; profile: BrowserProfile; version: number }>;
}

export type CanvasCardKind = 'note' | 'selection' | 'answer' | 'knowledge' | 'screen' | 'proposal';
export type CanvasCardColor = 'neutral' | 'blue' | 'green' | 'amber';
export interface CanvasCard {
  id: string;
  kind: CanvasCardKind;
  title: string;
  text: string;
  source?: string;
  imageId?: string;
  color: CanvasCardColor;
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface CanvasState {
  cards: CanvasCard[];
  edges: Array<{ source: string; target: string }>;
  viewport: { x: number; y: number; scale: number };
}
export type CanvasChange =
  | { type: 'pin'; card: Pick<CanvasCard, 'kind' | 'title' | 'text' | 'source'>; image?: string }
  | { type: 'edit'; id: string; patch: Partial<Pick<CanvasCard, 'title' | 'text' | 'color' | 'x' | 'y' | 'width' | 'height'>> }
  | { type: 'remove'; ids: string[] }
  | { type: 'connect'; source: string; target: string }
  | { type: 'viewport'; viewport: CanvasState['viewport'] };

export interface BrowserDownload {
  id: string;
  tabId: string;
  profile?: BrowserProfile;
  fileName: string;
  state: 'progressing' | 'completed' | 'cancelled' | 'interrupted';
  receivedBytes: number;
  totalBytes: number;
  filePath?: string;
  modifiedAt?: number;
  sourceHash?: string;
}

export interface ControlledBrowserState {
  open: boolean;
  layout: BrowserLayout;
  url: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  activeTabId?: string;
  profile?: BrowserProfile;
  tabs?: ControlledBrowserTab[];
  downloads?: BrowserDownload[];
  error?: string;
}

export type ControlledBrowserCommand =
  | { action: 'navigate'; url: string }
  | { action: 'layout'; layout: BrowserLayout }
  | { action: 'new_tab'; url?: string; profile?: BrowserProfile }
  | { action: 'switch_profile'; profile: BrowserProfile }
  | { action: 'switch_tab' | 'close_tab'; tabId: string }
  | { action: 'reveal_download'; downloadId: string }
  | { action: 'back' | 'forward' | 'reload' | 'close' };

export interface ChatThinkingBlock {
  type: 'thinking' | 'redacted_thinking';
  thinking?: string;
  signature?: string;
  data?: string;
  provider?: 'anthropic' | 'openai' | 'gemini' | 'local';
}

export interface ProjectCheck {
  /** A completed local attempt, for explicit references to this check in the next turn. */
  logId?: string;
  kind?: 'typecheck' | 'build' | 'test' | 'lint' | 'custom';
  /** Historical evidence shown for comparison only. */
  recheck?: {
    logId: string;
    exitCode: number;
    outcome: string;
    tests?: TestSummary;
    /** Older messages always compare against a selected terminal record. */
    source?: 'initial' | 'quote';
  };
  tests?: TestSummary;
  label: string;
  status: 'pending' | 'passed' | 'failed' | 'stale' | 'missing';
  exitCode?: number;
  durationMs?: number;
  detail?: string;
}

export interface ProjectReceipt extends ProjectCheck {
  /** Revisions already checked during this repair, including before interruption. */
  recheckRevisions?: string[];
  /** Earlier attempts keep only their linked log references and test counts, never output text. */
  priorRechecks?: Pick<ProjectReceipt, 'terminalLogId' | 'outputDigest' | 'exitCode' | 'tests'>[];
  withdrawnBy?: string;
  terminalLogId?: string;
  outputDigest?: string;
  uncertain?: boolean;
  inputs?: { paths: string[]; stamp: string };
  edited?: Array<{ path: string; version: string }>;
  kind: NonNullable<ProjectCheck['kind']>;
  key: string;
  inProject: boolean;
}

export interface ChatMessage {
  /** Omit local document jobs from model context and automatic memory. */
  localOnly?: boolean;
  sourceQuotes?: import('./sourceQuote').TurnQuote[];
  mentionPin?: import('./contextMention').MentionPin;
  sourceReferences?: import('./sourceReference').SourceReference[];
  /** Conversation context only. Never represents work performed in this session. */
  inherited?: boolean;
  patchApplied?: boolean;
  /** At least one of this reply's snapshots has expired. */
  changeHistoryTruncated?: boolean;
  undoTransactionIds?: string[];
  /** Composer text before local mention and slash command expansion. */
  originalPrompt?: string;
  inputContext?: { mode: ExecutionMode; goal?: string; skillId?: string; generated?: boolean };
  projectChecks?: ProjectCheck[];
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: number;
  thinkingBlocks?: ChatThinkingBlock[];
  attachments?: string[];
  attachmentDescription?: string;
  bundledInference?: boolean;
  /** How the final response compared with the two captured source values. */
  lookupCheck?: 'matched' | 'repaired' | 'ambiguous';
  routeBadge?: string;
  /** Local topic question bound to the preceding user request in this conversation. */
  presentationTopicFor?: string;
  sourceContext?: string;
  usage?: TokenUsage;
  durationMs?: number;
  firstTokenMs?: number;
  latency?: {
    queueMs: number;
    firstModelMs?: number;
    firstReadMs?: number;
    firstActionMs?: number;
    localStage?: 'loading' | 'queued' | 'inference';
    modelLoadMs?: number;
    modelQueueMs?: number;
  };
  failed?: boolean;
  retryable?: boolean;
  /** The isolated worker cannot resume this action. Keep any prior checkpoint for review. */
  requiresForegroundApproval?: boolean;
  interruptedOnShutdown?: boolean;
  runStatus?: 'running' | 'answered' | 'awaiting_user' | 'completed' | 'needs_verification' | 'partially_completed' | 'failed' | 'stopped';
  taskOriginId?: string;
  executionId?: string;
  assistedExecution?: boolean;
  wrongAction?: boolean;
  wrongActionToolId?: string;
  regressionCase?: RegressionCase;
  requirements?: RequirementResult[];
  harnessBrowserProfile?: BrowserProfile;
  harnessRetained?: boolean;
  harnessForgotten?: boolean;
  executionMode?: ExecutionMode;
  imagePrompt?: string;
  artifacts?: string[];
  presentationFiles?: import('./presentation').PresentationFile[];
  cadSnapshot?: import('./cad').CadSnapshot;
  wordFiles?: import('./wordRevision').WordSource[];
  wordQuestion?: import('./wordRevision').WordQuestion;
  slidePdf?: { sourceId: string; digest: string; file: string };
  presentationQuestion?: import('./presentation').PresentationQuestion;
  chartCorrectionFor?: string;
  chartEvidence?: import('./presentation').ChartEvidence;
  toolCalls?: ToolCallEntry[];
  morningActions?: MorningBriefAction[];
  quickActions?: ChatQuickAction[];
  acceptsSteering?: boolean;
  steeringHint?: string;
  steeringNotes?: Array<{ id: string; text: string; createdAt: number; appliedAt?: number; control?: 'stop' }>;
}

export interface ChatQuickAction {
  id: string;
  label: string;
  kind: 'contact_disambiguate' | 'prompt' | 'install_canonical' | 'save_workflow' | 'undo_transaction' | 'approve_plan';
  prompt?: string;
  targetMode?: ExecutionMode;
  workflowDraft?: CustomSlashWorkflow;
  undoTxId?: string;
  contactChoice?: {
    requestId?: string;
    app: 'wechat' | 'wecom' | 'lark' | 'dingtalk';
    alias: string;
    resolvedName: string;
    pendingAction: 'send_text' | 'send_file' | 'open_chat' | 'read_recent';
    text?: string;
    filePath?: string;
  };
}

export interface RegressionCase {
  id: string;
  family: 'browser' | 'desktop' | 'office' | 'research' | 'task';
  check: 'target' | 'submission' | 'artifact' | 'readback' | 'resume';
  browserCases: number[];
  evidence?: {
    reason: HarnessFailure | 'reported_wrong_action' | 'action_failed' | 'verification_missing' | 'verified_result';
    recovery: 'none' | 'reobserve' | 'verified_retry' | 'resumed';
    verification: 'none' | 'inferred' | HarnessVerification;
  };
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens?: number;
  costUsd?: number;
  cacheSavedUsd?: number;
  modelUsed?: string;
  failoverFrom?: string;
  estimated?: boolean;
}

export interface SessionTokenStats extends TokenUsage {
  compactedCount?: number;
}

export type BrowserCheck =
  | { type: 'page_text'; url: string; expected: string; label?: string; tabId?: string }
  | { type: 'input_value'; url: string; expected: string; label?: string; displayValue?: string; exactValue?: boolean; tabId?: string };
export type DesktopCheck =
  | { type: 'desktop_text'; app?: string; expected: string; backgroundWindowId?: string; expectedWindowId?: string }
  | { type: 'window_title'; app?: string; expected: string; backgroundWindowId?: string; expectedWindowId?: string }
  | { type: 'desktop_value'; app: string; windowId: string; label: string; role: string; expected: string };
/** Pre-edit evidence for code tasks. Retains fingerprints only, never source or test titles. */
export interface SourceBaseline {
  stamp: string;
  code: string;
  suite: boolean;
  tests: string[];
  testBodies?: string[];
  returned?: string;
  replacement?: string;
}

export type FileOutputCheck = {
  /** A readable file alone cannot clear an unresolved visual requirement. */
  imageIssue?: string;
  sourceBaseline?: SourceBaseline;
  type: 'file_output'; path: string; baseline: string | null;
  /** Digest of the original bytes on coarse clocks. Never supplied by the model. */
  baselineContent?: { version: string; sha256: string };
  content?: { bytes: number; sha256: string };
  /** Bound only after a direct write of the user's exact text reached disk. */
  exactWrite?: { version: string | null; ruleHash: string };
};
export type TaskCheck =
  | BrowserCheck
  | DesktopCheck
  | { type: 'browser_health'; url: string; tabId?: string }
  | { type: 'browser_download'; downloadId: string }
  | FileOutputCheck
  | { type: 'office_content'; path: string; sheet?: string; cell?: string; slide?: number; paragraph?: number;
      expected?: string | number | boolean | null; formula?: string };

export interface BrowserEffectRecord {
  key: string;
  kind: 'submit' | 'upload';
  at: number;
  originTabId?: string;
  receipt?: { check: BrowserCheck; confirmed: boolean };
}

export interface OutputContentRule {
  path: string;
  kind: 'exact' | 'includes' | 'excludes';
  text: string;
}

export interface RequirementResult {
  label: string;
  passed: boolean;
  detail?: string;
  pageReceipt?: { origin: string; text: string };
  pageSource?: { origin: string; text: string };
  contentPath?: string;
  repair?: 'pending' | 'verified' | 'incomplete';
}

export interface TaskRequirements {
  outputContent?: OutputContentRule[];
  withdrawnOutputs?: string[];
  outputs: FileOutputCheck[];
  minimumOutputs: number;
  preserve: Array<{ path: string; digest: string | null }>;
  effects: Array<BrowserEffectRecord['kind'] | 'message'>;
  deliveries?: ImRequirement[];
}

/** Only retained while an approved patch is missing its final receipt. */
export interface PendingPatch {
  workspace: string;
  cwd: string;
  text: string;
  targets: Array<{
    path: string;
    parent: string;
    parentId: string;
    before: string | null;
    expected: string | null;
    applied?: boolean;
    creating?: boolean;
  }>;
}

export interface ProjectRepairCheck {
  command: string;
  stamp: string;
}

export interface TaskCheckpoint {
  reviewProgress?: import('./fileReview').ReviewProgress;
  steeringNotes?: ChatMessage['steeringNotes'];
  project?: {
    cwd: string;
    receipts: ProjectReceipt[];
    /** Re-discover all checks in order on resume. Older checkpoints stored a single check. */
    repair?: ProjectRepairCheck[] | ProjectRepairCheck;
    /** The initial source tree for a multi-check comparison. */
    repairSourceStamp?: string;
    /** Optional original inventory for expanding a single check during execution. */
    steeringSourceStamp?: string;
    /** Proofs only. Additional commands are rediscovered from the user's saved instructions. */
    checkAdditions?: Array<{ stamp: string; revision: string }>;
  };
  removedFiles?: string[];
  completedPatchFiles?: string[];
  workflow?: { id: string; inputs?: unknown; key?: string; revision?: string; cwd?: string };
  handedOffAction?: { receipt?: string; receiptId?: string; submit?: boolean };
  pageLookupOrigin?: string;
  pendingSlidePdf?: { sourceId: string; digest: string; instruction: string; output?: string };
  pageExport?: {
    requestId: string;
    outputPath: string;
    destination: import('./fileReview').FileVersionGuard;
    observed?: boolean;
    publication?: import('./fileReview').FileVersionGuard;
  };
  handedOffFields?: { fillId: string; labels: string[]; required: string[]; revisions: string[] };
  handedOffReceipts?: Array<{ receipt: string; submit?: boolean }>;
  weChatTarget?: import('./imDispatch').WeChatTarget;
  /** A paste may have reached this editor. Never paste again during recovery. */
  weChatDraft?: WeChatDispatch;
  desktopPermission?: import('./desktopAccess').DesktopPermissionIssue;
  weChatDispatch?: WeChatDispatch;
  imDispatches?: ImDispatchRecord[];
  requirements?: TaskRequirements;
  userMessageId: string;
  assistantMessageId: string;
  checks: TaskCheck[];
  actionAttempted: boolean;
  reason?: string;
  browserUrl?: string;
  browserTabId?: string;
  browserRecoveryTabId?: string;
  browserEffectsNeedReview?: boolean;
  browserProfile?: BrowserProfile;
  restricted?: boolean;
  browserEffects?: BrowserEffectRecord[];
  browserFields?: BrowserCheck[];
  canVerifyBrowserFields?: boolean;
  desktopFields?: Extract<DesktopCheck, { type: 'desktop_value' }>[];
  canVerifyDesktopFields?: boolean;
  unverifiedBrowserFields?: string[];
  fileOutputs?: FileOutputCheck[];
  nextStep?: string;
  takeoverGate?: TakeoverGate;
  olderUnverifiedActions?: boolean;
  operationIds?: string[];
  recentActions: Array<{
    tool: string;
    action?: string;
    imDispatchId?: string;
    patch?: PendingPatch;
    status: 'pending' | 'reported' | 'unconfirmed' | 'verified' | 'withdrawn';
    proof?: FileOutputCheck | Extract<DesktopCheck, { type: 'desktop_value' }>;
  }>;
}

export interface TakeoverGate {
  kind: 'login' | 'verification' | 'visible_blocker' | 'ambiguous_target';
  surface: 'browser' | 'desktop';
  url?: string;
  tabId?: string;
  profile?: BrowserProfile;
  appName?: string;
  blockerText?: string;
}

export interface BackgroundTask {
  outcome?: { id: string; messageId?: string; unread: boolean };
  checkpointMessageId?: string;
  queueVersion?: string;
  queueHeld?: boolean;
  id: string;
  sessionId: string;
  label: string;
  source: 'chat' | 'schedule' | 'event' | 'remote';
  status: 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';
  createdAt: number;
  updatedAt: number;
  lane?: 'foreground' | 'background' | 'research' | 'chat';
  detail?: string;
}

export interface AgentSession {
  pinned?: boolean;
  customTitle?: boolean;
  tabHandoffOrigin?: string;
  id: string;
  title: string;
  workspaceDir: string;
  goal?: string;
  currentCwd?: string;
  plan?: PlanStep[];
  checkpoint?: TaskCheckpoint;
  rollingSummary?: string;
  compactedThroughMessageId?: string;
  tokenStats?: SessionTokenStats;
  forkedFrom?: {
    sessionId: string;
    title?: string;
    kind?: 'edit' | 'reply';
    messageId?: string;
    checkpointId?: string;
    forkedAt: number;
  };
  worktree?: {
    baseRepoDir: string;
    worktreePath: string;
    branch: string;
    createdAt: number;
    merged?: boolean;
  };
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
  source?: string;
  subjectKey?: string;
  confidence?: number;
  sourceSessionId?: string;
  hitCount?: number;
  supersededBy?: string;
  embedding?: number[];
}

export interface PersonalEventRule {
  id: string;
  source: 'folder' | 'calendar' | 'mail' | 'webpage';
  target: string;
  argumentsJson?: string;
  name: string;
  prompt: string;
  enabled: boolean;
  includeDetails: boolean;
}

export interface PersonalEventSource { id: string; label: string; }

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
  modelMode?: 'auto' | 'bundled' | 'configured';
  localFastMode?: boolean;
  localComputeBackend?: 'auto' | 'vulkan' | 'cuda' | 'directml' | 'cpu';
  autoEscalateToCloud?: boolean;
  harnessLearningEnabled?: boolean;
  harnessFailureLearningEnabled?: boolean;
  localTextModelPath?: string;
  localDraftModelPath?: string;
  enableIndustrialAdapter?: boolean;
  enableSpeculativeDecoding?: boolean;
  localImageModelPath?: string;
  provider: 'openai' | 'openai_responses' | 'ollama' | 'anthropic' | 'gemini';
  baseUrl: string;
  apiKey: string;
  workspaceId?: string;
  mainModel: string;
  coderModel: string;
  visionModel: string;
  grounderProvider?: 'inherit' | 'openai' | 'ollama';
  grounderBaseUrl?: string;
  grounderApiKey?: string;
  grounderModel?: string;
  backgroundExecutionPreferred?: boolean;
  autoMemoryEnabled?: boolean;
  embeddingModel?: string;
  failoverProfileIds?: string[];
  sessionBudgetUsd?: number;
  asrEngine?: 'native' | 'whisper_cli' | 'openai_whisper';
  asrEndpoint?: string;
  asrModel?: string;
  systemPrompt: string;
  requireApprovalForSensitive: boolean;
  confirmVerifiedDesktopMessages?: boolean;
  shakeToTakeover: boolean;
  enableOsSandbox?: boolean;
  sandboxMode?: SandboxMode;
  sandboxAllowNetwork?: boolean;
  approvalPolicy?: ApprovalPolicy;
  reasoningEffort?: ReasoningEffort;
}

export interface PetBehaviorConfig {
  currentCharacter: string;
  visible?: boolean;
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

export interface CustomPetProgress {
  requestId: string;
  stage: 'preparing' | 'drawing' | 'cutout' | 'motion' | 'review' | 'repair';
  revision?: string;
  sampling?: { step: number; total: number };
}

export const PET_QUALITY_ISSUES = ['subject', 'anatomy', 'framing', 'background', 'halo', 'fragmented', 'motion', 'deformation', 'review_unavailable'] as const;
export type PetQualityIssue = typeof PET_QUALITY_ISSUES[number];

export interface PetQualityReport {
  status: 'passed' | 'needs_review';
  attempts: number;
  issues: PetQualityIssue[];
  advice: string;
  revisions: string[];
}

export interface CustomPetDraft {
  id: string;
  previewUrl: string;
  motion: PetMotionPart[];
  source?: 'generated' | 'imported';
  quality?: PetQualityReport;
  actions?: PetActionId[];
}

export interface DeterministicMacroStep {
  kind: 'left' | 'right' | 'scroll' | 'drag' | 'key' | 'text';
  window: { id: string; title: string; x: number; y: number; width: number; height: number };
  at: number;
  x?: number;
  y?: number;
  x2?: number;
  y2?: number;
  key?: number;
  flags?: number;
  count?: number;
  dx?: number;
  dy?: number;
  text?: string;
  semanticAnchor?: { role?: string; label?: string; textTemplate?: string };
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
  parameters?: Array<{ key: string; label: string; defaultValue?: string; required?: boolean }>;
  macroPlatform?: 'darwin' | 'win32';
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
  resources?: Array<{ uri: string; name: string; description?: string; mimeType?: string }>;
  prompts?: Array<{ name: string; description?: string; arguments?: Array<{ name: string; description?: string; required?: boolean }> }>;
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
  macroStatus?: string;
}

export interface UpdaterState {
  currentVersion: string;
  platformArch: string;
  checking: boolean;
  updateAvailable: boolean;
  latestVersion?: string;
  releaseNotes?: string;
  downloadUrl?: string;
  downloadSha256?: string;
  downloading?: boolean;
  downloadPercent?: number;
  downloadedBytes?: number;
  totalBytes?: number;
  downloadedFilePath?: string;
  statusMessage: string;
}

export type WorkbenchTheme = 'dark' | 'light';

export interface ProfileCard {
  id: string;
  label: string;
  category: 'identity' | 'contact' | 'address' | 'invoice' | 'template';
  value: string;
  sensitive?: boolean;
  updatedAt: number;
}

export interface CustomSlashWorkflow {
  id: string;
  command: string;
  title: string;
  description: string;
  promptTemplate: string;
  icon?: string;
  builtin?: boolean;
}

export interface ModelProfile {
  workspaceId?: string;
  id: string;
  name: string;
  provider: 'openai' | 'openai_responses' | 'ollama' | 'anthropic' | 'gemini';
  baseUrl: string;
  apiKey: string;
  mainModel: string;
  coderModel?: string;
  visionModel?: string;
  reasoningEffort?: ReasoningEffort;
  failoverPriority?: number;
  updatedAt: number;
}

export interface AppSettings {
  workbenchTheme?: WorkbenchTheme;
  taskNotifications?: boolean;
  morningBrief?: MorningBriefSettings;
  mail?: MailConnectorSettings;
  eventRules?: PersonalEventRule[];
  workspaceDir: string;
  ai: AIModelConfig;
  modelProfiles?: ModelProfile[];
  activeModelProfileId?: string;
  pet: PetBehaviorConfig;
  customSkills?: AppSkillDefinition[];
  memories?: MemoryItem[];
  todos?: TodoItem[];
  automations?: ScheduledAutomation[];
  mcpServers: MCPServerConfig[];
  knowledgeSources?: string[];
  profileCards?: ProfileCard[];
  slashWorkflows?: CustomSlashWorkflow[];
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
  /** The native query failed or returned an invalid payload. No denial was observed. */
  unavailable?: boolean;
  platform: 'darwin' | 'win32' | 'linux';
  accessibility: boolean;
  screenRecording: boolean;
  inputMonitoring?: boolean;
}

export type MacSystemPermission = 'accessibility' | 'screen-recording' | 'input-monitoring' | 'full-disk-access';

export interface CanonicalBundleStatus {
  canonicalPath: string;
  currentBundlePath: string;
  isCanonical: boolean;
  canonicalInstalled: boolean;
  signingMode: 'developer_id' | 'apple_development' | 'custom_cert' | 'adhoc_sealed';
  signingIdentity: string;
  teamIdentifier?: string;
  cdHash?: string;
  availableIdentities: string[];
  duplicateBundles: string[];
  linkedWorkspaceRoot?: string;
}

export interface CanonicalInstallResult {
  ok: boolean;
  canonicalPath: string;
  signingMode: CanonicalBundleStatus['signingMode'];
  signingIdentity: string;
  cdHash?: string;
  cleanedDuplicates: string[];
  relaunching?: boolean;
  error?: string;
}

export interface WorkspaceAccessCheck {
  directory: string;
  status: 'readable' | 'denied' | 'unavailable';
}

// ============================================================================
// P2-A: Codex-Style Parallel Task Board + Git Worktree Hunk Review & Commit
// ============================================================================

export interface WorktreeDiffLine {
  type: 'context' | 'add' | 'del';
  content: string;
  oldLine?: number;
  newLine?: number;
}

export interface WorktreeDiffHunk {
  id: string;
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: WorktreeDiffLine[];
  patchText: string;
}

export interface WorktreeFileDiff {
  filePath: string;
  status: 'modified' | 'added' | 'deleted';
  additions: number;
  deletions: number;
  hunks: WorktreeDiffHunk[];
  fullPatch: string;
}

export type ParallelTaskStatus =
  | 'queued'
  | 'running'
  | 'testing'
  | 'review'
  | 'committed'
  | 'merged'
  | 'failed'
  | 'cancelled';

export interface ParallelTaskCreateItem {
  title: string;
  role?: string;
  prompt: string;
  useWorktree?: boolean;
  autoTestHeal?: boolean;
  testCommand?: string;
}

export interface ParallelTaskItem {
  id: string;
  title: string;
  role: string;
  prompt: string;
  status: ParallelTaskStatus;
  stepText: string;
  workspaceDir: string;
  repoRoot?: string;
  worktreePath?: string;
  worktreeSubdir?: string;
  branchName?: string;
  baseCommit?: string;
  useWorktree: boolean;
  requireWorktree?: boolean;
  autoTestHeal: boolean;
  testCommand?: string;
  testPassed?: boolean;
  lastCheck?: ProjectCheck;
  testedTree?: string;
  lastTestOutput?: string;
  healAttempts: number;
  summary?: string;
  streamingOutput?: string;
  diffSource?: 'working_tree' | 'branch_commits';
  commitSha?: string;
  commitMessage?: string;
  prUrl?: string;
  error?: string;
  plan?: PlanStep[];
  toolCalls: ToolCallEntry[];
  terminalLogs: TerminalLogRecord[];
  diffs: WorktreeFileDiff[];
  createdAt: number;
  updatedAt: number;
  durationMs?: number;
}

export interface ParallelBoardState {
  tasks: ParallelTaskItem[];
  maxConcurrency: number;
  runningCount: number;
}

// ============================================================================
// P2-B: Muse-Style Full-Duplex Realtime Voice + Live Screen Co-Reading
// ============================================================================

export type RealtimeVoicePhase = 'idle' | 'listening' | 'transcribing' | 'thinking' | 'speaking';

export interface RealtimeScreenContext {
  capturedAt: number;
  appName?: string;
  windowTitle?: string;
  focusedLabel?: string;
  selectedText?: string;
  ocrSummary?: string;
  thumbnailDataUrl?: string;
  displayIndex: number;
}

export interface RealtimeTurnItem {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt: number;
  interrupted?: boolean;
  screenApp?: string;
  screenTitle?: string;
  thumbnailDataUrl?: string;
  actionExecuted?: boolean;
  actionSessionId?: string;
}

export interface RealtimeCompanionState {
  active: boolean;
  phase: RealtimeVoicePhase;
  muted: boolean;
  coReadScreen: boolean;
  allowActionDispatch?: boolean;
  displayIndex: number;
  ttsEnabled: boolean;
  ttsRate: number;
  statusText: string;
  liveTranscript?: string;
  streamingReply?: string;
  latestScreen?: RealtimeScreenContext;
  turns: RealtimeTurnItem[];
  bargeInCount: number;
}

export const REMOTE_PROVIDERS = ['telegram', 'feishu', 'wecom'] as const;
export type RemoteProvider = typeof REMOTE_PROVIDERS[number];

export interface RemoteChannelSettings {
  provider: RemoteProvider;
  enabled: boolean;
  appId: string;
  recipient: string;
  operator: string;
  brief: boolean;
  progressScreens?: boolean;
  profile: BrowserProfile;
}

export interface RemoteChannelStatus extends RemoteChannelSettings {
  hasSecret: boolean;
  status: 'off' | 'connecting' | 'connected' | 'error';
}

export interface RemoteChannelUpdate extends RemoteChannelSettings {
  secret?: string;
}

export interface MorningBriefSettings {
  enabled: boolean;
  time: string;
  calendar: boolean;
  reminders: boolean;
  notes: boolean;
  mail?: boolean;
  lastDate?: string;
}

export interface MailConnectorSettings {
  provider: 'off' | 'apple' | 'imap';
  host?: string;
  port?: number;
  user?: string;
  appPassword?: string;
}

export interface PersonalMailMessage {
  id: string;
  from: string;
  subject: string;
  date?: string;
  summary: string;
}

export interface PersonalAgenda {
  events?: Array<{ id?: string; title: string; start: string; end: string; calendar: string }>;
  reminders?: Array<{ title: string; due?: string; list: string }>;
  notes?: Array<{ id?: string; title: string; folder: string; modified?: string }>;
  mail?: PersonalMailMessage[];
  errors: string[];
}

export interface MorningBriefAction {
  id: string;
  label: string;
  prompt: string;
}
