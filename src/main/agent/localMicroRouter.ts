import type { SupportedImApp } from './contactAlias';
import { deliveryRequirements, forbidsImDispatch, imChannel, looksLikeAttachment } from './imIntent';
import { evaluateSafeMathFastLane } from './deterministicFastLanes';
import type { NativeDesktopAppId, NativeDesktopSkillArgs } from './nativeDesktopSkills';
import type { SystemQuickToolArgs } from './tools/systemQuickTools';
import { extractWeatherCityFromQuery } from './tools/webSearchTool';

export type FastLaneIntent =
  | {
      kind: 'im_send_file_relay';
      app: SupportedImApp;
      recipient: string;
      fileHint: string;
      caption?: string;
    }
  | {
      kind: 'im_send_text';
      app: SupportedImApp;
      recipient: string;
      text: string;
    }
  | {
      kind: 'system_quick';
      args: SystemQuickToolArgs;
    }
  | {
      kind: 'native_desktop';
      args: NativeDesktopSkillArgs;
    }
  | {
      kind: 'agenda_reminder';
      title: string;
      dueAt?: string;
    }
  | {
      kind: 'safe_math';
      expression: string;
      value: number;
      formatted: string;
    }
  | {
      kind: 'live_weather';
      city: string;
    };

const COMPOUND_GUARD_RE =
  /(?:如果|假如|若是|先.*?(?:再|然后|接着)|顺便|同时|并且.*?(?:总结|概括|翻译|搜索|创建|导出|写入)|总结(?:一下)?.*?(?:发|转))/u;

export function parseChineseRelativeDueIso(text: string, now = new Date()): string | undefined {
  const m =
    /(今天|明天|后天)?\s*(上午|早上|中午|下午|傍晚|晚上)?\s*(\d{1,2})\s*(?:点|时|:|：)\s*(?:(\d{1,2})\s*分?|半)?/u.exec(
      text
    );
  if (!m) return undefined;
  const dayWord = m[1] || '今天';
  const period = m[2] || '';
  let hour = Number(m[3]);
  const minute = m[0].includes('半') && !m[4] ? 30 : m[4] ? Number(m[4]) : 0;
  if (hour > 23 || minute > 59) return undefined;

  if (/下午|傍晚|晚上/.test(period) && hour < 12) hour += 12;
  else if (/中午/.test(period) && hour < 11) hour += 12;
  else if (/早上|上午/.test(period) && hour === 12) hour = 0;

  const target = new Date(now.getTime());
  if (dayWord === '明天') target.setDate(target.getDate() + 1);
  else if (dayWord === '后天') target.setDate(target.getDate() + 2);
  target.setHours(hour, minute, 0, 0);
  if (dayWord === '今天' && target.getTime() < now.getTime() - 60_000 && !period && hour <= 11) {
    target.setHours(hour + 12, minute, 0, 0);
  }
  return target.toISOString();
}

