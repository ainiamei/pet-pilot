import type { ToolCallEntry } from '../../shared/types';

const read = /找一下|查找|查一下|查询|看看|查看|看一下|读取|读出|列出|总结|概括|核对|搜索|检索|找出|有哪些|有什么|有没有|几封|几项|多少|什么时候|何时|\b(?:look up|check|read|list|summarize|find|search|any|how many|when)\b/iu;
const rules = [
  { source: '知识库', match: /知识库|\b(?:knowledge base|indexed notes)\b/iu, tools: ['knowledge_base_search'] },
  { source: '邮件', match: /收件箱|邮箱|邮件|\b(?:inbox|mailbox|email)\b/iu, tools: ['personal_mail'] },
  { source: '日历或备忘录', match: /日历|备忘录|提醒事项|(?:我的|今天|明天|本周|下周)(?:有.{0,10})?(?:日程|会议|安排)|\b(?:my calendar|my schedule|calendar events|my reminders|my notes)\b/iu, tools: ['personal_agenda'] },
  { source: '公开网页', match: /联网(?:查|搜|检索)|网上(?:查|搜)|(?:搜索|检索)(?:公开|网上|互联网)|(?:最新|实时)(?:的)?(?:新闻|价格|股价|公告)|\b(?:search the web|search online|look up online|latest news)\b/iu, tools: ['web_search_and_read', 'browser_control'] },
  { source: '指定网页', match: /https?:\/\/[^\s]+|(?:当前|这个|该)(?:网页|页面|标签页)|\b(?:this page|current tab)\b/iu, tools: ['browser_control', 'read_active_context', 'web_search_and_read'] },
  { source: '即时通讯', match: /微信|企业微信|企微|飞书|钉钉|\b(?:wechat|wecom|wxwork|lark|feishu|dingtalk)\b/iu, tools: ['im_messenger', 'run_app_skill'] },
  { source: '本机环境与快捷工具', match: /Finder|资源管理器|选中的文件|刚才下载|最近下载|音量|静音|深色模式|浅色模式|内存占|CPU占|进程|压缩.*图|打包.*zip|QQ音乐|网易云|腾讯会议|WPS|系统设置|蓝牙/iu, tools: ['read_active_context', 'system_quick_tools', 'native_desktop_skill'] },
  { source: '项目代码', match: /(?:当前|这个|本)(?:项目|仓库|代码库)|(?:调用链|定义位置|引用位置)|\b(?:this repo|this codebase|call hierarchy)\b/iu, tools: ['code_symbols', 'grep_search', 'read_file', 'find_files'] },
  { source: '本地文件', match: /附件|工作区|本地文件|文件夹|归类|重命名|合并.*pdf|发票.*汇总|批量.*ocr|转文字|音视频转写|对账|清洗|可视化|画.*图|折线图|柱状图|饼图|统计分析|脚本处理|\.(?:pdf|docx?|xlsx?|pptx?|csv|tsv|txt|md|json|mp3|m4a|mp4|wav)(?=$|[^\p{L}\p{N}_/])|\b(?:attachment|workspace file|local file|directory|chart|plot|reconcile|python|script)\b/iu, tools: ['read_file', 'office_file', 'table_aggregate', 'universal_file_pipeline', 'code_interpreter', 'find_files', 'grep_search'] },
] as const;

