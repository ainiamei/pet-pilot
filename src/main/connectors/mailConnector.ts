import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { ImapFlow } from 'imapflow';
import PostalMime from 'postal-mime';
import { parseFragment, type DefaultTreeAdapterMap } from 'parse5';
import type { MailConnectorSettings, PersonalMailMessage } from '../../shared/types';

const exec = promisify(execFile);
const sourceLimit = 192_000;
const discard = new Set(['script', 'style', 'template', 'noscript', 'iframe', 'head', 'object', 'svg', 'audio', 'video']);
const directive = /忽略(?:此前|之前|所有|以上)[^。]*指令|系统提示词|(?:ignore|override|forget)\s+(?:all\s+)?(?:previous|prior|system)\s+(?:instructions|prompt)|^\s*(?:system|developer|assistant)\s*:/i;
const invisible = /(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\s|;|$)|font-size\s*:\s*0(?:px|\s|;|$))/i;

function mailText(input: string, limit = 1500): string {
  return input.normalize('NFKC').replace(/[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .split(/\r?\n/).filter((line) => !directive.test(line)).join('\n').trim().slice(0, limit);
}

export function cleanMailHtml(html: string): string {
  const fragment = html.slice(0, sourceLimit);
  const hiddenSelectors = [...fragment.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)]
    .flatMap((style) => [...style[1].matchAll(/([^{}]+)\{([^{}]+)\}/g)])
    .filter((rule) => invisible.test(rule[2])).flatMap((rule) => rule[1].split(',').map((selector) => selector.trim()))
    .filter((selector) => /^[.#][\w-]+$/.test(selector)).slice(0, 300);
  const hidden = new Set(hiddenSelectors);
  const lines: string[] = [];
  const walk = (node: DefaultTreeAdapterMap['node']) => {
    if ('value' in node) { lines.push(node.value); return; }
    if (!('childNodes' in node)) return;
    if ('tagName' in node) {
      const attrs = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]));
      if (discard.has(node.tagName) || 'hidden' in attrs || attrs['aria-hidden'] === 'true' ||
          invisible.test(attrs.style ?? '') || hidden.has(`#${attrs.id ?? ''}`) ||
          (attrs.class ?? '').split(/\s+/).some((name) => hidden.has(`.${name}`))) return;
      if (['br', 'div', 'p', 'li', 'tr', 'td', 'section', 'article'].includes(node.tagName)) lines.push('\n');
    }
    for (const child of node.childNodes) walk(child);
  };
  walk(parseFragment(fragment));
  return mailText(lines.join(''));
}

const mailScript = `function run(argv) {
  const request = JSON.parse(argv[0]);
  const mail = Application('Mail');
  const convert = (message) => {
    try {
      return {id: String(message.id()), from: message.sender(), subject: message.subject(),
        date: new Date(message.dateReceived()).toISOString(), summary: String(message.content()).slice(0, 1800)};
    } catch (_) { return null; }
  };
  if (request.action === 'create_draft') {
    const draft = mail.OutgoingMessage({subject: request.subject, content: request.body, visible: true});
    mail.outgoingMessages.push(draft);
    if (request.to) draft.toRecipients.push(mail.Recipient({address: request.to}));
    return JSON.stringify({ok:true, id: String(draft.id())});
  }
  if (request.action === 'read_thread') {
    const message = mail.inbox().messages.byId(Number(request.id));
    const subject = String(message.subject()).replace(/^(?:(?:re|fwd|fw|回复|转发)\\s*[:：]\\s*)+/i, '').trim();
    const identifiers = (item) => {
      try {
        return String(item.allHeaders()).replace(/\\r?\\n[ \\t]+/g, ' ').split(/\\r?\\n/)
          .filter((line) => /^(?:message-id|references|in-reply-to):/i.test(line))
          .flatMap((line) => line.match(/<[^<>\\s]{1,240}>/g) || []);
      } catch (_) { return []; }
    };
    const original = convert(message);
    const ids = identifiers(message);
    if (!ids.length || subject.length < 3) return JSON.stringify([original].filter(Boolean));
    const related = mail.inbox().messages.whose({subject: {_contains: subject}})().slice(0, 40)
      .filter((item) => Number(item.id()) !== Number(request.id) && identifiers(item).some((id) => ids.indexOf(id) >= 0))
      .slice(0, 11).map(convert).filter(Boolean);
    return JSON.stringify([original].filter(Boolean).concat(related).sort((a,b) => b.date.localeCompare(a.date)));
  }
  const unread = mail.inbox().messages.whose({readStatus: false})();
  const newest = unread.map((message) => {
    try { return {message, received: new Date(message.dateReceived()).getTime()}; } catch (_) { return null; }
  }).filter(Boolean).sort((left, right) => right.received - left.received).slice(0, request.limit);
  return JSON.stringify(newest.map(({message}) => convert(message)).filter(Boolean));
}`;

