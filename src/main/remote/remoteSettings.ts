import { safeStorage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { BROWSER_PROFILES, REMOTE_PROVIDERS, type RemoteChannelSettings, type RemoteChannelStatus,
  type RemoteChannelUpdate, type RemoteProvider } from '../../shared/types';
import { RemoteGateway, type RemoteConnection } from './remoteGateway';
import { RemotePairingManager, type PairingSessionView } from './remotePairing';
import { connectRemoteTransport } from './transports';

export const defaultRemote = (provider: RemoteProvider): RemoteChannelSettings =>
  ({ provider, enabled: false, recipient: '', operator: '', appId: '', brief: false, profile: 'test' });

export class RemoteChannels {
  private config = new Map<RemoteProvider, { settings: RemoteChannelSettings; secret: string }>();
  private statuses = new Map<RemoteProvider, RemoteChannelStatus['status']>();
  private generations = new Map<RemoteProvider, number>();
  private pairing = new RemotePairingManager();

  constructor(private file: string, private gateway: RemoteGateway) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const settings of REMOTE_PROVIDERS) {
        if (saved[settings]) this.config.set(settings, saved[settings]);
      }
    } catch {}
  }

  start() {
    this.gateway.start();
    for (const provider of REMOTE_PROVIDERS) this.connect(provider);
  }

  list(): RemoteChannelStatus[] {
    return REMOTE_PROVIDERS.map((provider) => {
      const config = this.config.get(provider);
      return { ...(config?.settings ?? defaultRemote(provider)), hasSecret: Boolean(config?.secret),
        status: this.statuses.get(provider) ?? 'off' };
    });
  }

  private persistConfig(next: Map<RemoteProvider, { settings: RemoteChannelSettings; secret: string }>) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(next)), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.config = next;
  }

  async save(input: RemoteChannelUpdate) {
    const { provider } = input;
    if (!REMOTE_PROVIDERS.includes(provider) || !BROWSER_PROFILES.includes(input.profile)) throw new Error('未知的渠道或浏览器身份。');
    const recipient = String(input.recipient ?? '').trim();
    const operator = String(input.operator ?? '').trim();
    const appId = String(input.appId ?? '').trim();
    const enabled = input.enabled === true;
    const plain = String(input.secret ?? '').trim();
    const formatValid = provider === 'telegram' ? /^\d{3,22}$/.test(recipient) && recipient === operator :
      provider === 'feishu' ? /^oc_[\w-]+$/.test(recipient) && /^ou_[\w-]+$/.test(operator) && /^cli_[\w-]+$/.test(appId) :
        /^[\w@.:-]{1,128}$/.test(operator) && recipient === operator && /^[\w-]{1,128}$/.test(appId);
    if (enabled && !formatValid) throw new Error('请填写可信单聊标识、操作者标识和该渠道所需的应用 ID。');
    if (plain.length > 1000 || (provider === 'telegram' && plain && !/^\d+:[\w-]+$/.test(plain))) throw new Error('Bot 密钥格式无效。');
    let secret = this.config.get(provider)?.secret ?? '';
    if (plain) {
      if (!safeStorage.isEncryptionAvailable() || (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
        throw new Error('系统密钥库不可用，无法安全保存 Bot 密钥。');
      }
      secret = safeStorage.encryptString(plain).toString('base64');
    }
    if (enabled && !secret) throw new Error('请填写 Bot 密钥。');
    const next = new Map(this.config);
    next.set(provider, { secret, settings: { provider, appId, recipient, operator, enabled,
      brief: input.brief === true, progressScreens: input.progressScreens === true, profile: input.profile } });
    this.persistConfig(next);
    this.connect(provider);
    return this.list();
  }

  /**
   * Starts a 10-minute 1-click pairing session using only Bot credentials (App ID + Secret/Token).
   * Once the user sends `/bind <6-digit-code>` from their phone DM, recipient & operator IDs
   * are captured automatically and persisted.
   */
  async startPairing(input: {
    provider: RemoteProvider;
    appId?: string;
    secret?: string;
    profile?: RemoteChannelSettings['profile'];
    brief?: boolean;
    progressScreens?: boolean;
  }): Promise<{ pairing: PairingSessionView; channels: RemoteChannelStatus[] }> {
    const { provider } = input;
    if (!REMOTE_PROVIDERS.includes(provider)) throw new Error('未知的远程渠道。');
    const existing = this.config.get(provider);
    const appId = String(input.appId ?? existing?.settings.appId ?? '').trim();
    const profile = input.profile && BROWSER_PROFILES.includes(input.profile)
      ? input.profile
      : (existing?.settings.profile ?? 'test');
    if (provider === 'feishu' && !/^cli_[\w-]+$/.test(appId)) {
      throw new Error('请先填写有效的飞书 App ID（以 cli_ 开头）。');
    }
    if (provider === 'wecom' && !/^[\w-]{1,128}$/.test(appId)) {
      throw new Error('请先填写有效的企业微信智能机器人 ID。');
    }
    const plain = String(input.secret ?? '').trim();
    if (plain.length > 1000 || (provider === 'telegram' && plain && !/^\d+:[\w-]+$/.test(plain))) {
      throw new Error('Bot 密钥格式无效。');
    }
    let secret = existing?.secret ?? '';
    if (plain) {
      if (!safeStorage.isEncryptionAvailable() || (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
        throw new Error('系统密钥库不可用，无法安全保存 Bot 密钥。');
      }
      secret = safeStorage.encryptString(plain).toString('base64');
    }
    if (!secret) throw new Error('请先填写 Bot 密钥后再生成配对码。');

    const next = new Map(this.config);
    next.set(provider, {
      secret,
      settings: {
        provider,
        appId,
        recipient: existing?.settings.recipient ?? '',
        operator: existing?.settings.operator ?? '',
        enabled: true,
        brief: input.brief ?? existing?.settings.brief ?? false,
        progressScreens: input.progressScreens ?? existing?.settings.progressScreens ?? false,
        profile
      }
    });
    this.persistConfig(next);
    const session = this.pairing.startPairing(provider);
    this.connect(provider);
    return { pairing: session, channels: this.list() };
  }

  getPairingStatus(provider: RemoteProvider): PairingSessionView | null {
    return this.pairing.getStatus(provider);
  }

  cancelPairing(provider: RemoteProvider): boolean {
    return this.pairing.cancel(provider);
  }

  flagDeliveryError(provider: RemoteProvider) { this.statuses.set(provider, 'error'); }

  stop() { this.gateway.stop(); }

  private connect(provider: RemoteProvider) {
    const generation = (this.generations.get(provider) ?? 0) + 1;
    this.generations.set(provider, generation);
    this.gateway.detach(provider);
    const config = this.config.get(provider);
    if (!config?.settings.enabled) {
      this.statuses.set(provider, 'off');
      return;
    }
    this.statuses.set(provider, 'connecting');
    try {
      const secret = safeStorage.decryptString(Buffer.from(config.secret, 'base64'));
      let stage: RemoteConnection | undefined;
      const transport = connectRemoteTransport(config.settings, secret,
        (input) => {
          if (!stage) return '渠道正在连接。';
          const pairRes = this.pairing.tryConsumePairing(provider, input);
          if (pairRes.handled) {
            if (pairRes.matched && pairRes.recipient && pairRes.operator) {
              const updatedSettings: RemoteChannelSettings = {
                ...stage.settings,
                recipient: pairRes.recipient,
                operator: pairRes.operator,
                enabled: true
              };
              stage.settings = updatedSettings;
              const current = this.config.get(provider);
              if (current) {
                const next = new Map(this.config);
                next.set(provider, { ...current, settings: updatedSettings });
                try { this.persistConfig(next); } catch {}
              }
            }
            if (pairRes.replyText && input.recipient) {
              void stage.transport.sendText(input.recipient, pairRes.replyText).catch(() => {});
            }
            return pairRes.replyText || '已处理配对指令。';
          }
          return this.gateway.receive(stage, input);
        },
        (state) => { if (this.generations.get(provider) === generation) this.statuses.set(provider, state); });
      stage = { settings: config.settings, transport };
      this.gateway.attach(stage);
    } catch { this.statuses.set(provider, 'error'); }
  }
}
