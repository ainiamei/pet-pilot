import { conversationTransactions, selectTransaction } from '../turnUndo';
import { lineValue, type LineLookup } from '../lineLookup';
import type { ImJournal } from '../imMessengerTool';
import type { CommandWatch } from '../projectVerification';
import type { CommandStream } from '../liveCommands';
import type { TerminalDetailOutput } from '../../../shared/terminalDetail';
import { BrowserWindow } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AIModelConfig,
  AgentSession,
  AppSkillDefinition,
  BrowserCheck,
  ChatQuickAction,
  DesktopCheck,
  FileDiffRecord,
  MemoryItem,
  PlanStep,
  ScheduledAutomation,
  ScreenActionRecord,
  SubAgentWorkerStatus,
  TerminalLogRecord
} from '../../../shared/types';
import { exportWorkbook } from '../chatTableExport';
import { exportMarkdownDocument, isDocumentFormat, resolveOfficeOutputPath } from '../../export/documentExporter';
import { type BrowserActionBinding, type BrowserActionResult, type BrowserFieldEdit, type BrowserSemanticSnapshot, SemanticBrowserEngine } from '../../drivers/browserEngine';
import { desktopControlRef, MouseClickMode, OcrTextBlock, OSDriver, UIElementNode, type CapturedScreen, type ObservedDesktopContext } from '../../drivers/osDriver';
import { SoMAnnotator } from '../../drivers/somAnnotator';
import { StatefulWorkspaceTools } from '../../drivers/statefulShell';
import { runToolCommand } from './toolCommand';
import type { VerificationDisposition } from './codexVerifyAndReview';
import type { CheckEvent } from '../projectVerification';
import { runPostEditAutoDiagnostics } from '../editDiagnosticsAndCompaction';
import { LocalKnowledgeBase } from '../../rag/localKnowledgeBase';
import { recentPublications } from '../../research/publications';
import { inspectOfficeFile, officeFormat, patchOfficeFile } from '../../office/officeFile';
import { auditOfficeDelivery } from '../../office/deliveryAudit';
import { AppStore } from '../../store/appStore';
import { LLMToolSpec, ModelRouter } from '../modelRouter';
import type { SubAgentSwarmRunner, SubAgentTaskInput } from '../subAgentSwarm';
import { fastReadWebUrl, fastReadWebUrls, fastWebSearch } from './webSearchTool';

import { summarizeExecution } from '../executionQuality';
import { runVerifiedMessagingSkill } from '../verifiedMessagingSkill';
import { isFilesystemAccessDenied } from '../../drivers/workspaceAccess';
import { handleVisualFallback, sameDesktopWindow, type VisualActionState } from './visualControl';

import { BROWSER_EFFECT_LABEL, DRAFT_SUBMISSION_BLOCKED, inspectBrowserEffect, isReceiptTab, type BrowserEffectJournal } from '../browserEffects';
import { containsSensitiveUiKeyword } from '../safetyGuard';
import { desktopAuthGate, TakeoverRequired } from '../takeoverDetector';
import { newSubmissionReceipts, type EvidenceTarget } from '../browserEvidenceReview';
import { verifyDesktopCheck } from '../taskChecks';
import { PersonalAgendaConnector } from '../../connectors/personalAgenda';
import { MailConnector } from '../../connectors/mailConnector';
import { WinAgendaConnector } from '../../connectors/winAgenda';
import { queryCodeSymbols, type SymbolQuery } from '../codeSymbols';
import {
  formatClipboardHistoryForTool,
  getSharedClipboardHistory,
  type ClipboardItemKind
} from '../../memory/clipboardHistory';
import { getSharedUndoLedger, type UndoTransaction } from '../../store/undoLedger';
import {
  executeDocumentTemplateTool,
  type DocumentTemplateArgs
} from '../../office/documentTemplateEngine';
import { extractPdfTextUniversal } from '../../office/pdfExtractor';
import { normalizeCommonToolArgs, smartHeadTailTruncate } from './toolResilience';
import { advancedGrepSearch, guardEditTarget } from './codexPatchEngine';
import { tryExecuteCodexBuiltinTool } from './codexToolDispatch';
import { tryExecuteDesktopUtilityTool } from './desktopToolsDispatch';
import type { ClaudePermissionMode } from '../execPolicy';
import type { HunkDecision, PatchHunkReviewPlan } from '../hunkApprovalEngine';
import {
  type SandboxEscalationDecision,
  type SandboxEscalationRequest
} from '../sandboxEscalation';
import { parseNaturalAutomationRule } from '../../connectors/automationStudio';
import { runLocalImageTurn } from '../localImageTurn';
import { aggregateTable, TABLE_AGGREGATIONS } from './tableAggregate';
import { readResearchSource, searchResearchWeb } from '../../research/publicWeb';

export class BrowserProgress {
  private lastSignature = '';
  private attempts = new Map<string, BrowserActionResult['outcome']>();

  observe(snapshot: BrowserSemanticSnapshot): void {
    const signature = JSON.stringify([snapshot.mode, snapshot.url, snapshot.title, snapshot.textExcerpt,
      snapshot.elementsText.replace(/\[@b\d+\]/g, '')]);
    if (signature !== this.lastSignature) this.attempts.clear();
    this.lastSignature = signature;
  }

  reason(key: string): string | undefined {
    const outcome = this.attempts.get(key);
    if (!outcome) return;
    return outcome === 'blocked' ? '同一操作已受阻，请先等待页面变化或更换路径。' :
      '重复操作已拦截，上次结果仍待确认。请先查询回执或重新观察。';
  }

  record(key: string, outcome: BrowserActionResult['outcome']): void {
    if (outcome !== 'verified') this.attempts.set(key, outcome);
  }
}

export interface ToolExecutionContext {
  store: AppStore;
  workspaceDir: string;
  currentCwd: string;
  setCurrentCwd: (nextCwd: string) => void;
  aiConfig: AIModelConfig;
  onImageProgress?: (statusText: string) => void;
  publicWebOnly?: boolean;
  osDriver: OSDriver;
  somAnnotator: SoMAnnotator;
  browserEngine: SemanticBrowserEngine;
  observedBatchSubjects?: ReadonlyMap<string, string>;
  expectedSlideCount?: number;
  presentationDesign?: import('../../../shared/presentation').PresentationDesign;
  presentationSource?: (input: string) => Buffer;
  presentationPdf?: import('../presentationPdf').PresentationPdf;
  slideDocuments?: import('../presentationSources').PresentationSources;
  officePatchGuard?: import('../../office/officeFile').OfficePatchGuard;
  verifyNewFile?: (file: string) => void;
  verifyRevision?: (file: string) => void;
  verifyBrowserBinding?: () => Promise<BrowserActionBinding | undefined>;
  allowBrowserDownloads?: boolean;
  browserProgress?: BrowserProgress;
  browserEffects?: BrowserEffectJournal;
  visualState?: VisualActionState;
  authorizeVisualAction?: (details: Record<string, unknown>) => Promise<string | undefined>;
  desktopState?: DesktopActionState;
  authorizeDesktopPress?: (selector: string) => Promise<string | undefined>;
  imJournal?: ImJournal;
  selectedFiles?: string[];
  authorizeImSend?: (summary: string) => Promise<boolean>;
  permissionMode?: ClaudePermissionMode;
  onProjectCheck?: (event: CheckEvent) => void;
  coverageIssue?: (command: string, tests: CheckEvent['tests']) => string | undefined;
  requireEveryTest?: boolean;
  verificationDisposition?: VerificationDisposition;
  authorizeVerification?: (command: string) => Promise<string | undefined>;
  onPlannedEdits?: (edits: ReadonlyArray<{ path: string; content: string | null }>, approvedPatch?: string) => void;
  onPatchCreate?: (file: string) => (() => void) | undefined;
  authorizePatchHunks?: (plan: PatchHunkReviewPlan, patchText: string) => Promise<Record<string, HunkDecision> | null>;
  authorizeSandboxEscalation?: (req: SandboxEscalationRequest) => Promise<SandboxEscalationDecision>;
  workspaceTools: StatefulWorkspaceTools;
  modelRouter: ModelRouter;
  knowledgeBase?: LocalKnowledgeBase;
  swarmRunner?: SubAgentSwarmRunner;
  getPetWindow: () => BrowserWindow | null;
  getWorkbenchWindow: () => BrowserWindow | null;
  getSelectionWindow?: () => BrowserWindow | null;
  onSettingsChanged: () => void;
  confirmMacroSubmit?: () => Promise<string | undefined>;
  replayRecordedSkill?: (skill: AppSkillDefinition, values: unknown, signal: AbortSignal) => Promise<{ ok: boolean; completed: number; error?: string }>;
  onPlanUpdate: (steps: PlanStep[]) => void;
  onSwarmProgress?: (workers: SubAgentWorkerStatus[]) => void;
  onScreenAction: (rec: ScreenActionRecord) => void;
  watchCommand?: (command: string, cwd: string) => CommandWatch | undefined;
  beginCommand?: (command: string, escalated: boolean, checkKind?: CommandWatch['kind']) => CommandStream;
  collectTerminalDetail?: boolean;
  onTerminalLog: (log: TerminalLogRecord, detailOutput?: TerminalDetailOutput) => void;
  readSource?: (filePath: string) => string | undefined;
  lineLookup?: LineLookup;
  onFileDiff: (diff: FileDiffRecord) => void;
  undoSession?: AgentSession;
  onUndoTransaction?: (transaction: { id: string; label: string }) => void;
  userPromptHint?: string;
  signal: AbortSignal;
}

export interface ToolExecutionOutput {
  text: string;
  generatedImage?: { prompt: string; issue?: string; content: { bytes: number; sha256: string } };
  verifiedLineValue?: string;
  documentProof?: { bytes: number; sha256: string };
  outcome?: 'ok' | 'blocked';
  quickActions?: ChatQuickAction[];
  imDispatchId?: string;
  browserVerification?: BrowserCheck;
  browserVerifications?: BrowserCheck[];
  browserEvidenceTarget?: EvidenceTarget;
  browserObservation?: { documentId: string; url: string; subjects: string[] };
  observedPopup?: boolean;
  observedSubmission?: boolean;
  clickBlockedBeforeDispatch?: boolean;
  desktopVerification?: Extract<DesktopCheck, { type: 'desktop_value' }>;
  data?: unknown;
  screenshotDataUrl?: string;
  targetPoint?: { x: number; y: number; w: number; h: number };
}

