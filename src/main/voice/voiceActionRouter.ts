import type { RealtimeScreenContext } from '../../shared/types';

export interface VoiceIntentClassification {
  mode: 'action' | 'conversation';
  reason: string;
  matchedCue?: string;
}

const SLASH_COMMAND_RE = /^\/[a-zA-Z0-9\u4e00-\u9fa5_-]+/;

const ACTION_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  {
    re: /(发微信|发个微信|微信给|微信上给|发消息给|告诉.{1,10}(一声|一下)|发邮件给|发封邮件|转发给|传给.{1,10}|把.{1,20}发给)/i,
    reason: 'communication_dispatch'
  },
  {
    re: /(调高|调低|调大|调小|增大|减小|静音|取消静音|开启|打开|关闭|切换).{0,8}(音量|亮度|深色模式|暗黑模式|浅色模式|免打扰|wifi|蓝牙|应用|浏览器|微信|访达|finder|备忘录|日历|音乐|钉钉|飞书|safari|chrome|vscode|cursor)/i,
    reason: 'os_or_app_control'
  },
  {
    re: /(帮我打开|打开一下|启动一下|关掉|退出|锁屏|截屏|截个图|定个?提醒|设个?提醒|提醒我|建个?日程|添加日程|记到备忘录|写进备忘录|新建待办|加个待办)/i,
    reason: 'os_agenda_control'
  },
  {
    re: /(点击|点一下|帮我点|按一下|按下|双击|右键|勾选|填入|输入文字|滚到|向下滚|向上滚|切换窗口).{0,18}(按钮|链接|图标|菜单|输入框|提交|发送|确认|导出|下载|保存|屏幕|上面|左边|右边)?/i,
    reason: 'desktop_gui_action'
  },
  {
    re: /(整理|归类|重命名|移动|复制|删除|打包|压缩|解压|汇总|合并|导出|保存到|存到|写入|生成.{0,8}(文件|表格|csv|excel|pdf|报告|图表|看板|仪表盘|计算器|交互|画布|幻灯片|ppt|代码|脚本))/i,
    reason: 'file_data_or_artifact_action'
  },
  {
    re: /(算一下总和|算个总和|统计一下|求和|做个对比表|画个图|画张图|跑一下|运行一下|执行一下|并行|多线程|分头调研|查一下.{1,24}(并发给|并保存|并导出|做成))/i,
    reason: 'compute_or_workflow_action'
  }
];

const PURE_CONVERSATION_OVERRIDE_RE =
  /^(这页|这个页面|当前屏幕|这段|这个报错|上面|这里)?(讲了什么|说了什么|什么意思|怎么回事|为什么|帮我解释|解释一下|翻译一下|概括一下|总结一下当前|给.{0,4}条建议|点评一下|润色一下|你觉得|怎么看)[？?！!。.]*$/i;

/**
 * Classify whether a spoken utterance in the Live Screen Companion should be
 * dispatched to the real tool-using AgentOrchestrator ('action') or answered
 * directly via the ultra-low-latency streaming co-read voice lane ('conversation').
 */
export function classifyVoiceUtterance(
  rawUtterance: string,
  _screenCtx?: RealtimeScreenContext
): VoiceIntentClassification {
  const text = (rawUtterance || '').trim();
  if (!text) {
    return { mode: 'conversation', reason: 'empty' };
  }

  if (SLASH_COMMAND_RE.test(text)) {
    return {
      mode: 'action',
      reason: 'slash_workflow',
      matchedCue: text.match(SLASH_COMMAND_RE)?.[0]
    };
  }

  if (PURE_CONVERSATION_OVERRIDE_RE.test(text)) {
    return { mode: 'conversation', reason: 'pure_screen_qa' };
  }

  for (const rule of ACTION_PATTERNS) {
    const m = text.match(rule.re);
    if (m) {
      return {
        mode: 'action',
        reason: rule.reason,
        matchedCue: m[0]
      };
    }
  }

  return { mode: 'conversation', reason: 'conversational_default' };
}

/**
 * Enrich a spoken action command with live screen context (foreground app, window title,
 * highlighted text, and trimmed Apple Vision OCR excerpt) so the AgentOrchestrator can
 * immediately act on on-screen content ("把屏幕上的报价单算总和发给老王").
 */
export function buildVoiceActionPrompt(
  rawUtterance: string,
  screenCtx?: RealtimeScreenContext
): string {
  const clean = (rawUtterance || '').trim();
  if (!screenCtx) return clean;
  if (SLASH_COMMAND_RE.test(clean)) return clean;

  const facts: string[] = [];
  if (screenCtx.appName || screenCtx.windowTitle) {
    facts.push(`前台窗口: ${[screenCtx.appName, screenCtx.windowTitle].filter(Boolean).join(' · ')}`);
  }
  if (screenCtx.selectedText && screenCtx.selectedText.trim()) {
    facts.push(`当前选中文本: ${screenCtx.selectedText.trim().slice(0, 420)}`);
  }
  if (screenCtx.ocrSummary && screenCtx.ocrSummary.trim()) {
    facts.push(`当前屏幕文字(OCR): ${screenCtx.ocrSummary.trim().slice(0, 900)}`);
  }

  if (facts.length === 0) return clean;

  return [
    clean,
    '',
    '【语音副驾驶实时屏幕上下文（仅供参考，优先完成用户口头指令）】',
    ...facts.map((f) => `- ${f}`)
  ].join('\n');
}

/**
 * Turn a possibly rich Markdown / code / table / artifact assistant reply into a
 * crisp, natural spoken Chinese summary suitable for macOS/Windows TTS playback.
 */
export function formatSpokenActionSummary(rawReply: string, maxChars = 160): string {
  const cleaned = (rawReply || '')
    .replace(/```[\s\S]*?```/g, '，详细结果已展示在屏幕上，')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\/(?:Users|Applications|System|tmp|var)\/[^\s，。！？,;)]+/g, '本地文件')
    .replace(/\|[-:\s|]+\|/g, ' ')
    .replace(/\|/g, '，')
    .replace(/[`*_~#>]+/g, ' ')
    .replace(/[✅⚡🎉📊🗂️🎙️🔊🧠👁️📎📥🌐⚠️🟡✨]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/([，。！？；])\1+/g, '$1')
    .trim();

  if (!cleaned) {
    return '操作已执行完成，请查看屏幕结果。';
  }
  if (cleaned.length <= maxChars) {
    return cleaned;
  }

  // Prefer cutting cleanly at the last sentence boundary within maxChars
  const slice = cleaned.slice(0, maxChars);
  const lastStop = Math.max(
    slice.lastIndexOf('。'),
    slice.lastIndexOf('！'),
    slice.lastIndexOf('？'),
    slice.lastIndexOf('；')
  );
  if (lastStop >= Math.floor(maxChars * 0.45)) {
    return `${slice.slice(0, lastStop + 1)} 完整详情请看屏幕。`;
  }
  return `${slice.trim()}，完整详情请看屏幕。`;
}