export function parseDeterministicFastLane(prompt: string, now = new Date()): FastLaneIntent | undefined {
  const text = prompt.trim();
  if (!text || text.length > 260 || COMPOUND_GUARD_RE.test(text)) return undefined;
  // Never hijack explicit code/file editing or illustrative questions
  if (/^(?:为什么|怎么|如何|解释|什么是)/u.test(text)) return undefined;

  // 1. Deictic File Relay -> IM ("把刚才下载的那个 PDF 发给微信上的静静" / "把当前选中的文件用飞书发给研发群")
  const fileRelayMatch =
    /^(?:请|麻烦|帮我)?\s*把\s*((?:刚才下载|最近下载|刚下(?:载)?|当前选中|访达(?:里)?选中|Finder\s*选中|选中的)\s*(?:的)?\s*(?:那个|这个|那份|这份|最新的|那张)?\s*(?:PDF|Word|Excel|PPT|表格|文档|图片|截图|压缩包|文件)?)\s*(?:通过|用|在)?\s*(微信|企业微信|企微|飞书|钉钉)?(?:app|上|里|中)?\s*(?:发送|发|传|转发)(?:给|到)\s*(微信|企业微信|企微|飞书|钉钉)?(?:上的|里的|中的)?\s*([\p{L}\p{N}_.· -]{1,28}?)\s*(?:[,，]\s*(?:附言|并说|说)\s*([^\r\n]+))?[。.!！]?$/iu.exec(
      text
    );
  if (fileRelayMatch && !forbidsImDispatch(text)) {
    const fileHint = fileRelayMatch[1].trim();
    const app = imChannel(fileRelayMatch[2] || fileRelayMatch[3] || '');
    if (!app || (fileRelayMatch[2] && fileRelayMatch[3])) return;
    const recipient = fileRelayMatch[4].trim();
    const caption = fileRelayMatch[5]?.trim();
    if (recipient && !/、|所有人/.test(recipient)) {
      return { kind: 'im_send_file_relay', app, recipient, fileHint, caption };
    }
  }

  // 2. Non-WeChat Direct IM Text Send (WeCom / Feishu / DingTalk — WeChat direct text is already handled by parseWeChatMessage, plus alias support!)
  const imApp = imChannel(text);
  if (imApp && (forbidsImDispatch(text) || deliveryRequirements(text).length > 1)) return;
  if (imApp && imApp !== 'wechat') {
    const askMatch =
      /^(?:请|麻烦|帮我)?\s*(?:打开|去|在|用|通过)?\s*(?:企业微信|企微|飞书|钉钉|wecom|feishu|lark|dingtalk)(?:\s*app)?(?:上|里|中)?\s*[,，]?\s*(?:帮我)?\s*问(?:一下|下|问)?\s*([\p{L}\p{N}_.· -]{1,24}?)\s*(?:[,，:：]\s*|\s+)([^\r\n]+)$/iu.exec(
        text
      );
    if (askMatch) {
      const qClause = askMatch[2].trim().replace(/[。.!！]+$/, '');
      return {
        kind: 'im_send_text',
        app: imApp,
        recipient: askMatch[1].trim(),
        text: /[？?]$/.test(qClause) ? qClause : `${qClause}？`
      };
    }
    const sendMatch =
      /^(?:请|麻烦|帮我)?\s*(?:打开|去|在|用|通过)?\s*(?:企业微信|企微|飞书|钉钉|wecom|feishu|lark|dingtalk)(?:\s*app)?(?:上|里|中)?\s*[,，]?\s*(?:帮我)?\s*(?:给|向|对)\s*([\p{L}\p{N}_.· -]{1,28}?)\s*(?:发送|发|回)(?:(?:一)?(?:条|句|个))?(?:消息|话|飞书|企微|钉钉)?\s*(?:[:：,，]\s*|(?:说|告诉(?:他|她)?)\s*[:：,，]?\s*|\s+)([^\r\n]+)$/iu.exec(
        text
      );
    if (sendMatch) {
      const body = sendMatch[2].trim().replace(/^[“"「](.+)[”"」]$/, '$1');
      if (body && (body !== sendMatch[2].trim() || !looksLikeAttachment(body))) {
        return { kind: 'im_send_text', app: imApp, recipient: sendMatch[1].trim(), text: body };
      }
    }
  }

  // 3. System Quick Controls (Volume / Mute / Dark Mode / System Health)
  const volMatch =
    /^(?:请|帮我)?\s*(?:把)?(?:系统|电脑)?(?:音量|声音)(?:调到|设为|设成|调成|改为|调至)\s*(\d{1,3})\s*%?[。.!！]?$/u.exec(
      text
    );
  if (volMatch) {
    const vol = Math.max(0, Math.min(100, Number(volMatch[1])));
    return { kind: 'system_quick', args: { action: 'set_volume', volume: vol } };
  }
  if (/^(?:请|帮我)?\s*(?:把电脑|把系统|开启)?静音[。.!！]?$/u.test(text)) {
    return { kind: 'system_quick', args: { action: 'set_volume', muted: true } };
  }
  if (/^(?:请|帮我)?\s*(?:取消|关闭|解除)(?:电脑|系统)?静音[。.!！]?$/u.test(text)) {
    return { kind: 'system_quick', args: { action: 'set_volume', muted: false } };
  }
  if (/^(?:请|帮我)?\s*(?:开启|打开|切换到|换成)(?:系统)?(?:深色|暗黑|夜间)模式[。.!！]?$/u.test(text)) {
    return { kind: 'system_quick', args: { action: 'set_dark_mode', darkMode: 'dark' } };
  }
  if (/^(?:请|帮我)?\s*(?:开启|打开|切换到|换成|关闭深色并切回)(?:系统)?(?:浅色|亮色|日间)模式[。.!！]?$/u.test(text)) {
    return { kind: 'system_quick', args: { action: 'set_dark_mode', darkMode: 'light' } };
  }
  if (/^(?:请|帮我)?\s*(?:查看|检查|看看)(?:当前|一下)?(?:系统|电脑)?(?:(?:和|与|及|、)?(?:CPU|内存|磁盘|硬盘|电量|剩余空间))+(?:占用|健康状态|状态|情况)?[。.!！]?$/iu.test(text)) {
    return { kind: 'system_quick', args: { action: 'system_health' } };
  }

  // 3b. Zero-LLM Safe Arithmetic Fast-Lane ("计算 (1280*85%+320)/4")
  const mathRes = evaluateSafeMathFastLane(text);
  if (mathRes.matched && mathRes.expression && typeof mathRes.value === 'number' && mathRes.formatted) {
    return {
      kind: 'safe_math',
      expression: mathRes.expression,
      value: mathRes.value,
      formatted: mathRes.formatted
    };
  }

  // 3c. Zero-LLM Live Weather Fast-Lane ("今天上海天气怎么样")
  const weatherCity = extractWeatherCityFromQuery(text);
  if (weatherCity) {
    return { kind: 'live_weather', city: weatherCity };
  }

  // 4. Music Playback & Tencent Meeting Quick Controls
  const musicApp: NativeDesktopAppId = /qq音乐/i.test(text)
    ? 'qqmusic'
    : /网易云/i.test(text)
      ? 'netease_music'
      : 'apple_music';
  if (/^(?:请|帮我)?\s*(?:在)?(?:qq音乐|网易云(?:音乐)?|apple\s*music)?\s*(?:暂停|继续播放|播放\/暂停)(?:音乐|歌曲)?[。.!！]?$/iu.test(text)) {
    return { kind: 'native_desktop', args: { app: musicApp, action: 'play_pause' } };
  }
  if (/^(?:请|帮我)?\s*(?:在)?(?:qq音乐|网易云(?:音乐)?|apple\s*music)?\s*(?:切(?:换)?|播放)?下一首(?:歌|音乐|曲目)?[。.!！]?$/iu.test(text)) {
    return { kind: 'native_desktop', args: { app: musicApp, action: 'next_track' } };
  }
  if (/^(?:请|帮我)?\s*(?:在)?(?:qq音乐|网易云(?:音乐)?|apple\s*music)?\s*(?:切(?:换)?|播放)?上一首(?:歌|音乐|曲目)?[。.!！]?$/iu.test(text)) {
    return { kind: 'native_desktop', args: { app: musicApp, action: 'prev_track' } };
  }

  const meetingJoin =
    /^(?:请|帮我)?\s*(?:打开)?腾讯会议[，,\s]*(?:加入|进入)会议(?:号)?\s*[:：]?\s*(\d[\d -]{7,13}\d)[。.!！]?$/u.exec(
      text
    );
  if (meetingJoin) {
    return {
      kind: 'native_desktop',
      args: {
        app: 'tencent_meeting',
        action: 'join_meeting',
        target: meetingJoin[1].replace(/\D+/g, '')
      }
    };
  }

  // 5. Single-step Personal Reminder ("提醒我今天下午5点接孩子" / "帮我定个明天上午9点的提醒：交报销单")
  const reminderMatch =
    /^(?:请|帮我)?\s*(?:定(?:一)?个|创建(?:一)?个|添加(?:一)?个|设(?:一)?个)?\s*提醒(?:我|事项)?\s*[:：,，]?\s*((?:今天|明天|后天)?\s*(?:上午|早上|中午|下午|傍晚|晚上)?\s*\d{1,2}\s*(?:点|时|:|：)(?:\s*\d{1,2}\s*分?|半)?)\s*[:：,，]?\s*(?:去|要)?\s*([^\r\n。.!！]{2,60})[。.!！]?$/u.exec(
      text
    );
  if (reminderMatch) {
    const dueAt = parseChineseRelativeDueIso(reminderMatch[1], now);
    const title = reminderMatch[2].trim();
    if (title) {
      return { kind: 'agenda_reminder', title, dueAt };
    }
  }

  return undefined;
}

