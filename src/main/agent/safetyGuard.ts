import { isDocumentFormat, resolveOfficeOutputPath } from '../export/documentExporter';
import * as path from 'path';
import type { OSDriver } from '../drivers/osDriver';

export interface SafetyDecision {
  requiresApproval: boolean;
  riskLevel: 'low' | 'medium' | 'high';
  title: string;
  detail: string;
}

export interface SafetyEvalOptions {
  currentCwd?: string;
  osDriver?: OSDriver;
}

const SENSITIVE_UI_KEYWORDS = [
  '支付',
  '付款',
  '确认支付',
  '立即支付',
  '立即购买',
  '提交订单',
  '转账',
  '汇款',
  '删除账号',
  '注销账号',
  '清空废纸篓',
  '清空回收站',
  '格式化',
  '抹掉',
  'pay now',
  'place order',
  'confirm payment',
  'delete account',
  'wire transfer'
];

const OUTBOUND_IM_APPS = [
  'wechat',
  '微信',
  'feishu',
  '飞书',
  'lark',
  'dingtalk',
  '钉钉',
  'mail',
  '邮件',
  'outlook',
  'telegram',
  'slack',
  'discord'
];

function isPathOutsideWorkspace(targetPath: string, workspaceDir: string): boolean {
  const normalizedRoot = path.resolve(workspaceDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(normalizedRoot, resolvedTarget);
  return Boolean(rel && (rel.startsWith('..') || path.isAbsolute(rel)));
}

export function containsSensitiveUiKeyword(text: string): string | undefined {
  const lower = text.toLowerCase();
  return SENSITIVE_UI_KEYWORDS.find((kw) => lower.includes(kw));
}

export async function evaluateToolSafety(
  toolName: string,
  args: Record<string, unknown>,
  workspaceDir: string,
  requireApprovalSetting: boolean,
  opts?: SafetyEvalOptions
): Promise<SafetyDecision> {
  if (!requireApprovalSetting) {
    return { requiresApproval: false, riskLevel: 'low', title: '', detail: '' };
  }

  const baseCwd = opts?.currentCwd || workspaceDir;

  if (toolName === 'wechat_send') {
    return { requiresApproval: true, riskLevel: 'medium', title: '确认微信消息',
      detail: `收件人 ${String(args.recipient)}\n消息 ${String(args.text)}` };
  }

  if (toolName === 'im_messenger' && args.action === 'send_file') {
    return {
      requiresApproval: true,
      riskLevel: 'medium',
      title: '确认发送即时通讯文件',
      detail: `应用: ${String(args.app || 'wechat')} · 收件人: ${String(args.recipient || '')}\n文件: ${String(args.filePath || '')}`
    };
  }

  if (toolName === 'run_shell') {
    const cmd = String(args.command || '').trim();
    const lower = cmd.toLowerCase();
    const highImpactKeywords = [
      'sudo ',
      'shutdown',
      'reboot',
      'git push --force',
      'git push -f',
      'git reset --hard',
      'diskutil',
      'rm -rf /',
      'rm -rf ~',
      'mkfs',
      'csrutil'
    ];
    if (highImpactKeywords.some((kw) => lower.includes(kw))) {
      return {
        requiresApproval: true,
        riskLevel: 'high',
        title: '终端敏感命令确认',
        detail: `即将执行高影响命令：${cmd.slice(0, 140)}`
      };
    }
  }

  if (toolName === 'os_script') {
    const script = String(args.script || '').trim();
    const lower = script.toLowerCase();
    const riskyScriptPatterns = [
      'do shell script',
      'invoke-expression',
      'remove-item ',
      'empty trash',
      'empty the trash',
      'delete every ',
      'delete note',
      'delete message',
      'send ',
      'shutdown',
      'restart'
    ];
    const hitUi = containsSensitiveUiKeyword(script);
    if (hitUi || riskyScriptPatterns.some((kw) => lower.includes(kw))) {
      return {
        requiresApproval: true,
        riskLevel: 'high',
        title: '系统脚本敏感动作确认',
        detail: `系统脚本包含敏感操作或外部发送指令：${script.slice(0, 140)}`
      };
    }
  }

  if (toolName === 'replay_recorded_skill') {
    return { requiresApproval: true, riskLevel: 'medium', title: '确认运行录制技能', detail: `技能 ${String(args.id ?? '')}` };
  }
  if (toolName === 'personal_mail' && args.action === 'create_draft') {
    return { requiresApproval: true, riskLevel: 'medium', title: '确认保存邮件草稿', detail: `主题 ${String(args.subject ?? '').slice(0, 250)}\n收件人 ${String(args.to ?? '').slice(0, 250) || '未填写'}` };
  }
  if (toolName === 'personal_agenda' && ['event', 'reminder', 'note'].includes(String(args.action))) {
    return {
      requiresApproval: true, riskLevel: 'medium', title: '确认创建 macOS 个人日程或备忘录',
      detail: [args.title, args.start, args.end, args.due].filter(Boolean).map(String).join(' · ').slice(0, 240)
    };
  }

  if (toolName === 'execute_gui_macro') {
    const app = String(args.app || '').toLowerCase();
    const steps = Array.isArray(args.steps) ? (args.steps as Array<{ kind?: string; value?: string }>) : [];
    const joinedValues = steps.map((s) => String(s?.value || '')).join(' ');
    const hitKw = containsSensitiveUiKeyword(joinedValues);
    if (hitKw) {
      return {
        requiresApproval: true,
        riskLevel: 'high',
        title: '快捷键宏敏感词确认',
        detail: `快捷键连招涉及敏感操作「${hitKw}」`
      };
    }

    // Detect outbound message submission in IM/Mail apps:
    // Allow 1st search jump (cmd+f / cmd+k -> paste -> enter), but require approval if a subsequent paste/type is followed by enter!
    const isImApp = OUTBOUND_IM_APPS.some((a) => app.includes(a)) ||
      steps.some((s) => s?.kind === 'focus_app' && OUTBOUND_IM_APPS.some((a) => String(s.value || '').toLowerCase().includes(a)));
    if (isImApp) {
      let inSearchJump = false;
      for (let i = 0; i < steps.length; i++) {
        const st = steps[i];
        const k = String(st?.kind || '');
        const v = String(st?.value || '').toLowerCase();
        if (k === 'hotkey' && (v.includes('+f') || v.includes('+k'))) {
          inSearchJump = true;
          continue;
        }
        if ((k === 'paste_text' || k === 'type_text') && !inSearchJump) {
          const hasSubmitAfter = steps.slice(i + 1).some((nx) => {
            const nk = String(nx?.kind || '');
            const nv = String(nx?.value || '').toLowerCase();
            return nk === 'hotkey' && (nv === 'enter' || nv === 'return' || nv.endsWith('+enter') || nv.endsWith('+return'));
          });
          if (hasSubmitAfter) {
            return {
              requiresApproval: true,
              riskLevel: 'high',
              title: '对外发送消息确认',
              detail: `准备向「${args.app || '通讯软件'}」直接回车发送消息：「${String(st.value || '').slice(0, 80)}」`
            };
          }
        }
        if (k === 'hotkey' && (v === 'enter' || v === 'return')) {
          inSearchJump = false;
        }
      }
    }
  }

  const writesAggregate = toolName === 'table_aggregate' && typeof args.outputPath === 'string' && args.outputPath.trim();
  if (toolName === 'write_file' || toolName === 'edit_file' || toolName === 'export_office_document' || writesAggregate ||
      (toolName === 'office_file' && typeof args.outputPath === 'string' && args.outputPath.trim())) {
    const targetPath = toolName === 'export_office_document' && isDocumentFormat(args.format)
      ? resolveOfficeOutputPath(args.outputPath, args.format, baseCwd)
      : path.resolve(baseCwd, String((toolName === 'office_file' || writesAggregate ? args.outputPath : args.path) || '').trim());
    if (isPathOutsideWorkspace(targetPath, workspaceDir)) {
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
    const target = [args.selector, args.target, args.text, args.value, args.option]
      .filter(Boolean)
      .map(String)
      .join(' ');
    const hitKw = containsSensitiveUiKeyword(target);
    if (hitKw) {
      return {
        requiresApproval: true,
        riskLevel: 'high',
        title: '敏感界面交互确认',
        detail: `助手准备操作敏感控件（命中「${hitKw}」）：${target.slice(0, 100)}`
      };
    }

    // Live pre-click coordinate hit-testing via OS Accessibility / UIAutomation!
    if (
      toolName === 'visual_screen_fallback' &&
      opts?.osDriver &&
      ['click_xy', 'double_click_xy', 'triple_click_xy', 'drag_path'].includes(String(args.action)) &&
      typeof args.x === 'number' &&
      typeof args.y === 'number' &&
      args.coordSpace !== 'normalized_1000'
    ) {
      const hit = await opts.osDriver.inspectElementAtPoint(args.x, args.y);
      if (hit.ok && (hit.label || hit.value)) {
        const desc = `${hit.label || ''} ${hit.value || ''}`.trim();
        const coordHit = containsSensitiveUiKeyword(desc);
        if (coordHit) {
          return {
            requiresApproval: true,
            riskLevel: 'high',
            title: '屏幕敏感按钮点击确认',
            detail: `坐标 (${Math.round(args.x)}, ${Math.round(args.y)}) 处检测到「${hit.app || ''}」敏感控件：「${desc.slice(0, 80)}」`
          };
        }
      }
    }
  }

  return { requiresApproval: false, riskLevel: 'low', title: '', detail: '' };
}
