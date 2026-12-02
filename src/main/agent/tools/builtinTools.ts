import { BrowserWindow } from 'electron';
import { exec } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'util';
import {
  AIModelConfig,
  FileDiffRecord,
  MemoryItem,
  PlanStep,
  ScheduledAutomation,
  ScreenActionRecord,
  SubAgentWorkerStatus,
  TerminalLogRecord
} from '../../../shared/types';
import { exportMarkdownDocument, isDocumentFormat, resolveOfficeOutputPath } from '../../export/documentExporter';
import { type BrowserActionResult, type BrowserSemanticSnapshot, SemanticBrowserEngine } from '../../drivers/browserEngine';
import { MouseClickMode, OcrTextBlock, OSDriver, UIElementNode } from '../../drivers/osDriver';
import { SoMAnnotator } from '../../drivers/somAnnotator';
import { StatefulWorkspaceTools } from '../../drivers/statefulShell';
import { LocalKnowledgeBase } from '../../rag/localKnowledgeBase';
import { inspectOfficeFile, patchOfficeFile } from '../../office/officeFile';
import { AppStore } from '../../store/appStore';
import { LLMToolSpec, ModelRouter } from '../modelRouter';
import type { SubAgentSwarmRunner, SubAgentTaskInput } from '../subAgentSwarm';
import { fastReadWebUrl, fastWebSearch } from './webSearchTool';

import { summarizeExecution } from '../executionQuality';
import { runVerifiedMessagingSkill } from '../verifiedMessagingSkill';

const execAsync = promisify(exec);

// Session-level transient OCR anchor cache so desktop_app_control can press @ocr1..@ocrN on self-drawn apps!
let lastDesktopOcrNodes: UIElementNode[] = [];
let lastVisualFrameDataUrl: string | undefined;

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
  osDriver: OSDriver;
  somAnnotator: SoMAnnotator;
  browserEngine: SemanticBrowserEngine;
  browserProgress?: BrowserProgress;
  workspaceTools: StatefulWorkspaceTools;
  modelRouter: ModelRouter;
  knowledgeBase?: LocalKnowledgeBase;
  swarmRunner?: SubAgentSwarmRunner;
  getPetWindow: () => BrowserWindow | null;
  getWorkbenchWindow: () => BrowserWindow | null;
  getSelectionWindow?: () => BrowserWindow | null;
  onSettingsChanged: () => void;
  confirmMacroSubmit?: () => Promise<string | undefined>;
  onPlanUpdate: (steps: PlanStep[]) => void;
  onSwarmProgress?: (workers: SubAgentWorkerStatus[]) => void;
  onScreenAction: (rec: ScreenActionRecord) => void;
  onTerminalLog: (log: TerminalLogRecord) => void;
  onFileDiff: (diff: FileDiffRecord) => void;
  signal: AbortSignal;
}

export interface ToolExecutionOutput {
  text: string;
  outcome?: 'ok' | 'blocked';
  data?: unknown;
  screenshotDataUrl?: string;
  targetPoint?: { x: number; y: number; w: number; h: number };
}

