import { setTimeout as delay } from 'node:timers/promises';
import { createLarkChannel, LoggerLevel } from '@larksuiteoapi/node-sdk';
import { WSClient, TemplateCardType } from '@wecom/aibot-node-sdk';
import type { ApprovalRequest, RemoteChannelSettings, RemoteChannelStatus } from '../../shared/types';
import { REMOTE_AUDIO_LIMIT, type IncomingRemote, type RemoteTransport } from './remoteGateway';
import { scrubOutbound } from './scrubOutbound';

type State = RemoteChannelStatus['status'];
type Incoming = (input: IncomingRemote) => string;
const silent = { debug() {}, info() {}, warn() {}, error() {}, trace() {} };

type TelegramUser = { id: number; is_bot?: boolean };
type TelegramAudio = { file_id: string; file_size?: number; duration?: number };
type TelegramMessage = { from?: TelegramUser; chat: { id: number; type: string }; date: number; text?: string;
  voice?: TelegramAudio; audio?: TelegramAudio };
type TelegramUpdate = {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: { id: string; from: TelegramUser; message?: TelegramMessage; data?: string };
};

export function connectRemoteTransport(settings: RemoteChannelSettings, secret: string,
  receive: Incoming, setStatus: (state: State) => void): RemoteTransport {
  if (settings.provider === 'telegram') return telegram(secret, receive, setStatus);
  if (settings.provider === 'feishu') return feishu(settings, secret, receive, setStatus);
  return wecom(settings.appId, secret, receive, setStatus);
}

function telegram(token: string, receive: Incoming, setStatus: (state: State) => void): RemoteTransport {
  const controller = new AbortController();
  async function call<T>(method: string, body: Record<string, unknown> | FormData, timeout = 15000): Promise<T> {
    const multipart = body instanceof FormData;
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', body: multipart ? body : JSON.stringify(body),
      headers: multipart ? undefined : { 'Content-Type': 'application/json' },
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)])
    });
    const result = await response.json() as { ok?: boolean; result?: T };
    if (!response.ok || !result.ok) throw new Error(`Telegram 请求失败（${response.status}）。`);
    return result.result as T;
  }
  async function downloadAudio(audio: TelegramAudio): Promise<Buffer> {
    if ((audio.file_size ?? 0) > REMOTE_AUDIO_LIMIT || (audio.duration ?? 0) > 180) throw new Error('语音过长。');
    const data = await call<{ file_path: string; file_size?: number }>('getFile', { file_id: audio.file_id });
    if (!(data?.file_path && /^[a-z0-9_/-]+\.[a-z0-9]{2,8}$/i.test(data.file_path)) || (data.file_size ?? 0) > REMOTE_AUDIO_LIMIT) {
      throw new Error('语音文件无效。');
    }
    const response = await fetch(`https://api.telegram.org/file/bot${token}/${data.file_path}`, { redirect: 'error',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]) });
    if (!response.ok || !response.body) throw new Error('语音下载失败。');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) return Buffer.concat(chunks, total);
        total += next.value.length;
        if (total > REMOTE_AUDIO_LIMIT) throw new Error('语音文件过大。');
        chunks.push(next.value);
      }
    } finally { await reader.cancel().catch(() => {}); }
  }
  void (async () => {
    let offset = 0;
    while (!controller.signal.aborted) {
      try {
        const updates = await call<TelegramUpdate[]>('getUpdates', { offset, timeout: 25,
          allowed_updates: ['message', 'callback_query'] }, 33000);
        setStatus('connected');
        for (const update of updates) {
          offset = Math.max(offset, update.update_id + 1);
          const callback = update.callback_query;
          const message = callback?.message ?? update.message;
          const user = callback?.from ?? message?.from;
          if (!message || !user || user.is_bot) continue;
          const audio = callback ? undefined : message.voice ?? message.audio;
          const answer = receive({ id: String(update.update_id), recipient: String(message.chat.id), operator: String(user.id),
            direct: message.chat.type === 'private', at: callback ? undefined : message.date * 1000,
            text: callback ? undefined : message.text, decision: callback?.data, audio: audio ? () => downloadAudio(audio) : undefined });
          if (callback) {
            void call('answerCallbackQuery', { callback_query_id: callback.id, text: answer.slice(0, 150) }).catch(() => {});
          }
        }
      } catch {
        if (!controller.signal.aborted) {
          setStatus('error');
          await delay(4500, undefined, { signal: controller.signal }).catch(() => {});
        }
      }
    }
  })();
  return {
    async sendText(recipient, text) { await call('sendMessage', { chat_id: recipient, text: scrubOutbound(text) }); },
    async sendApproval(recipient, approval, approve, deny) {
      await call('sendMessage', { chat_id: recipient, text: approvalText(approval), reply_markup: {
        inline_keyboard: [[{ text: '批准', callback_data: approve }, { text: '拒绝', callback_data: deny }]]
      } });
    },
    async sendFile(recipient, fileName, data) {
      const form = new FormData();
      form.set('chat_id', recipient);
      form.set('document', new Blob([new Uint8Array(data)]), fileName);
      await call('sendDocument', form, 60000);
    },
    stop() { controller.abort(); }
  };
}

function approvalText(approval: ApprovalRequest) {
  return [approval.title, approval.detail, '请核对目标，审批 10 分钟内有效。'].join('\n\n').slice(0, 1700);
}

