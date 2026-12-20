import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AgentSession, ApprovalRequest, RemoteChannelSettings, RemoteProvider } from '../../shared/types';
import type { RemoteTaskOwner } from '../agent/durableTasks';
import { scrubOutbound } from './scrubOutbound';

export const REMOTE_AUDIO_LIMIT = 6_000_000;
export type RemoteCommand = 'status' | 'continue' | 'list' | 'stop' | 'screen' | 'parallel' | 'fetch' | 'digest';
type RemoteCommandResult = string | { text?: string; image?: Buffer; file?: { fileName: string; data: Buffer } };

export interface IncomingRemote {
  id: string;
  recipient: string;
  operator: string;
  direct: boolean;
  at?: number;
  text?: string;
  audio?: () => Promise<Buffer>;
  decision?: string;
}

export interface RemoteTransport {
  sendText(recipient: string, text: string): Promise<void>;
  sendApproval(recipient: string, approval: ApprovalRequest, approve: string, deny: string): Promise<void>;
  sendFile(recipient: string, fileName: string, data: Buffer): Promise<void>;
  stop(): void;
}

export interface RemoteConnection {
  settings: RemoteChannelSettings;
  transport: RemoteTransport;
}
type Queued = { stage: RemoteConnection; text: string; research: boolean; at: number };
type Pending = { approval: ApprovalRequest; job: Queued; expires: ReturnType<typeof setTimeout> };

const ALLOWED_OUTPUTS = /\.(pdf|pptx|docx|xlsx|csv|md|txt|zip|png|jpe?g)$/i;

export class RemoteGateway {
  private connections = new Map<RemoteProvider, RemoteConnection>();
  private seen = new Map<string, number>();
  private waiting: Queued[] = [];
  private active?: { job: Queued; sessionId?: string };
  private pending = new Map<string, Pending>();
  private lastImage = new WeakMap<Queued, number>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(private deps: {
    available: () => boolean;
    run?: (job: Queued, attach: (id: string) => void) => Promise<AgentSession>;
    stillPending: (id: string) => boolean;
    resolve: (id: string, approved: boolean) => boolean;
    onDeliveryError?: (provider: RemoteProvider) => void;
    persist?: (owner: RemoteTaskOwner, input: { id: string; text: string; research: boolean; profile: RemoteChannelSettings['profile'] }) => void;
    command?: (owner: RemoteTaskOwner, command: RemoteCommand, goal?: string) => RemoteCommandResult | Promise<RemoteCommandResult>;
    transcribe?: (bytes: Buffer) => Promise<string>;
  }) {}

  start() {
    this.timer ??= setInterval(() => this.drain(), 1200);
  }

  attach(stage: RemoteConnection) {
    this.detach(stage.settings.provider);
    this.connections.set(stage.settings.provider, stage);
  }

  detach(provider: RemoteProvider) {
    this.connections.get(provider)?.transport.stop();
    this.connections.delete(provider);
    this.waiting = this.waiting.filter((job) => job.stage.settings.provider !== provider);
    for (const [key, item] of this.pending) {
      if (item.job.stage.settings.provider !== provider) continue;
      clearTimeout(item.expires);
      this.pending.delete(key);
      if (this.deps.stillPending(item.approval.id)) this.deps.resolve(item.approval.id, false);
    }
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    for (const provider of this.connections.keys()) this.detach(provider);
  }

  receive(stage: RemoteConnection, input: IncomingRemote): string {
    const key = stage.settings.provider;
    if (this.connections.get(key) !== stage || !input.direct ||
        input.recipient !== stage.settings.recipient || input.operator !== stage.settings.operator) return '无权处理。';
    if (input.decision) {
      const [action, token, extra] = input.decision.split(':');
      const pending = this.pending.get(token);
      if (extra !== undefined || !['yes', 'no'].includes(action) || !pending || pending.job !== this.active?.job ||
          pending.job.stage !== stage || !this.deps.stillPending(pending.approval.id)) return '审批已处理或过期。';
      this.pending.delete(token);
      clearTimeout(pending.expires);
      if (!this.deps.resolve(pending.approval.id, action === 'yes')) return '审批已处理或过期。';
      return action === 'yes' ? '已批准。' : '已拒绝。';
    }
    const now = Date.now();
    if (!input.id || (input.at && (input.at < now - 300_000 || input.at > now + 60_000))) return '消息已过期。';
    for (const [id, created] of this.seen) if (now - created > 600_000) this.seen.delete(id);
    const event = key + ':' + input.id;
    if (this.seen.has(event)) return '已接收。';
    if (this.seen.size >= 640) return '请求过多，请稍后重试。';
    const owner = { provider: key, recipient: input.recipient, operator: input.operator, profile: stage.settings.profile };
    if (input.audio && this.deps.transcribe) {
      this.seen.set(event, now);
      void this.receiveAudio(stage, owner, input.id, input.audio);
      return '正在识别语音。';
    }
    const prompt = input.text?.trim();
    if (!prompt || prompt.length > 6000) return '请输入 1–6,000 字的任务。';
    this.seen.set(event, now);
    if (/^\/start(?:\s|$)/i.test(prompt)) {
      this.notify(stage, 'PetPilot 已连接。可发文字/语音任务，或使用：/fetch 关键词（远程取回电脑文件）、/digest（今日简报）、/list、/stop、/screen、/parallel 目标。');
      return '已连接。';
    }
    const match = /^\/(status|continue|resume|list|stop|cancel|screen|parallel|fetch|get|digest|brief)(?:\s+([\s\S]+))?$/i.exec(prompt);
    if (match && this.deps.command) {
      const name = match[1].toLowerCase();
      const command = (
        name === 'cancel' ? 'stop'
        : name === 'resume' ? 'continue'
        : name === 'get' ? 'fetch'
        : name === 'brief' ? 'digest'
        : name
      ) as RemoteCommand;
      void this.runCommand(stage, owner, command, match[2]?.trim());
      return '已处理。';
    }
    return this.enqueue(stage, owner, input.id, prompt);
  }