export const BUILTIN_TOOL_SPECS: LLMToolSpec[] = [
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
      description: '读取或编辑已有 .xlsx、.docx 和 .pptx。inspect 可查工作表范围或指定页段落。patch 仅创建新副本，保留原文档结构和样式。xlsx 写值保留既有公式并标记重算。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['inspect', 'patch'] },
          path: { type: 'string', description: '现有文件路径' },
          outputPath: { type: 'string', description: '新副本的路径，扩展名与原格式一致' },
          sheet: { type: 'string' },
          range: { type: 'string', description: 'A1 或 A1:B10' },
          slide: { type: 'number', description: 'PPT 页码，从 1 开始' },
          start: { type: 'number', description: '返回的第一个段落或非空单元格，从 1 开始' },
          limit: { type: 'number' },
          edits: { type: 'array', items: { type: 'object' },
            description: 'Excel 每项提供 sheet、cell、value，可选 expected 核对原值。Word 或 PPT 每项提供 paragraph、from、to，PPT 还需 slide。修改前用 inspect 取得实际编号。' }
        },
        required: ['action', 'path']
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
      name: 'set_task_checks',
      description:
        '执行改变状态的操作前登记可核验的完成条件。结束时系统自动验收：file_output 验收新建或更新的非空文件；page_text / input_value 验收受控浏览器页面文字或表单值；desktop_text / window_title 验收原生桌面软件（支持无障碍树与端侧 OCR 文字核验，如计算器结果、备忘录内容、微信草稿等）。',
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
                  enum: ['file_output', 'page_text', 'input_value', 'desktop_text', 'window_title', 'browser_download', 'office_content']
                },
                sheet: { type: 'string' }, cell: { type: 'string' }, formula: { type: 'string' },
                slide: { type: 'number' }, paragraph: { type: 'number' },
                downloadId: { type: 'string', description: 'browser_download 已跟踪的下载编号' },
                path: { type: 'string', description: 'file_output 输出文件的预期路径' },
                url: { type: 'string', description: 'page_text / input_value 验收页面的完整 URL' },
                app: { type: 'string', description: 'desktop_text / window_title 的目标桌面应用名（可选，默认 auto）' },
                expected: { description: '预期的确认文字、窗口标题或字段值。Office 单元格按实际字符串、数字、布尔值或 null 提供，请勿填凭据' },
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
      description: '在目录下所有文本/代码文件中快速搜索包含指定字符串的行号与内容片段。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要搜索的文本内容' },
          dir: { type: 'string', description: '搜索目录，留空为当前工作目录' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: '读取本地文件内容。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          maxLines: { type: 'number' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: '创建或覆盖写入本地文件，并生成时光机还原快照与 Diff 记录。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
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
      description: '精确替换已有文件中的指定文本片段。',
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
          url: { type: 'string', description: 'navigate 时的网址，或 connect_external_browser 时的自定义 CDP 地址(可选)' },
          ref: {
            type: 'string',
            description: 'click_ref / fill_ref / select_ref / hover_ref / upload_files 时的元素编号（如 b1 或 @b1）'
          },
          text: {
            type: 'string',
            description: 'fill_ref 填入的文本 / wait_for_text 等待出现的文字 / connect_external_browser 匹配的标签页标题关键字或序号'
          },
          label: { type: 'string', description: 'resolve_ref 按可见标签精确查找唯一控件，返回结构化 ref' },
          intent: { type: 'string', enum: ['read', 'submit', 'send', 'upload'], description: '真实操作意图；发送、提交和上传应明确标注' },
          accountRef: { type: 'string', description: '页面上可观察的当前账号控件编号，可选' },
          recipientRef: { type: 'string', description: '页面上可观察的收件对象控件编号，可选' },
          tabId: { type: 'string', description: '需要切换或关闭的标签页编号' },
          downloadId: { type: 'string', description: '需要等待的下载编号' },
          expected: { type: 'string', description: '等待出现的可见文字，也可使用 text' },
          timeoutMs: { type: 'number', description: '等待目标文字的毫秒数' },
          option: { type: 'string', description: '当 action=select_ref 时要选中的下拉选项文本或 value' },
          key: { type: 'string', description: '当 action=press_key 时的按键名（如 Escape, Enter, Tab, ArrowDown）' },
          pressEnter: { type: 'boolean', description: '设为 true 才提交一次，默认只填写' },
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
            description: '传入 @u 编号（如 u5）、@ocr 编号（如 ocr3）或控件精确文字'
          },
          value: {
            type: 'string',
            description: '当 set_element_value 时要填入的文本'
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
      description: '读写系统剪贴板文本。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['read', 'write'] },
          text: { type: 'string' }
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
        '【后台定时自动值守巡检】当用户希望每隔 N 分钟定期自动执行某项检查、汇总或巡检任务（完成后由桌面宠物主动汇报）时调用。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['create', 'list', 'delete'] },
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
            enum: ['search', 'read_url'],
            description: 'search: 搜索引擎检索最新互联网信息; read_url: 直接抓取指定 URL 正文并清洗为 Markdown'
          },
          query: { type: 'string', description: '当 action=search 时的搜索关键词' },
          url: { type: 'string', description: '当 action=read_url 时的网页链接' }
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
        '【多智能体并行协同集群 (Sub-Agents + Git Worktree)】面对包含多个独立子方向的大任务（如同时分析多个模块、并行检索汇总多份资料、或在独立 Git Worktree 分支中并行修改测试代码），一次性派生最多 5 个后台子智能体并行执行并汇总报告，桌面宠物将同步展示并行进度条！',
      parameters: {
        type: 'object',
        properties: {
          tasks: {
            type: 'array',
            description: '并行执行的子任务数组（2～5 个）',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string', description: '子任务简短标题（显示在并行进度条上）' },
                role: { type: 'string', description: '子智能体角色，如 代码审计专员 / 资料调研员' },
                prompt: { type: 'string', description: '交给该子智能体的详细独立指令' },
                isolateGitWorktree: {
                  type: 'boolean',
                  description: '若涉及并行修改 Git 仓库文件，设为 true 自动挂载独立 Git Worktree 目录防冲突'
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
        '【正式办公文档导出 (.docx / .pdf / .csv / .pptx)】当用户要求生成或导出正式的 Word 文档(.docx)、PDF 报告(.pdf)、Excel 可打开的表格(.csv)或可编辑的 PowerPoint (.pptx) 时调用，自动排版标题与表格并写入本地路径。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '文档标题' },
          markdown: { type: 'string', description: '完整的 Markdown 文档或表格正文内容' },
          format: { type: 'string', enum: ['docx', 'pdf', 'csv', 'pptx'], description: '导出格式' },
          subtitle: { type: 'string', description: 'PPT 封面副标题，可选' },
          slides: {
            type: 'array',
            description: 'PPT 内容页，可选。提供后优先于 Markdown；封面自动生成。',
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
            description: '保存的文件路径（如 ~/Desktop/竞品分析报告.docx 或相对工作区路径）'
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
        '【第4层·1:1 零闪烁 SoM+OCR 视觉操控引擎】支持 #markId 锚点零误差单步直点(click_mark)、端侧极速文字提取(ocr_extract)、多屏切换(displayIndex)、双击/三击/中键/右键/带修饰键点击(modifiers 如 cmd 或 shift)、平滑拖拽、二维滚轮及复合微动作批处理(batch_actions)！注意：x, y 默认是逻辑屏幕像素坐标；若读取截图上的 [0..1000] 刻度尺，请传 coordSpace="normalized_1000" 或优先直接传 markId！',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'list_displays',
              'screenshot',
              'ocr_extract',
              'click_mark',
              'smart_click',
              'zoom_click',
              'hover_xy',
              'click_xy',
              'double_click_xy',
              'triple_click_xy',
              'middle_click_xy',
              'right_click_xy',
              'drag_xy',
              'type_text',
              'paste_text',
              'press_hotkey',
              'scroll_wheel',
              'batch_actions'
            ]
          },
          displayIndex: {
            type: 'number',
            description: '目标显示器序号（默认 0 为主屏，外接副屏传 1、2…）'
          },
          markId: {
            type: 'number',
            description: '当画面中目标带有 #数字 角标时（如 #12），直接传 markId: 12 即可零误差命中中心坐标！'
          },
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
          target: { type: 'string', description: 'smart_click / zoom_click 时要寻找的目标文字或图标描述' },
          x: { type: 'number' },
          y: { type: 'number' },
          toX: { type: 'number' },
          toY: { type: 'number' },
          text: { type: 'string' },
          hotkey: { type: 'string' },
          deltaY: { type: 'number', description: '垂直滚动量（负数向下滚，正数向上滚）' },
          deltaX: { type: 'number', description: '水平滚动量' },
          steps: {
            type: 'array',
            description: '当 action=batch_actions 时连续执行的微动作数组（如先点击输入框 -> 粘贴文字 -> 按回车）',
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

function formatSemanticTree(elements: UIElementNode[]): string {
  if (elements.length === 0) return '(未读取到无障碍控件节点)';
  return elements
    .map((el) => {
      const lbl = el.label ? `"${el.label}"` : '';
      const val = el.value ? ` value="${el.value}"` : '';
      const tag = el.source === 'ocr' ? `${el.app || 'Screen'} · OCR文本` : `${el.app} · ${el.role}`;
      return `[@${el.ref}] [${tag}] ${lbl}${val} @(${el.x},${el.y})`;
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
  args: Record<string, unknown>,
  ctx: ToolExecutionContext
): Promise<ToolExecutionOutput> {
  const resolvePath = (p?: unknown): string => {
    const raw = String(p || '').trim();
    if (!raw) return ctx.currentCwd;
    return path.isAbsolute(raw) ? raw : path.resolve(ctx.currentCwd, raw);
  };

  switch (name) {
    case 'execution_report': {
      const days = Math.min(365, Math.max(1, Number(args.days) || 30));
      const data = summarizeExecution(ctx.store.getSessions(), Date.now() - days * 86400000);
      return { text: JSON.stringify({ days, ...data }), data };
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
      const res = await ctx.workspaceTools.runCommand(
        command,
        ctx.currentCwd,
        ctx.workspaceDir,
        Boolean(ctx.aiConfig.enableOsSandbox)
      );
      ctx.setCurrentCwd(res.newCwd);
      ctx.onTerminalLog({
        id: `term_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        timestamp: Date.now(),
        cwd: res.newCwd,
        command,
        output: res.output,
        exitCode: res.exitCode,
        durationMs: res.durationMs,
        sandboxed: res.sandboxed
      });
      return {
        text: `[cwd: ${res.newCwd} | exit: ${res.exitCode}${res.sandboxed ? ' | 🛡️内核写隔离沙箱' : ''}]\n${res.output}`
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
      const hits = ctx.workspaceTools.grepText(dir, query, 60);
      return {
        text: hits.length
          ? `找到 ${hits.length} 处内容匹配：\n${hits.join('\n')}`
          : `未找到包含「${query}」的文本行。`
      };
    }

    case 'office_file': {
      if (typeof args.path !== 'string' || !args.path.trim()) throw new Error('需要 Office 源文件路径。');
      const input = resolvePath(args.path);
      if (args.action === 'inspect') {
        const result = await inspectOfficeFile(input, {
          sheet: typeof args.sheet === 'string' ? args.sheet : undefined,
          range: typeof args.range === 'string' ? args.range : undefined,
          slide: typeof args.slide === 'number' ? args.slide : undefined,
          start: Number(args.start), limit: Number(args.limit)
        });
        return { text: JSON.stringify(result), data: result };
      }
      if (args.action !== 'patch' || typeof args.outputPath !== 'string' || !args.outputPath.trim()) {
        throw new Error('修改 Office 文件需要指定新副本路径和编辑操作。');
      }
      const result = await patchOfficeFile(input, resolvePath(args.outputPath), args.edits, ctx.signal);
      return { text: JSON.stringify(result), data: result };
    }

    case 'read_file': {
      const filePath = resolvePath(args.path);
      if (!fs.existsSync(filePath)) return { outcome: 'blocked', text: `文件不存在：${filePath}` };
      const maxLines = Math.min(600, Math.max(20, Number(args.maxLines) || 220));
      const lines = fs.readFileSync(filePath, 'utf-8').split('\n');
      const sliced = lines.slice(0, maxLines).join('\n');
      const suffix = lines.length > maxLines ? `\n... (其余 ${lines.length - maxLines} 行已省略)` : '';
      const text = sliced.slice(0, 9000) + suffix;
      return { text, data: { filePath, text } };
    }

    case 'write_file': {
      const filePath = resolvePath(args.path);
      const content = String(args.content ?? '');
      const before = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf-8') : '';
      const snap = ctx.store.createFileSnapshot(filePath);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, content, 'utf-8');
      ctx.onFileDiff({
        id: `diff_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        snapshotId: snap.snapshotId,
        existedBefore: snap.existedBefore,
        timestamp: Date.now(),
        filePath,
        operation: 'write',
        beforeSnippet: before.slice(0, 800),
        afterSnippet: content.slice(0, 800)
      });
      return { text: `已写入文件：${filePath} (${content.length} 字符，已生成时光机还原快照)`, data: { filePath } };
    }

    case 'edit_file': {
      const filePath = resolvePath(args.path);
      if (!fs.existsSync(filePath)) return { outcome: 'blocked', text: `文件不存在：${filePath}` };
      const target = String(args.target || '');
      const replacement = String(args.replacement ?? '');
      const before = fs.readFileSync(filePath, 'utf-8');
      if (!before.includes(target)) {
        return { outcome: 'blocked', text: `未在文件 ${filePath} 中找到匹配的 target 文本片段。` };
      }
      const snap = ctx.store.createFileSnapshot(filePath);
      fs.writeFileSync(filePath, before.replace(target, replacement), 'utf-8');
      ctx.onFileDiff({
        id: `diff_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        snapshotId: snap.snapshotId,
        existedBefore: snap.existedBefore,
        timestamp: Date.now(),
        filePath,
        operation: 'edit',
        beforeSnippet: target.slice(0, 600),
        afterSnippet: replacement.slice(0, 600)
      });
      return { text: `已更新文件：${filePath}（已生成时光机还原快照）`, data: { filePath } };
    }

    case 'run_app_skill': {
      const result = await runVerifiedMessagingSkill(args.skill, args.target, ctx.osDriver, ctx.signal);
      return { text: result.text, outcome: result.ok ? 'ok' : 'blocked' };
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
      if (act === 'write') {
        const txt = String(args.text ?? '');
        ctx.osDriver.writeClipboard(txt);
        return { text: `已写入剪贴板（${txt.length} 字符）。` };
      }
      return { text: `剪贴板当前内容：\n${ctx.osDriver.readClipboard().slice(0, 4000) || '(空)'}` };
    }

    case 'memory_ops': {
      const act = String(args.action || 'list');
      if (act === 'save') {
        const cat = (args.category as MemoryItem['category']) || 'fact';
        const content = String(args.content || '').trim();
        if (!content) return { text: 'content 不能为空' };
        const saved = ctx.store.addMemory(cat, content);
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
      if (act === 'read_url') {
        return { text: await fastReadWebUrl(String(args.url || '')) };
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
      const res = await exportMarkdownDocument({
        title: String(args.title || '灵爪助手报告'),
        markdown: String(args.markdown || ''),
        format: fmt,
        subtitle: typeof args.subtitle === 'string' ? args.subtitle : undefined,
        slides: args.slides,
        outputPath: finalPath
      });
      if (!res.ok) return { outcome: 'blocked', text: `导出文档失败：${res.error}` };
      return { text: `📄 已成功导出正式 ${fmt.toUpperCase()} 办公文档：${res.filePath}`, data: { filePath: res.filePath, format: fmt } };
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
  if (action === 'resolve_ref') {
    if (typeof args.label !== 'string' || !args.label.trim()) throw new Error('请指定精确的控件标签。');
    const data = await ctx.browserEngine.findRefByLabel(args.label);
    return { text: JSON.stringify(data), data, outcome: data.ref ? 'ok' : 'blocked' };
  }
  if (action === 'list_tabs' || action === 'new_tab' || action === 'switch_tab' || action === 'close_tab') {
    if (action === 'new_tab') await ctx.browserEngine.newTab(typeof args.url === 'string' ? args.url : undefined);
    if (action === 'switch_tab') ctx.browserEngine.switchTab(String(args.tabId || ''));
    if (action === 'close_tab') ctx.browserEngine.closeTab(String(args.tabId || ''));
    const state = ctx.browserEngine.getState();
    return {
      data: { activeTabId: state.activeTabId, tabs: state.tabs },
      text: JSON.stringify({ activeTabId: state.activeTabId, tabs: state.tabs }) +
        '\n切换后应先获取最新 snapshot，再使用控件编号。'
    };
  }
  if (action === 'list_downloads') {
    const data = ctx.browserEngine.listDownloads();
    return { text: JSON.stringify(data), data };
  }
  if (action === 'wait_for_download') {
    const item = await ctx.browserEngine.waitForDownload(String(args.downloadId || ''), Number(args.timeoutMs) || 15000, ctx.signal);
    if (!item || item.state !== 'completed' || !item.filePath) {
      return { outcome: 'blocked', text: item ? `下载 ${item.fileName} 状态为 ${item.state}。` : '下载不存在，或完成后的文件已移动或变更。' };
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
  ctx.signal.throwIfAborted();
  const ref = String(args.ref || '');
  const mutating = ['click_ref', 'fill_ref', 'upload_files'].includes(action);
  const subject = ref ? ctx.browserEngine.getActionSubject(ref) : '<default>';
  const key = mutating && subject ? JSON.stringify([action, subject, args.text, args.pressEnter === true, args.files]) : undefined;
  const repeat = key ? ctx.browserProgress?.reason(key) : undefined;
  if (action === 'navigate') {
    snap = await ctx.browserEngine.navigate(String(args.url || ''));
    note = `已打开网页：${snap.title} (${snap.url})`;
  } else if (mutating) {
    if (repeat) {
      note = repeat;
      snap = await ctx.browserEngine.snapshot();
      outcome = 'blocked';
    } else {
      const files = Array.isArray(args.files) ? args.files.map((file) => path.resolve(ctx.currentCwd, String(file))) : [];
      const result = action === 'click_ref' ? await ctx.browserEngine.clickRef(ref, ctx.signal) :
        action === 'fill_ref' ? await ctx.browserEngine.fillRef(ref, String(args.text ?? ''), args.pressEnter === true, ctx.signal) :
          await ctx.browserEngine.uploadFiles(ref || undefined, files, ctx.signal);
      ({ message: note, snapshot: snap, outcome } = result);
    }
  } else if (action === 'select_ref') {
    const r = await ctx.browserEngine.selectOptionRef(
      String(args.ref || ''),
      String(args.option || args.text || '')
    );
    note = r.message;
    snap = r.snapshot;
  } else if (action === 'hover_ref') {
    const r = await ctx.browserEngine.hoverRef(String(args.ref || ''));
    note = r.message;
    snap = r.snapshot;
  } else if (action === 'press_key') {
    const r = await ctx.browserEngine.pressPageKey(String(args.key || args.text || 'Enter'));
    note = r.message;
    snap = r.snapshot;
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
    snap = await ctx.browserEngine.snapshot();
    note = `已提取当前网页语义快照`;
  }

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

  return {
    data: { url: snap.url, title: snap.title, textExcerpt: snap.textExcerpt, tabId: ctx.browserEngine.getState().activeTabId },
    text: [
      `[${modeBadge}] ${note}`,
      `【页面标题】: ${snap.title}（扫描框架数: ${snap.frameCount}，含嵌套 iframe 与 Shadow DOM）`,
      `【当前网址】: ${snap.url}`,
      `【页面正文摘要】:\n${snap.textExcerpt.slice(0, 1800) || '(无正文)'}`,
      `【可交互 DOM 元素树 (@b 编号)】:\n${snap.elementsText || '(无可见按钮或输入框)'}`
    ].join('\n\n'),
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
    if (process.platform === 'darwin') {
      await execAsync(`open -a "${targetApp.replace(/"/g, '')}"`).catch(() => {});
    }
    await ctx.osDriver.focusApp(targetApp).catch(() => {});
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

async function inspectTreeWithOcrFallback(
  appName: string,
  ctx: ToolExecutionContext
): Promise<{ trusted: boolean; mergedElements: UIElementNode[]; usedOcrFallback: boolean }> {
  const tree = await ctx.osDriver.inspectAppSemanticTree(appName);
  const interactiveAxCount = tree.elements.filter((e) => e.role !== 'StaticText').length;

  // If the target app is a custom/self-drawn canvas (e.g. WeChat, Feishu, DingTalk, WPS, Figma) with very few AX controls,
  // automatically fuse fast on-device Vision OCR text coordinates as @ocr1..@ocrN!
  if (interactiveAxCount < 4) {
    try {
      const shot = await ctx.osDriver.captureScreenClean(getEvadeWindows(ctx), false, 0, true);
      if (shot.ocrBlocks && shot.ocrBlocks.length > 0) {
        const ocrNodes = ocrBlocksToSemanticNodes(shot.ocrBlocks, appName === 'auto' ? '前台自绘窗口' : appName);
        lastDesktopOcrNodes = ocrNodes;
        return {
          trusted: tree.trusted,
          mergedElements: [...tree.elements, ...ocrNodes],
          usedOcrFallback: true
        };
      }
    } catch {}
  }

  return {
    trusted: tree.trusted,
    mergedElements: tree.elements,
    usedOcrFallback: false
  };
}

function findMatchingOcrNode(selector: string): UIElementNode | undefined {
  const clean = selector.replace(/^@/, '').trim().toLowerCase();
  if (!clean) return undefined;
  if (clean.startsWith('ocr')) {
    return lastDesktopOcrNodes.find((n) => n.ref.toLowerCase() === clean);
  }
  return (
    lastDesktopOcrNodes.find((n) => n.label.toLowerCase() === clean) ||
    lastDesktopOcrNodes.find((n) => n.label.toLowerCase().includes(clean))
  );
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
    if (process.platform === 'darwin') {
      await execAsync(`open -a "${appName.replace(/"/g, '')}"`).catch(() => {});
    } else if (process.platform === 'win32') {
      await execAsync(`powershell -NoProfile -Command "Start-Process '${appName.replace(/'/g, '')}'"`).catch(() => {});
    }
    await ctx.osDriver.focusApp(appName).catch(() => {});
    await new Promise((r) => setTimeout(r, 380));

    const inspected = await inspectTreeWithOcrFallback(appName, ctx);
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
        text: `已启动「${appName}」，但当前尚未开启系统辅助功能（Accessibility）权限，无法读取 @u 语义控件树。请优先尝试 os_script 脚本操控，或引导用户开启辅助功能权限。`
      };
    }
    return {
      text: `已启动并连接「${appName}」${inspected.usedOcrFallback ? '（检测到自绘界面，已自动融合端侧极速 OCR 文本锚点 @ocr）' : ''}，当前可操作节点列表：\n${dump}`
    };
  }

  if (action === 'inspect_tree') {
    const inspected = await inspectTreeWithOcrFallback(appName, ctx);
    if (!inspected.trusted && !inspected.usedOcrFallback) {
      return { text: '未开启辅助功能权限，无法读取 @u 语义控件树。' };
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
    return { text: `「${appName}」最新语义与菜单节点树：\n${dump}` };
  }

  if (action === 'press_element' || action === 'right_click_element' || action === 'focus_element') {
    const selector = String(args.selector || '').trim();
    if (!selector) return { text: `${action} 需要传入 selector（如 @u3、@ocr2 或按钮文字）。` };

    const cleanSel = selector.replace(/^@/, '').toLowerCase();
    // Direct hit on @ocrN node for self-drawn apps!
    if (cleanSel.startsWith('ocr')) {
      const ocrNode = findMatchingOcrNode(cleanSel);
      if (ocrNode) {
        const mode: MouseClickMode = action === 'right_click_element' ? 'right' : 'left';
        await ctx.osDriver.click(ocrNode.x, ocrNode.y, mode);
        await new Promise((r) => setTimeout(r, 240));
        const after = await inspectTreeWithOcrFallback(appName, ctx);
        const dump = formatSemanticTree(after.mergedElements);
        ctx.onScreenAction({
          id: `scr_${Date.now()}`,
          timestamp: Date.now(),
          action: `ocr_${mode}(${selector})`,
          description: `[端侧 OCR 零误差锚点] ${mode === 'right' ? '右键' : '点击'}「${ocrNode.label}」@(${ocrNode.x},${ocrNode.y})`,
          tier: 'tier3_ax_press',
          x: ocrNode.x,
          y: ocrNode.y,
          semanticDump: dump.slice(0, 1400)
        });
        return {
          text: `已精准${mode === 'right' ? '右键点击' : '点击'}端侧 OCR 锚点 [@${ocrNode.ref}] "${ocrNode.label}" @(${ocrNode.x},${ocrNode.y})！动作后最新窗口节点：\n${dump}`
        };
      }
    }

    const kindMap = {
      press_element: 'press',
      right_click_element: 'right_click',
      focus_element: 'focus'
    } as const;
    const res = await ctx.osDriver.performSemanticAction(appName, selector, kindMap[action]);

    // If AX selector missed and we have a matching OCR text label, fall back seamlessly!
    if (!res.ok) {
      const fallbackOcr = findMatchingOcrNode(selector);
      if (fallbackOcr) {
        const mode: MouseClickMode = action === 'right_click_element' ? 'right' : 'left';
        await ctx.osDriver.click(fallbackOcr.x, fallbackOcr.y, mode);
        await new Promise((r) => setTimeout(r, 240));
        const after = await inspectTreeWithOcrFallback(appName, ctx);
        const dump = formatSemanticTree(after.mergedElements);
        return {
          text: `无障碍节点未命中，已自动通过端侧 OCR 精准匹配并${mode === 'right' ? '右键' : '点击'}「${fallbackOcr.label}」@(${fallbackOcr.x},${fallbackOcr.y})！最新状态：\n${dump}`
        };
      }
    }

    await new Promise((r) => setTimeout(r, 220));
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
      return { text: `未能触发控件「${selector}」（${res.error || '未匹配'}）。当前最新节点树如下：\n${dump}` };
    }
    return {
      text: `已通过 ${res.method} 精准执行 ${action}「${res.label || selector}」！动作后最新窗口控件与弹出菜单状态：\n${dump}`
    };
  }

  if (action === 'set_element_value') {
    const selector = String(args.selector || '').trim();
    const val = String(args.value ?? '');
    const res = await ctx.osDriver.performSemanticAction(appName, selector, 'set_value', val);
    await new Promise((r) => setTimeout(r, 220));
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
      text: res.ok
        ? `已通过 ${res.method} 向「${res.label || selector}」写入内容！当前窗口最新状态：\n${dump}`
        : `写入失败（${res.error}）。最新节点树：\n${dump}`
    };
  }

  return { text: `未知 desktop_app_control 动作：${action}` };
}

function resolveLogicalCoordinates(
  args: Record<string, unknown>,
  displayBounds: { x: number; y: number; width: number; height: number },
  somAnnotator: SoMAnnotator
): { x: number; y: number; matchedMarkLabel?: string } {
  if (typeof args.markId === 'number' && Number.isFinite(args.markId)) {
    const mark = somAnnotator.getLastMark(Math.round(args.markId));
    if (mark) {
      return { x: mark.x, y: mark.y, matchedMarkLabel: `#${mark.id} "${mark.label}"` };
    }
  }

  const rawX = Number(args.x) || 0;
  const rawY = Number(args.y) || 0;
  if (args.coordSpace === 'normalized_1000') {
    const u = Math.max(0, Math.min(1000, rawX));
    const v = Math.max(0, Math.min(1000, rawY));
    return {
      x: Math.round(displayBounds.x + (u / 1000) * displayBounds.width),
      y: Math.round(displayBounds.y + (v / 1000) * displayBounds.height)
    };
  }
  return { x: Math.round(rawX), y: Math.round(rawY) };
}

// Layer 4: Zero-Flicker 1:1 SoM + Vision OCR Visual Engine with Adaptive UI Settle & No-Op Detection!
async function handleVisualFallback(
  args: Record<string, unknown>,
  ctx: ToolExecutionContext
): Promise<ToolExecutionOutput> {
  const action = String(args.action || 'screenshot');
  const displayIdx = Math.max(0, Number(args.displayIndex) || 0);
  const evadeList = getEvadeWindows(ctx);
  const displays = ctx.osDriver.listDisplays();
  const targetDisplay = displays[displayIdx] || displays[0];
  const dispBounds = targetDisplay?.bounds || { x: 0, y: 0, width: 1440, height: 900 };

  if (action === 'list_displays') {
    return {
      text: displays
        .map(
          (d) =>
            `显示器 #${d.index}${d.isPrimary ? ' (主屏)' : ''}: "${d.label}" 逻辑像素范围 X=[${d.bounds.x}..${d.bounds.x + d.bounds.width}], Y=[${d.bounds.y}..${d.bounds.y + d.bounds.height}] (${d.bounds.width}×${d.bounds.height}, 缩放=${d.scaleFactor}x)`
        )
        .join('\n')
    };
  }

  if (action === 'ocr_extract') {
    const shot = await ctx.osDriver.captureScreenClean(evadeList, false, displayIdx, true);
    const blocks = shot.ocrBlocks || [];
    if (blocks.length === 0) {
      return { text: `显示器 #${displayIdx} 未提取到端侧 OCR 文本（可能非 macOS 14+ 或画面全空），建议调用 screenshot 查看画面。` };
    }
    lastDesktopOcrNodes = ocrBlocksToSemanticNodes(blocks, `显示器#${displayIdx}`);
    const lines = blocks
      .map((b, i) => `[@ocr${i + 1}] "${b.text}" 逻辑中心坐标=(${b.x}, ${b.y}) 尺寸=${b.w}×${b.h}`)
      .join('\n');
    return {
      text: `🔍 显示器 #${displayIdx} 端侧极速 OCR 共识别出 ${blocks.length} 处屏幕文字与精确逻辑像素坐标（可直接传给 click_xy 或 desktop_app_control）：\n${lines}`
    };
  }

  const verifyAfter = async (
    label: string,
    pt?: { x: number; y: number },
    expectChange = false,
    baselineUrl?: string
  ): Promise<ToolExecutionOutput> => {
    let shot;
    let diffPercent = 100;
    try {
      if (expectChange) {
        const settled = await ctx.osDriver.captureAfterUiSettle(
          baselineUrl || lastVisualFrameDataUrl,
          evadeList,
          displayIdx,
          true
        );
        shot = settled.shot;
        diffPercent = settled.diffPercent;
      } else {
        shot = await ctx.osDriver.captureScreenClean(evadeList, false, displayIdx, true);
      }
    } catch {
      return { text: `${label}（未开启屏幕录制权限，无截图）` };
    }

    lastVisualFrameDataUrl = shot.dataUrl;
    if (shot.ocrBlocks?.length) {
      lastDesktopOcrNodes = ocrBlocksToSemanticNodes(shot.ocrBlocks, `显示器#${displayIdx}`);
    }

    const axTree = await ctx.osDriver.inspectAppSemanticTree('auto').catch(() => ({ trusted: false, elements: [] }));
    const som = await ctx.somAnnotator
      .annotate(shot.dataUrl, shot.displayBounds, axTree.elements, shot.ocrBlocks || [])
      .catch(() => ({ annotatedDataUrl: shot.dataUrl, marks: [], marksLegend: '' }));

    const rx = pt ? pt.x - shot.displayBounds.x : undefined;
    const ry = pt ? pt.y - shot.displayBounds.y : undefined;

    ctx.onScreenAction({
      id: `scr_${Date.now()}`,
      timestamp: Date.now(),
      action,
      description: `${label} [${shot.zeroFlicker ? '零闪烁截屏 · ' : ''}${som.marks.length} 个 AX+OCR 锚点]`,
      tier: 'tier4_vision',
      x: rx,
      y: ry,
      displayWidth: shot.displayBounds.width,
      displayHeight: shot.displayBounds.height,
      screenshotDataUrl: som.annotatedDataUrl,
      semanticDump: som.marksLegend.slice(0, 1400)
    });

    const coordHeader = `\n[📐 坐标系提示]: 显示器 #${displayIdx} 逻辑像素范围 X=[${shot.displayBounds.x}..${shot.displayBounds.x + shot.displayBounds.width}], Y=[${shot.displayBounds.y}..${shot.displayBounds.y + shot.displayBounds.height}]。优先使用 click_mark(markId) 直接点 #编号（零误差）！`;

    const legendBlock = som.marksLegend
      ? `\n[🎯 当前画面可直点 #markId 锚点清单（前 ${Math.min(50, som.marks.length)} 项）]:\n${som.marksLegend}`
      : '';

    let noOpWarning = '';
    if (expectChange && diffPercent < 0.12) {
      noOpWarning = `\n⚠️ [闭环无变化告警]: 本次动作后屏幕画面变化率仅 ${diffPercent}%（几乎未发生任何响应）！请勿原样重复点击同一坐标——常见原因：文件夹/图标需用 double_click_xy 双击、目标窗口未激活、有模态框阻塞，或应改用 click_mark / zoom_click / 快捷键！`;
    }

    let visionNote = '';
    if (!ctx.modelRouter.isModelLikelyMultimodal(ctx.aiConfig.mainModel)) {
      const v = await ctx.modelRouter.verifyPostActionScreen(
        ctx.aiConfig,
        som.annotatedDataUrl,
        label,
        ctx.signal
      );
      if (v) visionNote = `\n[SoM 视觉协处理器核验]: ${v}`;
    }

    return {
      text: `${label}${noOpWarning}${coordHeader}${legendBlock}${visionNote}`,
      screenshotDataUrl: som.annotatedDataUrl,
      targetPoint:
        rx !== undefined && ry !== undefined
          ? { x: rx, y: ry, w: shot.displayBounds.width, h: shot.displayBounds.height }
          : undefined
    };
  };

  if (action === 'screenshot') {
    return await verifyAfter('截取 1:1 零偏移 SoM+OCR 桌面画面', undefined, false);
  }

  const baselineFrame =
    lastVisualFrameDataUrl ||
    (await ctx.osDriver
      .captureScreenClean(evadeList, false, displayIdx, false)
      .then((s) => s.dataUrl)
      .catch(() => undefined));

  if (action === 'click_mark') {
    const id = Math.round(Number(args.markId) || 0);
    const mark = ctx.somAnnotator.getLastMark(id);
    if (!mark) {
      return await verifyAfter(
        `未找到锚点 #${id}（已重新扫描当前屏幕并刷新 #markId 清单，请根据最新编号重试）`,
        undefined,
        false
      );
    }
    const mode = (['left', 'right', 'double', 'triple', 'middle'].includes(String(args.button))
      ? String(args.button)
      : 'left') as MouseClickMode;
    const mods = String(args.modifiers || '');
    await ctx.osDriver.click(mark.x, mark.y, mode, mods);
    return await verifyAfter(
      `[🎯 #${mark.id} 锚点零误差命中] ${mods ? `${mods}+` : ''}${mode} 点击「${mark.label}」@(${mark.x}, ${mark.y})`,
      { x: mark.x, y: mark.y },
      true,
      baselineFrame
    );
  }

  if (action === 'smart_click') {
    const targetDesc = String(args.target || '').trim();
    const before = await ctx.osDriver.captureScreenClean(evadeList, false, displayIdx, true);
    const axTree = await ctx.osDriver.inspectAppSemanticTree('auto').catch(() => ({ trusted: false, elements: [] }));
    const som = await ctx.somAnnotator.annotate(
      before.dataUrl,
      before.displayBounds,
      axTree.elements,
      before.ocrBlocks || []
    );

    // Fast path: exact/unique substring hit in AX+OCR marks avoids a 2s remote VLM call!
    const exactMarks = targetDesc
      ? som.marks.filter((m) => m.label.toLowerCase() === targetDesc.toLowerCase())
      : [];
    if (exactMarks.length === 1) {
      const m = exactMarks[0];
      const mods = String(args.modifiers || '');
      await ctx.osDriver.click(m.x, m.y, 'left', mods);
      return await verifyAfter(
        `[⚡ 端侧 AX/OCR 毫秒级直中 #${m.id}] 点击「${m.label}」@(${m.x}, ${m.y})`,
        { x: m.x, y: m.y },
        true,
        before.dataUrl
      );
    }

    const loc = await ctx.modelRouter.locateTargetOnScreen(
      ctx.aiConfig,
      som.annotatedDataUrl,
      targetDesc,
      ctx.signal,
      true
    );
    if (!loc.found) {
      ctx.onScreenAction({
        id: `scr_${Date.now()}`,
        timestamp: Date.now(),
        action: 'som_miss',
        description: `SoM+OCR 画面未找到「${targetDesc}」`,
        tier: 'tier4_vision',
        screenshotDataUrl: som.annotatedDataUrl
      });
      return { text: `视觉定位未找到「${targetDesc}」（${loc.reason}）`, screenshotDataUrl: som.annotatedDataUrl };
    }

    let lx: number;
    let ly: number;
    const matchedMark = loc.markId ? som.marks.find((m) => m.id === loc.markId) : undefined;
    if (matchedMark) {
      lx = matchedMark.x;
      ly = matchedMark.y;
    } else {
      lx = Math.round(before.displayBounds.x + (loc.u / 1000) * before.displayBounds.width);
      ly = Math.round(before.displayBounds.y + (loc.v / 1000) * before.displayBounds.height);
    }

    const mods = String(args.modifiers || '');
    await ctx.osDriver.click(lx, ly, 'left', mods);
    return await verifyAfter(
      matchedMark
        ? `[SoM #${matchedMark.id} 锚点命中] 点击「${targetDesc}」(${lx}, ${ly})`
        : `[1:1 视觉坐标 (${loc.u},${loc.v})] 点击「${targetDesc}」(${lx}, ${ly})`,
      { x: lx, y: ly },
      true,
      before.dataUrl
    );
  }

  if (action === 'zoom_click') {
    const resolvedCenter = resolveLogicalCoordinates(args, dispBounds, ctx.somAnnotator);
    const targetDesc = String(args.target || '');
    const crop = await ctx.osDriver.captureZoomCrop(
      resolvedCenter.x || dispBounds.x + 400,
      resolvedCenter.y || dispBounds.y + 300,
      440,
      320,
      evadeList,
      args.displayIndex !== undefined ? displayIdx : undefined
    );
    const loc = await ctx.modelRouter.locateTargetOnScreen(ctx.aiConfig, crop.dataUrl, targetDesc, ctx.signal, false);
    if (!loc.found) return { text: `局部高清放大区域未找到「${targetDesc}」` };
    const ex = Math.round(crop.regionLogical.x + (loc.u / 1000) * crop.regionLogical.width);
    const ey = Math.round(crop.regionLogical.y + (loc.v / 1000) * crop.regionLogical.height);
    await ctx.osDriver.click(ex, ey, 'left', String(args.modifiers || ''));
    return await verifyAfter(`局部高清放大点击「${targetDesc}」(${ex}, ${ey})`, { x: ex, y: ey }, true, baselineFrame);
  }

  if (action === 'hover_xy') {
    const { x, y } = resolveLogicalCoordinates(args, dispBounds, ctx.somAnnotator);
    await ctx.osDriver.hover(x, y, 680);
    return await verifyAfter(
      `鼠标悬停于 (${x}, ${y}) 680ms（展开级联子菜单或诱发 Tooltip 文字提示）`,
      { x, y },
      false
    );
  }

  if (
    action === 'click_xy' ||
    action === 'double_click_xy' ||
    action === 'triple_click_xy' ||
    action === 'middle_click_xy' ||
    action === 'right_click_xy'
  ) {
    const { x, y, matchedMarkLabel } = resolveLogicalCoordinates(args, dispBounds, ctx.somAnnotator);
    const modeMap: Record<string, MouseClickMode> = {
      click_xy: 'left',
      double_click_xy: 'double',
      triple_click_xy: 'triple',
      middle_click_xy: 'middle',
      right_click_xy: 'right'
    };
    const mode = modeMap[action] || 'left';
    const mods = String(args.modifiers || '');
    await ctx.osDriver.click(x, y, mode, mods);
    return await verifyAfter(
      `鼠标 ${mods ? `${mods}+` : ''}${mode} 点击${matchedMarkLabel ? ` ${matchedMarkLabel}` : ''} (${x}, ${y})`,
      { x, y },
      true,
      baselineFrame
    );
  }

  if (action === 'drag_xy') {
    const start = resolveLogicalCoordinates(args, dispBounds, ctx.somAnnotator);
    const end = resolveLogicalCoordinates(
      { x: args.toX ?? start.x, y: args.toY ?? start.y, coordSpace: args.coordSpace },
      dispBounds,
      ctx.somAnnotator
    );
    const mods = String(args.modifiers || '');
    await ctx.osDriver.drag(start.x, start.y, end.x, end.y, mods);
    return await verifyAfter(
      `平滑拖拽 (${start.x},${start.y}) -> (${end.x},${end.y})`,
      { x: end.x, y: end.y },
      true,
      baselineFrame
    );
  }

  if (action === 'paste_text') {
    const txt = String(args.text || '');
    await ctx.osDriver.pasteTextNonDestructive(txt);
    return await verifyAfter(`无损剪贴板粘贴文本「${txt.slice(0, 24)}」`, undefined, true, baselineFrame);
  }

  if (action === 'type_text') {
    const txt = String(args.text || '');
    await ctx.osDriver.typeText(txt);
    return await verifyAfter(`键入文本「${txt.slice(0, 24)}」`, undefined, true, baselineFrame);
  }

  if (action === 'press_hotkey') {
    const hk = String(args.hotkey || 'enter');
    await ctx.osDriver.pressKey(hk);
    return await verifyAfter(`按下快捷键 ${hk}`, undefined, true, baselineFrame);
  }

  if (action === 'scroll_wheel') {
    const pos = await ctx.osDriver.getMousePosition();
    const sx = args.x !== undefined ? Number(args.x) : pos.x;
    const sy = args.y !== undefined ? Number(args.y) : pos.y;
    const dy = Number(args.deltaY ?? -5);
    const dx = Number(args.deltaX ?? 0);
    await ctx.osDriver.scroll(sx, sy, dy, dx);
    return await verifyAfter(`滚动滚轮 (deltaY=${dy}, deltaX=${dx}) @(${Math.round(sx)},${Math.round(sy)})`, undefined, true, baselineFrame);
  }

  if (action === 'batch_actions') {
    const steps = Array.isArray(args.steps) ? (args.steps as Array<Record<string, any>>) : [];
    const logs: string[] = [];
    let lastPt: { x: number; y: number } | undefined;

    for (const st of steps.slice(0, 10)) {
      if (ctx.signal.aborted) break;
      const kind = String(st?.kind || '');
      if (kind === 'click_mark' && st.markId !== undefined) {
        const m = ctx.somAnnotator.getLastMark(Math.round(Number(st.markId)));
        if (!m) {
          logs.push(`中断: 未找到 #${st.markId}`);
          break;
        }
        await ctx.osDriver.click(m.x, m.y, 'left');
        lastPt = { x: m.x, y: m.y };
        logs.push(`click(#${m.id} "${m.label}")`);
      } else if (kind === 'click_xy' || kind === 'double_click_xy') {
        const pt = resolveLogicalCoordinates({ ...st, coordSpace: args.coordSpace }, dispBounds, ctx.somAnnotator);
        await ctx.osDriver.click(pt.x, pt.y, kind === 'double_click_xy' ? 'double' : 'left');
        lastPt = { x: pt.x, y: pt.y };
        logs.push(`${kind}(${pt.x},${pt.y})`);
      } else if (kind === 'paste_text') {
        const t = String(st.text || '');
        await ctx.osDriver.pasteTextNonDestructive(t);
        logs.push(`paste("${t.slice(0, 18)}")`);
      } else if (kind === 'type_text') {
        const t = String(st.text || '');
        await ctx.osDriver.typeText(t);
        logs.push(`type("${t.slice(0, 18)}")`);
      } else if (kind === 'press_hotkey') {
        const hk = String(st.hotkey || 'enter');
        await ctx.osDriver.pressKey(hk);
        logs.push(`key(${hk})`);
      } else if (kind === 'wait_ms') {
        await new Promise((r) => setTimeout(r, Math.max(40, Math.min(3000, Number(st.waitMs) || 200))));
      }
      await new Promise((r) => setTimeout(r, 90));
    }

    return await verifyAfter(`执行复合视觉微动作连招 [${logs.join(' → ')}]`, lastPt, true, baselineFrame);
  }

  return { text: `不支持的动作：${action}` };
}
