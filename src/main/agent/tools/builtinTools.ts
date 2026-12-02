import { BrowserWindow, shell } from 'electron';
import { exec } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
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
import { SemanticBrowserEngine } from '../../drivers/browserEngine';
import { OSDriver } from '../../drivers/osDriver';
import { SoMAnnotator } from '../../drivers/somAnnotator';
import { StatefulWorkspaceTools } from '../../drivers/statefulShell';
import { exportMarkdownDocument } from '../../export/documentExporter';
import { LocalKnowledgeBase } from '../../rag/localKnowledgeBase';
import { AppStore } from '../../store/appStore';
import { LLMToolSpec, ModelRouter } from '../modelRouter';
import type { SubAgentSwarmRunner, SubAgentTaskInput } from '../subAgentSwarm';
import { fastReadWebUrl, fastWebSearch } from './webSearchTool';

const execAsync = promisify(exec);

export interface ToolExecutionContext {
  store: AppStore;
  workspaceDir: string;
  currentCwd: string;
  setCurrentCwd: (nextCwd: string) => void;
  aiConfig: AIModelConfig;
  osDriver: OSDriver;
  somAnnotator: SoMAnnotator;
  browserEngine: SemanticBrowserEngine;
  workspaceTools: StatefulWorkspaceTools;
  modelRouter: ModelRouter;
  knowledgeBase?: LocalKnowledgeBase;
  swarmRunner?: SubAgentSwarmRunner;
  getPetWindow: () => BrowserWindow | null;
  getWorkbenchWindow: () => BrowserWindow | null;
  onSettingsChanged: () => void;
  onPlanUpdate: (steps: PlanStep[]) => void;
  onSwarmProgress?: (workers: SubAgentWorkerStatus[]) => void;
  onScreenAction: (rec: ScreenActionRecord) => void;
  onTerminalLog: (log: TerminalLogRecord) => void;
  onFileDiff: (diff: FileDiffRecord) => void;
  signal: AbortSignal;
}

export interface ToolExecutionOutput {
  text: string;
  screenshotDataUrl?: string;
  targetPoint?: { x: number; y: number; w: number; h: number };
}

