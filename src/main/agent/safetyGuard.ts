import * as path from 'path';

export interface SafetyDecision {
  requiresApproval: boolean;
  riskLevel: 'low' | 'medium' | 'high';
  title: string;
  detail: string;
}

export function evaluateToolSafety(
  toolName: string,
  args: Record<string, unknown>,
  workspaceDir: string,
  requireApprovalSetting: boolean
): SafetyDecision {
  if (!requireApprovalSetting) {
    return { requiresApproval: false, riskLevel: 'low', title: '', detail: '' };
  }

  if (toolName === 'run_shell') {
    const cmd = String(args.command || '').trim();
    const highImpactKeywords = ['sudo ', 'shutdown', 'reboot', 'git push --force', 'diskutil'];
    if (highImpactKeywords.some((kw) => cmd.toLowerCase().includes(kw))) {
      return {
        requiresApproval: true,
        riskLevel: 'high',
        title: '终端敏感命令确认',
        detail: `即将执行命令：${cmd.slice(0, 120)}`
      };
    }
  }

  if (toolName === 'write_file' || toolName === 'edit_file') {
    const targetPath = path.resolve(workspaceDir, String(args.path || ''));
    const normalizedRoot = path.resolve(workspaceDir);
    if (!targetPath.startsWith(normalizedRoot)) {
      return {
        requiresApproval: true,
        riskLevel: 'medium',
        title: '工作区外文件写入确认',
        detail: `目标路径位于当前工作区之外：${targetPath}`
      };
    }
  }

  if (
    toolName === 'desktop_app_control' ||
    toolName === 'browser_control' ||
    toolName === 'visual_screen_fallback'
  ) {
    const target = String(args.selector || args.target || args.text || args.value || '').toLowerCase();
    const sensitiveActions = ['支付', '付款', '转账', '提交订单', '删除账号'];
    if (sensitiveActions.some((w) => target.includes(w))) {
      return {
        requiresApproval: true,
        riskLevel: 'high',
        title: '敏感界面交互确认',
        detail: `助手准备操作敏感控件：${target}`
      };
    }
  }

  return { requiresApproval: false, riskLevel: 'low', title: '', detail: '' };
}
