import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { MorningBriefAction, MorningBriefSettings, PersonalAgenda } from '../../shared/types';
import type { OSDriver } from '../drivers/osDriver';
import type { WinAgendaConnector } from './winAgenda';

const exec = promisify(execFile);
export const defaultMorningBrief: MorningBriefSettings = {
  enabled: false, time: '08:30', calendar: true, reminders: true, notes: false
};

const notesScript = `function run(argv) {
  const input = JSON.parse(argv[0]);
  const app = Application('Notes');
  if (input.action === 'read_note') {
    const note = app.notes.byId(input.id);
    return JSON.stringify({ id: note.id(), title: note.name(), body: String(note.plaintext()).slice(0, 12000) });
  }
  if (input.action === 'note') {
    const escape = value => String(value || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\\n/g, '<br>');
    const html = '<h1>' + escape(input.title) + '</h1><p>' + escape(input.body) + '</p>';
    const folder = app.defaultAccount().defaultFolder();
    const note = app.Note({ name: input.title, body: html || '<br>' });
    folder.notes.push(note);
    const id = note.id();
    const title = app.notes.byId(id).name();
    return JSON.stringify({ ok: Boolean(id && title === input.title), id, title });
  }
  return JSON.stringify(app.notes().map((note) => {
    try { return { id: note.id(), title: note.name(), folder: note.container().name(), modified: new Date(note.modificationDate()).toISOString() }; }
    catch (_) { return null; }
  }).filter(Boolean).sort((a,b) => b.modified.localeCompare(a.modified)).slice(0, 8));
}`;

export class PersonalAgendaConnector {
  constructor(private driver: OSDriver, private windows?: WinAgendaConnector) {}

  async list(options: { calendar: boolean; reminders: boolean; notes: boolean; ask?: boolean }): Promise<PersonalAgenda> {
    if (process.platform === 'win32' && this.windows) return this.windows.list(options);
    if (process.platform !== 'darwin') return { errors: ['原生日历、提醒事项与备忘录连接器仅在 macOS 可用。'] };
    const agenda: PersonalAgenda = { errors: [] };
    if (options.calendar || options.reminders) {
      const native = await this.driver.personalAgenda({ action: 'list', ...options }).catch(() => ({ ok: false, error: '日程读取失败。' }));
      if (native.ok) Object.assign(agenda, native);
      else agenda.errors.push(native.error ?? '日程读取失败。');
    }
    if (options.notes) {
      try { agenda.notes = await this.notes({ action: 'list' }); }
      catch { agenda.errors.push('备忘录读取失败，请检查 macOS 自动化权限。'); }
    }
    return agenda;
  }

  async create(action: 'event' | 'reminder' | 'note', args: Record<string, unknown>) {
    const title = String(args.title ?? '').trim().slice(0, 180);
    const body = String(args.body ?? '').slice(0, 20000);
    if (!title) throw new Error('请输入要创建的标题。');
    const input: Record<string, unknown> = { action, title, body, ask: false };
    for (const key of ['start', 'end', 'due']) {
      const value = args[key];
      if (value === undefined) continue;
      if (typeof value !== 'string' || !/^.+(?:[zZ]|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) {
        throw new Error('日期必须包含完整时间和时区，例如 2026-12-02T09:00:00+08:00。');
      }
      input[key] = new Date(value).toISOString();
    }
    if (process.platform === 'win32' && this.windows) {
      const result = this.windows.create(action, input);
      if (!result.ok) throw new Error('无法核验写入，请查看日历文件。');
      return result;
    }
    if (process.platform !== 'darwin') throw new Error('当前平台没有个人日程写入连接器。');
    const result = action === 'note' ? await this.notes(input) : await this.driver.personalAgenda(input);
    if (!result.ok) throw new Error(result.error || '无法核验是否已创建，请先刷新原生应用。');
    return result;
  }

  async readNote(id: unknown) {
    if (process.platform !== 'darwin' || typeof id !== 'string' || !id.trim() || id.length > 600) {
      throw new Error('请提供 macOS 连接器刚刚返回的备忘录 ID。');
    }
    return this.notes({ action: 'read_note', id });
  }

  private async notes(input: Record<string, unknown>) {
    const { stdout } = await exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', notesScript, JSON.stringify(input)],
      { timeout: 45000, maxBuffer: 500000 });
    return JSON.parse(stdout);
  }
}