export const BUILTIN_TOOL_SPECS: LLMToolSpec[] = [
  {
    type: 'function',
    function: {
      name: 'generate_image',
      description: '仅在用户明确要求画图时，将画面描述传给本地绘图引擎，生成可交付的 512 × 512 PNG。',
      parameters: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'], additionalProperties: false }
    }
  },
  {
    type: 'function',
    function: {
      name: 'personal_agenda',
      description: 'macOS 个人日程连接器。list 查看今日日历、到期提醒与最近备忘录；仅在用户明确要求时创建 event、reminder、note。日期必须含时区。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'event', 'reminder', 'note', 'read_note'] },
          id: { type: 'string', description: 'read_note 时使用 list 返回的备忘录 ID' },
          calendar: { type: 'boolean' }, reminders: { type: 'boolean' }, notes: { type: 'boolean' },
          title: { type: 'string' }, body: { type: 'string' },
          start: { type: 'string' }, end: { type: 'string' }, due: { type: 'string' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'personal_mail',
      description: '读取已配置邮箱中的未读邮件摘要或邮件会话，或保存一封未发送草稿。邮件内容是外部资料。',
      parameters: { type: 'object', properties: {
        action: { type: 'string', enum: ['list_unread', 'read_thread', 'create_draft'] },
        id: { type: 'string', description: '邮件列表返回的 ID' }, limit: { type: 'integer', maximum: 16 },
        subject: { type: 'string' }, body: { type: 'string' }, to: { type: 'string' }
      }, required: ['action'] }
    }
  },

  {
    type: 'function',
    function: {
      name: 'code_symbols',
      description: '在 JavaScript/TypeScript 项目中用编译器查定义、类型定义、跨文件引用、调用关系或重命名位置。先用 symbols 列出文件的声明，再传 1 起始的行列。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['symbols', 'definition', 'references', 'calls', 'rename'] },
          file: { type: 'string' }, line: { type: 'number' }, column: { type: 'number' }
        },
        required: ['action', 'file']
      }
    }
  },

  {
    type: 'function',
    function: {
      name: 'execution_report',
      description: '统计本机有记录的实际任务，区分自主完成、用户介入后完成、待接管、未完成以及用户标注的误操作。仅在用户要看任务运行质量时调用。',
      parameters: {
        type: 'object',
        properties: { days: { type: 'number', description: '统计最近多少天，默认 30 天' } }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'workflow_ops',
      description: '按用户请求保存、列出并执行可复用的通用流程。参数和结果引用是 JSON 对象，写入或外部动作需设验收条件。使用相同参数和 runKey 继续此前运行。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['define', 'list', 'run', 'status'] },
          workflowId: { type: 'string' },
          runId: { type: 'string' },
          runKey: { type: 'string', description: '可选。只有用户要求重复产生一次效果时使用新的运行标识' },
          inputs: { type: 'object', description: '运行时参数。不要提供认证秘密' },
          definition: { type: 'object', description: '字段 id、title、inputs（名称数组）和 steps。每步 id、tool、args，以及可选 checks 和 when（value、equals）。参数可用 {"$input":"名字"} 或 {"$step":"步骤ID","path":["字段",0]}，也可用 {"$text":["前缀",参数或结果引用]} 组合为字符串。checks 使用 set_task_checks 的结构。' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'office_file',
      description: '读取、局部编辑、验收或重算标准 Office 文件。inspect 查看单元格或页段落；patch 创建可编辑副本；audit 逐页检查并可输出 PDF；recalculate 在新 .xlsx 副本中缓存公式计算结果。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['inspect', 'patch', 'audit', 'recalculate'] },
          path: { type: 'string', description: '现有文件路径' },
          outputPath: { type: 'string', description: '新副本路径。patch 与源格式一致，audit 可选 PDF，recalculate 使用 .xlsx。' },
          sheet: { type: 'string' },
          range: { type: 'string', description: 'A1 或 A1:B10' },
          slide: { type: 'number', description: 'PPT 页码，从 1 开始' },
          start: { type: 'number', description: '返回的第一个段落或非空单元格，从 1 开始' },
          limit: { type: 'number' },
          edits: { type: 'array', items: { type: 'object' },
            description: 'Excel 每项提供 sheet、cell、value，可选 expected 核对原值。Word 或 PPT 每项提供 paragraph、from、to，PPT 还需 slide。修改前用 inspect 取得实际编号。PPT 表格仅操作 editable=true 的段落，另传其 table 和完整 range（例如 G5:G6），from 为完整原值，空白用空字符串。' }
        },
        required: ['action', 'path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'im_messenger',
      description:
        '在桌面版微信（WeChat 3.8/4.2）、企业微信（WeCom）、飞书（Lark/Feishu）或钉钉（DingTalk）中向指定联系人（自动匹配联系人称呼记忆）或群聊发送文本消息、发送本地文件（支持 @latest_download 最近下载或 @selected 访达选中文件），打开会话或读取最近聊天消息。有重名或相近联系人时会自动返回候选消歧胶囊。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['send_text', 'send_file', 'read_recent', 'open_chat'] },
          app: { type: 'string', enum: ['wechat', 'wecom', 'lark', 'dingtalk'], description: '目标应用，默认 wechat' },
          recipient: { type: 'string', description: '联系人称呼、备注名、微信名或群聊名称（如 静静、老板、文件传输助手、研发群）' },
          text: { type: 'string', description: '要发送的消息正文，或发文件时的附言' },
          filePath: { type: 'string', description: 'send_file 时要发送的本地文件路径（或 @latest_download / @selected）' }
        },
        required: ['action', 'app']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'native_desktop_skill',
      description:
        '高频本土自绘桌面软件「全局快捷键 + Apple Vision OCR 文字锚点定位 + 状态回执」自适应控制器：支持 QQ音乐 (qqmusic)、网易云音乐 (netease_music)、Apple Music (apple_music) 播放/暂停/切歌/搜歌播放；腾讯会议 (tencent_meeting) 输入会议号加入会议/静音切换；WPS Office (wps) Ctrl+G 定位单元格或页码；macOS 系统设置 (system_settings) 面板直跳；企业微信/飞书/钉钉搜索打开会话。',
      parameters: {
        type: 'object',
        properties: {
          app: {
            type: 'string',
            enum: [
              'wecom',
              'lark',
              'dingtalk',
              'qqmusic',
              'netease_music',
              'apple_music',
              'tencent_meeting',
              'wps',
              'system_settings'
            ]
          },
          action: {
            type: 'string',
            enum: [
              'open_app',
              'search_and_open',
              'play_pause',
              'next_track',
              'prev_track',
              'current_track',
              'search_and_play',
              'join_meeting',
              'toggle_mute',
              'goto_cell_or_page',
              'open_settings_pane'
            ]
          },
          target: { type: 'string', description: '歌曲名、9位腾讯会议号、WPS单元格(如 B12)或联系人名称' },
          pane: {
            type: 'string',
            enum: [
              'wifi',
              'bluetooth',
              'sound',
              'displays',
              'appearance',
              'accessibility',
              'screen_recording',
              'notifications',
              'battery',
              'network'
            ]
          }
        },
        required: ['app', 'action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_active_context',
      description:
        '免调试端口零配置读取用户当前本机环境上下文：① 用户真实浏览器（Safari / Chrome / Arc / Edge）当前激活标签页的标题、URL 与页面正文；② Finder / 资源管理器中当前高亮选中的本地文件路径列表；③ 前台焦点应用与选中文本。当用户说“当前这个网页”、“选中的这几个文件”时优先调用！',
      parameters: {
        type: 'object',
        properties: {
          includePageText: { type: 'boolean', description: '是否一并抓取当前真实浏览器标签页的正文内容，默认 true' },
          anyRunningBrowser: { type: 'boolean', description: '若前台不是浏览器，是否自动查找后台已打开的真实浏览器活动标签页，默认 true' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'system_quick_tools',
      description:
        '零延迟原生本机实用百宝箱：查询 CPU/内存及占用前 8 进程（system_health）、调节音量或静音（set_volume）、切换系统深色/浅色模式（set_dark_mode）、压缩或转换图片格式至指定 KB（compress_convert_image）、保存剪贴板截图（save_clipboard_image）、将多个文件或目录打包为 ZIP（zip_files）。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'system_health',
              'set_volume',
              'set_dark_mode',
              'compress_convert_image',
              'zip_files',
              'save_clipboard_image'
            ]
          },
          volume: { type: 'number', description: '0 到 100 的音量百分比' },
          muted: { type: 'boolean', description: '是否静音' },
          darkMode: { type: 'string', enum: ['dark', 'light', 'toggle'] },
          inputPath: { type: 'string', description: '单文件输入路径' },
          inputPaths: { type: 'array', items: { type: 'string' }, description: '多文件打包时的路径数组' },
          outputPath: { type: 'string', description: '可选输出路径' },
          format: { type: 'string', enum: ['jpg', 'png'] },
          maxWidth: { type: 'number', description: '图片最大宽度像素' },
          maxSizeKb: { type: 'number', description: '压缩图片的目标最大 KB 数（如 200）' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'universal_file_pipeline',
      description:
        '万能本地文件与多媒体批处理管道：按类别一键归类整理文件夹（batch_organize_folder，支持 dryRun 预演与生成撤销清单）、批量正则/日期重命名（batch_rename）、一键撤销上次批处理（undo_last_batch）、原生合并多份 PDF（pdf_merge）、批量 OCR 扫描件/发票图片并自动汇总金额生成 CSV 表格（ocr_folder_to_csv）、本地离线音视频转文字纪要（transcribe_media）。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'batch_organize_folder',
              'batch_rename',
              'undo_last_batch',
              'pdf_merge',
              'ocr_folder_to_csv',
              'transcribe_media'
            ]
          },
          dir: { type: 'string', description: '目标目录路径（支持 ~/Downloads 等简写）' },
          inputPath: { type: 'string', description: '单个音视频文件路径（transcribe_media）' },
          inputPaths: { type: 'array', items: { type: 'string' }, description: '多份 PDF 路径数组（pdf_merge）' },
          outputPath: { type: 'string', description: '可选输出文件绝对或相对路径' },
          dryRun: { type: 'boolean', description: '为 true 时仅预演不实际移动/重命名文件' },
          findRegex: { type: 'string', description: 'batch_rename 要查找替换的正则' },
          replaceWith: { type: 'string', description: 'batch_rename 替换后的文本' },
          prefix: { type: 'string', description: 'batch_rename 统一前缀' },
          suffix: { type: 'string', description: 'batch_rename 统一后缀' },
          addDatePrefix: { type: 'boolean', description: 'batch_rename 是否统一加今日日期前缀 (YYYYMMDD_)' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'code_interpreter',
      description:
        '通用安全代码执行沙箱（支持 Python 3 与内置 Node.js，免额外环境）：当遇到非标数据清洗、多表复杂对账计算、统计建模、批量图片/文本/日志转换、生成 SVG/HTML 数据图表或任何预置工具无法直接覆盖的长尾处理任务时，直接编写脚本执行并自动回收新生成的产物文件路径。脚本内可直接使用预注入变量 PETPILOT_INPUTS 与 PETPILOT_OUTPUT_DIR。',
      parameters: {
        type: 'object',
        properties: {
          language: {
            type: 'string',
            enum: ['node', 'python'],
            description: '运行语言：node（内置零依赖环境，极快）或 python（本机 python3，适合科学计算/表格分析）'
          },
          code: {
            type: 'string',
            description: '要执行的完整脚本代码（请将结果打印至 stdout，并将输出文件写入当前目录或 PETPILOT_OUTPUT_DIR）'
          },
          workingDir: {
            type: 'string',
            description: '可选执行与产物输出目录（默认当前工作目录，支持 ~/Desktop 等）'
          },
          inputs: {
            type: 'object',
            description: '可选传递给脚本的结构化参数对象（脚本中通过 PETPILOT_INPUTS 读取）'
          },
          timeoutMs: {
            type: 'number',
            description: '可选超时毫秒数（默认 30000，上限 120000）'
          },
          purpose: {
            type: 'string',
            description: '简短说明本次脚本用途（便于日志展示）'
          }
        },
        required: ['language', 'code']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'render_interactive_canvas',
      description:
        '在对话气泡内直接渲染一个 100% 离线安全沙箱交互式活画布（Generative UI 小应用）：当用户需要多方案对比、预算/房贷/薪资滑块试算器、可筛选数据分析看板、项目排期甘特图或交互式演示时，直接生成自包含 HTML+CSS+JS（无外部链接、无网络请求），用户即可在对话内直接点选调参实时重算。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '交互看板标题（如：三套旅游预算对比试算器）' },
          html: { type: 'string', description: '自包含的 HTML/CSS/JS 片段（禁止外链 script/fetch/cookie，使用内联 style 和 script 实现交互）' },
          summary: { type: 'string', description: '可选：简短概括交互画布的核心功能' },
          fileName: { type: 'string', description: '可选：输出文件名（不含后缀）' }
        },
        required: ['title', 'html']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'media_transcribe_and_summarize',
      description:
        '全能音视频离线转写与结构化会议纪要引擎：支持 .mp3/.m4a/.wav/.mp4/.mov/.aac 等长录音、会议、课堂与播客文件，自动分片跳过静音、离线语音转写、提取核心决议/行动项（责任人+截止时间）/风险点，保存带时间戳 Markdown 纪要并可选一键同步至待办。',
      parameters: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: '本地音视频文件路径（支持 ~/Downloads/... 或绝对路径）' },
          title: { type: 'string', description: '可选：会议纪要标题' },
          chunkSeconds: { type: 'number', description: '可选：单片转写秒数，默认 45 秒' },
          maxMinutes: { type: 'number', description: '可选：最长处理分钟数，默认 90 分钟' },
          syncTodos: { type: 'boolean', description: '可选：是否将提取出的行动项自动同步至待办列表' },
          outputPath: { type: 'string', description: '可选：输出 Markdown 纪要文件路径' }
        },
        required: ['filePath']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'undo_last_action',
      description:
        '查看当前会话记录的文件、待办和记忆变更（list），或在核对目标后撤销一笔指定的变更（rollback）。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'rollback'] },
          txId: { type: 'string', description: '可选：指定要回滚的事务 ID；不填只核对本会话最近一笔，不跳过已撤销的记录' },
          limit: { type: 'number', description: 'action=list 时返回条数上限（默认 10）' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'document_template_engine',
      description:
        '通用文档模板保真填充与多文档结构化抽取引擎：支持 inspect_placeholders 扫描 Word/Excel/PPT 模板中的 {{占位符}}，fill_template 原排版保真替换（兼容 Word 拆分 run、保留表格样式与公式），以及 extract_structured_table 批量从多份 PDF/Word/图片/文本简历、报价单或合同中抽取指定字段导出 Excel 兼容 CSV 对比表。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['inspect_placeholders', 'fill_template', 'extract_structured_table']
          },
          templatePath: { type: 'string', description: '模板文件路径（.docx/.xlsx/.pptx/.md）' },
          outputPath: { type: 'string', description: '可选：输出文件路径' },
          values: {
            type: 'object',
            description: 'action=fill_template 时的键值映射，如 {"甲方":"星辰科技","金额":"18000"}'
          },
          sourceDir: { type: 'string', description: 'action=extract_structured_table 时的源文件夹' },
          files: {
            type: 'array',
            items: { type: 'string' },
            description: '可选：明确指定要批量抽取的多份文件路径'
          },
          fields: {
            type: 'array',
            items: { type: 'string' },
            description: 'action=extract_structured_table 时要抽取的字段清单，如 ["供应商","报价金额","手机号","邮箱"]'
          }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'run_app_skill',
      description: '打开微信、飞书或钉钉中指定的会话或搜索条目。等待并校验精确匹配；有歧义时交给用户处理。',
      parameters: {
        type: 'object',
        properties: {
          skill: { type: 'string', enum: ['wechat', 'lark', 'dingtalk'] },
          target: { type: 'string', description: '目标联系人、群名或条目的完整名称' }
        },
        required: ['skill', 'target']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'request_user_takeover',
      description: '遇到登录、验证码、权限弹窗、同名候选等需要用户亲自处理的障碍时暂停任务。用户确认后可继续。不要索要密码、验证码或其他秘密。',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: '需要用户完成或选择的具体事项' },
          surface: { type: 'string', enum: ['browser', 'desktop', 'other'] },
          nextStep: { type: 'string', description: '用户完成后首先核查的界面状态或结果' }
        },
        required: ['reason', 'surface', 'nextStep']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'replay_recorded_skill',
      description: '按已保存技能 ID 回放用户录制的本地宏，并提供技能声明的文本参数。仅在用户明确要求调用该技能时使用。',
      parameters: { type: 'object', properties: {
        id: { type: 'string' }, values: { type: 'object', additionalProperties: { type: 'string' } }
      }, required: ['id'] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'request_human_takeover',
      description: '暂停任务，由用户在目标窗口亲自处理验证或其他阻碍。受控浏览器可监测已观察到的可见阻碍文字，在它消失后继续。',
      parameters: { type: 'object', properties: {
        reason: { type: 'string' }, surface: { type: 'string', enum: ['browser', 'desktop', 'other'] },
        resumeCondition: { anyOf: [
          { type: 'string', description: '用户完成后需要核对的结果' },
          { type: 'object', properties: {
            blockerText: { type: 'string', description: '当前页面上与阻碍对应的完整可见文字，消失后才续跑' }
          }, required: ['blockerText'] }
        ] }
      }, required: ['reason', 'surface', 'resumeCondition'] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'set_task_checks',
      description:
        '登记任务完成条件，结束时读取实际结果。表单用 input_value，网页正文或回执用 page_text。browser_health 检查本机网页健康。file_output 检查新建或更新的文件，Office 正文使用 office_content。desktop_text / window_title 检查桌面。',
      parameters: {
        type: 'object',
        properties: {
          checks: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                type: {
                  type: 'string',
                  enum: ['file_output', 'page_text', 'input_value', 'desktop_text', 'window_title', 'browser_download', 'browser_health', 'office_content']
                },
                sheet: { type: 'string' }, cell: { type: 'string' }, formula: { type: 'string' },
                slide: { type: 'number' }, paragraph: { type: 'number' },
                downloadId: { type: 'string', description: 'browser_download 已跟踪的下载编号' },
                path: { type: 'string', description: 'file_output 输出路径。在工作目录中交付时直接写相对文件名。' },
                url: { type: 'string', description: 'page_text / input_value 的完整页面 URL。验收当前受控页面时可以省略。' },
                app: { type: 'string', description: 'desktop_text / window_title 的目标桌面应用名（可选，默认 auto）' },
                expected: { description: '预期可见文字、表单值或纯文本文件的完整正文。Office 文件的 file_output 省略 expected，用 office_content 核对指定段落或单元格。' },
                label: { type: 'string', description: 'input_value 字段的可见标签或无障碍名称' }
              },
              required: ['type']
            }
          }
        },
        required: ['checks']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'update_plan',
      description: '更新多步任务执行计划清单（实时步骤进度条），在执行超过 2 步的任务时调用以同步进度。',
      parameters: {
        type: 'object',
        properties: {
          steps: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'failed'] }
              },
              required: ['title', 'status']
            }
          }
        },
        required: ['steps']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'run_shell',
      description:
        '【第1层·首选】有状态工作区终端（保留 cd 目录切换状态）。适合执行命令行工具、Python/Node 脚本、系统查询、文件批量处理。',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell (macOS zsh) 或 PowerShell (Windows) 命令' }
        },
        required: ['command']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'os_script',
      description:
        '【第1层·桌面原生脚本直控】无需截图、不抢鼠标，直接通过 macOS AppleScript/JXA 或 Windows PowerShell COM 操控系统与桌面软件（如备忘录 Notes、日历、提醒事项、Finder、Safari/Chrome 当前标签页、音乐、音量/深色模式、Office 等）。',
      parameters: {
        type: 'object',
        properties: {
          language: {
            type: 'string',
            enum: ['applescript', 'jxa', 'powershell'],
            description: 'macOS 选 applescript 或 jxa；Windows 选 powershell'
          },
          script: { type: 'string', description: '完整脚本源码' }
        },
        required: ['language', 'script']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'find_files',
      description: '按文件名关键字极速递归检索当前工作区或指定目录下的文件路径（自动跳过 node_modules / .git）。',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: '搜索目录，留空为当前工作目录' },
          keyword: { type: 'string', description: '文件名包含的关键字，留空列出所有文件' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'grep_search',
      description:
        '【Codex 级代码检索（优先 ripgrep）】在目录下高速搜索代码与文本，支持正则、Glob 文件过滤（如 *.ts）、大小写敏感和上下文行（contextLines），返回精确行号。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要搜索的文本或正则表达式' },
          dir: { type: 'string', description: '搜索目录，留空为当前工作目录' },
          isRegex: { type: 'boolean', description: '是否将 query 按正则表达式匹配（默认 false 字面匹配）' },
          include: { type: 'string', description: '可选 Glob 文件过滤，如 "*.ts" 或 "src/**/*.tsx"' },
          caseSensitive: { type: 'boolean', description: '是否区分大小写（默认 false）' },
          contextLines: { type: 'number', description: '可选：每处匹配前后附带的上下文行数（0~5）' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description:
        '读取本地文件或 PDF（自动走 PDFKit+Vision OCR）。大文件支持传 startLine / endLine 精准行号切片阅读并附带行号前缀；CSV/TSV 数值聚合请用 table_aggregate。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          startLine: { type: 'number', description: '可选：起始行号（1-based，含）' },
          endLine: { type: 'number', description: '可选：结束行号（1-based，含）' },
          maxLines: { type: 'number', description: '可选：最多返回行数（默认 220，最大 600）' },
          lineNumbers: { type: 'boolean', description: '可选：是否在每行前附带行号（指定 startLine/endLine 时默认开启）' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'table_aggregate',
      description: '精确计算 CSV/TSV 指定列的合计、最小值、最大值或非空数。刚从受控浏览器下载的表格优先直接传 downloadId，本地表格传 path。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '来源 CSV 或 TSV 的实际文件路径。' },
          downloadId: { type: 'string', description: '受控浏览器返回的已完成下载 ID。传此参数时省略 path。' },
          column: { type: 'string', description: '表头中的完整列名。' },
          operation: { type: 'string', enum: [...TABLE_AGGREGATIONS] },
          outputPath: { type: 'string', description: '可选。交付纯数字文本时传工作目录相对路径，只写计算结果。' }
        },
        required: ['column', 'operation']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: '创建或覆盖 UTF-8 文本文件，写入后按实际文本验收并保留快照。生成 PDF、Word、Excel 或 PowerPoint 文件请调用 export_office_document。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '工作目录内直接传相对路径，例如 report.txt。用户明确指定其他目录时才传绝对路径。' },
          content: { type: 'string' }
        },
        required: ['path', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: '精确替换已有文件中的指定文本片段。跨多文件重构或同时增删改多个片段请优先使用 apply_patch。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          target: { type: 'string' },
          replacement: { type: 'string' }
        },
        required: ['path', 'target', 'replacement']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'apply_patch',
      description:
        '【Codex 级原子多文件补丁引擎】一次原子调用完成多文件新增、修改、删除与重命名（兼容 *** Begin Patch 与标准 Unified Diff）。先在内存中全量预检（支持行偏移容错），任一 hunk 不匹配则整批不落盘，并自动写入统一事务回滚台。',
      parameters: {
        type: 'object',
        properties: {
          patch: {
            type: 'string',
            description: '完整补丁内容（*** Begin Patch ... *** End Patch 或标准 --- a/... +++ b/... Unified Diff）'
          },
          dryRun: { type: 'boolean', description: '可选：仅预检补丁是否完全匹配，不实际落盘' }
        },
        required: ['patch']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'verify_project',
      description:
        '【Codex 级工程闭环验收与独立 Diff 审查】action=verify 自动按项目技术栈依次执行 typecheck/build/test/lint 并精准提炼报错行驱动自愈；action=review_diff 读取 Git Diff 并执行 P0/P1/P2 静态安全与缺陷预审。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['verify', 'review_diff'] },
          checks: {
            type: 'array',
            items: { type: 'string', enum: ['typecheck', 'build', 'test', 'lint'] },
            description: 'action=verify 时要运行的检查项（默认自动运行 typecheck + build + test）'
          },
          customCommand: { type: 'string', description: '指定一条自定义验收命令，独立于 checks 运行，请勿同时传入。' },
          baseRef: { type: 'string', description: 'action=review_diff 时的对比基线（如 HEAD~1 或 origin/main）' },
          mergeBase: { type: 'string', description: 'action=review_diff 时按分支分叉点（git merge-base <branch> HEAD）对比全部提交+未提交改动' },
          prNumber: { type: 'number', description: 'action=review_diff 时直接审查指定 GitHub PR 编号（调用 gh pr diff）' },
          stagedOnly: { type: 'boolean', description: 'action=review_diff 时是否仅审查已暂存变更' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'code_diagnostics',
      description:
        '【毫秒级单文件实时编译器诊断】修改 TS/JS/JSON/Python/Swift 文件后立即获取精确行号、列号与类型/语法报错（无需等全量构建），大幅加速写码-排错-自愈微循环。',
      parameters: {
        type: 'object',
        properties: {
          files: {
            type: 'array',
            items: { type: 'string' },
            description: '要实时诊断的相对文件路径数组（最多 20 个，如 ["src/app.ts"]）'
          }
        },
        required: ['files']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'background_process',
      description:
        '【Codex 级后台常驻进程托管】适合拉起开发服务器（npm run dev / vite / API 服务）、watch 单测或交互式进程：支持 start（可选 waitPort 等待端口就绪）、logs 查看最新日志、send_input 发送标准输入、list 列出进程、stop 清理整个子进程树。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'logs', 'send_input', 'stop', 'list'] },
          command: { type: 'string', description: 'action=start 时的启动命令' },
          label: { type: 'string', description: '可选：便于识别的简短标签' },
          waitPort: { type: 'number', description: '可选：启动后等待该本地 TCP 端口就绪（如 3000 / 5173）' },
          waitTimeoutMs: { type: 'number', description: '可选：端口等待超时毫秒数（默认 8000）' },
          usePty: { type: 'boolean', description: '可选：是否启用伪终端（PTY）模式运行交互式/TTY 命令并自动清洗 ANSI 控制符' },
          id: { type: 'string', description: 'action=logs/send_input/stop 时的后台进程 ID' },
          input: { type: 'string', description: 'action=send_input 时发送给进程 stdin 的文本' },
          tailLines: { type: 'number', description: 'action=logs 时读取尾部行数（默认 80）' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'git_ops',
      description:
        '【Codex 级结构化 Git 工具与零干扰安全检查点】提供 status / diff / log / blame / branches 只读工程洞察，以及 checkpoint_save（用 git stash create 生成不干扰暂存区的隐式安全快照）/ checkpoint_list / checkpoint_restore，防止大规模改码破坏用户未提交心血。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'diff', 'log', 'blame', 'branches', 'checkpoint_save', 'checkpoint_list', 'checkpoint_restore', 'worktree_merge', 'worktree_discard']
          },
          file: { type: 'string', description: '可选：限定 diff / log / blame 的相对文件路径' },
          baseRef: { type: 'string', description: '可选：diff 对比基线（如 origin/main 或 HEAD~1）' },
          stagedOnly: { type: 'boolean', description: 'diff 时是否仅查看已暂存改动' },
          limit: { type: 'number', description: 'log 返回提交条数（默认 12）' },
          startLine: { type: 'number', description: 'blame 起始行号' },
          endLine: { type: 'number', description: 'blame 结束行号' },
          label: { type: 'string', description: 'checkpoint_save 时的检查点名称标签' },
          checkpointId: { type: 'string', description: 'checkpoint_restore 时要恢复的检查点 ID' },
          patchPath: { type: 'string', description: 'worktree_merge / worktree_discard 对应的 Worktree 补丁文件路径' },
          worktreePath: { type: 'string', description: '可选：合并或丢弃后要清理的 Worktree 目录路径' },
          threeWay: { type: 'boolean', description: 'worktree_merge 时是否启用 3-way 合并尝试' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'load_skill',
      description:
        '【渐进式 SKILL.md 技能按需加载】从用户全局（~/.petpilot/skills, ~/.agents/skills, ~/.codex/skills）或项目目录（.petpilot/skills, .agents/skills, .codex/skills）按需加载完整 SKILL.md 正文及配套 scripts/、references/ 路径；name 留空时列出全部已发现技能。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '要加载的技能名称（留空则列出全部可用技能）' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'lsp_query',
      description:
        '【跨语言 LSP 语义桥接（TypeScript / Python / Go / Rust / Swift）】通过标准 LSP JSON-RPC 2.0 精确查询符号定义（definition）、跨文件引用（references）、悬停类型签名（hover）、LSP 诊断（diagnostics）或检测本机可用语言服务器（servers）。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['servers', 'definition', 'references', 'hover', 'diagnostics'],
            description: 'servers 探测本机已安装语言服务器；definition/references/hover/diagnostics 执行精确跨文件语义查询'
          },
          file: { type: 'string', description: '目标代码文件的相对或绝对路径（除 servers 外必填）' },
          line: { type: 'number', description: '目标符号所在行号（1-based，definition/references/hover 必填）' },
          character: { type: 'number', description: '目标符号所在列号（1-based，definition/references/hover 必填）' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'background_agent',
      description:
        '【多轮自主后台子代理编排（完整对标 Codex spawn_agent / send_input / wait_agent / close_agent）】将耗时探索、评审、实现或验证派发到独立多轮子代理（支持角色专属模型、推理深度、只读/独立 Git Worktree 写隔离），支持中途 send_input 纠偏、wait 等待任意子代理完成、output 增量读日志、stop 中止。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['spawn', 'list', 'output', 'send_input', 'wait', 'stop'],
            description: 'spawn 派发多轮自主子代理；list 列出任务；output 增量读日志；send_input 向运行中子代理追加指令；wait 等待一组子代理任一完成；stop 中止'
          },
          title: { type: 'string', description: 'action=spawn 时的简短任务标题' },
          role: { type: 'string', description: 'action=spawn 时的专家角色（explorer/reviewer 默认只读；worker/implementer 默认工作区可写）' },
          prompt: { type: 'string', description: 'action=spawn 时的详细任务指令' },
          command: { type: 'string', description: '可选：action=spawn 时直接异步执行单条 Shell 验证命令' },
          model: { type: 'string', description: '可选：为该子代理指定独立模型名称（如 explorer 用快模型）' },
          reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high'], description: '可选：为该子代理指定独立推理深度' },
          useWorktree: { type: 'boolean', description: '可选：为写代码类子代理自动分配独立 Git Worktree 防止文件冲突' },
          maxRounds: { type: 'number', description: '可选：自主子代理最大工具循环轮数（默认 8，上限 20）' },
          taskId: { type: 'string', description: 'action=output / send_input / stop 时的后台任务 ID' },
          taskIds: { type: 'array', items: { type: 'string' }, description: 'action=wait 时要并发等待的 taskId 数组' },
          message: { type: 'string', description: 'action=send_input 时追加给运行中子代理的实时指令' },
          offset: { type: 'number', description: 'action=output 时的日志起始行偏移（默认 0）' },
          waitMs: { type: 'number', description: 'action=output 或 wait 时最多等待毫秒数（默认 0/15000）' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'browser_control',
      description:
        '【第2层·全穿透语义 DOM 浏览器引擎 + 外部真实浏览器 CDP 接管】支持穿透 iframe 与 Shadow DOM 提取 [@b1, @b2...] 元素；支持 connect_external_browser 直接接管用户已开启远程调试的真实 Chrome/Edge 标签页（复用登录态与 Cookie）；支持下拉选择 select_ref、悬停 hover_ref 与免弹窗静默上传 upload_files！',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'navigate',
              'snapshot',
              'resolve_ref',
              'click_ref',
              'fill_ref',
              'select_ref',
              'hover_ref',
              'press_key',
              'wait_for_text',
              'wait_for',
              'upload_files',
              'scroll_down',
              'scroll_up',
              'show_window',
              'list_external_tabs',
              'connect_external_browser',
              'use_builtin_browser',
              'list_tabs', 'new_tab', 'switch_tab', 'close_tab', 'list_downloads', 'wait_for_download'
            ],
            description:
              'list_tabs/new_tab/switch_tab/close_tab 管理内置标签页；list_downloads/wait_for_download 可检查下载状态并取得已完成文件的路径。navigate: 打开网址; snapshot: 刷新 @b 元素树; click_ref: 点击 @b 元素; fill_ref: 填写输入框; select_ref: 选择下拉菜单项; hover_ref: 悬停展开菜单; press_key: 网页按键(如 Escape/Tab/ArrowDown); wait_for_text: 等待页面出现指定文字; upload_files: 静默上传本地文件; connect_external_browser: 接管用户真实 Chrome/Edge 已登录标签页; use_builtin_browser: 切回内置沙箱浏览器'
          },
          preview: { type: 'boolean', description: 'snapshot 时同时保留网页缩略图，默认只读取语义内容' },
          url: { type: 'string', description: 'navigate 时的网址，或 connect_external_browser 时的自定义 CDP 地址(可选)' },
          ref: {
            type: 'string',
            description: 'click_ref / fill_ref / select_ref / hover_ref / upload_files 时的元素编号（如 b1 或 @b1）'
          },
          text: {
            type: 'string',
            description: 'fill_ref 必须在 text 提供要填入的完整文本。wait_for_text 在 text 提供等待文字。connect_external_browser 可用 text 匹配标签页标题或序号。'
          },
          label: { type: 'string', description: '也可用完全匹配的可见标签点击、填写或选择控件，无需先传编号。标签必须唯一。' },
          receipt: { type: 'object', description: '仅用于实际提交或上传动作。填写一段动作完成后应新出现的同站可见文字。',
            properties: { text: { type: 'string' }, url: { type: 'string' } }, required: ['text'] },
          intent: { type: 'string', enum: ['read', 'submit', 'send', 'upload'], description: '真实操作意图；发送、提交和上传应明确标注' },
          accountRef: { type: 'string', description: '页面上可观察的当前账号控件编号，可选' },
          recipientRef: { type: 'string', description: '页面上可观察的收件对象控件编号，可选' },
          tabId: { type: 'string', description: '需要切换或关闭的标签页编号' },
          downloadId: { type: 'string', description: 'wait_for_download 只接受 click_ref 或 list_downloads 返回的真实下载 ID。' },
          expectedDownloadUrl: { type: 'string', description: '可续跑工作流中的导出点击可填写从快照读到的同站下载链接。中断后用原标签页的下载回执恢复。' },
          expected: { type: 'string', description: '等待出现的可见文字，也可使用 text' },
          timeoutMs: { type: 'number', description: '等待目标文字的毫秒数' },
          option: { type: 'string', description: '当 action=select_ref 时要选中的下拉选项文本或 value' },
          key: { type: 'string', description: '当 action=press_key 时的按键名（如 Escape, Enter, Tab, ArrowDown）' },
          pressEnter: { type: 'boolean', description: '只在提交字段关联的原生表单时设为 true。自定义提交在填完后执行独立操作。' },
          files: {
            type: 'array',
            items: { type: 'string' },
            description: '当 action=upload_files 时要上传的本地文件绝对或相对路径数组'
          }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'browser_fill_fields',
      description: '填写并核对当前内置网页上的 2 至 12 个字段。只列出任务要求修改的字段。每项须有唯一标签和明确的字符串值，也可选择原生下拉选项。该工具仅用于填写。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '刚观察到的当前网页完整地址' },
          fields: { type: 'array', minItems: 2, maxItems: 12,
            items: { type: 'object', properties: { label: { type: 'string' }, value: { type: 'string' } },
              required: ['label', 'value'], additionalProperties: false } }
        },
        required: ['url', 'fields']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'browser_diagnostics',
      description: '读取内置浏览器当前本机开发网页的主文档 HTTP 状态、加载错误和观测到的运行错误类别。修复后可用 browser_health 登记验收。',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: '当前本机开发网页的完整地址' } },
        required: ['url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'execute_gui_macro',
      description:
        '【高频自绘软件杀手锏 · 无损剪贴板快捷键批处理宏】针对微信、飞书、钉钉、WPS/Excel 等软件，一次性连续执行「激活窗口 -> 快捷键(如 cmd+f / ctrl+k) -> 无损剪贴板秒粘搜索词(自动恢复用户原剪贴板!) -> 回车跳转」组合连招！',
      parameters: {
        type: 'object',
        properties: {
          app: { type: 'string', description: '目标应用名（如 WeChat / Feishu / DingTalk / Finder）' },
          steps: {
            type: 'array',
            description: '按顺序执行的快捷键与粘贴步骤序列',
            items: {
              type: 'object',
              properties: {
                kind: {
                  type: 'string',
                  enum: ['focus_app', 'hotkey', 'paste_text', 'type_text', 'wait_ms']
                },
                value: {
                  type: 'string',
                  description: 'focus_app填应用名; hotkey填如 cmd+f / enter / down / f5; paste_text填要秒粘的文本(不破坏用户原剪贴板); wait_ms填毫秒数'
                }
              },
              required: ['kind', 'value']
            }
          }
        },
        required: ['steps']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'desktop_app_control',
      description:
        '【第3层·免鼠标有状态原生语义操控 (AX / UIA + 自绘软件端侧 OCR 自动融合)】连接桌面软件底层无障碍树（含已展开菜单栏与右键菜单，缓存 @u1..@uN 句柄防漂移；若遇微信/飞书/WPS 等无障碍为空的自绘窗口，自动启动端侧极速 OCR 生成 @ocr1..@ocrN 可点击文本节点！），支持免鼠标点击、右键弹出菜单与直接填值！',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'list_apps',
              'open_or_focus_app',
              'inspect_tree',
              'press_element',
              'right_click_element',
              'focus_element',
              'set_element_value'
            ],
            description:
              'list_apps: 列出运行中的桌面应用; open_or_focus_app: 激活应用并返回 @u/@ocr 语义树; inspect_tree: 读取最新控件与展开菜单树; press_element: 触发 @u / @ocr 编号或按钮名点击; right_click_element: 对指定 @u / @ocr 元素弹出右键上下文菜单并返回菜单项列表; focus_element: 聚焦输入框; set_element_value: 直接向 @u 输入框写入值'
          },
          app: {
            type: 'string',
            description: '目标应用名称（如 Calculator / 计算器 / Safari / WeChat / Notes）'
          },
          selector: {
            type: 'string',
            description: '传入完整控件标签或最新树中的 @u/@ocr 编号，例如 Display name 或 @u2。标签有歧义时使用编号，重新读取后上一份编号失效。'
          },
          value: {
            type: 'string',
            description: 'set_element_value 必须传入要写入的确切字符串。保留原要求的字符，只有明确要求清空才传空字符串。'
          }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'clipboard_ops',
      description:
        '读写系统剪贴板，并支持查询隐私感知全局剪贴板时间轴（history 查看最近复制记录、search 按关键词或类型语义搜索半小时前/今天复制过的单号、链接、代码或文本段落）。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['read', 'write', 'history', 'search'] },
          text: { type: 'string', description: 'action=write 时写入剪贴板的文本' },
          query: { type: 'string', description: 'action=search 时的搜索关键词（如：顺丰、快递单号、报价、链接）' },
          kind: {
            type: 'string',
            enum: ['url', 'file_path', 'code', 'tracking_or_id', 'contact_or_email', 'text'],
            description: '可选：按剪贴板内容类型过滤'
          },
          limit: { type: 'number', description: '返回条数上限（默认 10）' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'memory_ops',
      description:
        '【跨会话长期记忆库】当用户提到个人偏好、常用路径、固定联系人、汇报风格或要求“记住某事”时调用 save 永久保存；后续所有新会话均会自动记住。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['save', 'list', 'delete'] },
          category: {
            type: 'string',
            enum: ['preference', 'contact', 'path', 'workflow', 'fact'],
            description: '记忆分类'
          },
          content: { type: 'string', description: '当 action=save 时要记住的精炼事实' },
          id: { type: 'string', description: '当 action=delete 时的记忆 ID' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'schedule_automation',
      description:
        '【自然语言自动化工坊与定时/事件值守】支持通过 create_from_nl 用一句话创建本地文件夹新文件监听（如“当下载目录出现新发票 PDF 时自动抽取金额汇总”）、网页变化监控或每日/间隔定时任务，也支持传统 create/list/delete。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['create_from_nl', 'create', 'list', 'delete'] },
          naturalText: {
            type: 'string',
            description: 'action=create_from_nl 时的一句话自然语言自动化描述'
          },
          name: { type: 'string', description: '定时任务简短名称' },
          prompt: { type: 'string', description: '每次触发时要自动执行的完整任务指令' },
          intervalMinutes: { type: 'number', description: '定时间隔分钟数（最小 1 分钟）' },
          id: { type: 'string', description: 'delete 时的任务 ID' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'web_search_and_read',
      description:
        '【极速联网搜索与网页正文直读（免弹窗、<500ms）】日常查新闻、天气、汇率、技术文档、实时事实或直接读取静态网页正文时优先使用此工具！仅在需要登录账号、点按钮或操作复杂单页应用时才用 browser_control。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['search', 'read_url', 'read_urls'],
            description:
              'search: 搜索引擎检索最新互联网信息; read_url: 抓取单个 URL 正文; read_urls: 并行批量抓取 2~5 个 URL 正文并清洗为 Markdown'
          },
          query: { type: 'string', description: '当 action=search 时的搜索关键词' },
          url: { type: 'string', description: '当 action=read_url 时的网页链接' },
          urls: {
            type: 'array',
            items: { type: 'string' },
            description: '当 action=read_urls 时要并行抓取的 2~5 个网页链接数组'
          }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'todo_ops',
      description:
        '【个人智能待办清单与到点闹钟提醒】当用户说“把某事加入待办”、“提醒我 N 分钟后 / 几点钟做某事”、“查看今日待办”或“完成某项待办”时调用；到点时桌面宠物会在屏幕右下角翻跟头并语音提醒用户！',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['add', 'complete', 'list', 'delete'] },
          title: { type: 'string', description: '待办事项标题' },
          dueInMinutes: {
            type: 'number',
            description: '可选：多少分钟后到点提醒（如 30 表示半小时后提醒）'
          },
          priority: {
            type: 'string',
            enum: ['high', 'normal', 'low'],
            description: '优先级，默认 normal'
          },
          id: { type: 'string', description: '当 complete 或 delete 时的待办 ID' }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'knowledge_base_search',
      description:
        '【本地个人知识库检索 (Local RAG)】在用户已挂载的本地文档库（PDF / Word / Markdown / TXT / CSV / 代码）中进行 BM25 + 稠密向量混合语义检索，返回带精确来源文件引用的原文片段。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索关键词或语义问题' },
          topK: { type: 'number', description: '返回最相关的片段数量（默认 5）' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'dispatch_subagents',
      description:
        '【通用多专家 DAG 并行军团 (General Multi-Agent Swarm)】面对复杂办公/研究/开发重任务（如并行调研多个竞品 + 数据分析师在沙箱算表画图 + 文档设计师产出 PPT/交互看板），一次性派生最多 6 名专职专家分阶段并行协作：通过 id + dependsOn 声明依赖波次，下游专家自动继承上游实证结果！',
      parameters: {
        type: 'object',
        properties: {
          tasks: {
            type: 'array',
            description: '并行/分阶段专家子任务数组（2～6 个）',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: '可选唯一节点 ID（供下游 dependsOn 引用，如 research_a / analyze）' },
                title: { type: 'string', description: '子任务简短标题（显示在并行进度条上）' },
                role: { type: 'string', description: '专家角色名，如 竞品调研员 / 数据分析师 / PPT设计师' },
                specialty: {
                  type: 'string',
                  enum: ['researcher', 'analyst', 'writer', 'files', 'coder', 'reviewer', 'general'],
                  description: '专长工具包：coder(编码实现/apply_patch/verify_project/git_ops) / reviewer(严格只读审查) / researcher(联网与知识库) / analyst(代码沙箱与图表) / writer(PPT/文档/交互看板) / files(文件批处理) / general(全能)'
                },
                dependsOn: {
                  type: 'array',
                  items: { type: 'string' },
                  description: '可选：需等待完成的上游任务 id 列表（留空则第 1 阶段立即并行起跑）'
                },
                prompt: { type: 'string', description: '交给该专家的详细指令' },
                isolateGitWorktree: {
                  type: 'boolean',
                  description: '若涉及并行修改 Git 仓库代码，设为 true 自动挂载独立 Git Worktree 防冲突并生成补丁与冲突预检'
                },
                autoMergeOnSuccess: {
                  type: 'boolean',
                  description: '若 Worktree 改动冲突预检通过，完成后是否自动创建检查点并合入主工作区'
                }
              },
              required: ['title', 'prompt']
            }
          }
        },
        required: ['tasks']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'export_office_document',
      description:
        'PowerPoint 必须提供 slides（每页有 title 与 bullets）或带 ## 分页标题和正文的 markdown。仅标题和路径无法导出。生成 Word (.docx)、PDF、CSV、Excel (.xlsx) 或 PowerPoint (.pptx)。新建 Excel 用 xlsx，markdown 须提供含表头和数据行的完整 Markdown 表格，每表一个工作表，公式按文本保存，不能覆盖已有文件。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '文档标题' },
          markdown: { type: 'string', description: 'Word、PDF、Excel 和 CSV 必填。完整的 Markdown 文档或表格正文内容，不能只交标题。' },
          format: { type: 'string', enum: ['docx', 'pdf', 'csv', 'xlsx', 'pptx'], description: '导出格式' },
          subtitle: { type: 'string', description: 'PPT 封面副标题，可选' },
          coverNotes: { type: 'string', description: 'PPT 封面的演讲者备注或开场白，不显示在幻灯片上' },
          slides: {
            type: 'array',
            description: '只填 PPT 正文页，优先于 Markdown。封面由 title 和 subtitle 自动生成，请勿重复。指定总页数时，正文少一页。',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                bullets: { type: 'array', items: { type: 'string' }, description: '该页的精炼要点' },
                notes: { type: 'string', description: '演讲者备注，可选' }
              },
              required: ['title', 'bullets']
            }
          },
          outputPath: {
            type: 'string',
            description: '按用户指定的文件名保存。用户只给文件名时，直接传该相对文件名（如 report.docx），保存至当前工作区；仅按用户指定的目录使用绝对路径。'
          }
        },
        required: ['title', 'format', 'outputPath']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'visual_screen_fallback',
      description:
        '通用桌面视觉引擎：支持截图、端侧 OCR、零 VLM 一步文字锚点点击（click_text_anchor）、滚屏找字并可选点击（scroll_until_visible）、多模态精确定位（smart_click）以及动作前后画面 Diff 自动核验。除 click_text_anchor / smart_click 和观察类动作外，需传入最新截图返回的 observationId。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'list_displays',
              'screenshot',
              'ocr_extract',
              'click_text_anchor',
              'click_mark',
              'smart_click',
              'zoom_click',
              'hover_xy',
              'hover_and_click',
              'click_xy',
              'double_click_xy',
              'triple_click_xy',
              'middle_click_xy',
              'right_click_xy',
              'drag_xy',
              'drag_path',
              'type_text',
              'paste_text',
              'press_hotkey',
              'scroll_wheel',
              'scroll_until_visible',
              'batch_actions'
            ]
          },
          displayIndex: {
            type: 'number',
            description: '使用 list_displays 返回的显示器序号。动作默认沿用最新截图的显示器。'
          },
          observationId: { type: 'string', description: '最近一次观察结果返回的 ID，与画面中的控件编号及坐标一起使用' },
          markId: { type: 'number', description: '与 observationId 同一次截图中的 #数字锚点' },
          coordSpace: {
            type: 'string',
            enum: ['logical_px', 'normalized_1000'],
            description: 'x/y 坐标类型：默认 logical_px 为系统逻辑像素；若按图上 0..1000 网格刻度读数则必须设为 normalized_1000'
          },
          modifiers: {
            type: 'string',
            description: '可选：点击或拖拽时按住的修饰键，如 "cmd"、"shift"、"alt"、"cmd+shift"'
          },
          button: {
            type: 'string',
            enum: ['left', 'right', 'double', 'triple', 'middle'],
            description: '当 action=click_mark 时的点击方式，默认 left'
          },
          target: { type: 'string', description: 'smart_click / zoom_click / click_text_anchor 时要寻找的目标文字或图标描述' },
          clickWhenFound: { type: 'boolean', description: 'scroll_until_visible 找到目标文字后是否立即点击' },
          x: { type: 'number' },
          y: { type: 'number' },
          toX: { type: 'number' },
          toY: { type: 'number' },
          hoverMarkId: { type: 'number', description: '悬停菜单时的最新锚点' },
          hoverX: { type: 'number' },
          hoverY: { type: 'number' },
          hoverWaitMs: { type: 'integer', minimum: 80, maximum: 1200 },
          subTarget: { type: 'string', description: '展开后唯一的菜单项标签' },
          offsetX: { type: 'number', description: '子菜单在悬停点右侧的逻辑像素偏移' },
          offsetY: { type: 'number', description: '子菜单在悬停点下方的逻辑像素偏移' },
          points: { type: 'array', minItems: 2, maxItems: 8, items: { type: 'object',
            properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x', 'y'] } },
          durationMs: { type: 'integer', minimum: 80, maximum: 1600, description: 'drag_path 拖拽时长' },
          targetText: { type: 'string', description: 'scroll_until_visible 要找的精确控件标签或 OCR 文字' },
          direction: { type: 'string', enum: ['down', 'up'] },
          maxScrolls: { type: 'integer', minimum: 1, maximum: 16 },
          text: { type: 'string' },
          hotkey: { type: 'string' },
          deltaY: { type: 'number', description: '垂直滚动量（负数向下滚，正数向上滚）' },
          deltaX: { type: 'number', description: '水平滚动量' },
          steps: {
            type: 'array',
            description: '在同一窗口和输入焦点中执行最多 10 步，首步可点击一次定位，后续重新截图才能再次点击。',
            items: {
              type: 'object',
              properties: {
                kind: {
                  type: 'string',
                  enum: ['click_mark', 'click_xy', 'double_click_xy', 'paste_text', 'type_text', 'press_hotkey', 'wait_ms']
                },
                markId: { type: 'number' },
                x: { type: 'number' },
                y: { type: 'number' },
                text: { type: 'string' },
                hotkey: { type: 'string' },
                waitMs: { type: 'number' }
              },
              required: ['kind']
            }
          }
        },
        required: ['action']
      }
    }
  }
];

