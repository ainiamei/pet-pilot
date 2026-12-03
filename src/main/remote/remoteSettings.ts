import { safeStorage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { BROWSER_PROFILES, REMOTE_PROVIDERS, type RemoteChannelSettings, type RemoteChannelStatus,
  type RemoteChannelUpdate, type RemoteProvider } from '../../shared/types';
import { RemoteGateway, type RemoteConnection } from './remoteGateway';
import { connectRemoteTransport } from './transports';

export const defaultRemote = (provider: RemoteProvider): RemoteChannelSettings =>
  ({ provider, enabled: false, recipient: '', operator: '', appId: '', brief: false, profile: 'test' });

export class RemoteChannels {
  private config = new Map<RemoteProvider, { settings: RemoteChannelSettings; secret: string }>();
  private statuses = new Map<RemoteProvider, RemoteChannelStatus['status']>();
  private generations = new Map<RemoteProvider, number>();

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
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(next)), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.config = next;
    this.connect(provider);
    return this.list();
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
        (input) => stage ? this.gateway.receive(stage, input) : '渠道正在连接。',
        (state) => { if (this.generations.get(provider) === generation) this.statuses.set(provider, state); });
      stage = { settings: config.settings, transport };
      this.gateway.attach(stage);
    } catch { this.statuses.set(provider, 'error'); }
  }
}