export function isMorningBriefDue(config: MorningBriefSettings, now: Date) {
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((value) => String(value).padStart(2, '0')).join('-');
  const time = [now.getHours(), now.getMinutes()].map((value) => String(value).padStart(2, '0')).join(':');
  return config.enabled && config.lastDate !== date && time >= config.time ? date : undefined;
}

export function formatMorningBrief(agenda: PersonalAgenda, now = new Date()): string {
  const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  const lines = [`# 晨间简报 · ${now.toLocaleDateString('zh-CN')}`];
  if (agenda.events) lines.push('## 今日日历', ...agenda.events.map((event) =>
    `- ${clock.format(new Date(event.start))} ${event.title}（${event.calendar}）`), ...(agenda.events.length ? [] : ['今天没有日历事件。']));
  const conflicts = calendarConflicts(agenda.events ?? []);
  if (conflicts.length) lines.push('## 日程冲突', ...conflicts.map(({ start, end, titles }) =>
    `- **${clock.format(start)}–${clock.format(end)}** ${titles.join(' / ')}`));
  if (agenda.reminders) lines.push('## 待处理提醒', ...agenda.reminders.map((item) =>
    `- ${item.title}（${item.list}）`), ...(agenda.reminders.length ? [] : ['没有今天到期或逾期的提醒。']));
  if (agenda.notes) lines.push('## 最近备忘录', ...agenda.notes.map((item) => `- ${item.title}（${item.folder}）`),
    ...(agenda.notes.length ? [] : ['没有最近备忘录。']));
  if (agenda.mail) lines.push('## 未读邮件', ...agenda.mail.map((item) => `- ${item.subject || '无主题'}（${item.from}）`),
    ...(agenda.mail.length ? [] : ['没有未读邮件。']));
  if (agenda.errors.length) lines.push('## 连接状态', ...agenda.errors.map((text) => `- ${text}`));
  return lines.join('\n\n');
}

function calendarConflicts(events: NonNullable<PersonalAgenda['events']>) {
  const sorted = events.map((event) => ({ ...event, begin: Date.parse(event.start), finish: Date.parse(event.end) }))
    .filter((event) => event.finish > event.begin).sort((a, b) => a.begin - b.begin);
  return sorted.flatMap((first, index) => sorted.slice(index + 1).filter((second) => second.begin < first.finish &&
    (first.id !== second.id || !first.id)).map((second) => ({
    start: second.begin, end: Math.min(first.finish, second.finish), titles: [first.title, second.title]
  }))).slice(0, 20);
}

export function morningBriefActions(agenda: PersonalAgenda, now = new Date(), nativeNotes = true): MorningBriefAction[] {
  const start = now.getTime();
  const actions = (agenda.events ?? []).filter((entry) => Date.parse(entry.start) > start &&
    Date.parse(entry.start) - start <= 7_200_000 && !agenda.notes?.some((note) => note.title.includes(entry.title)))
    .slice(0, 4).map((entry, index) => ({ id: `meeting-${entry.id ?? index}`, label: `创建会前纪要 · ${entry.title}`,
      prompt: `请为日程 ${JSON.stringify({ title: entry.title, start: entry.start })} 创建会前纪要${nativeNotes ? '备忘录' : '文件'}，包含议题、资料和待决策事项三个空白区域。` }));
  if (agenda.mail?.length) actions.push({ id: 'unread-mail', label: '总结隔夜重要未读邮件',
    prompt: '请用邮件连接器读取最近未读邮件，总结昨晚至今值得优先回复的事项和截止时间。保留对应的发件人与主题。' });
  return actions;
}