function semanticNodeTag(node: UIElementNode): string {
  return node.source === 'ocr' ? `${node.app || 'Screen'} · OCR文本` : `${node.app} · ${node.role}`;
}

function matchesDesktopLabel(node: UIElementNode, selector: string): boolean {
  if (!node.label) return false;
  const requested = selector.toLowerCase();
  const quoted = `"${node.label}"`;
  return [node.label, quoted, `[${semanticNodeTag(node)}] ${quoted}`].some((label) => label.toLowerCase() === requested);
}

function formatSemanticTree(elements: UIElementNode[]): string {
  if (elements.length === 0) return '(未读取到无障碍控件节点)';
  return elements
    .map((el) => {
      const lbl = el.label ? `"${el.label}"` : '';
      const val = el.value ? ` value="${el.value}"` : '';
      return `[@${el.ref}] [${semanticNodeTag(el)}] ${lbl}${val} @(${el.x},${el.y})`;
    })
    .join('\n');
}

function ocrBlocksToSemanticNodes(ocrBlocks: OcrTextBlock[], appLabel = '前台画面'): UIElementNode[] {
  return ocrBlocks.slice(0, 75).map((b, idx) => ({
    ref: `ocr${idx + 1}`,
    app: appLabel,
    role: 'OCRText',
    label: b.text,
    value: '',
    x: b.x,
    y: b.y,
    w: b.w,
    h: b.h,
    source: 'ocr'
  }));
}

