import type { ChatQuickAction, CustomSlashWorkflow, ToolCallEntry } from '../../shared/types';
import { normalizeSlashCommand, RESERVED_SLASH_COMMANDS } from '../../shared/universalWorkflows';

const TRIVIAL_TOOLS = new Set(['update_plan', 'set_task_checks', 'memory_ops']);

function deriveCommandSlug(prompt: string): string {
  const cleaned = String(prompt || '')
    .replace(/^\[\/[^\]]+\]\s*/u, '')
    .replace(/^(?:请|帮我|麻烦|能不能|把|将|给|我要|我想)\s*/u, '')
    .replace(/[，。！？,.!?:：;；"'()（）【】\s]+/g, '')
    .trim();

  // Prefer concise 2~8 Chinese/alphanumeric label
  const short = cleaned.slice(0, 8);
  const candidate = normalizeSlashCommand(short);
  if (candidate && candidate.length >= 2 && !RESERVED_SLASH_COMMANDS.has(candidate.toLowerCase())) {
    return candidate;
  }
  return `流程_${Date.now().toString(36).slice(-4)}`;
}

export function distillWorkflowFromTurn(params: {
  prompt: string;
  toolCalls?: Array<Pick<ToolCallEntry, 'name' | 'status' | 'args'>>;
  existingWorkflows?: CustomSlashWorkflow[];
}): { workflow: CustomSlashWorkflow; quickAction: ChatQuickAction } | null {
  const rawPrompt = String(params.prompt || '').trim();
  if (!rawPrompt || rawPrompt.startsWith('/')) return null;

  const succeeded = (params.toolCalls || []).filter(
    (tc) => tc.status === 'done' && !TRIVIAL_TOOLS.has(tc.name)
  );
  const distinctTools = Array.from(new Set(succeeded.map((tc) => tc.name)));
  if (succeeded.length < 2 || distinctTools.length < 2) {
    return null;
  }

  let command = deriveCommandSlug(rawPrompt);
  const existingSet = new Set(
    (params.existingWorkflows || []).map((w) => normalizeSlashCommand(w.command).toLowerCase())
  );
  if (existingSet.has(command.toLowerCase())) {
    command = `${command}_${Date.now().toString(36).slice(-2)}`;
  }

  const stepsSummary = succeeded
    .slice(0, 6)
    .map((tc, idx) => {
      const action = tc.args && typeof tc.args.action === 'string' ? `.${tc.args.action}` : '';
      return `${idx + 1}) 调用 \`${tc.name}${action}\``;
    })
    .join(' → ');

  const title = rawPrompt.length > 26 ? `${rawPrompt.slice(0, 26)}…` : rawPrompt;
  const promptTemplate = [
    `请复现我常用的自动化工作流「${title}」，本次补充目标或参数：{{args}}`,
    `推荐沿用上次验证通过的工具链顺序：${stepsSummary}。`,
    '执行完成后汇报实际产出与核验结果。'
  ].join('\n');

  const workflow: CustomSlashWorkflow = {
    id: `wf_distilled_${Date.now().toString(36)}`,
    command,
    title,
    description: `由 ${succeeded.length} 步成功执行自动蒸馏（${distinctTools.join(' + ')}）`,
    promptTemplate,
    icon: '✨',
    builtin: false
  };

  const quickAction: ChatQuickAction = {
    id: `qa_save_wf_${workflow.id}`,
    label: `✨ 固化为 /${command} 工作流`,
    kind: 'save_workflow',
    workflowDraft: workflow
  };

  return { workflow, quickAction };
}

export function adviseSelfHealingFallback(
  failedToolName: string,
  errorText: string,
  _args?: Record<string, unknown>
): string {
  const err = String(errorText || '');
  if (/登录|验证码|captcha|2fa|扫码|密码|支付|payment|未授权|permission|tcc/i.test(err)) {
    return '【自愈建议】检测到登录/验证码/系统权限门禁，请勿盲目重试，直接调用 request_user_takeover 精准说明需要用户点击或授权的步骤，用户处理完后可原地续跑。';
  }
  if (failedToolName === 'desktop_app_control') {
    return '【自愈建议】原生无障碍控件操作受阻，请立即降级换路：优先改用 visual_screen_fallback({"action":"click_text_anchor","targetText":"..."}) 按屏幕上真实文字锚点点击，或使用 os_script 快捷键完成。';
  }
  if (failedToolName === 'browser_control') {
    return '【自愈建议】网页控件定位或交互失败，请先调用 browser_control({"action":"snapshot"}) 获取最新 @b 编号；如遇登录墙或外部真实网站，可建议用户使用「接管真实浏览器」或调用 request_user_takeover。';
  }
  if (
    ['read_file', 'office_file', 'universal_file_pipeline', 'table_aggregate'].includes(
      failedToolName
    ) &&
    /ENOENT|不存在|找不到|not found|no such file/i.test(err)
  ) {
    return '【自愈建议】目标文件路径未找到，请先调用 find_files 或 read_active_context 核实真实文件名与绝对路径后再继续，切勿猜测路径重试。';
  }
  if (failedToolName === 'code_interpreter') {
    return '【自愈建议】脚本报错，请根据上方错误栈修正代码逻辑或切换 language（node ↔ python）后重新执行一次。';
  }
  if (failedToolName === 'im_messenger') {
    return '【自愈建议】IM 通道发送受阻，请检查联系人名称是否存在歧义（可先列出候选给用户确认），或改用 visual_screen_fallback.click_text_anchor 辅助定位。';
  }
  return '';
}
