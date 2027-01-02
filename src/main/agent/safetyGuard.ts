import { isDocumentFormat, resolveOfficeOutputPath } from '../export/documentExporter';
import * as path from 'path';
import type { ApprovalPolicy, SandboxMode } from '../../shared/types';
import type { OSDriver } from '../drivers/osDriver';
import { evaluateExecPolicy } from './execPolicy';

export interface SafetyDecision {
  requiresApproval: boolean;
  denied?: boolean;
  riskLevel: 'low' | 'medium' | 'high';
  title: string;
  detail: string;
  rememberPrefix?: string;
  sandboxEscalation?: boolean;
}

export interface SafetyEvalOptions {
  currentCwd?: string;
  osDriver?: OSDriver;
  sandboxMode?: SandboxMode;
  approvalPolicy?: ApprovalPolicy;
  userHome?: string;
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

function tableNavigation(args: Record<string, unknown>): string {
  if (typeof args.pageCount === 'number' && args.pageCount > 1)
    return `将依次点击授权表格的“下一页”，核对全部 ${args.pageCount} 页。`;
  if (typeof args.rowCount === 'number') return `将滚动授权表格并核对全部 ${args.rowCount} 行。`;
  return '';
}

export async function evaluateToolSafety(
  toolName: string,
  args: Record<string, unknown>,
  workspaceDir: string,
  requireApprovalSetting: boolean,
  opts?: SafetyEvalOptions
): Promise<SafetyDecision> {
  const effectiveApprovalPolicy: ApprovalPolicy =
    opts?.approvalPolicy ?? (requireApprovalSetting ? 'on-request' : 'never');
  const effectiveSandboxMode: SandboxMode = opts?.sandboxMode ?? 'danger-full-access';
  const baseCwd = opts?.currentCwd || workspaceDir;

  // 1. Always enforce ExecPolicy (explicit deny rules apply even in `never` approval mode)
  if (toolName === 'run_shell') {
    const cmd = String(args.command || '').trim();
    const policyEval = evaluateExecPolicy(cmd, workspaceDir, {
      approvalPolicy: effectiveApprovalPolicy,
      userHome: opts?.userHome
    });
    if (policyEval.effect === 'deny') {
      return {
        requiresApproval: true,
        denied: true,
        riskLevel: 'high',
        title: 'ExecPolicy 拦截禁止命令',
        detail: `${policyEval.reason}\n命令：${cmd.slice(0, 180)}`
      };
    }
    if (policyEval.effect === 'prompt') {
      return {
        requiresApproval: true,
        riskLevel: policyEval.riskLevel === 'high' ? 'high' : 'medium',
        title: effectiveApprovalPolicy === 'untrusted' && policyEval.riskLevel !== 'high'
          ? '审批策略（untrusted）确认命令'
          : '终端敏感命令确认',
        detail: `${policyEval.reason}\n命令：${cmd.slice(0, 180)}`,
        rememberPrefix: policyEval.suggestedPrefix || undefined
      };
    }
  }

  // A preview withdrawn from a pending export must not inherit permission
  // to advance the page. The preview path cannot publish a file.
  if (toolName === 'preview_tab_table' && effectiveSandboxMode === 'read-only') {
    return {
      requiresApproval: true,
      denied: effectiveApprovalPolicy === 'never',
      riskLevel: 'medium',
      title: '允许继续读取表格？',
      detail: tableNavigation(args) + '仅在对话中预览，不会写入文件。'
    };
  }

  // 2. Enforce read-only sandbox guard on file mutation tools
  const undo = toolName === 'undo_last_action' && args.action === 'rollback';
  const isFileMutationTool =
    undo ||
    toolName === 'write_file' ||
    toolName === 'edit_file' ||
    toolName === 'apply_patch' ||
    (toolName === 'cad_drawing' && args.action !== 'inspect') ||
    toolName === 'export_office_document' ||
    (toolName === 'table_aggregate' && typeof args.outputPath === 'string' && Boolean(args.outputPath.trim())) ||
    (toolName === 'office_file' && (args.action === 'patch' || args.action === 'recalculate' || (typeof args.outputPath === 'string' && Boolean(args.outputPath.trim()))));

  if (effectiveSandboxMode === 'read-only' && isFileMutationTool) {
    if (effectiveApprovalPolicy === 'never') {
      return {
        requiresApproval: true,
        denied: true,
        riskLevel: 'high',
        title: '只读沙箱禁止文件写入',
        detail: `当前处于只读沙箱模式（read-only），不允许执行写入工具 ${toolName}。`,
        sandboxEscalation: true
      };
    }
    if (toolName === 'office_file' && args.action === 'patch' && typeof args.wordLocations === 'string') {
      return {
        requiresApproval: true, riskLevel: 'medium', sandboxEscalation: true,
        title: '允许另存 Word 修订稿？',
        detail: '将修改' + args.wordLocations + '。新建文件 ' + String(args.outputPath) + '，不覆盖已有文件。'
      };
    }
    if (toolName === 'cad_drawing') {
      return {
        requiresApproval: true, riskLevel: 'medium', sandboxEscalation: true,
        title: '允许本次另存 DWG 图纸？',
        detail: String(args.detail ?? '') + '将新建 ' + String(args.outputPath) + '，不覆盖已有文件。'
      };
    }
    if (toolName === 'export_office_document' && args.format === 'xlsx') {
      const file = resolveOfficeOutputPath(args.outputPath, 'xlsx', baseCwd);
      const paging = tableNavigation(args);
      const columns = Array.isArray(args.columns) && args.columns.length > 0 && args.columns.length <= 8 &&
        args.columns.every((name) => typeof name === 'string' && /^[\p{L}\p{N} _-]{1,48}$/u.test(name))
        ? '保留列为「' + args.columns.join('、') + '」。' : '';
      return {
        requiresApproval: true,
        riskLevel: 'medium',
        title: '允许本次保存 Excel 工作簿？',
        detail: `当前为只读模式。${paging}${columns}本次将新建文件 ${file}，不会覆盖已有文件。`,
        sandboxEscalation: true
      };
    }
    return {
      requiresApproval: true,
      riskLevel: 'medium',
      title: '只读沙箱写入提权确认',
      detail: `当前处于只读沙箱模式（read-only），工具 ${toolName} 请求写入工作区文件。批准将仅放行本次操作。`,
      sandboxEscalation: true
    };
  }

  if (effectiveApprovalPolicy === 'never') {
    return { requiresApproval: false, riskLevel: 'low', title: '', detail: '' };
  }

  if (undo) {
    return { requiresApproval: true, riskLevel: 'high', title: '确认撤销本会话中的变更', detail: '撤销会还原修改或移除新建的文件。' };
  }

  if (toolName === 'verified_im_send') {
    return { requiresApproval: true, riskLevel: 'medium', title: '确认对外发送', detail: String(args.summary) };
  }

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
      ((toolName === 'office_file' || toolName === 'cad_drawing') && typeof args.outputPath === 'string' && args.outputPath.trim())) {
    const targetPath = toolName === 'export_office_document' && isDocumentFormat(args.format)
      ? resolveOfficeOutputPath(args.outputPath, args.format, baseCwd)
      : path.resolve(baseCwd, String((toolName === 'office_file' || toolName === 'cad_drawing' || writesAggregate ? args.outputPath : args.path) || '').trim());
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