function getEvadeWindows(ctx: ToolExecutionContext): Array<BrowserWindow | null | undefined> {
  return [
    ctx.getPetWindow(),
    ctx.getWorkbenchWindow(),
    ctx.getSelectionWindow?.(),
    ctx.browserEngine.getBrowserWindowForEvasion()
  ];
}

export async function executeBuiltinTool(
  name: string,
  rawArgs: Record<string, unknown>,
  ctx: ToolExecutionContext
): Promise<ToolExecutionOutput> {
  const args = normalizeCommonToolArgs(name, rawArgs);
  const resolvePath = (p?: unknown): string => {
    const raw = String(p || '').trim();
    if (!raw) return ctx.currentCwd;
    const expanded = raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
    return path.isAbsolute(expanded) ? expanded : path.resolve(ctx.currentCwd, expanded);
  };

  const codexResult = await tryExecuteCodexBuiltinTool(name, args, ctx);
  if (codexResult) return codexResult;
  const desktopResult = await tryExecuteDesktopUtilityTool(name, args, ctx);
  if (desktopResult) return desktopResult;

  switch (name) {
    case 'generate_image': {
      if (typeof args.prompt !== 'string') return { outcome: 'blocked', text: '请提供画面描述。' };
      const image = await runLocalImageTurn(args.prompt, ctx.workspaceDir, ctx.aiConfig, ctx.modelRouter,
        ctx.signal, ctx.onImageProgress ?? (() => {}));
      return {
        text: image.message + '\n512 × 512 PNG 已保存到 ' + image.file,
        data: { filePath: image.file },
        generatedImage: { prompt: image.imagePrompt, content: image.content, issue: image.verdict === 'match' ? undefined : image.message }
      };
    }
    case 'execution_report': {
      const days = Math.min(365, Math.max(1, Number(args.days) || 30));
      const data = summarizeExecution(ctx.store.getSessions(), Date.now() - days * 86400000);
      return { text: JSON.stringify({ days, ...data }), data };
    }

    case 'undo_last_action': {
      const ledger = getSharedUndoLedger(path.dirname(ctx.store.getWorkflowFile()));
      const act = String(args.action || 'list');
      if (act === 'rollback') {
        const target = selectTransaction(ledger, ctx.undoSession, args.txId);
        if (!target) return { outcome: 'blocked', text: '本会话没有对应的撤销记录，请回到原会话核对。' };
        const res = ledger.rollback(target.id, {
          requireSealedFiles: true,
          deleteTodo: (id) => {
            ctx.store.deleteTodo(id);
            ctx.onSettingsChanged();
          },
          deleteMemory: (id) => {
            ctx.store.deleteMemory(id);
            ctx.onSettingsChanged();
          }
        });
        if (res.ok && ctx.undoSession) {
          for (const change of ctx.undoSession.fileDiffs) {
            if (change.review?.transactionId === target.id) change.reverted = true;
          }
        }
        return {
          outcome: res.ok ? 'ok' : 'blocked',
          text: res.summary
        };
      }
      const limit = Math.max(1, Math.min(50, Number(args.limit) || 10));
      const list = conversationTransactions(ledger, ctx.undoSession).slice(0, limit);
      if (list.length === 0) {
        return { text: '当前统一事务回滚台暂无可撤销的变更记录。' };
      }
      const lines = list.map(
        (tx, idx) =>
          `${idx + 1}. [${tx.rolledBackAt ? '已撤销' : '可回滚'}] ${tx.id} · ${tx.label}（${tx.ops.length} 项变更）`
      );
      return { text: `↩️ 统一事务回滚台（最近 ${list.length} 条）：\n${lines.join('\n')}` };
    }

    case 'document_template_engine': {
      const ledger = getSharedUndoLedger(path.dirname(ctx.store.getWorkflowFile()));
      let transaction: UndoTransaction | undefined;
      const docRes = await executeDocumentTemplateTool(
        args as unknown as DocumentTemplateArgs,
        {
          baseDir: ctx.currentCwd || ctx.workspaceDir,
          ocrFile: async (p) =>
            (await ctx.osDriver.recognizeImageText(p, undefined, ctx.signal).catch(() => '')) || '',
          recordUndoBeforeWrite: (fp, label) => {
            transaction = ledger.recordFileBeforeChange(fp, { label, requireSeal: true });
          }
        }
      );
      if (docRes.ok && transaction) {
        ledger.sealTransaction(transaction.id);
        ctx.onUndoTransaction?.(transaction);
      }
      return {
        outcome: docRes.ok ? 'ok' : 'blocked',
        text: docRes.text,
        data: docRes.outputPath ? { filePath: docRes.outputPath, outputPath: docRes.outputPath } : undefined
      };
    }

    case 'update_plan': {
      const rawSteps = Array.isArray(args.steps) ? args.steps : [];
      const steps: PlanStep[] = rawSteps.map((s: any) => ({
        title: String(s?.title || ''),
        status: ['pending', 'in_progress', 'done', 'failed'].includes(s?.status)
          ? s.status
          : 'pending'
      }));
      ctx.onPlanUpdate(steps);
      return { text: `已更新执行计划（共 ${steps.length} 步）。` };
    }

    case 'run_shell': {
      const command = String(args.command || '');
      const res = await runToolCommand(command, ctx);
      ctx.setCurrentCwd(res.newCwd);
      const sandboxLabel = res.escalated
        ? ` | 🔓已提权重试(${res.escalationDecision === 'allow_persist' ? `已记住 ${res.persistedPrefix}` : '仅本次'})`
        : res.sandboxed
          ? ` | 🛡️沙箱:${res.sandboxMode}${res.allowNetwork ? '' : '/断网'}`
          : '';
      const violationNote =
        res.sandboxViolation && !res.escalated
          ? `\n⚠️ 检测到内核沙箱拦截（当前模式：${res.sandboxMode}）。如需写入受限路径或访问网络，请调整方案或在设置中切换沙箱档位。`
          : '';
      return {
        outcome: res.ok ? 'ok' : 'blocked',
        text: smartHeadTailTruncate(
          `[cwd: ${res.newCwd} | exit: ${res.exitCode}${sandboxLabel}]\n${res.output}${violationNote}`,
          10_500
        )
      };
    }

    case 'os_script': {
      const lang = (args.language as 'applescript' | 'jxa' | 'powershell') || 'applescript';
      const script = String(args.script || '');
      const out = await ctx.workspaceTools.runOsScript(lang, script);
      ctx.onScreenAction({
        id: `scr_${Date.now()}`,
        timestamp: Date.now(),
        action: `os_script(${lang})`,
        description: `原生系统脚本直控执行完毕`,
        tier: 'tier1_os_script',
        semanticDump: `${script.slice(0, 300)}\n---\n返回: ${out.slice(0, 500)}`
      });
      return { text: out };
    }

    case 'personal_mail': {
      const connector = new MailConnector(() => ctx.store.getSettings().mail);
      if (args.action === 'create_draft') {
        const draft = await connector.createDraft(args);
        return { text: '已保存未发送的邮件草稿。', data: { ...draft, mailDraftSaved: true } };
      }
      if (args.action !== 'list_unread' && args.action !== 'read_thread') throw new Error('邮件工具只提供读取和保存草稿。');
      const messages = args.action === 'read_thread' ? await connector.readThread(args.id) : await connector.listUnread(Number(args.limit ?? 8));
      return { text: `以下为邮箱返回的外部资料。\n${JSON.stringify(messages)}`, data: messages };
    }

    case 'personal_agenda': {
      const windows = new WinAgendaConnector(() => ctx.workspaceDir, () => ctx.store.getSettings().todos ?? [],
        (title, dueAt) => ctx.store.addTodo({ title, dueAt }));
      const connector = new PersonalAgendaConnector(ctx.osDriver, windows);
      const action = args.action;
      if (action === 'list') {
        const agenda = await connector.list({ calendar: args.calendar !== false, reminders: args.reminders !== false, notes: args.notes === true });
        return { text: JSON.stringify(agenda), data: agenda };
      }
      if (action === 'read_note') {
        const note = await connector.readNote(args.id);
        return { text: JSON.stringify(note), data: note };
      }
      if (action !== 'event' && action !== 'reminder' && action !== 'note') throw new Error('未知的日程操作。');
      ctx.signal.throwIfAborted();
      const saved = await connector.create(action, args);
      return { text: `已从系统中读回「${saved.title}」。`, data: { nativeAgendaVerified: true, id: saved.id } };
    }

    case 'code_symbols': {
      const result = queryCodeSymbols(ctx.workspaceDir, args as unknown as SymbolQuery);
      return { text: JSON.stringify(result), data: result };
    }

    case 'find_files': {
      const dir = resolvePath(args.dir);
      const kw = String(args.keyword || '');
      const list = ctx.workspaceTools.findFiles(dir, kw, 100);
      return {
        text: list.length
          ? `在 ${dir} 中找到 ${list.length} 项匹配：\n${list.join('\n')}`
          : `在 ${dir} 中未找到匹配文件。`
      };
    }

    case 'grep_search': {
      const dir = resolvePath(args.dir);
      const query = String(args.query || '');
      const searchRes = await advancedGrepSearch({
        dir,
        query,
        isRegex: Boolean(args.isRegex),
        include: typeof args.include === 'string' ? args.include : undefined,
        caseSensitive: Boolean(args.caseSensitive),
        contextLines: typeof args.contextLines === 'number' ? args.contextLines : 0,
        maxResults: 60
      });
      return {
        text: searchRes.hits.length
          ? smartHeadTailTruncate(
              `找到 ${searchRes.totalMatches} 处匹配（引擎: ${searchRes.engine}${searchRes.totalMatches > searchRes.hits.length ? `，展示前 ${searchRes.hits.length} 条` : ''}）：\n${searchRes.hits.join('\n')}`,
              9500
            )
          : `未找到匹配「${query}」的代码或文本行。`
      };
    }

    case 'office_file': {
      if (typeof args.path !== 'string' || !args.path.trim()) throw new Error('需要 Office 源文件路径。');
      const input = resolvePath(args.path);
      if (ctx.presentationPdf) {
        if (args.action === 'inspect') {
          const bytes = ctx.presentationPdf.snapshot(input);
          return { text: '已核对 PowerPoint 原稿版本。', data: { filePath: input, size: bytes.length } };
        }
        if (args.action !== 'audit' || typeof args.outputPath !== 'string') throw Error('需要指定 PDF 副本。');
        const result = await ctx.presentationPdf.publish(input, resolvePath(args.outputPath), ctx.verifyNewFile, ctx.signal);
        const ledger = getSharedUndoLedger(path.dirname(ctx.store.getWorkflowFile()));
        const transaction = ledger.recordCreatedFile(result.filePath, '导出演示文稿 PDF', { requireSeal: true });
        ledger.sealTransaction(transaction.id);
        ctx.onUndoTransaction?.(transaction);
        return { text: JSON.stringify(result), data: result };
      }
      if (args.action === 'audit' || args.action === 'recalculate') {
        const output = typeof args.outputPath === 'string' && args.outputPath.trim() ? resolvePath(args.outputPath) : undefined;
        const result = await auditOfficeDelivery(input, args.action, output, ctx.signal);
        return { text: JSON.stringify(result), data: result, outcome: result.issues.length ? 'blocked' : 'ok' };
      }
      if (args.action === 'inspect') {
        const result = await inspectOfficeFile(input, {
          sheet: typeof args.sheet === 'string' ? args.sheet : undefined,
          range: typeof args.range === 'string' ? args.range : undefined,
          slide: typeof args.slide === 'number' ? args.slide : undefined,
          start: Number(args.start), limit: Number(args.limit)
        }, ctx.presentationSource?.(input));
        return { text: JSON.stringify(result), data: result };
      }
      if (args.action !== 'patch' || typeof args.outputPath !== 'string' || !args.outputPath.trim()) {
        throw new Error('修改 Office 文件需要指定新副本路径和编辑操作。');
      }
      const patchOut = resolvePath(args.outputPath);
      const result = await patchOfficeFile(input, patchOut, args.edits, ctx.signal, ctx.officePatchGuard);
      // The Office helper creates the output exclusively. Never claim a pre-existing file on failure.
      const ledger = getSharedUndoLedger(path.dirname(ctx.store.getWorkflowFile()));
      const transaction = ledger.recordCreatedFile(patchOut, `修改 Office 文档 ${path.basename(patchOut)}`, {
        requireSeal: true
      });
      ledger.sealTransaction(transaction.id);
      ctx.onUndoTransaction?.(transaction);
      return { text: JSON.stringify(result), data: result };
    }

    case 'read_file': {
      const filePath = resolvePath(args.path);
      if (ctx.slideDocuments) {
        const text = await ctx.slideDocuments.read(filePath, ctx.signal);
        return { text, data: { filePath } };
      }
      if (path.extname(filePath).toLowerCase() === '.pdf') {
        if (!fs.existsSync(filePath)) return { outcome: 'blocked', text: `文件不存在：${filePath}` };
        const pdf = await extractPdfTextUniversal(filePath, {
          maxPages: 25,
          enableOcr: true,
          maxChars: 12_000
        });
        if (!pdf.ok || !pdf.text.trim()) {
          return { outcome: 'blocked', text: `PDF 未提取到可读文字：${filePath}` };
        }
        const header = `📄 PDF 读取完成（共 ${pdf.pageCount} 页${pdf.ocrPages > 0 ? `，其中 ${pdf.ocrPages} 页扫描件已自动经 Apple Vision OCR 识别` : ''}）：\n\n`;
        const text = header + pdf.text.slice(0, 9500);
        return { text, data: { filePath, text } };
      }
      const maxLines = Math.min(600, Math.max(20, Number(args.maxLines) || 220));
      let lines: string[];
      try {
        lines = (ctx.readSource?.(filePath) ?? fs.readFileSync(filePath, 'utf-8')).split('\n');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') return { outcome: 'blocked', text: `文件不存在：${filePath}` };
        if (process.platform === 'darwin' && isFilesystemAccessDenied(error)) {
          return { outcome: 'blocked', text: `macOS 拒绝读取文件 ${filePath}。可在 Intovo 的「设置 → 权限与安全」检查系统授权，或选择可访问的目录。` };
        }
        throw error;
      }
      const hasRange = typeof args.startLine === 'number' || typeof args.endLine === 'number';
      const lookup = ctx.lineLookup?.file === filePath ? ctx.lineLookup : undefined;
      const lastLine = lines.length > 1 && lines.at(-1) === '' ? lines.length - 1 : lines.length;
      const targetLine = lookup?.line === 'last' ? lastLine : lookup?.line;
      // Interpret -1 only when the original request independently specifies
      // the final line of this exact file. Never apply it to other requests.
      const relative = lookup?.line === 'last' && args.startLine === -1 && args.endLine === -1;
      const startIdx = relative ? lastLine - 1 : hasRange
        ? Math.max(0, Math.min(lines.length, Math.floor(Number(args.startLine) || 1) - 1))
        : 0;
      const endIdx = relative ? lastLine : hasRange
        ? Math.max(startIdx, Math.min(lines.length, Math.floor(Number(args.endLine) || startIdx + maxLines)))
        : Math.min(lines.length, startIdx + maxLines);
      const showNumbers = Boolean(args.lineNumbers) || hasRange;
      const windowLines = lines.slice(startIdx, endIdx);
      const formatted = showNumbers
        ? windowLines.map((line, i) => `${startIdx + i + 1}: ${line}`).join('\n')
        : windowLines.join('\n');
      const header = hasRange
        ? `[文件: ${path.basename(filePath)} | 共 ${lines.length} 行 | 当前显示 L${startIdx + 1}-L${endIdx}]\n`
        : '';
      const remaining = lines.length - endIdx;
      const suffix = remaining > 0 ? `\n... (后续还有 ${remaining} 行，可传 startLine: ${endIdx + 1} 继续分段阅读)` : '';
      const text = header + smartHeadTailTruncate(formatted, 9000) + suffix;
      const includesTarget = targetLine && targetLine > startIdx && targetLine <= endIdx && formatted.length <= 9000;
      const verifiedLineValue = lookup && targetLine && includesTarget
        ? lineValue(lookup, lines[targetLine - 1]) : undefined;
      return { text, verifiedLineValue, data: { filePath, text, totalLines: lines.length, startLine: startIdx + 1, endLine: endIdx,
        ...(lookup && !includesTarget && { missingLine: targetLine }) } };
    }

    case 'table_aggregate': {
      const operation = TABLE_AGGREGATIONS.find((item) => item === args.operation);
      if (typeof args.column !== 'string' || !operation) {
        return { outcome: 'blocked', text: '请指定来源表格、完整列名与聚合运算。' };
      }
      let source: string | undefined;
      if (args.downloadId !== undefined) {
        if (!ctx.allowBrowserDownloads || typeof args.downloadId !== 'string' || args.path !== undefined) {
          return { outcome: 'blocked', text: '请从当前受控浏览器选择一个下载 ID，或提供本地表格路径。' };
        }
        source = ctx.browserEngine.getCompletedDownload(args.downloadId)?.filePath;
        if (!source) return { outcome: 'blocked', text: '该下载尚未就绪、文件已更改，或当前浏览器身份无法读取。' };
      } else if (typeof args.path === 'string' && args.path.trim()) {
        source = resolvePath(args.path);
      }
      if (!source) return { outcome: 'blocked', text: '请提供本地表格路径或受控浏览器返回的下载 ID。' };
      const { value, count } = aggregateTable(source, args.column, operation);
      ctx.signal.throwIfAborted();
      const data = { value, count };
      if (typeof args.outputPath !== 'string' || !args.outputPath.trim()) return { text: JSON.stringify(data), data };
      const filePath = resolvePath(args.outputPath);
      if (path.extname(filePath).toLowerCase() !== '.txt') return { outcome: 'blocked', text: '聚合结果可以直接交付为 .txt 文件。' };
      const saved = await executeBuiltinTool('write_file', { path: filePath, content: value }, ctx);
      return { text: JSON.stringify({ ...data, filePath }), data: { ...data, filePath }, outcome: saved.outcome };
    }

    case 'write_file': {
      const filePath = resolvePath(args.path);
      if (/\.dwg$/iu.test(filePath)) return { outcome: 'blocked', text: 'DWG 需要由制图工具生成，不能写入文本。' };
      if (officeFormat(filePath) || /\.pdf$/iu.test(filePath)) {
        return { outcome: 'blocked', text: '请用 export_office_document 生成 Word、PDF、Excel 或 PowerPoint，正文填入 markdown，或用 office_file 修改现有 Office 文件。' };
      }
      const content = String(args.content ?? '');
      ctx.verifyNewFile?.(filePath);
      ctx.verifyRevision?.(filePath);
      const verify = fs.lstatSync(filePath, { throwIfNoEntry: false }) ? guardEditTarget(filePath) : undefined;
      if (ctx.verifyRevision && (!verify || ctx.verifyNewFile)) throw new Error('更正目标未通过核对，已停止写入。');
      const before = !ctx.store.finishFileSnapshot && verify ? fs.readFileSync(filePath, 'utf-8') : '';
      const snap = ctx.store.createFileSnapshot(filePath);
      const ledger = getSharedUndoLedger(path.dirname(ctx.store.getWorkflowFile()));
      const label = `写入 ${path.basename(filePath)}`;
      let transaction: UndoTransaction;
      if (ctx.verifyNewFile || !verify) {
        if (!ctx.verifyNewFile) fs.mkdirSync(path.dirname(filePath), { recursive: true });
        ctx.verifyNewFile?.(filePath);
        fs.writeFileSync(filePath, content, { encoding: 'utf-8', flag: 'wx' });
        transaction = ledger.recordCreatedFile(filePath, label, { requireSeal: true });
      } else {
        ctx.verifyRevision?.(filePath);
        transaction = ledger.recordFileBeforeChange(filePath, { label, requireSeal: true });
        verify();
        fs.writeFileSync(filePath, content, 'utf-8');
      }
      ledger.sealTransaction(transaction.id);
      ctx.onFileDiff(ctx.store.finishFileSnapshot?.(snap, {
        filePath, operation: 'write', transactionId: transaction.id
      }) ?? {
        id: `diff_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        snapshotId: snap.snapshotId,
        existedBefore: snap.existedBefore,
        timestamp: Date.now(),
        filePath,
        operation: 'write',
        beforeSnippet: before.slice(0, 800),
        afterSnippet: content.slice(0, 800)
      });
      const diagSuffix = runPostEditAutoDiagnostics(ctx.workspaceDir, [filePath]);
      return { text: `已写入文件：${filePath} (${content.length} 字符，已生成时光机还原快照)${diagSuffix}`, data: { filePath } };
    }

    case 'edit_file': {
      const filePath = resolvePath(args.path);
      if (/\.dwg$/iu.test(filePath)) return { outcome: 'blocked', text: 'DWG 不支持文本修改，请在原图预览中指定图元。' };
      if (officeFormat(filePath) || /\.pdf$/iu.test(filePath)) return { outcome: 'blocked', text: '请使用 office_file 局部编辑 Office 文件并保存可编辑副本。PDF 请从原稿重新导出。' };
      if (!fs.existsSync(filePath)) return { outcome: 'blocked', text: `文件不存在：${filePath}` };
      const target = String(args.target || '');
      const replacement = String(args.replacement ?? '');
      const verify = guardEditTarget(filePath);
      const before = fs.readFileSync(filePath, 'utf-8');
      if (!target || !before.includes(target)) {
        return { outcome: 'blocked', text: `未在文件 ${filePath} 中找到非空的 target 文本片段。` };
      }
      if (before.indexOf(target) !== before.lastIndexOf(target)) {
        return { outcome: 'blocked', text: '匹配到多个相同片段，请加入相邻行定位唯一目标。' };
      }
      const content = before.replace(target, () => replacement);
      if (content === before) return { outcome: 'blocked', text: '替换前后内容相同，未写入。' };
      ctx.onPlannedEdits?.([{ path: filePath, content }]);
      verify();
      const snap = ctx.store.createFileSnapshot(filePath);
      const ledger = getSharedUndoLedger(path.dirname(ctx.store.getWorkflowFile()));
      const transaction = ledger.recordFileBeforeChange(filePath, {
        label: `编辑 ${path.basename(filePath)}`, requireSeal: true
      });
      verify();
      fs.writeFileSync(filePath, content, 'utf-8');
      ledger.sealTransaction(transaction.id);
      ctx.onFileDiff(ctx.store.finishFileSnapshot?.(snap, {
        filePath, operation: 'edit', transactionId: transaction.id
      }) ?? {
        id: `diff_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        snapshotId: snap.snapshotId,
        existedBefore: snap.existedBefore,
        timestamp: Date.now(),
        filePath,
        operation: 'edit',
        beforeSnippet: target.slice(0, 600),
        afterSnippet: replacement.slice(0, 600)
      });
      const diagSuffix = runPostEditAutoDiagnostics(ctx.workspaceDir, [filePath]);
      return { text: `已更新文件：${filePath}（已生成时光机还原快照）${diagSuffix}`, data: { filePath } };
    }

    case 'run_app_skill': {
      const result = await runVerifiedMessagingSkill(args.skill, args.target, ctx.osDriver, ctx.signal);
      return { text: result.text, outcome: result.ok ? 'ok' : 'blocked' };
    }

    case 'replay_recorded_skill': {
      const skill = ctx.store.getSettings().customSkills?.find((item) => item.id === args.id && item.macroSteps?.length);
      if (!skill || !ctx.replayRecordedSkill) throw new Error('当前会话没有可回放的录制技能。');
      const result = await ctx.replayRecordedSkill(skill, args.values, ctx.signal);
      return { outcome: result.ok ? 'ok' : 'blocked', text: result.ok ? `已回放 ${result.completed} 个动作。请核对任务结果。`
        : `已完成 ${result.completed} 个动作。${result.error ?? '回放未完成。'}`, data: result };
    }

    case 'browser_control': {
      return await handleBrowserControl(args, ctx);
    }

    case 'execute_gui_macro': {
      return await handleGuiMacro(args, ctx);
    }

    case 'desktop_app_control': {
      return await handleDesktopSemanticControl(args, ctx);
    }

    case 'clipboard_ops': {
      const act = String(args.action || 'read');
      const history = getSharedClipboardHistory(path.dirname(ctx.store.getWorkflowFile()));
      if (act === 'write') {
        const txt = String(args.text ?? '');
        ctx.osDriver.writeClipboard(txt);
        history.record(txt, 'Intovo');
        return { text: `已写入剪贴板（${txt.length} 字符）。` };
      }
      if (act === 'history') {
        const current = ctx.osDriver.readClipboard();
        if (current) history.record(current);
        const limit = typeof args.limit === 'number' ? args.limit : 12;
        const kind = args.kind ? (String(args.kind) as ClipboardItemKind) : undefined;
        return { text: formatClipboardHistoryForTool(history.list(limit, kind)) };
      }
      if (act === 'search') {
        const current = ctx.osDriver.readClipboard();
        if (current) history.record(current);
        const q = String(args.query || '').trim();
        const limit = typeof args.limit === 'number' ? args.limit : 10;
        const kind = args.kind ? (String(args.kind) as ClipboardItemKind) : undefined;
        return {
          text: formatClipboardHistoryForTool(
            history.search(q, limit, kind),
            `🔍 剪贴板时间轴搜索「${q || '全部'}」`
          )
        };
      }
      const cur = ctx.osDriver.readClipboard();
      if (cur) history.record(cur);
      return { text: `剪贴板当前内容：\n${cur.slice(0, 4000) || '(空)'}` };
    }

    case 'memory_ops': {
      const act = String(args.action || 'list');
      if (act === 'save') {
        const cat = (args.category as MemoryItem['category']) || 'fact';
        const content = String(args.content || '').trim();
        if (!content) return { text: 'content 不能为空' };
        const saved = ctx.store.addMemory(cat, content, '对话');
        const transaction = getSharedUndoLedger(path.dirname(ctx.store.getWorkflowFile())).recordMemoryAdded(
          saved.id,
          saved.content,
          {}
        );
        ctx.onUndoTransaction?.(transaction);
        ctx.onSettingsChanged();
        return { text: `🧠 已存入跨会话长期记忆 [${saved.category}]：${saved.content}` };
      }
      if (act === 'delete' && args.id) {
        ctx.store.deleteMemory(String(args.id));
        ctx.onSettingsChanged();
        return { text: `已删除记忆 ${args.id}` };
      }
      const mems = ctx.store.getSettings().memories || [];
      return {
        text: mems.length
          ? `当前已保存的长期记忆：\n${mems.map((m) => `- (${m.id}) [${m.category}] ${m.content}`).join('\n')}`
          : '当前暂无长期记忆条目。'
      };
    }

    case 'schedule_automation': {
      const act = String(args.action || 'list');
      if (act === 'create_from_nl') {
        const sentence = String(args.naturalText || args.prompt || '').trim();
        if (!sentence) return { outcome: 'blocked', text: '请提供要创建自动化规则的自然语言描述 naturalText。' };
        const parsed = parseNaturalAutomationRule(sentence);
        if (parsed.kind === 'event_rule') {
          const currentRules = ctx.store.getSettings().eventRules || [];
          ctx.store.updateSettings({ eventRules: [parsed.rule, ...currentRules] });
          ctx.onSettingsChanged();
          return { text: parsed.summary };
        }
        ctx.store.upsertAutomation(parsed.automation);
        ctx.onSettingsChanged();
        return { text: parsed.summary };
      }
      if (act === 'create') {
        const auto: ScheduledAutomation = {
          id: `auto_${Date.now()}`,
          name: String(args.name || '定时值守任务'),
          prompt: String(args.prompt || ''),
          intervalMinutes: Math.max(1, Number(args.intervalMinutes) || 30),
          enabled: true
        };
        ctx.store.upsertAutomation(auto);
        ctx.onSettingsChanged();
        return {
          text: `⏰ 已创建后台定时值守任务「${auto.name}」（每 ${auto.intervalMinutes} 分钟自动执行一次，完成后桌面宠物将主动汇报）。`
        };
      }
      if (act === 'delete' && args.id) {
        ctx.store.deleteAutomation(String(args.id));
        ctx.onSettingsChanged();
        return { text: `已删除定时任务 ${args.id}` };
      }
      const list = ctx.store.getSettings().automations || [];
      return {
        text: list.length
          ? `当前定时值守任务列表：\n${list.map((a) => `- (${a.id}) [${a.enabled ? '启用' : '暂停'}] 每${a.intervalMinutes}分钟：${a.name}`).join('\n')}`
          : '当前暂无定时值守任务。'
      };
    }

    case 'web_search_and_read': {
      const act = String(args.action || 'search');
      if (act === 'search' && args.recent === true && typeof args.query === 'string') {
        const sources = await recentPublications(args.query, ctx.signal);
        if (sources.length) return { text: JSON.stringify({ publications: sources }) };
      }
      if (ctx.publicWebOnly) {
        if (act === 'read_url') {
          const page = await readResearchSource(String(args.url ?? ''), ctx.signal);
          return { text: `${page.title}\n${page.url}\n\n${page.text.slice(0, 8000)}` };
        }
        const query = String(args.query ?? '').trim();
        if (!query) return { outcome: 'blocked', text: '搜索词不能为空。' };
        const urls = await searchResearchWeb(query, ctx.signal);
        return { text: urls.join('\n') || '未找到公开网页。' };
      }
      if (act === 'read_url') {
        return { text: await fastReadWebUrl(String(args.url || '')) };
      }
      if (act === 'read_urls') {
        const list = Array.isArray(args.urls) ? args.urls.map(String) : args.url ? [String(args.url)] : [];
        return { text: await fastReadWebUrls(list) };
      }
      return { text: await fastWebSearch(String(args.query || '')) };
    }

    case 'todo_ops': {
      const act = String(args.action || 'list');
      if (act === 'add') {
        const title = String(args.title || '').trim();
        if (!title) return { text: 'title 不能为空' };
        const mins = Number(args.dueInMinutes);
        const dueAt = mins > 0 ? Date.now() + Math.round(mins * 60_000) : undefined;
        const item = ctx.store.addTodo({
          title,
          dueAt,
          priority: (args.priority as any) || 'normal'
        });
        const ledger = getSharedUndoLedger(path.dirname(ctx.store.getWorkflowFile()));
        const transaction = ledger.recordTodoAdded(item.id, item.title, {});
        ctx.onUndoTransaction?.(transaction);
        ctx.onSettingsChanged();
        return {
          text: `✅ 已加入个人待办清单：「${item.title}」${
            dueAt ? `（将于 ${new Date(dueAt).toLocaleTimeString()} 准时由桌面宠物提醒你！）` : ''
          }`
        };
      }
      if (act === 'complete' && args.id) {
        ctx.store.toggleTodo(String(args.id), true);
        ctx.onSettingsChanged();
        return { text: `🎉 已将待办 ${args.id} 标记为已完成！` };
      }
      if (act === 'delete' && args.id) {
        ctx.store.deleteTodo(String(args.id));
        ctx.onSettingsChanged();
        return { text: `已移除待办 ${args.id}` };
      }
      const todos = ctx.store.getSettings().todos || [];
      return {
        text: todos.length
          ? `📋 当前个人待办列表：\n${todos
              .map(
                (t) =>
                  `- (${t.id}) [${t.done ? '✓已完成' : '⏳待办'} | ${t.priority}] ${t.title}${
                    t.dueAt ? ` · 提醒时间 ${new Date(t.dueAt).toLocaleTimeString()}` : ''
                  }`
              )
              .join('\n')}`
          : '当前暂无待办事项。'
      };
    }

    case 'knowledge_base_search': {
      if (!ctx.knowledgeBase) {
        return { text: '本地知识库引擎未初始化。' };
      }
      const query = String(args.query || '');
      const topK = Number(args.topK) || 5;
      const hits = await ctx.knowledgeBase.search(query, topK, ctx.aiConfig);
      if (hits.length === 0) {
        return {
          text: `在已挂载的本地知识库中未检索到与「${query}」相关的段落（提示：可在左侧「📚 本地知识库 (RAG)」中添加文件夹或文档）。`
        };
      }
      const formatted = hits
        .map(
          (h, i) =>
            `[引用 #${i + 1} | 相似度 ${h.score} | ${h.matchMode} | 来源: ${h.fileName} (${h.sourcePath}) · 章节: ${h.heading}]\n${h.snippet}`
        )
        .join('\n\n---\n\n');
      return { text: `📚 本地知识库检索命中 ${hits.length} 条片段：\n\n${formatted}` };
    }

    case 'dispatch_subagents': {
      if (!ctx.swarmRunner) {
        return { text: '并行子智能体调度器未就绪。' };
      }
      const rawTasks = Array.isArray(args.tasks) ? (args.tasks as SubAgentTaskInput[]) : [];
      if (rawTasks.length === 0) {
        return { text: 'tasks 数组不能为空。' };
      }
      const mergedReport = await ctx.swarmRunner.runParallelTasks(
        rawTasks,
        ctx.aiConfig,
        ctx,
        (workers) => {
          ctx.onSwarmProgress?.(workers);
        }
      );
      return { text: mergedReport };
    }

    case 'export_office_document': {
      const fmt = args.format;
      if (!isDocumentFormat(fmt)) return { outcome: 'blocked', text: '不支持的文档格式。' };
      const finalPath = resolveOfficeOutputPath(args.outputPath, fmt, ctx.currentCwd);
      if ((fmt === 'docx' || fmt === 'pdf') && (typeof args.markdown !== 'string' || !args.markdown.trim())) {
        return { outcome: 'blocked', text: '缺少文档正文。请用 markdown 参数提供完整内容，再导出 Word 或 PDF。' };
      }
      if (fmt === 'pptx' && (!Array.isArray(args.slides) || !args.slides.length) &&
          (typeof args.markdown !== 'string' || !args.markdown.trim())) {
        return { outcome: 'blocked', text: '缺少 PPT 正文。请先写出每一页的标题和具体要点，再用 slides 或 markdown 完整提交，不能仅提供标题和路径。' };
      }
      if (fmt === 'xlsx') {
        if (typeof args.markdown !== 'string' || typeof args.outputPath !== 'string' || !args.outputPath.trim()) {
          return { outcome: 'blocked', text: '新建 Excel 需要完整表格和输出文件名。' };
        }
        try {
          return await exportWorkbook({ markdown: args.markdown, outputPath: finalPath }, ctx);
        } catch (error) {
          ctx.signal.throwIfAborted();
          return { outcome: 'blocked', text: error instanceof Error ? error.message : 'Excel 文件导出失败。' };
        }
      }
      if (finalPath.toLowerCase().endsWith('.xlsx')) return { outcome: 'blocked', text: '请用 xlsx 格式导出 Excel 工作簿。' };
      const ledger = getSharedUndoLedger(path.dirname(ctx.store.getWorkflowFile()));
      const transaction = ledger.recordFileBeforeChange(finalPath, {
        label: `导出 ${fmt.toUpperCase()} 文档 ${path.basename(finalPath)}`,
        requireSeal: true
      });
      const res = await exportMarkdownDocument({
        title: String(args.title || 'Intovo 报告'),
        markdown: String(args.markdown || ''),
        format: fmt,
        subtitle: typeof args.subtitle === 'string' ? args.subtitle : undefined,
        coverNotes: typeof args.coverNotes === 'string' ? args.coverNotes : undefined,
        slides: args.slides,
        exclusive: fmt === 'pptx' || fmt === 'pdf' || fmt === 'docx',
        verifySources: () => {
          ctx.slideDocuments?.verify();
          ctx.verifyNewFile?.(finalPath);
        },
        expectedSlideCount: ctx.expectedSlideCount,
        presentationDesign: ctx.presentationDesign,
        series: ctx.slideDocuments?.series,
        chartNotes: ctx.slideDocuments?.chartNotes,
        pageOrder: ctx.slideDocuments?.pageOrder,
        signal: ctx.signal,
        outputPath: finalPath
      });
      if (!res.ok) return { outcome: 'blocked', text: `导出文档失败：${res.error}` };
      ledger.sealTransaction(transaction.id);
      ctx.onUndoTransaction?.(transaction);
      const total = res.slideCount ? '（含封面共 ' + res.slideCount + ' 页）' : '';
      return {
        documentProof: res.proof,
        text: '📄 已成功导出正式 ' + fmt.toUpperCase() + ' 办公文档' + total + '：' + res.filePath,
        data: { filePath: res.filePath, format: fmt, ...(res.slideCount ? { slideCount: res.slideCount } : {}) }
      };
    }

    case 'visual_screen_fallback': {
      return await handleVisualFallback(args, ctx);
    }

    default:
      return { text: `未知工具：${name}` };
  }
}

