import { createHash } from 'node:crypto';
import { realpath } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { PersonalAgenda, PersonalEventRule } from '../../shared/types';

interface Item { id: string; version: string; context: string; sourceFile?: string; }
type Snapshot = { config: string; items: Record<string, string> };
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const brief = (data: unknown) => JSON.stringify(data).slice(0, 4000);
// Use the same path resolver as realpathSync when saving a rule. The native resolver can return a different Windows path spelling.
const resolveRuleTarget = promisify(realpath);

export function mailboxItems(input: unknown, details: boolean): Item[] {
  const record = input && typeof input === 'object' ? input as Record<string, unknown> : undefined;
  const entries = Array.isArray(input) ? input : ['messages', 'items', 'results', 'emails', 'threads', 'data']
    .map((key) => record?.[key]).find(Array.isArray);
  if (!Array.isArray(entries)) throw new Error('邮件工具需要返回包含稳定消息 ID 的列表。');
  return entries.slice(0, 100).flatMap((entry) => {
    const id = entry?.id ?? entry?.messageId ?? entry?.threadId;
    if (typeof id !== 'string' || !id.trim()) return [];
    return [{ id, version: id, context: brief(details ? { subject: entry.subject, from: entry.from ?? entry.sender,
      date: entry.date ?? entry.receivedDateTime, snippet: entry.snippet ?? entry.preview ?? entry.bodyPreview } : { event: '新邮件' }) }];
  });
}

export class PersonalEvents {
  private timer?: ReturnType<typeof setInterval>;
  private reading = false;
  private snapshots?: Record<string, Snapshot>;
  private errors = new Map<string, string>();

  constructor(private file: string, private deps: {
    rules: () => PersonalEventRule[];
    agenda: () => Promise<PersonalAgenda>;
    mail: (id: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
    enqueue: (rule: PersonalEventRule, key: string, context: string, sourceFile?: string) => void;
  }) {}

  start() { this.timer ??= setInterval(() => void this.scan().catch(() => {}), 15000); }
  close() { clearInterval(this.timer); this.timer = undefined; }
  statuses() { return Object.fromEntries(this.errors); }

  async scan() {
    if (this.reading) return;
    this.reading = true;
    try {
      const snapshots = this.snapshots ??= JSON.parse(await fs.readFile(this.file, 'utf8').catch((error) => {
        if (error.code === 'ENOENT') return '{}';
        throw error;
      }));
      const rules = this.deps.rules().filter((item) => item.enabled);
      let dirty = false;
      for (const id of Object.keys(snapshots)) if (!rules.some((rule) => rule.id === id)) { delete snapshots[id]; this.errors.delete(id); dirty = true; }
      for (const rule of rules) {
        const encoded = JSON.stringify(rule);
        const config = digest(encoded);
        try {
          const items = await this.read(rule);
          if (!this.deps.rules().some((current) => JSON.stringify(current) === encoded)) continue;
          const previous = snapshots[rule.id];
          const snapshot = Object.fromEntries(items.map((item) => [digest(item.id), digest(item.version)]));
          if (previous?.config === config) {
            for (const item of items) {
              const id = digest(item.id);
              const version = digest(item.version);
              if (previous.items[id] === version) continue;
              this.deps.enqueue(rule, `event:${rule.id}:${id}:${version}`, `${rule.name} · ${item.context}`, item.sourceFile);
            }
          }
          if (JSON.stringify(previous) !== JSON.stringify({ config, items: snapshot })) dirty = true;
          snapshots[rule.id] = { config, items: snapshot };
          this.errors.delete(rule.id);
        } catch (error) { this.errors.set(rule.id, (error as Error).message.slice(0, 180)); }
      }
      if (dirty) {
        await fs.mkdir(path.dirname(this.file), { recursive: true });
        const temporary = this.file + '.tmp';
        await fs.writeFile(temporary, JSON.stringify(snapshots), { mode: 0o600 });
        await fs.rename(temporary, this.file);
      }
    } finally { this.reading = false; }
  }

  private async read(rule: PersonalEventRule): Promise<Item[]> {
    if (rule.source === 'mail') {
      return mailboxItems(await this.deps.mail(rule.target, JSON.parse(rule.argumentsJson || '{}'), AbortSignal.timeout(16000)), rule.includeDetails);
    }
    if (rule.source === 'calendar') {
      const agenda = await this.deps.agenda();
      if (!agenda.events) throw new Error('日历读取失败，请检查系统授权。');
      return agenda.events.map((event) => ({ id: event.id || JSON.stringify([event.calendar, event.title, event.start]),
        version: JSON.stringify(event), context: brief(rule.includeDetails ? event : { event: '日程变化' }) }));
    }
    if (await resolveRuleTarget(rule.target) !== rule.target) throw new Error('授权目录已变化，请重新选择。');
    const entries = await fs.readdir(rule.target, { withFileTypes: true });
    if (entries.length > 1000) throw new Error('请选择少于 1000 个条目的直接目录。');
    const items: Item[] = [];
    for (const file of entries.filter((entry) => entry.isFile() && !entry.name.startsWith('.'))) {
      const info = await fs.lstat(path.join(rule.target, file.name), { bigint: true }).catch(() => undefined);
      if (!info?.isFile()) continue;
      items.push({ id: file.name, version: [info.ino, info.size, info.mtimeNs].join('/'),
        context: brief(rule.includeDetails ? { name: file.name, updated: new Date(Number(info.mtimeMs)).toISOString() } : { event: '文件更新' }),
        sourceFile: rule.includeDetails && info.size <= 25_000_000n ? path.join(rule.target, file.name) : undefined });
    }
    return items;
  }
}