export const BUILTIN_TOOL_SPECS: LLMToolSpec[] = [
  {
    type: 'function',
    function: {
      name: 'update_plan',
      description: '更新多步任务执行计划清单（类似 Codex / Claude Code 的实时步骤进度条），在执行超过 2 步的任务时调用以同步进度。',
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
      description: '创建或覆盖写入本地文件，并生成 Diff 记录。',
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
        '【第2层·全穿透语义 DOM 浏览器引擎】自动穿透多层嵌套 iframe（含跨域）与 Shadow DOM 提取 [@b1, @b2...] 交互元素，支持免弹窗静默上传本地附件 upload_files！',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'navigate',
              'snapshot',
              'click_ref',
              'fill_ref',
              'upload_files',
              'scroll_down',
              'scroll_up',
              'show_window'
            ],
            description:
              'navigate: 打开网址并返回全框架 @b 元素树; snapshot: 刷新元素树; click_ref: 点击 @b 元素; fill_ref: 填写输入框; upload_files: 通过 CDP 免弹窗静默向网页上传本地文件; show_window: 弹出受控浏览器窗口'
          },
          url: { type: 'string', description: '当 action=navigate 时的网址' },
          ref: {
            type: 'string',
            description: '当 click_ref / fill_ref / upload_files 时的元素编号（如 b1 或 @b1；upload_files 留空则自动匹配首个上传控件）'
          },
          text: { type: 'string', description: '当 action=fill_ref 时填入的文本' },
          pressEnter: { type: 'boolean', description: 'fill_ref 后是否回车提交，默认 true' },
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
        '【高频自绘软件杀手锏 · 快捷键批处理宏】针对微信、飞书、钉钉、WPS/Excel 等软件，一次性连续执行「激活窗口 -> 快捷键(如 cmd+f / ctrl+k) -> 剪贴板秒粘搜索词 -> 回车跳转」组合连招，速度极快且成功率 95%+！',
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
                  description: 'focus_app填应用名; hotkey填如 cmd+f / enter / down; paste_text填要通过剪贴板秒粘的文本; wait_ms填毫秒数如 "400"'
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
        '【第3层·免鼠标原生桌面语义操控 (AXPress / UIA)】直接按应用名称连接桌面软件底层无障碍树（自动排除 PetPilot 自身窗口），返回带 [@u1, @u2...] 编号的按钮/输入框/数值列表，并通过系统 AXPress / AXValue 直接点击按钮或填入内容——无需截图、不抢用户鼠标、像素零误差！',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list_apps', 'open_or_focus_app', 'inspect_tree', 'press_element', 'set_element_value'],
            description:
              'list_apps: 列出运行中的桌面应用; open_or_focus_app: 启动应用并返回其 @u 控件树; inspect_tree: 读取指定应用的 @u 控件树与显示文本; press_element: 免鼠标直接触发指定 @u 编号或按钮名点击，并返回点击后的新控件树; set_element_value: 直接向指定 @u 输入框写入值'
          },
          app: {
            type: 'string',
            description: '目标应用名称（如 Calculator / 计算器 / Safari / WeChat / Notes）'
          },
          selector: {
            type: 'string',
            description: '当 press_element 或 set_element_value 时，传入 @u 编号（如 u5）或按钮精确名称（如 "8"、"等号"）'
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
        '【正式办公文档一键直出 (.docx / .pdf / .csv)】当用户要求生成或导出正式的 Word 文档(.docx)、PDF 报告(.pdf)或 Excel 表格(.csv)时调用，自动排版标题与表格并写入本地路径。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '文档标题' },
          markdown: { type: 'string', description: '完整的 Markdown 文档或表格正文内容' },
          format: { type: 'string', enum: ['docx', 'pdf', 'csv'], description: '导出格式' },
          outputPath: {
            type: 'string',
            description: '保存的文件路径（如 ~/Desktop/竞品分析报告.docx 或相对工作区路径）'
          }
        },
        required: ['title', 'markdown', 'format', 'outputPath']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'visual_screen_fallback',
      description:
        '【第4层·SoM标尺多屏视觉与悬停识图标】支持多显示器跨屏切换(displayIndex)、鼠标悬停(hover_xy)展开级联菜单或诱发陌生无字小图标弹出文字 Tooltip 后放大识别！',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'list_displays',
              'screenshot',
              'smart_click',
              'zoom_click',
              'hover_xy',
              'click_xy',
              'right_click_xy',
              'drag_xy',
              'type_text',
              'press_hotkey',
              'scroll_wheel'
            ]
          },
          displayIndex: {
            type: 'number',
            description: '目标显示器序号（默认 0 为主屏，外接副屏传 1、2…）'
          },
          target: { type: 'string' },
          x: { type: 'number' },
          y: { type: 'number' },
          toX: { type: 'number' },
          toY: { type: 'number' },
          text: { type: 'string' },
          hotkey: { type: 'string' },
          deltaY: { type: 'number' }
        },
        required: ['action']
      }
    }
  }
];