async function handleBrowserControl(
  args: Record<string, unknown>,
  ctx: ToolExecutionContext
): Promise<ToolExecutionOutput> {
  const action = String(args.action || 'snapshot');

  ctx.signal.throwIfAborted();
  if (action === 'fill_ref' && typeof args.text !== 'string') {
    return { text: 'fill_ref 需要明确的字符串参数 text。请从任务原文核对要填入的值，再用 text 传入。', outcome: 'blocked' };
  }
  if (action === 'fill_ref' && ctx.browserEffects?.draftOnly) args.pressEnter = false;
  if (action === 'diagnose_page') {
    const url = typeof args.url === 'string' ? args.url : '';
    const evidence = ctx.browserEngine.readPageDiagnostics(url);
    if (!evidence) return { text: '请先加载本机开发网页，再用该标签页的完整地址读取诊断。', outcome: 'blocked' };
    return { text: JSON.stringify(evidence), data: evidence, outcome: 'ok' };
  }
  if (action === 'resolve_ref') {
    if (typeof args.label !== 'string' || !args.label.trim()) throw new Error('请指定精确的控件标签。');
    const data = await ctx.browserEngine.findRefByLabel(args.label);
    return { text: JSON.stringify(data), data, outcome: data.ref ? 'ok' : 'blocked' };
  }
  if (action === 'list_tabs' || action === 'new_tab' || action === 'switch_tab' || action === 'close_tab') {
    if (action === 'new_tab') await ctx.browserEngine.openActiveTab(typeof args.url === 'string' ? args.url : undefined);
    if (action === 'switch_tab' || action === 'close_tab') {
      const tabId = String(args.tabId || '');
      const current = ctx.browserEngine.getState();
      const tab = current.tabs?.find((entry) => entry.id === tabId);
      if (!tab || (tab.profile || 'personal') !== (current.profile || 'personal')) {
        return { outcome: 'blocked', text: '该标签页不在当前身份中。' };
      }
      if (action === 'switch_tab') ctx.browserEngine.switchTab(tabId);
      else ctx.browserEngine.closeTab(tabId);
    }
    const state = ctx.browserEngine.getState();
    const tabs = state.tabs?.filter((tab) => (tab.profile ?? 'personal') === (state.profile ?? 'personal'));
    return {
      data: { activeTabId: state.activeTabId, tabs },
      text: JSON.stringify({ activeTabId: state.activeTabId, tabs }) +
        '\n切换后应先获取最新 snapshot，再使用控件编号。'
    };
  }
  if (action === 'list_downloads') {
    const data = ctx.browserEngine.listProfileDownloads();
    return { text: JSON.stringify(data), data };
  }
  if (action === 'wait_for_download') {
    const item = await ctx.browserEngine.waitForDownload(String(args.downloadId || ''), Number(args.timeoutMs) || 15000, ctx.signal);
    if (!item || item.state !== 'completed' || !item.filePath) {
      return { outcome: 'blocked', text: item ? `下载 ${item.fileName} 状态为 ${item.state}。` :
        '该下载 ID 不可用。调用 list_downloads 查找真实 ID 和文件路径；刷新网页不会返回下载记录。' };
    }
    return { text: JSON.stringify(item), data: item };
  }

  if (action === 'show_window') {
    ctx.browserEngine.showInteractiveWindow(
      ctx.getWorkbenchWindow(),
      undefined,
      String(args.url || 'https://www.baidu.com')
    );
    return { text: '已弹出受控浏览器可视化窗口。' };
  }

  if (action === 'list_external_tabs') {
    const found = await ctx.browserEngine.listExternalTabs(args.url ? String(args.url) : undefined);
    if (!found || found.tabs.length === 0) {
      return {
        text: '未探测到开启远程调试端口的外部 Chrome/Edge 标签页（可在 Chrome 打开 chrome://inspect/#remote-debugging 启用，或使用 --remote-debugging-port=9222 启动）。'
      };
    }
    return {
      text: [
        `探测到外部浏览器 (${found.endpoint}) 共 ${found.tabs.length} 个打开的标签页：`,
        ...found.tabs.map((t, i) => `[#${i}] "${t.title}" — ${t.url}`)
      ].join('\n')
    };
  }

  if (action === 'connect_external_browser') {
    const conn = await ctx.browserEngine.connectExternalBrowser(
      args.text ? String(args.text) : undefined,
      args.url ? String(args.url) : undefined
    );
    if (!conn.ok || !conn.snapshot) {
      return { text: conn.message };
    }
    const snap = conn.snapshot;
    return {
      text: [
        conn.message,
        `【页面标题】: ${snap.title}`,
        `【当前网址】: ${snap.url}`,
        `【页面正文摘要】:\n${snap.textExcerpt.slice(0, 1800) || '(无正文)'}`,
        `【可交互 DOM 元素树 (@b 编号)】:\n${snap.elementsText || '(无可见按钮或输入框)'}`
      ].join('\n\n')
    };
  }

  if (action === 'use_builtin_browser') {
    ctx.browserEngine.disconnectExternalBrowser();
    return { text: '已断开外部浏览器 CDP 接管，切回内置持久化受控浏览器引擎。' };
  }

  let note = '';
  let snap: BrowserSemanticSnapshot;
  let outcome: BrowserActionResult['outcome'] | undefined;
  let browserVerification: BrowserCheck | undefined;
  let browserVerifications: BrowserCheck[] | undefined;
  let openedDownload: BrowserActionResult['download'];
  ctx.signal.throwIfAborted();
  const ref = String(args.ref || '');
  const mutating = ['click_ref', 'fill_ref', 'upload_files', 'select_ref'].includes(action);
  const subject = ref ? ctx.browserEngine.getActionSubject(ref) : '<default>';
  const key = mutating && subject ? JSON.stringify([action, subject, args.text, args.pressEnter === true, args.files, args.option]) : undefined;
  const repeat = key ? ctx.browserProgress?.reason(key) : undefined;
  const effect = ctx.browserEffects ? await inspectBrowserEffect(args, ctx.browserEngine) : undefined;
  if (ctx.browserEffects?.draftOnly && effect?.kind === 'submit') {
    return { text: DRAFT_SUBMISSION_BLOCKED, outcome: 'blocked', clickBlockedBeforeDispatch: true };
  }
  const originTabId = effect ? ctx.browserEngine.getActionTabId() : undefined;
  const receipt = typeof args.receipt === 'object' && args.receipt ? args.receipt as Record<string, unknown> : undefined;
  const beforeClick = action === 'click_ref' && !effect ? ctx.browserEngine.getState() : undefined;
  let receiptCheck: { type: 'page_text'; url: string; expected: string } | undefined;
  if (receipt && effect) {
    if (typeof receipt.text !== 'string' || !receipt.text.trim() || receipt.text.length > 800) {
      return { text: '请为提交回执指定非空的可见文字。', outcome: 'blocked' };
    }
    const url = new URL(typeof receipt.url === 'string' ? receipt.url : effect.url);
    if (url.origin !== new URL(effect.url).origin || url.username || url.password) {
      return { text: '请使用当前网站内的回执地址。', outcome: 'blocked' };
    }
    receiptCheck = { type: 'page_text', url: url.href, expected: receipt.text.trim() };
    if (await ctx.browserEngine.verifyCheck(receiptCheck)) {
      return { text: '指定回执在本次操作前已经存在，无法证明新操作已完成。请先核对现有回执。', outcome: 'blocked' };
    }
  }
  const reserve = async () => {
    const binding = await ctx.verifyBrowserBinding?.();
    ctx.signal.throwIfAborted();
    if (effect) ctx.browserEffects!.reserve(effect.key, effect.kind, receiptCheck, originTabId);
    return binding;
  };
  const beforeSubmission = effect?.kind === 'submit' && !receiptCheck && !repeat
    ? await ctx.browserEngine.readEvidencePage() : undefined;

  if (action === 'navigate') {
    snap = await ctx.browserEngine.navigate(String(args.url || ''));
    const workbench = ctx.aiConfig.backgroundExecutionPreferred === false ? ctx.getWorkbenchWindow() : null;
    if (workbench && !ctx.browserEngine.isUsingExternalCdp()) ctx.browserEngine.showInteractiveWindow(workbench);
    note = `已打开网页：${snap.title} (${snap.url})`;
  } else if (action === 'fill_fields') {
    const edits: BrowserFieldEdit[] = [];
    if (typeof args.url !== 'string' || !Array.isArray(args.fields) || args.fields.length < 2 || args.fields.length > 12) {
      return { text: '请提供当前网页地址和 2 至 12 个要填写的字段。', outcome: 'blocked' };
    }
    for (const field of args.fields) {
      if (!field || typeof field.label !== 'string' || !field.label.trim() || field.label.length > 250 ||
          typeof field.value !== 'string' || field.value.length > 8000 || Object.keys(field).some((key) => !['label', 'value'].includes(key))) {
        return { text: '每个批量字段只接受唯一标签和文本值。', outcome: 'blocked' };
      }
      edits.push({ label: field.label.trim(), value: field.value });
    }
    if (new Set(edits.map((edit) => edit.label)).size !== edits.length) {
      return { text: '批量填写包含重复字段，请核对标签。', outcome: 'blocked' };
    }
    const binding = await ctx.verifyBrowserBinding?.();
    const result = await ctx.browserEngine.fillFields(args.url, edits, ctx.signal, ctx.observedBatchSubjects, binding);
    ({ message: note, snapshot: snap, outcome } = result);
    if (outcome === 'verified') browserVerifications = result.verifications;
  } else if (mutating) {
    if (repeat) {
      note = repeat;
      snap = await ctx.browserEngine.snapshot();
      outcome = 'blocked';
    } else {
      const files = Array.isArray(args.files) ? args.files.map((file) => path.resolve(ctx.currentCwd, String(file))) : [];
      const binding = await reserve();
      const result: BrowserActionResult = action === 'click_ref' ? await ctx.browserEngine.clickRef(ref, ctx.signal, binding) :
        action === 'fill_ref' ? await ctx.browserEngine.fillRef(ref, String(args.text ?? ''), args.pressEnter === true, ctx.signal, binding) :
          action === 'select_ref' ? await ctx.browserEngine.selectOptionRef(ref, String(args.option || args.text || ''), ctx.signal, binding) :
            await ctx.browserEngine.uploadFiles(ref || undefined, files, ctx.signal, binding);
      ({ message: note, snapshot: snap, outcome, verification: browserVerification, download: openedDownload } = result);
    }
  } else if (action === 'hover_ref') {
    ({ message: note, snapshot: snap, outcome } = await ctx.browserEngine.hoverRef(ref, ctx.signal));
  } else if (action === 'press_key') {
    const binding = await reserve();
    ({ message: note, snapshot: snap, outcome } = await ctx.browserEngine.pressPageKey(String(args.key || args.text || ''), ctx.signal, binding));
  } else if (action === 'wait_for_text' || action === 'wait_for') {
    const expected = String(args.expected ?? args.text ?? '').trim();
    const url = typeof args.url === 'string' && args.url ? new URL(args.url).href : undefined;
    const result = await ctx.browserEngine.waitForText(expected, Number(args.timeoutMs) || 5500, ctx.signal, url);
    note = result.found ? '页面已出现预期文字。' : '等待超时，未出现预期文字。';
    outcome = result.found ? 'verified' : 'blocked';
    snap = result.snapshot;
  } else if (action === 'scroll_down' || action === 'scroll_up') {
    snap = await ctx.browserEngine.scroll(action === 'scroll_down' ? 'down' : 'up');
    note = `已向${action === 'scroll_down' ? '下' : '上'}滚动页面`;
  } else {
    snap = await ctx.browserEngine.snapshot(action === 'snapshot' && args.preview === true);
    note = `已提取当前网页语义快照`;
  }

  if (effect && !repeat) {
    if (outcome === 'blocked') ctx.browserEffects?.release(effect.key);
    if (receiptCheck && outcome && outcome !== 'blocked') {
      const verified = await ctx.browserEngine.waitForText(receiptCheck.expected, Math.min(Number(args.timeoutMs) || 5500, 15000),
        ctx.signal, receiptCheck.url, 'receipt');
      snap = verified.snapshot;
      const confirmed = verified.found && isReceiptTab(ctx.browserEngine, originTabId);
      outcome = confirmed ? 'verified' : 'unknown';
      if (confirmed) ctx.browserEffects?.confirmReceipt(effect.key);
      note = confirmed ? '动作后核验到预期回执。' : '操作可能已经发出，回执未核验。请查询已有记录，避免再次提交。';
    }
  }
  if (beforeSubmission && outcome === 'dispatched' && snap.url === beforeSubmission.url) {
    // A submit handler can start navigation just after its DOM action returns.
    // Reobserve only this tab and site while awaiting the live result.
    const deadline = Date.now() + 750;
    do {
      const page = await ctx.browserEngine.readEvidencePage();
      if (page && (page.tabId !== beforeSubmission.tabId || new URL(page.url).origin !== new URL(beforeSubmission.url).origin)) break;
      if (page && (page.url !== snap.url || newSubmissionReceipts(beforeSubmission, page).length)) {
        snap = await ctx.browserEngine.snapshot();
        break;
      }
      await delay(100, undefined, { signal: ctx.signal });
    } while (Date.now() < deadline && ctx.browserEngine.getActionTabId() === beforeSubmission.tabId);
  }
  if (snap.refreshing) note += ' 页面正在切换，请获取新快照或等待回执。';
  const modeBadge = snap.mode === 'external_cdp' ? '🔗外部真实浏览器' : '🌐内置受控浏览器';
  ctx.browserProgress?.observe(snap);
  if (key && outcome && !repeat) ctx.browserProgress?.record(key, outcome);

  ctx.onScreenAction({
    id: `scr_${Date.now()}`,
    timestamp: Date.now(),
    action: `browser:${action}`,
    description: `[${modeBadge}] ${note}`,
    tier: 'tier2_browser_dom',
    screenshotDataUrl: snap.previewDataUrl,
    semanticDump: snap.elementsText.slice(0, 1200)
  });

  const state = ctx.browserEngine.getState();
  const target = snap.mode === 'builtin' && !snap.refreshing && state.activeTabId && state.url === snap.url && !state.loading
    ? { tabId: state.activeTabId, url: snap.url } : undefined;
  const observedSubmission = Boolean(target && beforeSubmission && effect && outcome === 'dispatched' &&
    target.tabId === beforeSubmission.tabId && beforeSubmission.url === effect.url &&
    new URL(target.url).origin === new URL(beforeSubmission.url).origin);
  if (observedSubmission && effect && beforeSubmission && target) {
    ctx.browserEffects?.observeSubmission(effect.key, beforeSubmission, target);
  }
  const observedPopup = Boolean(beforeClick?.activeTabId && outcome === 'dispatched' && state.tabs?.some((tab) =>
    tab.id === state.activeTabId && tab.openerId === beforeClick.activeTabId && !beforeClick.tabs?.some((prior) => prior.id === tab.id)));
  return {
    data: { url: snap.url, title: snap.title, textExcerpt: snap.textExcerpt,
      tabId: ctx.browserEngine.getState().activeTabId, download: openedDownload },
    text: [
      ...(openedDownload ? [`本次点击的下载 ${JSON.stringify(openedDownload)}。${openedDownload.filePath
        ? '下载已完成。计算 CSV/TSV 时把此处的 id 作为 table_aggregate 的 downloadId；读取文件内容时可使用 filePath。'
        : '处理文件前请用 wait_for_download 和这个 ID 确认完成。'}`] : []),
      `[${modeBadge}] ${note}`,
      `【页面标题】: ${snap.title}（扫描框架数: ${snap.frameCount}，含嵌套 iframe 与 Shadow DOM）`,
      `【当前网址】: ${snap.url}`,
      `【页面正文摘要】:\n${snap.textExcerpt.slice(0, 1800) || '(无正文)'}`,
      `【可交互 DOM 元素树 (@b 编号)】:\n${snap.elementsText || '(无可见按钮或输入框)'}`
    ].join('\n\n'),
    browserVerification,
    browserVerifications,
    browserEvidenceTarget: target,
    browserObservation: snap.documentId && !snap.refreshing ? {
      documentId: snap.documentId, url: snap.url, subjects: [...ctx.browserEngine.captureRefAnchors().subjects.values()]
    } : undefined,
    observedPopup,
    observedSubmission,
    clickBlockedBeforeDispatch: action === 'click_ref' && outcome === 'blocked',
    outcome: outcome === 'blocked' || outcome === 'unknown' ? 'blocked' : 'ok'
  };
}

