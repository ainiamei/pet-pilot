import { useEffect, useState } from 'react';
import { BROWSER_PROFILES, REMOTE_PROVIDERS, type AgentSession, type BrowserProfile, type MailConnectorSettings, type MorningBriefSettings,
  type RemoteChannelStatus, type RemoteChannelUpdate, type RemoteProvider } from '../../../shared/types';

const titles = { telegram: 'Telegram', feishu: '飞书', wecom: '企业微信' };
const statusText = { off: '已停用', connecting: '连接中', connected: '已连接', error: '连接或回传失败' };
const initialMorning: MorningBriefSettings = { enabled: false, time: '08:30', calendar: true, reminders: true, notes: false };
const names = { personal: '个人', work: '工作', test: '测试' };

function ChannelForm({ channel, onSave }: {
  channel: RemoteChannelStatus;
  onSave: (channels: RemoteChannelStatus[]) => void;
}) {
  const [draft, setDraft] = useState<RemoteChannelUpdate>(channel);
  const [saved, setSaved] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [pairing, setPairing] = useState<{ code: string; status: string; instruction: string; boundRecipient?: string } | null>(null);
  const recipientLabel = draft.provider === 'telegram' ? '单聊用户 ID' :
    draft.provider === 'feishu' ? '单聊 Chat ID' : '企微用户 ID';

  useEffect(() => {
    setDraft((prev) => ({
      ...prev,
      recipient: channel.recipient || prev.recipient,
      operator: channel.operator || prev.operator
    }));
  }, [channel.recipient, channel.operator]);

  useEffect(() => {
    if (!pairing || pairing.status !== 'waiting') return;
    const timer = setInterval(async () => {
      try {
        const st = await window.pilotAPI?.getRemotePairingStatus?.(draft.provider);
        if (st) {
          setPairing(st);
          if (st.status === 'paired') {
            setSaved('✅ 手机端配对成功！已自动回填单聊与操作者 ID。');
            const latest = await window.pilotAPI.getRemoteChannels();
            onSave(latest);
          }
        }
      } catch {}
    }, 2000);
    return () => clearInterval(timer);
  }, [pairing, draft.provider, onSave]);

  return <form className="connections-form" onSubmit={async (event) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    setSaved('');
    try {
      const result = await window.pilotAPI.saveRemoteChannel({
        ...draft, operator: draft.provider === 'feishu' ? draft.operator : draft.recipient
      });
      if (!result.ok) throw new Error(result.error);
      onSave(result.channels);
      setDraft((value) => ({ ...value, secret: undefined }));
      setSaved('已保存渠道配置。');
    } catch (failure) { setError((failure as Error).message); }
    finally { setBusy(false); }
  }}>
    <div className="connection-heading">
      <label><input type="checkbox" checked={draft.enabled} onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })} /> 启用 {titles[draft.provider]}</label>
      <span className={channel.status === 'error' ? 'connection-error' : 'connection-status'} role="status">{statusText[channel.status]}</span>
    </div>
    <div className="connections-fields">
      {draft.provider !== 'telegram' && <label className="form-field">{draft.provider === 'feishu' ? '飞书 App ID' : '智能机器人 ID'}
        <input type="text" value={draft.appId} onChange={(e) => setDraft({ ...draft, appId: e.target.value })} spellCheck={false} />
      </label>}
      <label className="form-field">{recipientLabel}（可留空通过配对码自动识别）
        <input type="text" value={draft.recipient} onChange={(e) => setDraft({ ...draft, recipient: e.target.value })} spellCheck={false} />
      </label>
      {draft.provider === 'feishu' && <label className="form-field">操作者 Open ID（可留空通过配对码自动识别）
        <input type="text" value={draft.operator} onChange={(e) => setDraft({ ...draft, operator: e.target.value })} spellCheck={false} />
      </label>}
      <label className="form-field">{draft.provider === 'telegram' ? 'Bot Token' : '应用密钥'}
        <input type="password" autoComplete="new-password" placeholder={channel.hasSecret ? '已保存，填写可更换' : undefined}
          value={draft.secret ?? ''} onChange={(e) => setDraft({ ...draft, secret: e.target.value })} />
      </label>
      <label className="form-field">远程任务浏览器身份
        <select value={draft.profile} onChange={(e) => setDraft({ ...draft, profile: e.target.value as BrowserProfile })}>
          {BROWSER_PROFILES.map((profile) => <option value={profile} key={profile}>{names[profile]}</option>)}
        </select>
      </label>
    </div>
    <div className="connection-actions">
      <label><input type="checkbox" checked={draft.brief} onChange={(e) => setDraft({ ...draft, brief: e.target.checked })} /> 在此渠道接收晨间简报</label>
      <label><input type="checkbox" checked={draft.progressScreens === true}
        onChange={(event) => setDraft({ ...draft, progressScreens: event.target.checked })} /> 接收远程网页任务的脱敏进度截图</label>
      <button type="button" className="btn btn-ghost" disabled={busy} onClick={async () => {
        setBusy(true);
        setError('');
        setSaved('');
        try {
          const res = await window.pilotAPI?.startRemotePairing?.({
            provider: draft.provider,
            appId: draft.appId,
            secret: draft.secret,
            profile: draft.profile,
            brief: draft.brief,
            progressScreens: draft.progressScreens
          });
          if (!res?.ok) throw new Error(res?.error || '生成配对码失败');
          if (res.channels) onSave(res.channels);
          setDraft((v) => ({ ...v, enabled: true, secret: undefined }));
          setPairing(res.pairing);
        } catch (err) { setError((err as Error).message); }
        finally { setBusy(false); }
      }}>🔗 生成 6 位配对码（免填 ID）</button>
      <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? '正在保存…' : '保存渠道'}</button>
    </div>
    {pairing && (
      <div style={{ marginTop: 8, padding: '8px 10px', borderRadius: 8, background: 'var(--bg-subtle, rgba(59,130,246,0.12))', fontSize: 12.5 }}>
        <strong>{pairing.status === 'paired' ? '✅ 已完成配对绑定' : `🔑 一次性配对码：${pairing.code}`}</strong>
        <div style={{ marginTop: 3, opacity: 0.85 }}>{pairing.instruction}</div>
      </div>
    )}
    {error && <p className="connection-error" role="alert">{error}</p>}
    {saved && <p className="connection-status" role="status">{saved}</p>}
  </form>;
}