export interface MicroDomainSpec {
  id: string;
  label: string;
  match: RegExp;
  tools: readonly string[];
  fewShot: string;
}

const MICRO_DOMAINS: readonly MicroDomainSpec[] = [
  {
    id: 'coding_engineering',
    label: '代码阅读、精准修补与测试验证',
    match: /代码|报错|类型错误|类型报错|修.*bug|单测|测试|重构|git\s*(?:diff|status|log)|TypeScript|JavaScript|src\/|\.(?:ts|tsx|js|jsx|py|go|rs)\b/iu,
    tools: ['read_file', 'grep_search', 'apply_patch', 'run_shell', 'verify_project'],
    fewShot:
      '【调用示例】先读代码再用 apply_patch 精准修改并校验：read_file({"path":"src/app.ts"}) -> apply_patch({"patch":"..."}) -> verify_project({"action":"verify"})'
  },
  {
    id: 'im_messaging',
    label: '即时通讯收发',
    match: /微信|企业微信|企微|飞书|钉钉|发消息|发给|群聊|\b(?:wechat|wecom|feishu|lark|dingtalk)\b/iu,
    tools: ['im_messenger', 'read_active_context', 'clipboard_ops', 'request_user_takeover'],
    fewShot:
      '【调用示例】发消息：im_messenger({"action":"send_text","app":"wechat","recipient":"静静","text":"今天几点下班？"})；发本地文件：im_messenger({"action":"send_file","app":"wechat","recipient":"静静","filePath":"/abs/path/report.pdf"})'
  },
  {
    id: 'automation_watch',
    label: '自然语言自动化与目录网页监听',
    match: /自动化规则|建一个自动化|当.*(?:目录|文件夹|下载).*出现新|监控.*(?:网页|页面|价格|目录|文件夹)|每隔\s*\d+\s*(?:分钟|小时)|每天.*点.*(?:汇总|检查|生成)/iu,
    tools: ['schedule_automation', 'personal_agenda', 'read_active_context'],
    fewShot:
      '【调用示例】一句话创建自动化/目录监听：schedule_automation({"action":"create_from_nl","naturalText":"当下载目录出现新发票 PDF 时自动抽取金额汇总"})'
  },
  {
    id: 'agenda_mail',
    label: '日程提醒与邮件',
    match: /日历|日程|会议安排|提醒事项|备忘录|待办|闹钟|收件箱|邮件|邮箱|\b(?:calendar|reminder|schedule|inbox|email)\b/iu,
    tools: ['personal_agenda', 'personal_mail', 'todo_ops', 'schedule_automation'],
    fewShot:
      '【调用示例】查日程：personal_agenda({"action":"list","range":"today"})；建提醒：personal_agenda({"action":"reminder","title":"接孩子","due":"2026-12-08T17:00:00Z"})'
  },
  {
    id: 'desktop_media_system',
    label: '系统快捷控制与本土桌面软件',
    match: /音量|静音|深色模式|浅色模式|内存|CPU|压缩.*图|打包.*zip|QQ音乐|网易云|音乐|切歌|下一首|腾讯会议|WPS|系统设置|蓝牙|Wi-?Fi/iu,
    tools: ['system_quick_tools', 'native_desktop_skill', 'read_active_context', 'os_script'],
    fewShot:
      '【调用示例】系统控制：system_quick_tools({"action":"set_volume","volume":35})；软件控制：native_desktop_skill({"app":"qqmusic","action":"search_and_play","target":"晴天"})'
  },
  {
    id: 'web_active_context',
    label: '当前网页与联网检索',
    match: /https?:\/\/|当前(?:看的|打开的)?(?:网页|页面|文章|链接)|这篇(?:网页|文章)|联网|网上搜|搜索最新|新闻|天气|股价/iu,
    tools: ['read_active_context', 'web_search_and_read', 'browser_control'],
    fewShot:
      '【调用示例】读取当前浏览器页面与访达选中项：read_active_context({"includePageText":true})；联网搜索：web_search_and_read({"action":"search","query":"杭州今天天气"})'
  },
  {
    id: 'media_audio',
    label: '音视频离线转写与会议纪要',
    match: /会议纪要|转文字|录音|播客|音频|视频转文字|逐字稿|\.(?:mp3|m4a|wav|mp4|mov|aac)\b/iu,
    tools: ['media_transcribe_and_summarize', 'read_active_context', 'todo_ops'],
    fewShot:
      '【调用示例】离线转写长录音生成会议纪要并同步待办：media_transcribe_and_summarize({"filePath":"~/Downloads/meeting.m4a","syncTodos":true})'
  },
  {
    id: 'data_canvas_swarm',
    label: '沙箱代码计算、交互活画布与多专家并行',
    match: /脚本|可视化|折线图|柱状图|饼图|统计分析|画.*图|对账|清洗|交互.*(?:看板|画布|试算|对比|图表|面板|甘特图)|生成.*(?:看板|试算器)|render_interactive_canvas|团队并行|多专家|并行调研|分头调研|dispatch_subagents/iu,
    tools: ['code_interpreter', 'render_interactive_canvas', 'dispatch_subagents', 'read_file'],
    fewShot:
      '【调用示例】脚本算表画图：code_interpreter({"language":"node","code":"..."})；交互活画布（HTML属性用单引号且精简在20行内）：render_interactive_canvas({"title":"云主机对比","html":"<div style=\'font-family:sans-serif\'><h3>云主机对比</h3><input type=\'range\' min=\'1\' max=\'12\' value=\'3\' oninput=\'document.getElementById(\\\"t\\\").textContent=this.value*99\'><p>总价: ¥<b id=\'t\'>297</b></p></div>"})；多专家DAG并行：dispatch_subagents({"tasks":[{"id":"r1","title":"调研A","specialty":"researcher","prompt":"..."}]})'
  },
  {
    id: 'office_template',
    label: '文档模板保真填充与批量结构化抽取',
    match: /模板|填表|合同填|填成|填充|批量抽取|简历对比|报价对比|占位符|\{\{|导出.*(?:PPT|Word|Excel|PDF)|生成.*(?:报告|表格|幻灯片)|\.(?:docx?|xlsx?|pptx?)\b/iu,
    tools: ['document_template_engine', 'office_file', 'export_office_document', 'read_active_context', 'read_file'],
    fewShot:
      '【调用示例】保真填充模板：document_template_engine({"action":"fill_template","templatePath":"~/Downloads/合同模板.docx","values":{"甲方":"星辰科技"}})；批量抽取CSV：document_template_engine({"action":"extract_structured_table","sourceDir":"~/Downloads/quotes","fields":["供应商","报价金额"]})'
  },
  {
    id: 'files_batch_undo',
    label: '本地文件批处理与一键撤销回滚',
    match: /刚才下载|最近下载|选中的文件|访达|Finder|归类|整理文件夹|批量重命名|合并.*pdf|发票|撤销|回滚|后悔药|恢复刚才|还原文件|\.(?:pdf|csv|md|txt|zip)\b/iu,
    tools: ['universal_file_pipeline', 'undo_last_action', 'read_active_context', 'read_file', 'write_file'],
    fewShot:
      '【调用示例】整理文件夹：universal_file_pipeline({"action":"batch_organize_folder","dir":"~/Downloads","dryRun":true})；发票OCR汇表：universal_file_pipeline({"action":"ocr_folder_to_csv","dir":"~/Desktop/invoices"})；一键撤销回滚：undo_last_action({"action":"rollback"})'
  },
  {
    id: 'knowledge_memory',
    label: '本地知识库、剪贴板时间轴与个人记忆',
    match: /知识库|记住|我的偏好|以后默认|剪贴板|粘贴板|刚复制|刚才复制|之前复制|复制过|快递单号|\b(?:knowledge base|remember|clipboard)\b/iu,
    tools: ['knowledge_base_search', 'clipboard_ops', 'memory_ops', 'todo_ops', 'read_file'],
    fewShot:
      '【调用示例】检索知识库：knowledge_base_search({"query":"校验码"})；回找历史剪贴板：clipboard_ops({"action":"search","query":"顺丰 单号"})'
  },
  {
    id: 'desktop_visual_gui',
    label: '通用桌面视觉与文字锚点操控',
    match: /点击.*(?:按钮|菜单|图标|选项|文字|屏幕)|屏幕上.*(?:点|按|找)|第三方(?:软件|应用)|滚动(?:查找|寻找|找到)|点一下.*按钮|click_text_anchor|视觉定位/iu,
    tools: ['visual_screen_fallback', 'desktop_app_control', 'os_script', 'request_user_takeover'],
    fewShot:
      '【调用示例】直接点击屏幕上的文字按钮：visual_screen_fallback({"action":"click_text_anchor","targetText":"导出 PDF"})；滚动找到再点：visual_screen_fallback({"action":"scroll_until_visible","targetText":"设置","clickWhenFound":true})'
  }
];

export function listMicroDomains(): readonly MicroDomainSpec[] {
  return MICRO_DOMAINS;
}

export interface Local4BMicroRoute {
  matchedDomains: string[];
  allowedToolNames: Set<string>;
  fewShotGuidance: string;
}

/**
 * Stage 2 Micro-Router for Local 4B Models (e.g. Qwen3.5-4B):
 * Maps user prompt to 1–2 focused domains (typically 3–6 tools instead of 39!) + 1 crisp JSON Few-Shot exemplar.
 */
export function routeLocal4BMicroTools(prompt: string): Local4BMicroRoute | undefined {
  const text = prompt.trim();
  if (!text) return undefined;

  const matched = MICRO_DOMAINS.filter((d) => d.match.test(text)).slice(0, 2);
  if (matched.length === 0) return undefined;

  const toolNames = new Set<string>();
  for (const domain of matched) {
    for (const t of domain.tools) {
      toolNames.add(t);
    }
  }

  // Cap to a tight 3~7 tool set so 4B local context stays fast & unambiguous
  const fewShotGuidance = [
    `【🎯 端侧 4B 微路由已锁定领域：${matched.map((m) => m.label).join(' + ')}（仅挂载以下 ${toolNames.size} 个高相关工具，请严格按参数 JSON 调用）】：`,
    ...matched.map((m) => m.fewShot)
  ].join('\n');

  return {
    matchedDomains: matched.map((m) => m.id),
    allowedToolNames: toolNames,
    fewShotGuidance
  };
}
