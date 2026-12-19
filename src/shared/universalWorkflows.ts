import type { CustomSlashWorkflow, ProfileCard } from './types';

export const RESERVED_SLASH_COMMANDS = new Set([
  'goal',
  'plan',
  'skill',
  'search',
  'image',
  'research',
  'compact',
  'brief',
  'new'
]);

export const BUILTIN_SLASH_WORKFLOWS: CustomSlashWorkflow[] = [
  {
    id: 'wf_invoice_csv',
    command: '发票汇总',
    title: '发票 / 票据图片批量 OCR 汇表',
    description: '扫描文件夹中的发票、收据照片并提取日期/金额/税号，导出汇总 CSV',
    promptTemplate:
      '请使用 universal_file_pipeline 工具的 ocr_folder_to_csv 功能，扫描目录 {{args}}（如未指定路径则优先查找 ~/Downloads 或 ~/Desktop 中的发票/票据目录），批量 OCR 识别抬头、日期、金额与税号，生成汇总 CSV 文件并汇报总金额与识别清单。',
    icon: '🧾',
    builtin: true
  },
  {
    id: 'wf_organize_folder',
    command: '文件归类',
    title: '文件夹智能一键归类（可撤销）',
    description: '按文档/图片/表格/安装包/音视频自动分类整理目录，随时可撤销还原',
    promptTemplate:
      '请使用 universal_file_pipeline 工具的 batch_organize_folder 功能整理目录 {{args}}（如未指定则整理 ~/Downloads），按文件类型自动归类子文件夹，完成后汇报整理统计并提示用户随时可以撤销还原。',
    icon: '🗂️',
    builtin: true
  },
  {
    id: 'wf_meeting_wrap',
    command: '会后收尾',
    title: '会议录音转写 + 纪要与待办提取',
    description: '自动转写录音或整理会议笔记，提炼核心决议与 Action Items 并加入待办',
    promptTemplate:
      '请帮我完成会后收尾工作，补充材料如下：{{args}}\n步骤：1) 若包含本地音视频文件路径，先调用 universal_file_pipeline 的 transcribe_media 转写文字；2) 提炼会议主题、核心结论、风险点与待办事项（含负责人和截止时间）；3) 将属于我的待办事项加入个人待办清单；4) 输出一段适合直接粘贴发到微信/飞书群的精炼会后纪要。',
    icon: '🎙️',
    builtin: true
  },
  {
    id: 'wf_daily_report',
    command: '日报',
    title: '一键生成结构化工作日报',
    description: '结合今日待办、剪贴板记录和补充要点，生成简洁专业的工作日报',
    promptTemplate:
      '请结合我当前未完成和已处理的待办事项、上下文信息以及我补充的内容（{{args}}），整理一份简洁专业的工作日报：分为「今日完成」「进行中/待跟进」「明日计划」三段，语言干练可直接发给团队。',
    icon: '📝',
    builtin: true
  },
  {
    id: 'wf_web_to_table',
    command: '网页转表格',
    title: '当前网页内容结构化提取并导出 CSV',
    description: '读取当前浏览器打开的网页，提取列表/价格/参数并保存为桌面 CSV 表格',
    promptTemplate:
      '请读取我当前浏览器打开的网页（或指定链接/主题：{{args}}），提取页面中最核心的结构化条目（如名称、规格/属性、价格/数值、链接或备注），整理为清晰表格，并使用文件工具导出为 CSV 保存到 ~/Desktop 后回报文件路径。',
    icon: '📊',
    builtin: true
  },
  {
    id: 'wf_pdf_merge',
    command: '合并PDF',
    title: '多份 PDF 原生合并为单文件',
    description: '将指定多个 PDF 文件或目录内的 PDF 按顺序合并为一份 PDF',
    promptTemplate:
      '请使用 universal_file_pipeline 工具的 pdf_merge 功能，合并以下 PDF 文件或目录中的所有 PDF：{{args}}，完成后汇报输出路径、来源文件数和总页数。',
    icon: '📄',
    builtin: true
  },
  {
    id: 'wf_interactive_canvas',
    command: '交互看板',
    title: '现场定制交互式活画布（预算试算/多方案对比/甘特图）',
    description: '在对话内生成可点击筛选、滑块实时重算的安全沙箱交互微型应用',
    promptTemplate:
      '请调用 render_interactive_canvas 工具，围绕「{{args}}」生成一个精简可交互的离线 HTML 活画布（HTML 属性请用单引号，总长度控制在 15~25 行内，内含简洁对比表格或滑块实时重算，严禁外部脚本与网络请求），并用 2 句话说明亮点。',
    icon: '🎨',
    builtin: true
  },
  {
    id: 'wf_swarm_team',
    command: '团队并行',
    title: '多专家 DAG 并行军团（调研 + 分析 + 交付一体）',
    description: '把复杂目标自动拆解给多名并行专家分阶段协同执行并统一汇总交付',
    promptTemplate:
      '请调用 dispatch_subagents 工具，将以下复杂目标拆解为多阶段 DAG 并行专家团队协同完成：{{args}}\n编排要求：第 1 阶段派生 2~3 名并行专家（如 specialty="researcher" 各自负责不同竞品/信息源或本地知识库）；第 2 阶段派生 1 名汇总专家（specialty="analyst" 或 "writer"，通过 dependsOn 依赖第 1 阶段全部节点）完成数据对比计算、文档或交互式看板交付。完成后给我一份精炼总览。',
    icon: '🐝',
    builtin: true
  },
  {
    id: 'wf_meeting_minutes',
    command: '会议纪要',
    title: '音视频离线转写 + 结构化会议纪要与行动项同步',
    description: '自动读取指定或刚下载的录音/视频文件，离线转写并提炼决议、责任人、截止时间并同步待办',
    promptTemplate:
      '请先定位用户指定的音视频文件（如未给出明确路径，请先用 read_active_context 查找访达选中或 ~/Downloads 最近下载的 .m4a/.mp3/.wav/.mp4/.mov 文件），然后调用 media_transcribe_and_summarize（设置 syncTodos: true）离线转写并生成带时间戳的结构化会议纪要，最后给我提炼 3 点核心结论与行动项清单。补充要求：{{args}}',
    icon: '🎙️',
    builtin: true
  },
  {
    id: 'wf_contract_fill',
    command: '合同填表',
    title: 'Word / Excel 模板原排版保真填表',
    description: '扫描模板中的 {{占位符}} 并按原字体、表格样式和公式一键填充交付副本',
    promptTemplate:
      '请先调用 document_template_engine(action="inspect_placeholders") 扫描用户指定的 Word/Excel 模板占位符（如未提供路径则用 read_active_context 检查访达选中文件），再调用 document_template_engine(action="fill_template") 保真填充所有字段并交付新文件。用户补充信息：{{args}}',
    icon: '📝',
    builtin: true
  },
  {
    id: 'wf_batch_extract',
    command: '批量抽取',
    title: '多份 PDF / Word / 图片批量结构化抽取对比表',
    description: '批量从多份简历、报价单、合同或发票中抽取关键字段，自动生成 Excel 兼容 CSV 与对比表',
    promptTemplate:
      '请调用 document_template_engine(action="extract_structured_table") 批量抽取目标目录或选中文件中的关键结构化字段，输出 UTF-8 CSV 对比表与 Markdown 汇总；如数据适合可视化，可顺手用 render_interactive_canvas 生成交互对比看板。需求：{{args}}',
    icon: '📑',
    builtin: true
  },
  {
    id: 'wf_code_review',
    command: 'code-review',
    title: 'Codex 级独立代码 Diff 审查（按 P0/P1/P2 输出真实缺陷与行号）',
    description: '读取当前 Git 变更并执行静态安全预审与深度逻辑/并发/边界代码审查',
    promptTemplate:
      '请调用 verify_project(action="review_diff") 读取当前仓库的代码改动与静态预审结果，以严格独立审查者视角，仅列出真实存在的 Bug、安全漏洞、并发竞争或边界回归问题（按 P0 / P1 / P2 分级，附具体文件名与行号及修复建议，严禁空泛夸奖）。补充范围：{{args}}',
    icon: '🔍',
    builtin: true
  },
  {
    id: 'wf_verify_project',
    command: '项目验收',
    title: '自动类型检查 + 构建 + 单测闭环验证与自愈修复',
    description: '一键执行工作区全套工程检查，若发现报错自动定位修复并复验直至全绿',
    promptTemplate:
      '请调用 verify_project(action="verify") 自动执行当前项目的类型检查、构建与单测验证；若某项检查失败，请根据报错行用 apply_patch 精准修复后重新调用 verify_project 复验，直至全部通过。补充要求：{{args}}',
    icon: '✅',
    builtin: true
  }
];