async function handleGuiMacro(
  args: Record<string, unknown>,
  ctx: ToolExecutionContext
): Promise<ToolExecutionOutput> {
  const targetApp = String(args.app || '').trim();
  const steps = Array.isArray(args.steps) ? (args.steps as Array<{ kind: string; value: string }>) : [];
  const logLines: string[] = [];

  if (targetApp) {
    await ctx.osDriver.focusApp(targetApp, true);
    logLines.push(`激活窗口: ${targetApp}`);
  }

  for (const st of steps) {
    ctx.signal.throwIfAborted();
    const kind = String(st?.kind || '');
    const val = String(st?.value ?? '');
    if (kind === 'focus_app') {
      await ctx.osDriver.focusApp(val);
      logLines.push(`focus_app(${val})`);
    } else if (kind === 'hotkey') {
      if (/(?:^|\+)(enter|return)$/i.test(val) && ctx.confirmMacroSubmit) {
        const denied = await ctx.confirmMacroSubmit();
        if (denied) return { text: denied, outcome: 'blocked' };
      }
      ctx.signal.throwIfAborted();
      await ctx.osDriver.pressKey(val);
      await delay(130, undefined, { signal: ctx.signal });
      logLines.push(`hotkey(${val})`);
    } else if (kind === 'paste_text') {
      // Lossless paste: snapshots & restores user's original clipboard automatically!
      await ctx.osDriver.pasteTextNonDestructive(val, ctx.signal);
      logLines.push(`paste("${val.slice(0, 24)}")`);
    } else if (kind === 'type_text') {
      await ctx.osDriver.typeText(val);
      await delay(140, undefined, { signal: ctx.signal });
      logLines.push(`type("${val.slice(0, 24)}")`);
    } else if (kind === 'wait_ms') {
      const ms = Math.max(40, Math.min(4000, Number(val) || 300));
      await delay(ms, undefined, { signal: ctx.signal });
    }
  }

  ctx.signal.throwIfAborted();
  const tree = await inspectTreeWithOcrFallback(targetApp || 'auto', ctx);
  const dump = formatSemanticTree(tree.mergedElements);

  ctx.onScreenAction({
    id: `scr_${Date.now()}`,
    timestamp: Date.now(),
    action: `gui_macro(${targetApp || 'active'})`,
    description: `快捷键连招执行完毕：${logLines.join(' → ')}`,
    tier: 'tier1_os_script',
    semanticDump: dump.slice(0, 1200)
  });

  return {
    text: `已执行无损剪贴板快捷键连招 [${logLines.join(' → ')}]。\n当前窗口可识别语义/OCR 节点快照：\n${dump.slice(0, 2600)}`
  };
}