function feishu(settings: RemoteChannelSettings, secret: string, receive: Incoming,
  setStatus: (state: State) => void): RemoteTransport {
  const channel = createLarkChannel({ appId: settings.appId, appSecret: secret,
    loggerLevel: LoggerLevel.error, logger: silent, policy: { dmMode: 'allowlist', dmAllowlist: [settings.operator], groupAllowlist: [] },
    safety: { staleMessageWindowMs: 300000, batch: { text: { delayMs: 0 } } }
  });
  channel.on('message', (event) => {
    const audio = event.rawContentType === 'audio' ? event.resources.find((resource) => resource.type === 'audio') : undefined;
    if (event.rawContentType !== 'text' && !audio) return;
    receive({ id: event.messageId, recipient: event.chatId, operator: event.senderId,
      direct: event.chatType === 'p2p', text: event.content, at: event.createTime,
      audio: audio ? async () => {
        if ((audio.durationMs ?? 0) > 180_000) throw new Error('语音过长。');
        const resource = await channel.rawClient.im.v1.messageResource.get({ path: {
          message_id: event.messageId, file_key: audio.fileKey
        }, params: { type: 'file' } });
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const item of resource.getReadableStream()) {
          const chunk = Buffer.from(item);
          total += chunk.length;
          if (total > REMOTE_AUDIO_LIMIT) throw new Error('语音文件过大。');
          chunks.push(chunk);
        }
        return Buffer.concat(chunks, total);
      } : undefined });
  });
  channel.on('cardAction', (event) => {
    const decision = (event.action.value as { petpilot?: unknown } | null)?.petpilot;
    const answer = typeof decision === 'string'
      ? receive({ id: event.messageId, recipient: event.chatId, operator: event.operator.openId,
          direct: event.chatId === settings.recipient, decision })
      : '无法读取审批。';
    if (event.chatId === settings.recipient && event.operator.openId === settings.operator) {
      void channel.send(event.chatId, { text: answer }).catch(() => {});
    }
  });
  channel.on('error', () => setStatus('error'));
  channel.on('reconnecting', () => setStatus('connecting'));
  channel.on('reconnected', () => setStatus('connected'));
  void channel.connect().then(() => setStatus('connected')).catch(() => setStatus('error'));
  return {
    async sendText(recipient, text) { await channel.send(recipient, { text: scrubOutbound(text) }); },
    async sendApproval(recipient, approval, approve, deny) {
      const buttons = [[approve, '批准', 'primary'], [deny, '拒绝', 'default']] as const;
      await channel.send(recipient, { card: {
        schema: '2.0', config: { wide_screen_mode: true },
        header: { title: { tag: 'plain_text', content: 'PetPilot 审批' } },
        body: { elements: [
          { tag: 'div', text: { tag: 'plain_text', content: approvalText(approval) } },
          { tag: 'column_set', columns: buttons.map(([token, label, type]) => ({
            tag: 'column', width: 'weighted', weight: 1, elements: [{
              tag: 'button', text: { tag: 'plain_text', content: label }, type,
              behaviors: [{ type: 'callback', value: { petpilot: token } }]
            }]
          })) }
        ] }
      } });
    },
    async sendFile(recipient, fileName, data) { await channel.send(recipient, { file: { source: data, fileName } }); },
    stop() { void channel.disconnect().catch(() => {}); }
  };
}

function wecom(botId: string, secret: string, receive: Incoming, setStatus: (state: State) => void): RemoteTransport {
  const client = new WSClient({ botId, secret, logger: silent, maxReconnectAttempts: -1 });
  client.on('authenticated', () => setStatus('connected'));
  client.on('disconnected', () => setStatus('connecting'));
  client.on('error', () => setStatus('error'));
  client.on('message.text', (frame) => {
    const event = frame.body;
    if (!event) return;
    receive({ id: event.msgid, recipient: event.chatid || event.from.userid,
      operator: event.from.userid, direct: event.chattype === 'single', text: event.text.content,
      at: event.create_time ? event.create_time < 1e12 ? event.create_time * 1000 : event.create_time : undefined });
  });
  client.on('event.template_card_event', (frame) => {
    const event = frame.body;
    if (!event?.event.event_key) return;
    const answer = receive({ id: event.msgid, recipient: event.chatid || event.from.userid,
      operator: event.from.userid, direct: !event.chatid && event.chattype !== 'group', decision: event.event.event_key });
    void client.updateTemplateCard(frame, { card_type: TemplateCardType.TextNotice,
      main_title: { title: answer }, task_id: event.event.task_id }).catch(() => {});
  });
  client.connect();
  const sendText: RemoteTransport['sendText'] = async (recipient, text) => {
    let part = '';
    let size = 0;
    for (const char of scrubOutbound(text)) {
      const bytes = Buffer.byteLength(char);
      if (size + bytes > 3600) {
        await client.sendMessage(recipient, { msgtype: 'markdown', markdown: { content: part } });
        part = '';
        size = 0;
      }
      part += char;
      size += bytes;
    }
    if (part) await client.sendMessage(recipient, { msgtype: 'markdown', markdown: { content: part } });
  };
  return {
    sendText,
    async sendApproval(recipient, approval, approve, deny) {
      const reference = approve.slice(4, 10);
      await sendText(recipient, '审批 ' + reference + '\n\n' + approvalText(approval));
      await client.sendMessage(recipient, { msgtype: 'template_card', template_card: {
        card_type: TemplateCardType.ButtonInteraction, task_id: approve.slice(4),
        main_title: { title: approval.title.slice(0, 45), desc: '请核对上条消息中的审批 ' + reference },
        sub_title_text: approval.detail.slice(0, 100),
        button_list: [{ text: '批准', key: approve, style: 1 }, { text: '拒绝', key: deny, style: 2 }]
      } });
    },
    async sendFile(recipient, fileName, data) {
      const media = await client.uploadMedia(data, { type: 'file', filename: fileName });
      await client.sendMediaMessage(recipient, 'file', media.media_id);
    },
    stop() { client.disconnect(); }
  };
}