  private async runCommand(stage: RemoteConnection, owner: RemoteTaskOwner, command: RemoteCommand, goal?: string) {
    try {
      const result = await this.deps.command!(owner, command, goal);
      if (this.connections.get(owner.provider) !== stage) return;
      if (typeof result === 'string') this.notify(stage, result);
      else {
        if (result.text) this.notify(stage, result.text);
        if (result.image?.length && result.image.length <= 250_000) {
          await stage.transport.sendFile(owner.recipient, '任务页面.jpg', result.image);
        }
        if (result.file?.data?.length && result.file.data.length <= 15 * 1024 * 1024) {
          await stage.transport.sendFile(owner.recipient, result.file.fileName, result.file.data);
        }
      }
    } catch { this.notify(stage, '当前指令执行失败。请重新查看任务进度。'); }
  }

  private async receiveAudio(stage: RemoteConnection, owner: RemoteTaskOwner, id: string, download: () => Promise<Buffer>) {
    try {
      const bytes = await download();
      if (!bytes.length || bytes.length > REMOTE_AUDIO_LIMIT || this.connections.get(owner.provider) !== stage) return;
      const prompt = (await this.deps.transcribe!(bytes)).trim();
      if (this.connections.get(owner.provider) !== stage) return;
      if (!prompt || prompt.length > 6000) throw new Error();
      await stage.transport.sendText(owner.recipient, scrubOutbound(`已识别指令：${prompt}`.slice(0, 2500)));
      if (this.connections.get(owner.provider) === stage) this.enqueue(stage, owner, id, prompt);
    } catch { this.notify(stage, '语音识别失败。请重试或发送文字。'); }
  }

  private enqueue(stage: RemoteConnection, owner: RemoteTaskOwner, id: string, prompt: string): string {
    const research = /^\/(?:research|研究)\s+/i.test(prompt);
    const text = research ? prompt.replace(/^\S+\s+/, '') : prompt;
    if (this.deps.persist) {
      try {
        this.deps.persist(owner, { id, text, research, profile: stage.settings.profile });
        this.notify(stage, '任务已保存并加入队列。发送 /status 查看进度。');
        return '已接收。';
      } catch (error) {
        this.notify(stage, (error as Error).message);
        return '未能排队。';
      }
    }
    if (this.waiting.length >= 6) {
      this.notify(stage, '任务队列已满，请稍后重新发送。');
      return '任务队列已满。';
    }
    this.waiting.push({ stage, text, research, at: Date.now() });
    this.notify(stage, this.active || !this.deps.available() ? '任务已加入队列。' : '已收到任务。');
    this.drain();
    return '已接收。';
  }

  approval(approval: ApprovalRequest) {
    const active = this.active;
    if (!active || approval.sessionId !== active.sessionId || [...this.pending.values()].some((item) => item.approval.id === approval.id)) return;
    const { stage } = active.job;
    if (this.connections.get(stage.settings.provider) !== stage) {
      this.deps.resolve(approval.id, false);
      return;
    }
    const token = randomBytes(12).toString('hex');
    const expires = setTimeout(() => {
      this.pending.delete(token);
      if (this.deps.stillPending(approval.id)) this.deps.resolve(approval.id, false);
    }, 10 * 60_000);
    this.pending.set(token, { approval, job: active.job, expires });
    void stage.transport.sendApproval(stage.settings.recipient, { ...approval,
      title: scrubOutbound(approval.title), detail: scrubOutbound(approval.detail) }, 'yes:' + token, 'no:' + token)
      .catch(() => this.deps.onDeliveryError?.(stage.settings.provider));
  }

  async sendMorningBrief(text: string) {
    await Promise.all([...this.connections.values()].filter(({ settings }) => settings.brief).map(async (stage) => {
      try { await stage.transport.sendText(stage.settings.recipient, scrubOutbound(text)); }
      catch { this.deps.onDeliveryError?.(stage.settings.provider); }
    }));
  }

  private notify(stage: RemoteConnection, message: string) {
    if (this.connections.get(stage.settings.provider) !== stage) return;
    void stage.transport.sendText(stage.settings.recipient, scrubOutbound(message)).catch(() => this.deps.onDeliveryError?.(stage.settings.provider));
  }

