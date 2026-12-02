import { AppSkillDefinition } from '../../shared/types';

export const BUILTIN_APP_SKILLS: AppSkillDefinition[] = [
  {
    id: 'skill_wechat',
    appName: '微信 (WeChat)',
    keywords: ['微信', 'wechat', '文件传输助手', '群聊', '朋友圈'],
    icon: '💬',
    summary: '免视觉找头像：通过全局搜索快捷键精准定位联系人/群聊并高速粘贴内容',
    macPlaybook: [
      '【微信 macOS 黄金操控 SOP（严禁靠肉眼在左侧列表找头像）】：',
      '1. 调用 execute_gui_macro 一次性完成定位：',
      '   - focus_app: "WeChat"',
      '   - hotkey: "cmd+f"（激活左上角微信全局搜索框）',
      '   - wait_ms: 250',
      '   - paste_text: "<联系人或群名称，如 文件传输助手>"',
      '   - wait_ms: 550（等待搜索下拉列表出现）',
      '   - hotkey: "enter"（直接进入第一个匹配的聊天会话，输入框自动获得焦点！）',
      '2. 准备消息内容：使用 paste_text 将要发送的文字粘贴进聊天输入框（注意：真正按下回车发送消息给他人属于敏感操作，除非用户明确指令立即发送，否则粘贴进输入框后先向用户确认或通过 safetyGuard 审批）。'
    ].join('\n'),
    winPlaybook: [
      '【微信 Windows 黄金操控 SOP】：',
      '1. 调用 execute_gui_macro：focus_app: "WeChat" -> hotkey: "ctrl+f" -> wait_ms: 250 -> paste_text: "<联系人或群名>" -> wait_ms: 550 -> hotkey: "enter"。',
      '2. 进入会话后焦点自动位于输入框，使用 paste_text 粘贴内容。'
    ].join('\n'),
    builtin: true
  },
  {
    id: 'skill_feishu',
    appName: '飞书 / Lark',
    keywords: ['飞书', 'feishu', 'lark', '云文档', '多维表格'],
    icon: '🐦',
    summary: 'Cmd/Ctrl+K 全局跳转任意联系人、群组、云文档与工作台应用',
    macPlaybook: [
      '【飞书 macOS 黄金操控 SOP】：',
      '1. 调起并全局搜索：使用 execute_gui_macro 执行 focus_app: "Lark" (或 "Feishu") -> hotkey: "cmd+k" -> wait_ms: 300 -> paste_text: "<人名/群名/文档标题>" -> wait_ms: 600 -> hotkey: "enter"。',
      '2. 若是处理飞书网页版云文档/多维表格，优先使用 browser_control 在持久化受控浏览器中直接按 @b 语义节点操作。'
    ].join('\n'),
    winPlaybook: [
      '【飞书 Windows 黄金操控 SOP】：',
      '1. 使用 execute_gui_macro 执行 focus_app: "Feishu" -> hotkey: "ctrl+k" -> wait_ms: 300 -> paste_text: "<搜索词>" -> wait_ms: 600 -> hotkey: "enter"。'
    ].join('\n'),
    builtin: true
  },
  {
    id: 'skill_dingtalk',
    appName: '钉钉 (DingTalk)',
    keywords: ['钉钉', 'dingtalk'],
    icon: '⚡',
    summary: '全局搜索直达单聊、工作群与审批流',
    macPlaybook:
      '【钉钉 macOS SOP】：execute_gui_macro 执行 focus_app: "DingTalk" -> hotkey: "cmd+f" -> wait_ms: 300 -> paste_text: "<搜索目标>" -> wait_ms: 550 -> hotkey: "enter"。',
    winPlaybook:
      '【钉钉 Windows SOP】：execute_gui_macro 执行 focus_app: "DingTalk" -> hotkey: "ctrl+f" -> wait_ms: 300 -> paste_text: "<搜索目标>" -> wait_ms: 550 -> hotkey: "enter"。',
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
  platform: NodeJS.Platform = process.platform
): string {
  const all = [...BUILTIN_APP_SKILLS, ...customSkills];
  const lower = userPrompt.toLowerCase();

  const matched = all.filter((sk) =>
    sk.keywords.some((kw) => kw && lower.includes(kw.toLowerCase()))
  );

  if (matched.length === 0) return '';

  const blocks = matched.map((sk) => {
    const playbook = platform === 'win32' ? sk.winPlaybook : sk.macPlaybook;
    return `### ${sk.icon} 检测到目标软件技能包：《${sk.appName}》\n${playbook}`;
  });

  return `\n\n【⚡ 自动激活的高频软件专属快捷键技能包（请优先采用以下高手快捷键 SOP，避免盲目找图标）】：\n${blocks.join('\n\n')}`;
}
