import { AppSkillDefinition } from '../../shared/types';

export const VERIFIED_MESSAGING_SKILLS = {
  wechat: { label: '微信', aliases: ['WeChat', '微信'], shortcut: 'f' },
  wecom: { label: '企业微信', aliases: ['企业微信', 'WeCom', 'WXWork'], shortcut: 'f' },
  lark: { label: '飞书', aliases: ['Lark', 'Feishu', '飞书'], shortcut: 'k' },
  dingtalk: { label: '钉钉', aliases: ['DingTalk', '钉钉'], shortcut: 'f' }
} as const;

export type VerifiedMessagingSkill = keyof typeof VERIFIED_MESSAGING_SKILLS;

function messagingSkill(id: VerifiedMessagingSkill, icon: string, keywords: string[]): AppSkillDefinition {
  const { label } = VERIFIED_MESSAGING_SKILLS[id];
  const playbook = [
    `发送文字、发本地文件或读取最近聊天记录时，优先一步到位调用 im_messenger(action="send_text"|"send_file"|"read_recent", app="${id}", recipient="<精确联系人或群名>", text="<消息内容>")。`,
    `若仅需打开聊天会话而不发送内容，调用 im_messenger(action="open_chat", app="${id}", recipient="<精确联系人或群名>") 或 run_app_skill(skill="${id}", target="<精确联系人、群名或条目标题>")。`,
    '工具会自动完成搜索焦点校验、唯一匹配或重名候选提示、抬头核对与发送前确认；受阻或有重名时请根据返回提示请用户确认，切勿盲目在屏幕上猜测坐标回车。'
  ].join('\n');
  return {
    id: id === 'lark' ? 'skill_feishu' : `skill_${id}`, appName: label, icon, keywords,
    summary: '等待搜索结果，核对唯一匹配，再打开目标',
    macPlaybook: playbook, winPlaybook: playbook, builtin: true
  };
}