export function normalizeSlashCommand(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/^\/+/, '')
    .replace(/\s+/g, '');
}

export function listAllSlashWorkflows(customWorkflows?: CustomSlashWorkflow[]): CustomSlashWorkflow[] {
  const custom = Array.isArray(customWorkflows) ? customWorkflows : [];
  const byCommand = new Map<string, CustomSlashWorkflow>();
  for (const wf of BUILTIN_SLASH_WORKFLOWS) {
    byCommand.set(normalizeSlashCommand(wf.command).toLowerCase(), wf);
  }
  for (const wf of custom) {
    const key = normalizeSlashCommand(wf.command).toLowerCase();
    if (!key || RESERVED_SLASH_COMMANDS.has(key)) continue;
    byCommand.set(key, {
      ...wf,
      command: normalizeSlashCommand(wf.command),
      builtin: false
    });
  }
  return Array.from(byCommand.values());
}

export interface ExpandedSlashResult {
  matched?: CustomSlashWorkflow;
  expandedPrompt: string;
  argsText: string;
}

export function expandSlashWorkflow(
  prompt: string,
  customWorkflows?: CustomSlashWorkflow[]
): ExpandedSlashResult {
  const trimmed = String(prompt || '').trim();
  if (!trimmed.startsWith('/')) {
    return { expandedPrompt: prompt, argsText: '' };
  }
  const m = trimmed.match(/^\/([^\s/]+)(?:\s+([\s\S]*))?$/);
  if (!m) {
    return { expandedPrompt: prompt, argsText: '' };
  }
  const cmd = normalizeSlashCommand(m[1]).toLowerCase();
  if (!cmd || RESERVED_SLASH_COMMANDS.has(cmd)) {
    return { expandedPrompt: prompt, argsText: '' };
  }
  const all = listAllSlashWorkflows(customWorkflows);
  const found = all.find((wf) => normalizeSlashCommand(wf.command).toLowerCase() === cmd);
  if (!found) {
    return { expandedPrompt: prompt, argsText: '' };
  }
  const argsText = (m[2] || '').trim();
  let expandedPrompt = found.promptTemplate.trim();
  if (expandedPrompt.includes('{{args}}')) {
    expandedPrompt = expandedPrompt.replace(/\{\{args\}\}/g, argsText || '（用户未额外指定，请根据上下文或默认目录智能处理）');
  } else if (argsText) {
    expandedPrompt = `${expandedPrompt}\n补充参数：${argsText}`;
  }
  return {
    matched: found,
    expandedPrompt,
    argsText
  };
}