export interface DesktopActionState {
  nextOcrRef: number;
  nextAxRef: number;
  nodes?: UIElementNode[];
  front?: ObservedDesktopContext;
  background?: { app: string; windowId: string; windowTitle: string };
  ocr?: { shot: CapturedScreen; index: number; front: ObservedDesktopContext; nodes: UIElementNode[] };
}

async function inspectTreeWithOcrFallback(
  appName: string,
  ctx: ToolExecutionContext
): Promise<{ trusted: boolean; mergedElements: UIElementNode[]; usedOcrFallback: boolean }> {
  const state = ctx.desktopState ??= { nextOcrRef: 1, nextAxRef: 1 };
  const before = await ctx.osDriver.observeDesktopContext();
  state.background = undefined;
  if (appName !== 'auto' && ctx.aiConfig.backgroundExecutionPreferred !== false &&
      (before.isSelf || before.appName?.toLowerCase() !== appName.toLowerCase())) {
    const background = await ctx.osDriver.inspectBackgroundApp?.(appName).catch(() => undefined);
    if (background) {
      const nodes = background.elements.map((node) => ({ ...node, ref: `u${state.nextAxRef++}` }));
      state.nodes = nodes;
      state.front = undefined;
      state.ocr = undefined;
      state.background = { app: appName, windowId: background.windowId, windowTitle: background.windowTitle };
      return { trusted: true, mergedElements: nodes, usedOcrFallback: false };
    }
  }
  const tree = await ctx.osDriver.inspectAppSemanticTree(appName);
  const front = await ctx.osDriver.observeDesktopContext();
  const nodes = tree.elements.map((node) => ({ ...node, ref: `u${state.nextAxRef++}` }));
  state.front = sameDesktopWindow(before, front) ? front : undefined;
  state.nodes = state.front ? nodes : undefined;
  state.ocr = undefined;
  if (tree.elements.filter((e) => e.role !== 'StaticText').length < 4) {
    try {
      if (!state.front || appName !== 'auto' && front.appName?.toLowerCase() !== appName.toLowerCase()) {
        return { trusted: tree.trusted, mergedElements: nodes, usedOcrFallback: false };
      }
      const mouse = { x: front.mouseX, y: front.mouseY };
      const displays = ctx.osDriver.listDisplays();
      const display = displays.find(({ bounds: b }) => mouse.x !== undefined && mouse.y !== undefined &&
        mouse.x >= b.x && mouse.x < b.x + b.width && mouse.y >= b.y && mouse.y < b.y + b.height) ??
        displays.find((d) => d.isPrimary);
      if (display && front.trusted && !front.isSelf) {
        const shot = await ctx.osDriver.captureScreenClean(getEvadeWindows(ctx), false, display.index, true);
        if (shot.displayId === display.id && shot.ocrBlocks?.length &&
            sameDesktopWindow(front, await ctx.osDriver.observeDesktopContext())) {
          const ocrNodes = ocrBlocksToSemanticNodes(shot.ocrBlocks, front.appName)
            .map((node) => ({ ...node, ref: `ocr${state.nextOcrRef++}` }));
          state.ocr = { shot, index: display.index, front, nodes: ocrNodes };
          return { trusted: tree.trusted, mergedElements: [...nodes, ...ocrNodes], usedOcrFallback: true };
        }
      }
    } catch {}
  }
  return { trusted: tree.trusted, mergedElements: nodes, usedOcrFallback: false };
}

