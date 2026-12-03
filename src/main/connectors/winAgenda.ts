import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import ICAL from 'ical.js';
import type { PersonalAgenda, TodoItem } from '../../shared/types';

const exec = promisify(execFile);
const outlookRead = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$app = New-Object -ComObject Outlook.Application
$session = $app.GetNamespace('MAPI')
$start = [datetime]::Today
$end = $start.AddDays(1)
$appointments = $session.GetDefaultFolder(9).Items
$appointments.Sort('[Start]')
$appointments.IncludeRecurrences = $true
$range = $appointments.Restrict("[Start] < '" + $end.ToString('g') + "' AND [End] > '" + $start.ToString('g') + "'")
$events = @($range | Select-Object -First 50 | ForEach-Object {
  @{id=[string]$_.EntryID; title=[string]$_.Subject; start=$_.Start.ToUniversalTime().ToString('o'); end=$_.End.ToUniversalTime().ToString('o'); calendar='Outlook'}
})
$tasks = @($session.GetDefaultFolder(13).Items | Where-Object { -not $_.Complete -and $_.DueDate -lt $end } | Select-Object -First 30 | ForEach-Object {
  @{title=[string]$_.Subject; due=$_.DueDate.ToUniversalTime().ToString('o'); list='Outlook Tasks'}
})
@{events=$events; reminders=$tasks} | ConvertTo-Json -Depth 4 -Compress
`;

export function readIcsEvents(text: string, calendar: string, now: Date): NonNullable<PersonalAgenda['events']> {
  const component = new ICAL.Component(ICAL.parse(text));
  const addedZones: string[] = [];
  for (const definition of component.getAllSubcomponents('vtimezone')) {
    const name = definition.getFirstPropertyValue('tzid');
    if (typeof name !== 'string' || ICAL.TimezoneService.has(name)) continue;
    ICAL.TimezoneService.register(definition, name);
    addedZones.push(name);
  }
  try { return readCalendarComponent(component, calendar, now); }
  finally { for (const name of addedZones) ICAL.TimezoneService.remove(name); }
}

function readCalendarComponent(component: ICAL.Component, calendar: string, now: Date): NonNullable<PersonalAgenda['events']> {
  const begin = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const updates = component.getAllSubcomponents('vevent');
  const results: NonNullable<PersonalAgenda['events']> = [];
  for (const definition of updates) {
    const event = new ICAL.Event(definition);
    if (!event.startDate || event.isRecurrenceException() || String(definition.getFirstPropertyValue('status')).toUpperCase() === 'CANCELLED') continue;
    for (const exception of updates.filter((item) => item.getFirstPropertyValue('uid') === event.uid && item.hasProperty('recurrence-id'))) {
      event.relateException(new ICAL.Event(exception));
    }
    const add = (start: Date, end: Date) => {
      if (start < next && end > begin && Number.isFinite(start.getTime()) && Number.isFinite(end.getTime())) {
        results.push({ id: event.uid, title: event.summary || '未命名日程', start: start.toISOString(), end: end.toISOString(), calendar });
      }
    };
    if (!event.isRecurring()) { add(event.startDate.toJSDate(), event.endDate.toJSDate()); continue; }
    const iterator = event.iterator();
    for (let step = 0; step < 20_000 && results.length < 60; step++) {
      const time = iterator.next();
      if (!time || time.toJSDate() > next) break;
      const details = event.getOccurrenceDetails(time);
      if (String(details.item.component.getFirstPropertyValue('status')).toUpperCase() !== 'CANCELLED') {
        add(details.startDate.toJSDate(), details.endDate.toJSDate());
      }
    }
  }
  return results;
}

export class WinAgendaConnector {
  constructor(private directory: () => string, private todos: () => TodoItem[], private addTodo?: (title: string, dueAt?: number) => TodoItem) {}

  async list(options: { calendar: boolean; reminders: boolean; notes: boolean }, now = new Date()): Promise<PersonalAgenda> {
    const agenda: PersonalAgenda = { errors: [], ...(options.calendar ? { events: [] } : {}), ...(options.reminders ? { reminders: [] } : {}) };
    if (options.calendar || options.reminders) {
      const native = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(outlookRead, 'utf16le').toString('base64')],
        { windowsHide: true, timeout: 9000, maxBuffer: 250000 }).then(({ stdout }) => JSON.parse(stdout)).catch(() => undefined);
      if (agenda.events && native) agenda.events = Array.isArray(native.events) ? native.events : [];
      if (agenda.reminders && native) agenda.reminders = Array.isArray(native.reminders) ? native.reminders : [];
    }
    if (agenda.events) {
      const roots = new Set([this.directory(), path.join(homedir(), 'Documents', 'PetPilot')]);
      for (const root of roots) {
        let files;
        try { files = readdirSync(root, { withFileTypes: true }); } catch { continue; }
        for (const entry of files.filter((item) => item.isFile() && /\.ics$/i.test(item.name)).slice(0, 30)) {
          const file = path.join(root, entry.name);
          try {
            if (statSync(file).size <= 2_000_000) agenda.events.push(...readIcsEvents(readFileSync(file, 'utf8'), entry.name, now));
          } catch { agenda.errors.push(`无法读取日历 ${entry.name}。`); }
        }
      }
      agenda.events = agenda.events.sort((left, right) => left.start.localeCompare(right.start)).slice(0, 70);
    }
    if (agenda.reminders) {
      const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
      agenda.reminders.push(...this.todos().filter((item) => !item.done && item.dueAt && item.dueAt < end).slice(0, 50)
        .map((item) => ({ title: item.title, due: new Date(item.dueAt!).toISOString(), list: 'PetPilot 待办' })));
    }
    if (options.notes) agenda.errors.push('Windows 上可从工作区保存会议纪要文件。');
    return agenda;
  }

  create(action: 'event' | 'reminder' | 'note', input: Record<string, unknown>) {
    const title = String(input.title);
    if (action === 'reminder' && this.addTodo) {
      const item = this.addTodo(title, typeof input.due === 'string' ? Date.parse(input.due) : undefined);
      return { ok: true, id: item.id, title };
    }
    if (action !== 'event') throw new Error('此系统日程连接器只支持写入日历和待办。');
    if (typeof input.start !== 'string' || typeof input.end !== 'string' || Date.parse(input.end) <= Date.parse(input.start)) {
      throw new Error('请提供有效的日程开始与结束时间。');
    }
    const root = this.directory();
    mkdirSync(root, { recursive: true });
    const identity = randomUUID();
    const file = path.join(root, `PetPilot-${identity}.ics`);
    const calendar = new ICAL.Component('vcalendar');
    calendar.addPropertyWithValue('version', '2.0');
    calendar.addPropertyWithValue('prodid', '-//PetPilot//Personal Calendar//EN');
    const event = new ICAL.Event();
    event.uid = identity;
    event.summary = title;
    event.description = String(input.body ?? '');
    const time = (value: string) => ICAL.Time.fromDateTimeString(value.replace(/\.\d{3}Z$/, 'Z'));
    event.startDate = time(input.start);
    event.endDate = time(input.end);
    event.component.addPropertyWithValue('dtstamp', time(new Date().toISOString()));
    calendar.addSubcomponent(event.component);
    const temporary = `${file}.tmp`;
    writeFileSync(temporary, calendar.toString(), { flag: 'wx', mode: 0o600 });
    renameSync(temporary, file);
    return { ok: readFileSync(file, 'utf8').includes(identity), id: identity, title };
  }
}