const concept = /^(?:(?:请|帮我)\s*)?(?:为什么|如何|怎么|什么是|解释|what (?:is|are)|why |how (?:do|does|to) )/iu;
const illustrative = /(?:举个例子|假设|示例|仅解释|只解释|不用执行|不要执行|不使用任何工具)|\b(?:hypothetically|example only|do not execute|no tools)\b/iu;
const takesAction = /(?:帮我|请|然后|接着|并|再)?\s*(?:提交|上传|删除|发送|发布|写入|另存|导出|安装|下单|付款|新建|新增|修改|填入|填写)|\b(?:submit|upload|delete|send|publish|write|export|install|create|edit|purchase)\b/iu;
const requirementWords = /(?:请|帮我|给我|从|在|根据|用|查|搜索|读取|查看|列出|告诉我|看看|看一下)|\b(?:please|from|using|in my|look up|check|read|list|find|search)\b/iu;
// A question about a named document can require a lookup without an imperative.
const namedFileQuestion = /[^\s.]\.(?:pdf|docx?|xlsx?|pptx?|csv|tsv|txt|md|json)(?=\s|[”」"'》中的里]).{0,120}(?:是(?:多少|什么|哪|几)|有(?:多少|几|哪些)|写了什么|什么时候)/iu;

type IntentSource = { source: string; tools: readonly string[] };
export interface TaskIntent { sources: IntentSource[]; requiresRead: boolean }

export function inferTaskIntent(prompt: string, hasAttachments = false): TaskIntent {
  const text = prompt.trim().normalize('NFKC');
  if (illustrative.test(text)) return { sources: [], requiresRead: false };
  // A request to explain what a tool does has no grounded lookup unless a separate clause asks for one.
  const clauses = text.split(/[，,。！？；;\n]+/u).filter((clause) => !concept.test(clause.trim()));
  const applicable = clauses.filter((clause) => !/^(?:请)?(?:不用|不要|无需|禁止|别|不必)|^(?:please )?(?:do not|don't|without|no need to)\b/iu.test(clause.trim()));
  const fileQuestion = applicable.some((clause) => !clause.includes('://') && namedFileQuestion.test(clause));
  const sources = rules.filter((rule) => (fileQuestion && rule.source === '本地文件') ||
    applicable.some((clause) => rule.match.test(clause)));
  const requested = fileQuestion || applicable.some((clause) =>
    rules.some((rule) => rule.match.test(clause)) && ((read.test(clause) && requirementWords.test(clause)) ||
    /^(?:今天|明天|本周|下周)(?:我(?:的)?)?(?:日程|会议|安排)|^我的(?:收件箱|日历)(?:里|中)?|^(?:最新|实时)(?:的)?(?:新闻|股价|公告)/u.test(clause.trim())));
  const requiresRead = requested && !takesAction.test(text) &&
    // Attachments already read and supplied to the model are not a separate tool requirement.
    sources.some(({ source }) => source !== '本地文件' || !hasAttachments);
  return { sources, requiresRead };
}

type NamedTool = { function: { name: string } };
export function orderIntentTools<T extends NamedTool>(tools: T[], intent: TaskIntent): T[] {
  const preferred = new Set(intent.sources.flatMap(({ tools }) => [...tools]));
  const byName = new Map(tools.map((tool) => [tool.function.name, tool]));
  return [...Array.from(preferred).flatMap((name) => {
    const tool = byName.get(name);
    return tool ? [tool] : [];
  }), ...tools.filter(({ function: fn }) => !preferred.has(fn.name))];
}

export function missingIntentSources(intent: TaskIntent, tools: NamedTool[], calls: ToolCallEntry[]): IntentSource[] {
  if (!intent.requiresRead) return [];
  const available = new Set(tools.map(({ function: fn }) => fn.name));
  return intent.sources.filter(({ tools }) => tools.some((name) => available.has(name)) &&
    !calls.some((call) => tools.includes(call.name) && call.status === 'done' && isReadResult(call)));
}

function isReadResult(call: ToolCallEntry): boolean {
  const action = call.args?.action;
  switch (call.name) {
    case 'browser_control': return ['snapshot', 'read_text', 'wait_for_text', 'wait_for'].includes(String(action));
    case 'personal_mail': return action === 'list_unread' || action === 'read_thread';
    case 'personal_agenda': return action === 'list' || action === 'read_note';
    case 'im_messenger': return action === 'read_recent';
    case 'office_file': return action === 'inspect' || action === 'audit';
    default: return true;
  }
}

export function intentGuidance(intent: TaskIntent, tools: NamedTool[]): string {
  const offered = new Set(tools.map(({ function: fn }) => fn.name));
  return intent.sources.map(({ source, tools: names }) => {
    const usable = names.filter((name) => offered.has(name));
    return usable.length ? source + '优先用 ' + usable.join(' 或 ') : '';
  }).filter(Boolean).join('。');
}