const PROFILE_CARD_TRIGGER_RE =
  /填表|表单|填写|报销|开票|发票|抬头|税号|地址|收件|寄件|邮寄|快递|电话|手机|邮箱|邮件|写邮件|发邮件|自我介绍|签名|简介|公司|银行|账号|微信|简历|资料卡|常用资料|我的资料|联系方式|落款|回复客户|fill\s+form|invoice|address|profile|email|signature/i;

const CATEGORY_LABELS: Record<ProfileCard['category'], string> = {
  identity: '身份/简介',
  contact: '联系方式',
  address: '常用地址',
  invoice: '开票/公司信息',
  template: '常用话术/落款'
};

export function formatProfileCardsForPrompt(prompt: string, cards?: ProfileCard[]): string {
  const list = Array.isArray(cards) ? cards.filter((c) => c.label?.trim() && c.value?.trim()) : [];
  if (list.length === 0) return '';
  if (!PROFILE_CARD_TRIGGER_RE.test(prompt || '')) return '';

  const lines = list.slice(0, 16).map((c) => {
    const cat = CATEGORY_LABELS[c.category] || c.category;
    const warn = c.sensitive ? ' [⚠️敏感字段：外发或提交表单前必须先请用户确认]' : '';
    return `- [${cat}] ${c.label}: ${c.value}${warn}`;
  });
  return `\n【🪪 用户个人常用资料卡（可直接用于填表、开票、邮件落款、自我介绍与消息起草，无需反复向用户索要）】：\n${lines.join('\n')}`;
}