function MailSettings({ macOS }: { macOS: boolean }) {
  const [connection, setConnection] = useState<MailConnectorSettings & { hasPassword?: boolean }>({ provider: 'off', port: 993 });
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { void window.pilotAPI.getMailConnection().then(setConnection).catch((error: Error) => setNotice(error.message)); }, []);
  return <form className="connections-form" onSubmit={async (event) => {
    event.preventDefault();
    setBusy(true);
    try {
      const result = await window.pilotAPI.saveMailConnection(connection);
      if (!result.ok) throw new Error(result.error);
      setConnection(result.connection);
      setNotice('邮件连接已保存。');
    } catch (error) { setNotice((error as Error).message); }
    finally { setBusy(false); }
  }}>
    <h3>邮件连接器</h3>
    <div className="connections-fields">
      <label className="form-field">邮箱来源<select value={connection.provider} onChange={(event) =>
        setConnection({ ...connection, provider: event.target.value as MailConnectorSettings['provider'] })}>
        <option value="off">停用</option>
        {macOS && <option value="apple">Apple Mail</option>}
        <option value="imap">IMAP over TLS</option>
      </select></label>
      {connection.provider === 'imap' && <>
        <label className="form-field">IMAP 主机<input required value={connection.host ?? ''} onChange={(event) => setConnection({ ...connection, host: event.target.value })} /></label>
        <label className="form-field">端口<input type="number" min="1" max="65535" value={connection.port ?? 993}
          onChange={(event) => setConnection({ ...connection, port: event.target.valueAsNumber })} /></label>
        <label className="form-field">用户名<input required value={connection.user ?? ''} onChange={(event) => setConnection({ ...connection, user: event.target.value })} /></label>
        <label className="form-field">应用授权码<input type="password" autoComplete="new-password" value={connection.appPassword ?? ''}
          placeholder={connection.hasPassword ? '已保存，填写可更换' : undefined}
          onChange={(event) => setConnection({ ...connection, appPassword: event.target.value })} /></label>
      </>}
    </div>
    <button type="submit" className="btn btn-ghost" disabled={busy}>{busy ? '保存中…' : '保存邮件连接'}</button>
    <p className="settings-hint" role="status">{notice}</p>
  </form>;
}