function formatSemanticTree(elements: Array<{ ref: string; app: string; role: string; label: string; value: string; x: number; y: number }>): string {
  if (elements.length === 0) return '(未读取到无障碍控件节点)';
  return elements
    .map((el) => {
      const lbl = el.label ? `"${el.label}"` : '';
      const val = el.value ? ` value="${el.value}"` : '';
      return `[@${el.ref}] [${el.app} · ${el.role}] ${lbl}${val} @(${el.x},${el.y})`;
    })
    .join('\n');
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

    case 'read_file': {
      const filePath = resolvePath(args.path);
      if (!fs.existsSync(filePath)) return { text: `文件不存在：${filePath}` };
      const maxLines = Math.min(600, Math.max(20, Number(args.maxLines) || 220));
      const lines = fs.readFileSync(filePath, 'utf-8').split('\n');
      const sliced = lines.slice(0, maxLines).join('\n');
      const suffix = lines.length > maxLines ? `\n... (其余 ${lines.length - maxLines} 行已省略)` : '';
      return { text: sliced.slice(0, 9000) + suffix };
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
      return { text: `已写入文件：${filePath} (${content.length} 字符，已生成时光机还原快照)` };
    }

    case 'edit_file': {
      const filePath = resolvePath(args.path);
      if (!fs.existsSync(filePath)) return { text: `文件不存在：${filePath}` };
      const target = String(args.target || '');
      const replacement = String(args.replacement ?? '');
      const before = fs.readFileSync(filePath, 'utf-8');
      if (!before.includes(target)) {
        return { text: `未在文件 ${filePath} 中找到匹配的 target 文本片段。` };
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
      return { text: `已更新文件：${filePath}（已生成时光机还原快照）` };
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
      const fmt = (args.format as 'docx' | 'pdf' | 'csv') || 'docx';
      const rawOut = String(args.outputPath || `report.${fmt}`).replace(
        /^~(?=$|\/|\\)/,
        process.env.HOME || process.env.USERPROFILE || ctx.workspaceDir
      );
      const finalPath = resolvePath(rawOut);
      const res = await exportMarkdownDocument({
        title: String(args.title || '灵爪助手报告'),
        markdown: String(args.markdown || ''),
        format: fmt,
        outputPath: finalPath
      });
      if (!res.ok) return { text: `导出文档失败：${res.error}` };
      return { text: `📄 已成功导出正式 ${fmt.toUpperCase()} 办公文档：${res.filePath}` };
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

  if (action === 'show_window') {
    ctx.browserEngine.showInteractiveWindow(String(args.url || 'https://www.baidu.com'));
    return { text: '已弹出受控浏览器可视化窗口。' };
  }

  let note = '';
  let snap;
  if (action === 'navigate') {
    const url = String(args.url || '');
    snap = await ctx.browserEngine.navigate(url);
    note = `已打开网页：${snap.title} (${snap.url})`;
  } else if (action === 'click_ref') {
    const r = await ctx.browserEngine.clickRef(String(args.ref || ''));
    note = r.message;
    snap = r.snapshot;
  } else if (action === 'fill_ref') {
    const r = await ctx.browserEngine.fillRef(
      String(args.ref || ''),
      String(args.text || ''),
      args.pressEnter !== false
    );
    note = r.message;
    snap = r.snapshot;
  } else if (action === 'upload_files') {
    const rawFiles = Array.isArray(args.files) ? args.files.map(String) : [];
    const resolved = rawFiles.map((f) =>
      path.isAbsolute(f) ? f : path.resolve(ctx.currentCwd, f)
    );
    const r = await ctx.browserEngine.uploadFiles(
      args.ref ? String(args.ref) : undefined,
      resolved
    );
    note = r.message;
    snap = r.snapshot;
  } else if (action === 'scroll_down' || action === 'scroll_up') {
    snap = await ctx.browserEngine.scroll(action === 'scroll_down' ? 'down' : 'up');
    note = `已向${action === 'scroll_down' ? '下' : '上'}滚动页面`;
  } else {
    snap = await ctx.browserEngine.snapshot();
    note = `已提取当前网页语义快照`;
  }

  ctx.onScreenAction({
    id: `scr_${Date.now()}`,
    timestamp: Date.now(),
    action: `browser:${action}`,
    description: `${note}`,
    tier: 'tier2_browser_dom',
    screenshotDataUrl: snap.previewDataUrl,
    semanticDump: snap.elementsText.slice(0, 1200)
  });

  return {
    text: [
      note,
      `【页面标题】: ${snap.title}（扫描框架数: ${snap.frameCount}，含嵌套 iframe 与 Shadow DOM）`,
      `【当前网址】: ${snap.url}`,
      `【页面正文摘要】:\n${snap.textExcerpt.slice(0, 1800) || '(无正文)'}`,
      `【可交互 DOM 元素树 (@b 编号)】:\n${snap.elementsText || '(无可见按钮或输入框)'}`
    ].join('\n\n')
  };
}

async function handleGuiMacro(
  args: Record<string, unknown>,
  ctx: ToolExecutionContext
): Promise<ToolExecutionOutput> {
  const targetApp = String(args.app || '').trim();
  const steps = Array.isArray(args.steps) ? (args.steps as Array<{ kind: string; value: string }>) : [];
  const logLines: string[] = [];
  const pasteShortcut = process.platform === 'darwin' ? 'cmd+v' : 'ctrl+v';

  if (targetApp) {
    if (process.platform === 'darwin') {
      await execAsync(`open -a "${targetApp.replace(/"/g, '')}"`).catch(() => {});
    }
    await ctx.osDriver.focusApp(targetApp).catch(() => {});
    logLines.push(`激活窗口: ${targetApp}`);
  }

  for (const st of steps) {
    if (ctx.signal.aborted) break;
    const kind = String(st?.kind || '');
    const val = String(st?.value ?? '');
    if (kind === 'focus_app') {
      await ctx.osDriver.focusApp(val);
      logLines.push(`focus_app(${val})`);
    } else if (kind === 'hotkey') {
      await ctx.osDriver.pressKey(val);
      await new Promise((r) => setTimeout(r, 140));
      logLines.push(`hotkey(${val})`);
    } else if (kind === 'paste_text') {
      ctx.osDriver.writeClipboard(val);
      await new Promise((r) => setTimeout(r, 60));
      await ctx.osDriver.pressKey(pasteShortcut);
      await new Promise((r) => setTimeout(r, 180));
      logLines.push(`paste("${val.slice(0, 24)}")`);
    } else if (kind === 'type_text') {
      await ctx.osDriver.typeText(val);
      await new Promise((r) => setTimeout(r, 150));
      logLines.push(`type("${val.slice(0, 24)}")`);
    } else if (kind === 'wait_ms') {
      const ms = Math.max(50, Math.min(4000, Number(val) || 300));
      await new Promise((r) => setTimeout(r, ms));
    }
  }

  const tree = await ctx.osDriver.inspectAppSemanticTree(targetApp || 'auto');
  const dump = formatSemanticTree(tree.elements);

  ctx.onScreenAction({
    id: `scr_${Date.now()}`,
    timestamp: Date.now(),
    action: `gui_macro(${targetApp || 'active'})`,
    description: `快捷键连招执行完毕：${logLines.join(' → ')}`,
    tier: 'tier1_os_script',
    semanticDump: dump.slice(0, 1200)
  });

  return {
    text: `已执行快捷键连招 [${logLines.join(' → ')}]。\n当前窗口可识别控件快照：\n${dump.slice(0, 2400)}`
  };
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
    await new Promise((r) => setTimeout(r, 450));

    const tree = await ctx.osDriver.inspectAppSemanticTree(appName);
    const dump = formatSemanticTree(tree.elements);
    ctx.onScreenAction({
      id: `scr_${Date.now()}`,
      timestamp: Date.now(),
      action: `focus_app(${appName})`,
      description: `已启动/连接「${appName}」语义控件树（共 ${tree.elements.length} 个节点）`,
      tier: 'tier3_ax_press',
      semanticDump: dump.slice(0, 1400)
    });

    if (!tree.trusted) {
      return {
        text: `已启动「${appName}」，但当前尚未开启系统辅助功能（Accessibility）权限，无法直接读取 @u 语义控件树。请优先尝试 os_script 脚本操控，或引导用户开启辅助功能权限。`
      };
    }
    return {
      text: `已启动并连接「${appName}」，当前语义控件树（可直接用 press_element 传入 @u 编号免鼠标点击）：\n${dump}`
    };
  }

  if (action === 'inspect_tree') {
    const tree = await ctx.osDriver.inspectAppSemanticTree(appName);
    if (!tree.trusted) {
      return { text: '未开启辅助功能权限，无法读取 @u 语义控件树。' };
    }
    const dump = formatSemanticTree(tree.elements);
    ctx.onScreenAction({
      id: `scr_${Date.now()}`,
      timestamp: Date.now(),
      action: `inspect_tree(${appName})`,
      description: `读取「${appName}」语义控件树（${tree.elements.length} 项）`,
      tier: 'tier3_ax_press',
      semanticDump: dump.slice(0, 1400)
    });
    return { text: `「${appName}」最新语义控件树：\n${dump}` };
  }

  if (action === 'press_element') {
    const selector = String(args.selector || '').trim();
    if (!selector) return { text: 'press_element 需要传入 selector（如 @u3 或按钮名）。' };
    const res = await ctx.osDriver.performSemanticAction(appName, selector, 'press');
    await new Promise((r) => setTimeout(r, 220));
    const afterTree = await ctx.osDriver.inspectAppSemanticTree(appName);
    const dump = formatSemanticTree(afterTree.elements);

    ctx.onScreenAction({
      id: `scr_${Date.now()}`,
      timestamp: Date.now(),
      action: `ax_press(${selector})`,
      description: res.ok
        ? `[${res.method}] 免鼠标精准触发「${res.label || selector}」`
        : `未找到控件 ${selector}`,
      tier: 'tier3_ax_press',
      semanticDump: dump.slice(0, 1400)
    });

    if (!res.ok) {
      return { text: `未能触发控件「${selector}」（${res.error || '未匹配'}）。当前最新控件树如下：\n${dump}` };
    }
    return {
      text: `已通过 ${res.method} 免鼠标精准触发「${res.label || selector}」！动作后最新窗口控件与数值状态：\n${dump}`
    };
  }

  if (action === 'set_element_value') {
    const selector = String(args.selector || '').trim();
    const val = String(args.value ?? '');
    const res = await ctx.osDriver.performSemanticAction(appName, selector, 'set_value', val);
    await new Promise((r) => setTimeout(r, 220));
    const afterTree = await ctx.osDriver.inspectAppSemanticTree(appName);
    const dump = formatSemanticTree(afterTree.elements);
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
        : `写入失败（${res.error}）。最新控件树：\n${dump}`
    };
  }

  return { text: `未知 desktop_app_control 动作：${action}` };
}

