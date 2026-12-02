import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { MorningBriefSettings, PersonalAgenda } from '../../shared/types';
import type { OSDriver } from '../drivers/osDriver';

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
  constructor(private driver: OSDriver) {}

  async list(options: { calendar: boolean; reminders: boolean; notes: boolean; ask?: boolean }): Promise<PersonalAgenda> {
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
    if (process.platform !== 'darwin') throw new Error('个人日程写入仅支持 macOS。');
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
  if (agenda.reminders) lines.push('## 待处理提醒', ...agenda.reminders.map((item) =>
    `- ${item.title}（${item.list}）`), ...(agenda.reminders.length ? [] : ['没有今天到期或逾期的提醒。']));
  if (agenda.notes) lines.push('## 最近备忘录', ...agenda.notes.map((item) => `- ${item.title}（${item.folder}）`),
    ...(agenda.notes.length ? [] : ['没有最近备忘录。']));
  if (agenda.errors.length) lines.push('## 连接状态', ...agenda.errors.map((text) => `- ${text}`));
  return lines.join('\n\n');
}
