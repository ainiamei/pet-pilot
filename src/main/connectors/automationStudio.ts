import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PersonalEventRule, ScheduledAutomation } from '../../shared/types';

export type ParsedAutomationDraft =
  | {
      kind: 'event_rule';
      rule: PersonalEventRule;
      summary: string;
    }
  | {
      kind: 'scheduled';
      automation: ScheduledAutomation;
      summary: string;
    };

function resolveKnownFolder(sentence: string, homeDir: string): string | undefined {
  // Explicit path ~/... or /Users/... or /tmp/...
  const explicit = sentence.match(/(~\/[^\s，。；,]+|\/(?:Users|Volumes|tmp|var|opt)\/[^\s，。；,]+)/);
  if (explicit?.[1]) {
    const raw = explicit[1].replace(/[”"'’）)]+$/, '');
    const expanded = raw.startsWith('~/') ? path.join(homeDir, raw.slice(2)) : raw;
    try {
      return fs.existsSync(expanded) ? fs.realpathSync(expanded) : expanded;
    } catch {
      return expanded;
    }
  }
  if (/下载目录|下载文件夹|downloads/i.test(sentence)) {
    const p = path.join(homeDir, 'Downloads');
    try {
      return fs.existsSync(p) ? fs.realpathSync(p) : p;
    } catch {
      return p;
    }
  }
  if (/桌面|desktop/i.test(sentence)) {
    const p = path.join(homeDir, 'Desktop');
    try {
      return fs.existsSync(p) ? fs.realpathSync(p) : p;
    } catch {
      return p;
    }
  }
  if (/文稿|文档目录|documents/i.test(sentence)) {
    const p = path.join(homeDir, 'Documents');
    try {
      return fs.existsSync(p) ? fs.realpathSync(p) : p;
    } catch {
      return p;
    }
  }
  return undefined;
}

function extractFileExtensions(sentence: string): string[] {
  const exts = new Set<string>();
  const matches = sentence.matchAll(/\b\.?(pdf|docx?|xlsx?|pptx?|csv|mp3|m4a|wav|mp4|mov|png|jpe?g|zip|md|txt)\b/gi);
  for (const m of matches) {
    exts.add(`.${m[1].toLowerCase()}`);
  }
  if (/表格|excel/i.test(sentence)) exts.add('.xlsx');
  if (/录音|音频/i.test(sentence)) {
    exts.add('.m4a');
    exts.add('.mp3');
    exts.add('.wav');
  }
  return [...exts];
}

function extractNamePattern(sentence: string): string | undefined {
  const cues: string[] = [];
  if (/发票|报销/i.test(sentence)) cues.push('发票', 'invoice');
  if (/合同|协议/i.test(sentence)) cues.push('合同', 'contract');
  if (/简历/i.test(sentence)) cues.push('简历', 'resume');
  if (/报价/i.test(sentence)) cues.push('报价', 'quote');
  if (/会议|录音/i.test(sentence)) cues.push('会议', 'meeting');
  return cues.length > 0 ? cues.join('|') : undefined;
}

function parseIntervalMinutes(sentence: string): { intervalMinutes: number; scheduleLabel: string } {
  const minMatch = sentence.match(/每(?:隔)?\s*(\d+)\s*分钟/);
  if (minMatch) {
    const n = Math.max(1, Number(minMatch[1]));
    return { intervalMinutes: n, scheduleLabel: `每 ${n} 分钟` };
  }
  const hourMatch = sentence.match(/每(?:隔)?\s*(\d+)\s*小时/);
  if (hourMatch) {
    const n = Math.max(1, Number(hourMatch[1]));
    return { intervalMinutes: n * 60, scheduleLabel: `每 ${n} 小时` };
  }
  if (/每小时/i.test(sentence)) {
    return { intervalMinutes: 60, scheduleLabel: '每小时' };
  }
  const dailyTime = sentence.match(/每天(?:早上|上午|中午|下午|晚上|晚间)?\s*(\d{1,2})(?:[:：点](\d{1,2}))?/);
  if (dailyTime) {
    let h = Number(dailyTime[1]);
    const m = dailyTime[2] ? Number(dailyTime[2]) : 0;
    if (/(?:下午|晚上|晚间)/.test(sentence) && h < 12) h += 12;
    const hh = String(Math.min(23, Math.max(0, h))).padStart(2, '0');
    const mm = String(Math.min(59, Math.max(0, m))).padStart(2, '0');
    return { intervalMinutes: 24 * 60, scheduleLabel: `每天 ${hh}:${mm}` };
  }
  if (/每天|每日/i.test(sentence)) {
    return { intervalMinutes: 24 * 60, scheduleLabel: '每天定时' };
  }
  if (/每周/i.test(sentence)) {
    return { intervalMinutes: 7 * 24 * 60, scheduleLabel: '每周定时' };
  }
  return { intervalMinutes: 60, scheduleLabel: '每 60 分钟' };
}

/**
 * Compile a single natural Chinese/English automation description into either an
 * event-driven PersonalEventRule (folder / webpage / calendar / mail) or a
 * recurring ScheduledAutomation.
 */
export function parseNaturalAutomationRule(
  rawSentence: string,
  opts?: { homeDir?: string; idSuffix?: string }
): ParsedAutomationDraft {
  const sentence = (rawSentence || '').trim();
  if (!sentence) {
    throw new Error('请用一句话描述你要创建的自动化规则。');
  }
  const homeDir = opts?.homeDir || os.homedir();
  const suffix = opts?.idSuffix || `${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;

  // 1. Webpage / API change watcher
  const urlMatch = sentence.match(/https?:\/\/[^\s，。；,]+/i);
  if (urlMatch && /(监控|监测|变化|更新|降价|上架|出现|提醒|watch)/i.test(sentence)) {
    const url = urlMatch[0].replace(/[”"'’）)]+$/, '');
    const kwMatch = sentence.match(/(?:包含|出现|关键词[：:]?\s*)[「“"']?([\u4e00-\u9fa5A-Za-z0-9_-]{2,20})[」”"']?/);
    const filterObj = kwMatch?.[1] ? { keyword: kwMatch[1] } : undefined;
    const rule: PersonalEventRule = {
      id: `evt_web_${suffix}`,
      source: 'webpage',
      target: url,
      argumentsJson: filterObj ? JSON.stringify(filterObj) : undefined,
      name: `网页监测：${sentence.slice(0, 24)}`,
      prompt: sentence,
      enabled: true,
      includeDetails: true
    };
    return {
      kind: 'event_rule',
      rule,
      summary: `🌐 已创建网页变化监听规则「${rule.name}」（目标：${url}）`
    };
  }

  // 2. Local folder file-arrival watcher
  const watchDir = resolveKnownFolder(sentence, homeDir);
  if (
    watchDir &&
    /(当|一旦|只要|监听|监控|出现新|新增|放入|落入|收到新).{0,24}(文件|pdf|发票|合同|简历|报价|录音|图片|表格|文档)/i.test(
      sentence
    )
  ) {
    const extensions = extractFileExtensions(sentence);
    const namePattern = extractNamePattern(sentence);
    const filterObj: Record<string, unknown> = {};
    if (extensions.length > 0) filterObj.extensions = extensions;
    if (namePattern) filterObj.namePattern = namePattern;

    const rule: PersonalEventRule = {
      id: `evt_dir_${suffix}`,
      source: 'folder',
      target: watchDir,
      argumentsJson: Object.keys(filterObj).length > 0 ? JSON.stringify(filterObj) : undefined,
      name: `目录监听：${path.basename(watchDir)}${extensions.length ? ` (${extensions.join('/')})` : ''}`,
      prompt: sentence,
      enabled: true,
      includeDetails: true
    };
    return {
      kind: 'event_rule',
      rule,
      summary: `📁 已创建文件夹事件规则「${rule.name}」（监听目录：${watchDir}${extensions.length ? `，后缀：${extensions.join(', ')}` : ''}${namePattern ? `，关键词：${namePattern}` : ''}）`
    };
  }

  // 3. Calendar / agenda trigger
  if (/(当日历|日历有新|新会议|新增日程|日程变动)/i.test(sentence)) {
    const rule: PersonalEventRule = {
      id: `evt_cal_${suffix}`,
      source: 'calendar',
      target: 'calendar',
      name: `日程触发：${sentence.slice(0, 24)}`,
      prompt: sentence,
      enabled: true,
      includeDetails: true
    };
    return {
      kind: 'event_rule',
      rule,
      summary: `📅 已创建日历事件触发规则「${rule.name}」`
    };
  }

  // 4. Default: Scheduled recurring automation
  const { intervalMinutes, scheduleLabel } = parseIntervalMinutes(sentence);
  const automation: ScheduledAutomation = {
    id: `auto_${suffix}`,
    name: `${scheduleLabel} · ${sentence.slice(0, 22)}`,
    prompt: sentence,
    intervalMinutes,
    enabled: true
  };
  return {
    kind: 'scheduled',
    automation,
    summary: `⏰ 已创建定时自动化规则「${automation.name}」（频率：${scheduleLabel} / 每 ${intervalMinutes} 分钟）`
  };
}