  notifyOwner(owner: RemoteTaskOwner, message: string) {
    const stage = this.connections.get(owner.provider);
    if (stage && this.hasOwner(owner)) this.notify(stage, message);
  }

  async progressPreview(sessionId: string, capture: (profile: RemoteChannelSettings['profile']) => Promise<Buffer | undefined>) {
    const active = this.active;
    if (!active || active.sessionId !== sessionId) return;
    const { job } = active;
    const { stage } = job;
    if (!stage.settings.progressScreens || this.connections.get(stage.settings.provider) !== stage ||
        Date.now() - (this.lastImage.get(job) ?? 0) < 40_000) return;
    this.lastImage.set(job, Date.now());
    try {
      const image = await capture(stage.settings.profile);
      if (!image?.length || image.length > 250_000 || this.active !== active || this.connections.get(stage.settings.provider) !== stage) return;
      await stage.transport.sendFile(stage.settings.recipient, '任务进度.jpg', image);
    } catch { this.deps.onDeliveryError?.(stage.settings.provider); }
  }

  hasOwner(owner: RemoteTaskOwner): boolean {
    const settings = this.connections.get(owner.provider)?.settings;
    return Boolean(settings && settings.recipient === owner.recipient && settings.operator === owner.operator &&
      (!owner.profile || settings.profile === owner.profile));
  }

  async runPersisted(owner: RemoteTaskOwner, sessionId: string, createdAt: number, run: () => Promise<AgentSession>, isolated = false): Promise<AgentSession> {
    const stage = this.connections.get(owner.provider);
    if (!stage || !this.hasOwner(owner) || (!isolated && this.active)) throw new Error('指定远程会话未连接。');
    const job: Queued = { stage, text: '', research: false, at: createdAt };
    if (!isolated) this.active = { job, sessionId };
    try {
      const session = await run();
      await this.deliver(job, session).catch(() => this.deps.onDeliveryError?.(owner.provider));
      return session;
    } finally {
      for (const [id, item] of this.pending) if (item.job === job) { clearTimeout(item.expires); this.pending.delete(id); }
      if (!isolated) this.active = undefined;
    }
  }

  private drain() {
    const run = this.deps.run;
    if (!run || this.active || !this.deps.available() || !this.waiting.length) return;
    const job = this.waiting.shift()!;
    if (Date.now() - job.at > 30 * 60_000 || this.connections.get(job.stage.settings.provider) !== job.stage) {
      this.notify(job.stage, '排队已过期，请重新发送任务。');
      return;
    }
    const active: NonNullable<RemoteGateway['active']> = { job };
    this.active = active;
    void Promise.resolve().then(() => run(job, (id) => { active.sessionId = id; }))
      .then((session) => this.deliver(job, session))
      .catch(() => this.notify(job.stage, '执行中断或回传失败，请在 PetPilot 工作台查看记录。'))
      .finally(() => {
        for (const [key, item] of this.pending) {
          if (item.job !== job) continue;
          clearTimeout(item.expires);
          this.pending.delete(key);
        }
        this.active = undefined;
        this.drain();
      });
  }

  private async deliver(job: Queued, session: AgentSession) {
    const { stage } = job;
    const current = () => this.connections.get(stage.settings.provider) === stage;
    if (!current()) return;
    const { transport, settings } = stage;
    const reply = [...session.messages].reverse().find((message) => message.role === 'assistant');
    if (!reply) return;
    const status = reply.runStatus === 'completed' ? '任务已核验完成' :
      reply.runStatus === 'answered' ? '收到答复' : reply.runStatus === 'awaiting_user' ? '请到 PetPilot 窗口接管。处理后可在工作台继续，或发送 /resume。' : '任务待核对或继续';
    await transport.sendText(settings.recipient, scrubOutbound(`${status}\n\n${reply.content.slice(0, 2600)}`));
    if (reply.runStatus !== 'completed' && reply.runStatus !== 'partially_completed') return;
    const root = await fs.realpath(session.workspaceDir);
    const priorFiles = reply.executionId ? session.messages.filter((message) => message.executionId === reply.executionId)
      .flatMap((message) => message.artifacts ?? []) : [];
    const candidates = [...new Set([...(reply.artifacts ?? []), ...priorFiles])].slice(0, 6);
    for (const candidate of candidates) {
      if (!current()) break;
      try {
        const file = await fs.realpath(candidate);
        const relative = path.relative(root, file);
        const stat = await fs.stat(file);
        if (!relative || relative.startsWith('..' + path.sep) || relative === '..' ||
            path.isAbsolute(relative) || !ALLOWED_OUTPUTS.test(file) || !stat.isFile() ||
            stat.mtimeMs < job.at - 1000 || stat.size < 1 || stat.size > 20_000_000) continue;
        const data = await fs.readFile(file);
        if (!current() || data.length !== stat.size) continue;
        await transport.sendFile(settings.recipient, path.basename(file), data);
      } catch {
        this.notify(stage, '有一份产物未能回传，可在桌面任务记录中查看。');
      }
    }
  }
}