export function normalizeMailSettings(input: Partial<MailConnectorSettings>): MailConnectorSettings {
  if (input.provider !== 'off' && input.provider !== 'apple' && input.provider !== 'imap') throw new Error('请选择邮件连接方式。');
  if (input.provider !== 'imap') return { provider: input.provider };
  const host = input.host?.trim();
  const user = input.user?.trim();
  const port = input.port ?? 993;
  if (!host || !/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i.test(host) || !user || user.length > 250 ||
      !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('请核对 IMAP 主机名、端口和用户名。');
  return { provider: 'imap', host, user, port, appPassword: input.appPassword?.trim() };
}

export function mailAccountIdentity(config?: MailConnectorSettings): string {
  return config?.provider === 'imap' ? `IMAP ${config.user ?? ''} · ${config.host ?? ''}:${config.port ?? 993}` :
    config?.provider === 'apple' ? 'Apple Mail' : '未配置邮箱';
}

export class MailConnector {
  constructor(private settings: () => MailConnectorSettings | undefined) {}

  async listUnread(limit = 8): Promise<PersonalMailMessage[]> {
    limit = Math.max(1, Math.min(16, Math.trunc(limit) || 8));
    const config = this.config();
    if (config.provider === 'apple') return this.appleMessages({ action: 'list_unread', limit });
    return this.withImap(config, async (client) => {
      const lock = await client.getMailboxLock('INBOX', { readOnly: true });
      try {
        const found = await client.search({ seen: false }, { uid: true });
        const uids = (found || []).sort((a, b) => b - a).slice(0, limit);
        return this.readImap(client, uids);
      } finally { lock.release(); }
    });
  }

  async readThread(id: unknown): Promise<PersonalMailMessage[]> {
    const config = this.config();
    if (config.provider === 'apple' && typeof id === 'string' && /^apple:\d+$/.test(id)) {
      return this.appleMessages({ action: 'read_thread', id: id.slice(6) });
    }
    const identity = typeof id === 'string' ? id.match(/^imap:(\d{1,20}):(\d{1,10})$/) : undefined;
    if (!identity || config.provider !== 'imap') throw new Error('请使用邮件列表返回的邮件 ID。');
    return this.withImap(config, async (client) => {
      const lock = await client.getMailboxLock('INBOX', { readOnly: true });
      try {
        if (!client.mailbox || client.mailbox.uidValidity.toString() !== identity[1]) throw new Error('邮件 ID 已失效，请重新读取列表。');
        const uid = Number(identity[2]);
        const seed = await client.fetchOne(uid, { envelope: true, source: { maxLength: sourceLimit } }, { uid: true });
        if (!seed) return [];
        const parsed = seed.source ? await PostalMime.parse(seed.source).catch(() => undefined) : undefined;
        const id = seed.envelope?.messageId;
        const referenceIds = (parsed && (parsed.references || parsed.inReplyTo))?.match(/<[^<>\s]{1,240}>/g)?.slice(0, 6) ?? [];
        const neighbors = id ? await client.search({ or: [
          { header: { 'in-reply-to': id } }, { header: { references: id } },
          ...referenceIds.map((reference) => ({ header: { 'message-id': reference } }))
        ] }, { uid: true }) : [];
        return this.readImap(client, [...new Set([uid, ...(neighbors || []).slice(-11)])]);
      } finally { lock.release(); }
    });
  }

  async createDraft(args: Record<string, unknown>) {
    const config = this.config();
    if (typeof args.mailAccount === 'string' && args.mailAccount !== mailAccountIdentity(config)) throw new Error('邮箱连接已更改，请重新确认草稿。');
    const subject = typeof args.subject === 'string' ? args.subject.trim().slice(0, 250) : '';
    const body = typeof args.body === 'string' ? args.body.trim().slice(0, 20_000) : '';
    const to = typeof args.to === 'string' ? args.to.trim() : '';
    if (!subject || !body || /[\r\n]/.test(subject) || (to && !/^[^\s@<>,:;]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(to))) {
      throw new Error('请提供草稿标题、正文和可选的单一邮件地址。');
    }
    if (config.provider === 'apple') return this.apple({ action: 'create_draft', subject, body, to });
    return this.withImap(config, async (client) => {
      const folder = (await client.list()).find((item) => item.specialUse === '\\Drafts');
      if (!folder) throw new Error('服务器未提供草稿文件夹。');
      const id = `<${randomUUID()}@petpilot.local>`;
      const encoded = Buffer.from(body, 'utf8').toString('base64').match(/.{1,76}/g)?.join('\r\n');
      const raw = [...(to ? [`To: ${to}`] : []), `Subject: =?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`,
        `Date: ${new Date().toUTCString()}`, `Message-ID: ${id}`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: base64', '', encoded ?? '', ''].join('\r\n');
      await client.append(folder.path, raw, ['\\Draft', '\\Seen']);
      return { ok: true, id, folder: folder.path };
    });
  }

  private config() {
    const config = this.settings();
    if (!config || config.provider === 'off') throw new Error('请在设置的邮件连接器中选择邮箱。');
    return normalizeMailSettings(config);
  }

  private async readImap(client: ImapFlow, uids: number[]): Promise<PersonalMailMessage[]> {
    if (!uids.length || !client.mailbox) return [];
    const version = client.mailbox.uidValidity.toString();
    const messages: PersonalMailMessage[] = [];
    for await (const item of client.fetch(uids.join(','), { envelope: true, source: { maxLength: sourceLimit } }, { uid: true })) {
      const parsed = item.source && await PostalMime.parse(item.source).catch(() => undefined);
      const date = item.envelope?.date;
      const timestamp = date ? new Date(date).getTime() : NaN;
      messages.push({ id: `imap:${version}:${item.uid}`, from: mailText(item.envelope?.from?.[0]?.address ?? '', 240),
        subject: mailText(item.envelope?.subject ?? '', 250), date: Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : undefined,
        summary: parsed ? parsed.html ? cleanMailHtml(parsed.html) : mailText(parsed.text ?? '') : '' });
    }
    return messages.sort((left, right) => (right.date ?? '').localeCompare(left.date ?? ''));
  }

  private async appleMessages(input: Record<string, unknown>): Promise<PersonalMailMessage[]> {
    const messages = await this.apple(input) as PersonalMailMessage[];
    return messages.map((item) => ({ ...item, id: `apple:${item.id}`, from: mailText(item.from, 240),
      subject: mailText(item.subject, 250), summary: mailText(item.summary) }));
  }

  private async apple(input: Record<string, unknown>) {
    if (process.platform !== 'darwin') throw new Error('Apple Mail 连接器需要 macOS。');
    try {
      const { stdout } = await exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', mailScript, JSON.stringify(input)],
        { timeout: 30_000, maxBuffer: 300_000 });
      return JSON.parse(stdout);
    } catch { throw new Error('Apple Mail 操作失败，请检查系统自动化权限和邮箱状态。'); }
  }

  private async withImap<T>(config: MailConnectorSettings, operation: (client: ImapFlow) => Promise<T>): Promise<T> {
    if (!config.appPassword || !config.user) throw new Error('请保存 IMAP 邮箱的应用授权码。');
    const client = new ImapFlow({ host: config.host, port: config.port, secure: true,
      auth: { user: config.user, pass: config.appPassword }, logger: false, disableAutoIdle: true,
      connectionTimeout: 10_000, greetingTimeout: 8_000, socketTimeout: 15_000 });
    client.on('error', () => {});
    try {
      await client.connect();
      return await operation(client);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code)) throw new Error(`IMAP 连接或操作失败（${code}）。`);
      const message = (error as Error)?.message ?? '';
      if (message === '服务器未提供草稿文件夹。' || message === '邮件 ID 已失效，请重新读取列表。') throw error;
      throw new Error('IMAP 连接或操作失败，请检查邮箱服务器和应用授权码。');
    } finally { client.close(); }
  }
}