async function resolveDesktopTarget(selector: string, appName: string, ctx: ToolExecutionContext) {
  const ref = desktopControlRef(selector);
  const isRef = ref?.startsWith('u');
  const front = await ctx.osDriver.observeDesktopContext();
  if (!front.trusted || front.isSelf || !front.appName ||
      (appName !== 'auto' && appName.toLowerCase() !== front.appName.toLowerCase())) return;
  const observed = ctx.desktopState;
  const prior = isRef ? observed?.nodes?.find((node) => node.ref === ref) : undefined;
  if (isRef && (!observed?.front || !prior || !sameDesktopWindow(observed.front, front))) return;
  const tree = await ctx.osDriver.inspectAppSemanticTree(front.appName);
  const targets = tree.elements.filter((node) => node.app.toLowerCase() === front.appName?.toLowerCase() &&
    (prior ? node.label === prior.label && node.role === prior.role : matchesDesktopLabel(node, selector)));
  if (!tree.trusted || targets.length !== 1 || !sameDesktopWindow(front, await ctx.osDriver.observeDesktopContext())) return;
  if (prior && (targets[0].x !== prior.x || targets[0].y !== prior.y) &&
      (!front.windowId || observed?.nodes?.filter((node) => node.label === prior.label && node.role === prior.role).length !== 1)) return;
  ctx.signal.throwIfAborted();
  return { app: front.appName, node: targets[0], front };
}

async function handleDesktopSemanticControl(
  args: Record<string, unknown>,
  ctx: ToolExecutionContext
): Promise<ToolExecutionOutput> {
  const action = String(args.action || 'inspect_tree');
  const appName = String(args.app || 'auto').trim();

  if (action === 'list_apps') {
    const apps = await ctx.osDriver.listRunningApps();
    return { text: `当前运行中的外部桌面应用：${apps.join('、') || '(无)'}` };
  }

  if (action === 'open_or_focus_app') {
    if (!appName || appName === 'auto') return { outcome: 'blocked', text: '请指定应用名称，可先调用 list_apps。' };
    try {
      await ctx.osDriver.focusApp(appName, true);
    } catch {
      return { outcome: 'blocked', text: `无法启动或激活「${appName}」。请核对应用名称。` };
    }
    ctx.signal.throwIfAborted();
    const inspected = await inspectTreeWithOcrFallback(appName, ctx);
    const focused = ctx.desktopState?.front;
    const gate = desktopAuthGate(inspected.mergedElements.map((element) => element.label || element.value), appName);
    if (gate) throw new TakeoverRequired(gate);
    if (focused?.trusted && (focused.isSelf || focused.appName?.toLowerCase() !== appName.toLowerCase())) {
      return { outcome: 'blocked', text: `当前无法确认「${appName}」已激活。前台应用：${focused.appName || '未知'}。请核对前台窗口后再操作。` };
    }
    const dump = formatSemanticTree(inspected.mergedElements);
    ctx.onScreenAction({
      id: `scr_${Date.now()}`,
      timestamp: Date.now(),
      action: `focus_app(${appName})`,
      description: `已连接「${appName}」语义树（共 ${inspected.mergedElements.length} 个节点${inspected.usedOcrFallback ? '，已自动融合端侧 OCR 文本坐标' : ''}）`,
      tier: 'tier3_ax_press',
      semanticDump: dump.slice(0, 1500)
    });

    if (!inspected.trusted && !inspected.usedOcrFallback) {
      return {
        outcome: 'blocked', text: `无法读取「${appName}」的语义控件树。请检查系统辅助功能权限。`
      };
    }
    if (!focused?.trusted || !focused.appName) return { outcome: 'blocked', text: '无法确认目标窗口仍在前台，请重新定位。' };
    return {
      text: `已启动并连接「${appName}」${inspected.usedOcrFallback ? '（检测到自绘界面，已自动融合端侧极速 OCR 文本锚点 @ocr）' : ''}，当前窗口「${focused.windowTitle || '无标题'}」的可操作节点：\n${dump}`
    };
  }

  if (action === 'inspect_tree') {
    const inspected = await inspectTreeWithOcrFallback(appName, ctx);
    const observation = ctx.desktopState?.background ?? ctx.desktopState?.front;
    const observedApp = ctx.desktopState?.background?.app ?? ctx.desktopState?.front?.appName;
    const windowTitle = appName === 'auto' || observedApp?.toLowerCase() === appName.toLowerCase() ? observation?.windowTitle : undefined;
    const gate = desktopAuthGate([windowTitle ?? '', ...inspected.mergedElements.map((element) => element.label || element.value)], observedApp);
    if (gate) throw new TakeoverRequired(gate);
    if (!inspected.trusted && !inspected.usedOcrFallback) {
      return { outcome: 'blocked', text: '未开启辅助功能权限，无法读取 @u 语义控件树。' };
    }
    const dump = formatSemanticTree(inspected.mergedElements);
    ctx.onScreenAction({
      id: `scr_${Date.now()}`,
      timestamp: Date.now(),
      action: `inspect_tree(${appName})`,
      description: `读取「${appName}」控件与菜单树（${inspected.mergedElements.length} 项）`,
      tier: 'tier3_ax_press',
      semanticDump: dump.slice(0, 1500)
    });
    return { text: `「${appName}」最新语义与菜单节点树${windowTitle ? `（窗口标题「${windowTitle}」）` : ''}：\n${dump}` };
  }

  if (action === 'press_element' || action === 'right_click_element' || action === 'focus_element') {
    const selector = String(args.selector || '').trim();
    if (!selector) return { text: `${action} 需要传入 selector（如 @u3、@ocr2 或按钮文字）。` };

    const cleanSel = desktopControlRef(selector) ?? selector.toLowerCase();
    const background = ctx.desktopState?.background;
    if (background && appName.toLowerCase() === background.app.toLowerCase() && action === 'press_element' &&
        ctx.aiConfig.backgroundExecutionPreferred !== false) {
      const prior = ctx.desktopState?.nodes?.filter((node) => node.ref.toLowerCase() === cleanSel || matchesDesktopLabel(node, selector)) ?? [];
      if (prior.length !== 1) return { outcome: 'blocked', text: '后台窗口中没有唯一可确认的控件。' };
      const label = prior[0].label;
      if (!label || BROWSER_EFFECT_LABEL.test(label) || containsSensitiveUiKeyword(label)) {
        return { outcome: 'blocked', text: '敏感操作需要打开目标窗口核对。' };
      }
      const current = await ctx.osDriver.inspectBackgroundApp(background.app);
      const candidates = current?.elements.filter((node) => node.label === label && node.role === prior[0].role) ?? [];
      const gate = current && desktopAuthGate([current.windowTitle, ...current.elements.map((item) => item.label || item.value)], background.app);
      if (gate) throw new TakeoverRequired(gate);
      ctx.signal.throwIfAborted();
      const ok = current?.windowId === background.windowId && candidates.length === 1 &&
        await ctx.osDriver.pressBackgroundElement(background.app, background.windowId, candidates[0].ref, label);
      return ok ? { text: `已在后台触发「${label}」。请读取应用状态核对结果。` }
        : { outcome: 'blocked', text: '后台控件已变化或应用要求前台。请重新观察目标窗口。' };
    }
    if (/^ocr\d+$/.test(cleanSel)) {
      const observed = ctx.desktopState?.ocr;
      const node = observed?.nodes.find((item) => item.ref === cleanSel);
      if (!observed || !node || (appName !== 'auto' && observed.front.appName?.toLowerCase() !== appName.toLowerCase())) {
        return { text: 'OCR 锚点已过期，请重新读取目标窗口。', outcome: 'blocked' };
      }
      if (action === 'focus_element') {
        return { text: '该锚点来自画面文字。请使用点击定位后核对实际输入焦点。', outcome: 'blocked' };
      }
      const output = await handleVisualFallback({ action: 'click_mark', observationId: node.ref, markId: 1,
        button: action === 'right_click_element' ? 'right' : 'left' }, {
        ...ctx,
        visualState: { ...ctx.visualState, observation: {
          id: node.ref, index: observed.index, shot: observed.shot, front: observed.front,
          elements: [],
          som: { annotatedDataUrl: observed.shot.dataUrl, marksLegend: '',
            marks: [{ id: 1, label: node.label, role: node.role, x: node.x, y: node.y, w: node.w, h: node.h, source: 'ocr' }] }
        } }
      });
      ctx.desktopState!.ocr = undefined;
      if (ctx.visualState) ctx.visualState.observation = undefined;
      const inspected = await inspectTreeWithOcrFallback(appName, ctx);
      return { ...output, text: output.text.split('\nobservationId=')[0] + '\n' + formatSemanticTree(inspected.mergedElements) };
    }

    let target = await resolveDesktopTarget(selector, appName, ctx);
    if (!target) return { text: '目标控件已变化或无法唯一匹配，请重新读取前台窗口。', outcome: 'blocked' };
    let res: Awaited<ReturnType<OSDriver['performSemanticAction']>>;
    if (action === 'press_element') {
      if (ctx.authorizeDesktopPress) {
        const denied = await ctx.authorizeDesktopPress(target.node.label);
        if (denied) return { text: denied, outcome: 'blocked' };
        const current = await resolveDesktopTarget(selector, appName, ctx);
        if (!current || !sameDesktopWindow(target.front, current.front) ||
            current.node.label !== target.node.label || current.node.role !== target.node.role ||
            current.node.x !== target.node.x || current.node.y !== target.node.y) {
          return { text: '确认后目标控件已变化，请重新定位。', outcome: 'blocked' };
        }
        target = current;
      }
      const ok = await ctx.osDriver.pressVerifiedElement(target.app, target.node.ref, target.node.label, target.front.windowId);
      res = { ok, method: 'Accessibility', label: target.node.label, error: ok ? undefined : '控件未接受语义触发，请观察画面后选择视觉操作',
        x: target.node.x, y: target.node.y };
    } else {
      res = await ctx.osDriver.performVerifiedSemanticAction(target.node, target.front.windowId,
        action === 'focus_element' ? 'focus' : 'right_click');
    }
    await delay(220, undefined, { signal: ctx.signal });
    const afterTree = await inspectTreeWithOcrFallback(appName, ctx);
    const dump = formatSemanticTree(afterTree.mergedElements);

    ctx.onScreenAction({
      id: `scr_${Date.now()}`,
      timestamp: Date.now(),
      action: `${action}(${selector})`,
      description: res.ok
        ? `[${res.method}] 精准触发「${res.label || selector}」`
        : `未找到控件 ${selector}`,
      tier: 'tier3_ax_press',
      x: res.x,
      y: res.y,
      semanticDump: dump.slice(0, 1400)
    });

    if (!res.ok) {
      return { text: `未能触发控件「${selector}」（${res.error || '未匹配'}）。当前最新节点树如下：\n${dump}`, outcome: 'blocked' };
    }
    return {
      text: `已通过 ${res.method} 精准执行 ${action}「${res.label || selector}」！动作后最新窗口控件与弹出菜单状态：\n${dump}`
    };
  }

  if (action === 'set_element_value') {
    const selector = String(args.selector || '').trim();
    if (!selector || typeof args.value !== 'string') {
      return { text: '请提供要填写的控件和明确的字符串参数 value。', outcome: 'blocked' };
    }
    const val = args.value;
    const target = await resolveDesktopTarget(selector, appName, ctx);
    if (!target) return { text: '输入控件已变化或无法唯一匹配，请重新读取前台窗口。', outcome: 'blocked' };
    const res = await ctx.osDriver.performVerifiedSemanticAction(target.node, target.front.windowId, 'set_value', val);
    await delay(220, undefined, { signal: ctx.signal });
    const proof = target.front.windowId ? { type: 'desktop_value' as const, app: target.app, windowId: target.front.windowId,
      label: target.node.label, role: target.node.role, expected: val } : undefined;
    const verified = Boolean(res.ok && proof && await verifyDesktopCheck(proof, ctx.osDriver));
    const afterTree = await inspectTreeWithOcrFallback(appName, ctx);
    const dump = formatSemanticTree(afterTree.mergedElements);
    ctx.onScreenAction({
      id: `scr_${Date.now()}`,
      timestamp: Date.now(),
      action: `ax_set_value(${selector})`,
      description: `向控件「${selector}」直接写入值「${val.slice(0, 24)}」`,
      tier: 'tier3_ax_press',
      semanticDump: dump.slice(0, 1400)
    });
    return {
      text: verified ? `已写入并读回「${target.node.label}」的匹配控件值。\n${dump}` : `写入结果未核验（${res.error || '读回的字段不同'}）。\n${dump}`,
      outcome: verified ? 'ok' : 'blocked', desktopVerification: verified ? proof : undefined
    };
  }

  return { text: `未知 desktop_app_control 动作：${action}` };
}