// Layer 4: Visual fallback — auto-hides BOTH PetWindow & WorkbenchWindow so PetPilot NEVER covers the screen!
async function handleVisualFallback(
  args: Record<string, unknown>,
  ctx: ToolExecutionContext
): Promise<ToolExecutionOutput> {
  const action = String(args.action || 'screenshot');
  const displayIdx = Math.max(0, Number(args.displayIndex) || 0);
  const evadeList = [ctx.getPetWindow(), ctx.getWorkbenchWindow()];

  if (action === 'list_displays') {
    const displays = ctx.osDriver.listDisplays();
    return {
      text: displays
        .map(
          (d) =>
            `显示器 #${d.index}${d.isPrimary ? ' (主屏)' : ''}: "${d.label}" 逻辑边界=(${d.bounds.x},${d.bounds.y}) ${d.bounds.width}×${d.bounds.height} 缩放=${d.scaleFactor}x`
        )
        .join('\n')
    };
  }

  const verifyAfter = async (label: string, pt?: { x: number; y: number }): Promise<ToolExecutionOutput> => {
    const shot = await ctx.osDriver.captureScreenClean(evadeList, false, displayIdx).catch(() => null);
    if (!shot) return { text: `${label}（未开启屏幕录制权限，无截图）` };

    // Overlay Set-of-Mark (SoM) [0..1000] decimal coordinate rulers + #N candidate badges!
    const axTree = await ctx.osDriver.inspectAppSemanticTree('auto').catch(() => ({ trusted: false, elements: [] }));
    const som = await ctx.somAnnotator
      .annotate(shot.dataUrl, shot.displayBounds, axTree.elements)
      .catch(() => ({ annotatedDataUrl: shot.dataUrl, marks: [] }));

    const rx = pt ? pt.x - shot.displayBounds.x : undefined;
    const ry = pt ? pt.y - shot.displayBounds.y : undefined;

    ctx.onScreenAction({
      id: `scr_${Date.now()}`,
      timestamp: Date.now(),
      action,
      description: `${label} [已叠加 SoM 精密标尺与 ${som.marks.length} 个锚点]`,
      tier: 'tier4_vision',
      x: rx,
      y: ry,
      displayWidth: shot.displayBounds.width,
      displayHeight: shot.displayBounds.height,
      screenshotDataUrl: som.annotatedDataUrl
    });

    let visionNote = '';
    if (!ctx.modelRouter.isModelLikelyMultimodal(ctx.aiConfig.mainModel)) {
      const v = await ctx.modelRouter.verifyPostActionScreen(
        ctx.aiConfig,
        som.annotatedDataUrl,
        label,
        ctx.signal
      );
      if (v) visionNote = `\n[SoM 视觉兜底核验]: ${v}`;
    }
    return {
      text: `${label}${visionNote}`,
      screenshotDataUrl: som.annotatedDataUrl,
      targetPoint:
        rx !== undefined && ry !== undefined
          ? { x: rx, y: ry, w: shot.displayBounds.width, h: shot.displayBounds.height }
          : undefined
    };
  };

  if (action === 'screenshot') {
    return await verifyAfter('截取已避让主窗口的 SoM 坐标标尺桌面画面');
  }

  if (action === 'smart_click') {
    const targetDesc = String(args.target || '');
    const before = await ctx.osDriver.captureScreenClean(evadeList, false, displayIdx);
    const axTree = await ctx.osDriver.inspectAppSemanticTree('auto').catch(() => ({ trusted: false, elements: [] }));
    const som = await ctx.somAnnotator.annotate(before.dataUrl, before.displayBounds, axTree.elements);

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
        description: `SoM 标尺画面未找到「${targetDesc}」`,
        tier: 'tier4_vision',
        screenshotDataUrl: som.annotatedDataUrl
      });
      return { text: `SoM 视觉兜底未找到「${targetDesc}」（${loc.reason}）`, screenshotDataUrl: som.annotatedDataUrl };
    }

    // If VLM matched a #markId badge directly, use its exact 0-drift center coordinate!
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

    await ctx.osDriver.click(lx, ly, 'left');
    await new Promise((r) => setTimeout(r, 380));
    return await verifyAfter(
      matchedMark
        ? `[SoM #${matchedMark.id} 锚点命中] 点击「${targetDesc}」(${lx}, ${ly})`
        : `[SoM 标尺校准 (${loc.u},${loc.v})] 点击「${targetDesc}」(${lx}, ${ly})`,
      { x: lx, y: ly }
    );
  }

  if (action === 'zoom_click') {
    const cx = Number(args.x) || 400;
    const cy = Number(args.y) || 300;
    const targetDesc = String(args.target || '');
    const crop = await ctx.osDriver.captureZoomCrop(cx, cy, 420, 300, evadeList);
    const loc = await ctx.modelRouter.locateTargetOnScreen(ctx.aiConfig, crop.dataUrl, targetDesc, ctx.signal);
    if (!loc.found) return { text: `局部放大区域未找到「${targetDesc}」` };
    const ex = Math.round(crop.regionLogical.x + (loc.u / 1000) * crop.regionLogical.width);
    const ey = Math.round(crop.regionLogical.y + (loc.v / 1000) * crop.regionLogical.height);
    await ctx.osDriver.click(ex, ey, 'left');
    await new Promise((r) => setTimeout(r, 380));
    return await verifyAfter(`局部放大点击「${targetDesc}」(${ex}, ${ey})`, { x: ex, y: ey });
  }

  if (action === 'hover_xy') {
    const x = Number(args.x) || 0;
    const y = Number(args.y) || 0;
    await ctx.osDriver.hover(x, y, 680);
    return await verifyAfter(
      `鼠标悬停于 (${Math.round(x)}, ${Math.round(y)}) 680ms（用于展开级联子菜单或诱发陌生小图标弹出 Tooltip 提示）`,
      { x, y }
    );
  }

  if (action === 'click_xy' || action === 'right_click_xy') {
    const x = Number(args.x) || 0;
    const y = Number(args.y) || 0;
    const btn = action === 'right_click_xy' ? 'right' : 'left';
    await ctx.osDriver.click(x, y, btn);
    await new Promise((r) => setTimeout(r, 350));
    return await verifyAfter(`鼠标 ${btn} 点击坐标 (${x}, ${y})`, { x, y });
  }

  if (action === 'drag_xy') {
    const x1 = Number(args.x) || 0;
    const y1 = Number(args.y) || 0;
    const x2 = Number(args.toX) || x1;
    const y2 = Number(args.toY) || y1;
    await ctx.osDriver.drag(x1, y1, x2, y2);
    await new Promise((r) => setTimeout(r, 350));
    return await verifyAfter(`拖拽 (${x1},${y1}) -> (${x2},${y2})`, { x: x2, y: y2 });
  }

  if (action === 'type_text') {
    const txt = String(args.text || '');
    await ctx.osDriver.typeText(txt);
    await new Promise((r) => setTimeout(r, 300));
    return await verifyAfter(`键入文本「${txt.slice(0, 24)}」`);
  }

  if (action === 'press_hotkey') {
    const hk = String(args.hotkey || 'enter');
    await ctx.osDriver.pressKey(hk);
    await new Promise((r) => setTimeout(r, 320));
    return await verifyAfter(`按下快捷键 ${hk}`);
  }

  if (action === 'scroll_wheel') {
    const pos = await ctx.osDriver.getMousePosition();
    await ctx.osDriver.scroll(Number(args.x ?? pos.x), Number(args.y ?? pos.y), Number(args.deltaY || -5));
    await new Promise((r) => setTimeout(r, 320));
    return await verifyAfter('滚动屏幕滚轮');
  }

  return { text: `不支持的动作：${action}` };
}