export function PersonalConnectionSettings({ macOS, windows, morning, openSession }: {
  macOS: boolean;
  windows: boolean;
  morning?: MorningBriefSettings;
  openSession: (session: AgentSession) => void;
}) {
  const [channels, setChannels] = useState<RemoteChannelStatus[]>([]);
  const [provider, setProvider] = useState<RemoteProvider>('telegram');
  const [brief, setBrief] = useState(morning ?? initialMorning);
  const [briefBusy, setBriefBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const [loadError, setLoadError] = useState('');
  const channel = channels.find((item) => item.provider === provider);

  useEffect(() => {
    let alive = true;
    const refresh = async () => {
      try {
        const data = await window.pilotAPI.getRemoteChannels();
        if (alive) { setChannels(data); setLoadError(''); }
      } catch { if (alive) setLoadError('暂时无法读取远程网关状态。'); }
    };
    void refresh();
    const id = setInterval(refresh, 3500);
    return () => { alive = false; clearInterval(id); };
  }, []);
  useEffect(() => setBrief(morning ?? initialMorning), [morning]);

  async function updateBrief(run: boolean) {
    setBriefBusy(true);
    setNotice(undefined);
    try {
      const result = run ? await window.pilotAPI.runMorningBrief(brief) : await window.pilotAPI.saveMorningBrief(brief);
      if (!result.ok) throw new Error(result.error);
      if (run) openSession(result.session);
      else setNotice({ text: '已保存晨间简报设置。' });
    } catch (failure) { setNotice({ text: (failure as Error).message, error: true }); }
    finally { setBriefBusy(false); }
  }

  return <section id="settings-connections" className="panel-card settings-connections">
    <h2>远程与日程</h2>
    <h3>远程网关</h3>
    <p className="settings-hint">允许指定单聊派单和审批。Intovo 需要保持运行并联网。任务产物会回传给发起者。</p>
    <div className="connection-providers" role="group" aria-label="远程渠道">
      {REMOTE_PROVIDERS.map((name) => <button type="button" className="btn btn-ghost" key={name}
        aria-pressed={provider === name} onClick={() => setProvider(name)}>{titles[name]}</button>)}
    </div>
    {loadError && <p className="connection-error" role="alert">{loadError}</p>}
    {channel && <ChannelForm key={channel.provider} channel={channel} onSave={setChannels} />}
    {(macOS || windows) && <MailSettings macOS={macOS} />}
    {(macOS || windows) && <div className="morning-settings">
      <h3>晨间简报</h3>
      {macOS && <p className="settings-hint">第一次使用时，点「读取并预览」授予所选的 macOS 权限。</p>}
      <div className="connection-actions">
        <label><input type="checkbox" checked={brief.enabled}
          onChange={(e) => setBrief({ ...brief, enabled: e.target.checked })} /> 每天生成</label>
        <label>本地时间 <input type="time" value={brief.time} onChange={(e) => setBrief({ ...brief, time: e.target.value })} /></label>
      </div>
      <div className="connection-actions">
        {([['calendar', '日历'], ['reminders', '提醒事项'], ['notes', '备忘录'], ['mail', '未读邮件']] as const)
          .filter(([key]) => key !== 'notes' || macOS).map(([key, text]) =>
          <label key={key}><input type="checkbox" checked={brief[key]} onChange={(e) => setBrief({ ...brief, [key]: e.target.checked })} /> {text}</label>)}
      </div>
      <div className="connection-actions">
        <button type="button" className="btn btn-ghost" disabled={briefBusy} onClick={() => void updateBrief(true)}>
          {briefBusy ? '正在读取…' : '读取并预览'}
        </button>
        <button type="button" className="btn btn-primary" disabled={briefBusy} onClick={() => void updateBrief(false)}>保存简报设置</button>
      </div>
      {notice && <p role={notice.error ? 'alert' : 'status'} className={notice.error ? 'connection-error' : 'connection-status'}>{notice.text}</p>}
    </div>}
  </section>;
}