export const BUILTIN_APP_SKILLS: AppSkillDefinition[] = [
  messagingSkill('wechat', '💬', ['微信', 'wechat', '文件传输助手', '群聊']),
  messagingSkill('wecom', '🏢', ['企业微信', '企微', 'wecom', 'wxwork']),
  messagingSkill('lark', '🐦', ['飞书', 'feishu', 'lark', '云文档', '多维表格']),
  messagingSkill('dingtalk', '⚡', ['钉钉', 'dingtalk']),
  {
    id: 'skill_music_meeting',
    appName: '本土音乐 / 腾讯会议 / 系统设置',
    keywords: ['qq音乐', '网易云', 'apple music', '音乐', '播放', '切歌', '下一首', '腾讯会议', '会议号', '系统设置', '蓝牙', 'wifi'],
    icon: '🎵',
    summary: '全局快捷键 + Apple Vision OCR 文字锚点定位 + 状态回执校验',
    macPlaybook:
      '【音乐 / 腾讯会议 / 系统设置自适应 SOP】：优先一步调用 native_desktop_skill 工具（支持 qqmusic / netease_music / apple_music 的 play_pause / next_track / search_and_play；支持 tencent_meeting 的 join_meeting / toggle_mute；支持 system_settings 面板直跳），无需手写脆弱的屏幕坐标点击。',
    winPlaybook:
      '【音乐 / 腾讯会议 SOP】：优先调用 native_desktop_skill 或 system_quick_tools，避免盲目点击自绘窗口坐标。',
    builtin: true
  },
  {
    id: 'skill_excel_wps',
    appName: 'Excel / WPS 表格',
    keywords: ['excel', 'wps', '表格', 'xlsx', 'csv', '单元格'],
    icon: '📊',
    summary: '脚本读写优先 + Ctrl+G 名称框精准跳单元格',
    macPlaybook: [
      '【Excel / WPS 表格黄金准则】：',
      '1. 如果是新建或批量处理本地 .csv / .xlsx 数据，**100% 优先用 run_shell (Python/Node 脚本) 或 write_file 直接处理文件**，比界面点击快 100 倍且零误差！',
      '2. 如果必须操作已打开的桌面表格窗口：用 hotkey "ctrl+g"（定位单元格对话框）输入如 "B12" 回车即可精准跳到任意单元格，绝不肉眼数格子点击！'
    ].join('\n'),
    winPlaybook: [
      '【Excel / WPS Windows 黄金准则】：',
      '1. 本地表格数据优先使用 run_shell / os_script (PowerShell Excel.Application COM) 直接精准读写单元格。',
      '2. 界面操作使用 hotkey "ctrl+g" 或 "f5" 输入单元格坐标（如 A1）回车直达。'
    ].join('\n'),
    builtin: true
  },
  {
    id: 'skill_finder_explorer',
    appName: '访达 Finder / 资源管理器',
    keywords: ['finder', '访达', '资源管理器', 'explorer', '桌面文件夹'],
    icon: '🗂️',
    summary: 'Cmd+Shift+G / Alt+D 路径直达，优先使用文件 API 批量操作',
    macPlaybook:
      '【Finder 操控 SOP】：本地文件移动/重命名/归档一律用 run_shell 或文件工具静默完成；若用户要求在屏幕上打开某目录展示，用 execute_gui_macro: focus_app "Finder" -> hotkey "cmd+shift+g" -> paste_text "<路径>" -> hotkey "enter"。',
    winPlaybook:
      '【Explorer 操控 SOP】：展示目录直接用 run_shell 执行 explorer.exe "<路径>"，或在窗口内按 "alt+d" 聚焦地址栏粘贴路径回车。',
    builtin: true
  },
  {
    id: 'skill_notes_office',
    appName: '系统备忘录 / 日历 / 浏览器',
    keywords: ['备忘录', 'notes', '日历', 'calendar', 'safari', 'chrome', 'edge'],
    icon: '📝',
    summary: '原生 os_script 直控备忘录/日历，Cmd/Ctrl+L 控制外部浏览器地址栏',
    macPlaybook: [
      '【macOS 原生应用直控 SOP】：',
      '- 备忘录 (Notes) 新建/读取笔记：直接用 os_script(applescript)，例如 `tell application "Notes" to make new note at folder "Notes" with properties {body:"<h1>标题</h1><p>内容</p>"}`。',
      '- 读取外部 Chrome/Safari 当前打开的网页 URL：用 os_script `tell application "Google Chrome" to get URL of active tab of front window`。',
      '- 操控外部浏览器跳转：focus_app -> hotkey "cmd+l" -> paste_text "<URL>" -> hotkey "enter"。'
    ].join('\n'),
    winPlaybook: [
      '【Windows 外部浏览器直控 SOP】：',
      '- 在线任务优先使用内置 browser_control（免抢鼠标）；若必须控制用户前台 Edge/Chrome：focus_app "msedge" / "chrome" -> hotkey "ctrl+l" -> paste_text "<URL>" -> hotkey "enter"。'
    ].join('\n'),
    builtin: true
  }
];

export function matchRelevantAppSkills(
  userPrompt: string,
  customSkills: AppSkillDefinition[] = [],
  platform: NodeJS.Platform = process.platform,
  requestedSkillId?: string
): string {
  const all = [...BUILTIN_APP_SKILLS, ...customSkills];
  const lower = userPrompt.toLowerCase();

  const matched = all.filter((sk) =>
    sk.id === requestedSkillId || sk.keywords.some((kw) => kw && lower.includes(kw.toLowerCase()))
  );

  if (matched.length === 0) return '';

  const blocks = matched.map((sk) => {
    const playbook = platform === 'win32' ? sk.winPlaybook : sk.macPlaybook;
    return `### ${sk.icon} 检测到目标软件技能包：《${sk.appName}》\n${playbook}`;
  });

  return `\n\n【⚡ 自动激活的高频软件专属快捷键技能包（请优先采用以下高手快捷键 SOP，避免盲目找图标）】：\n${blocks.join('\n\n')}`;
}
