import { useState } from 'react';

export interface CloudSyncRequest {
  target: string;
  passphrase: string;
  sshKey?: string;
}

export function GovernanceCloudSyncTab({
  onPush,
  onPull,
  onNotify,
  onSynced
}: {
  onPush: (req: CloudSyncRequest) => Promise<any>;
  onPull: (req: CloudSyncRequest) => Promise<any>;
  onNotify: (msg: string) => void;
  onSynced: () => void;
}) {
  const [syncTarget, setSyncTarget] = useState('');
  const [syncPassphrase, setSyncPassphrase] = useState('');
  const [syncSshKey, setSyncSshKey] = useState('');
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncStatusMsg, setSyncStatusMsg] = useState('');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 10 }}>
      <div style={{ fontSize: 11.5, opacity: 0.8, lineHeight: 1.5 }}>
        端到端 AES-256-GCM 零知识加密同步（PBKDF2 衍生密钥）：将全局记忆、ExecPolicy、Hooks 与巡检任务加密推送至本地同步目录（如 iCloud/Dropbox）或远程 ECS/SSH 路径，支持多设备三方合并。
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
        <input
          type="text"
          className="input"
          style={{ fontSize: 12 }}
          placeholder="同步目标路径或 user@host:/path/intovo.sync.enc"
          value={syncTarget}
          onChange={(e) => setSyncTarget(e.target.value)}
        />
        <input
          type="password"
          className="input"
          style={{ fontSize: 12 }}
          placeholder="加密口令（至少 6 位，仅本地加解密，绝不上传）"
          value={syncPassphrase}
          onChange={(e) => setSyncPassphrase(e.target.value)}
        />
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <input
          type="text"
          className="input"
          style={{ flex: 1, minWidth: 180, fontSize: 12 }}
          placeholder="可选：SSH 私钥路径（远程同步时填写，如 ~/.ssh/id_ed25519）"
          value={syncSshKey}
          onChange={(e) => setSyncSshKey(e.target.value)}
        />
        <button
          type="button"
          className="btn btn-primary"
          style={{ fontSize: 12 }}
          disabled={syncBusy || !syncTarget.trim() || syncPassphrase.length < 6}
          onClick={async () => {
            setSyncBusy(true);
            setSyncStatusMsg('');
            try {
              const res = await onPush({
                target: syncTarget.trim(),
                passphrase: syncPassphrase,
                sshKey: syncSshKey.trim() || undefined
              });
              const msg = res?.ok
                ? `☁️ 加密推送成功（${res.itemCount ?? 0} 项 -> ${res.target || syncTarget.trim()}）`
                : `推送失败：${res?.error || '未知错误'}`;
              setSyncStatusMsg(msg);
              onNotify(msg);
            } catch (err: any) {
              const msg = `推送失败：${err?.message || String(err)}`;
              setSyncStatusMsg(msg);
              onNotify(msg);
            } finally {
              setSyncBusy(false);
            }
          }}
        >
          {syncBusy ? '处理中…' : '⬆️ 加密推送 (Push)'}
        </button>
        <button
          type="button"
          className="btn btn-ghost"
          style={{ fontSize: 12 }}
          disabled={syncBusy || !syncTarget.trim() || syncPassphrase.length < 6}
          onClick={async () => {
            setSyncBusy(true);
            setSyncStatusMsg('');
            try {
              const res = await onPull({
                target: syncTarget.trim(),
                passphrase: syncPassphrase,
                sshKey: syncSshKey.trim() || undefined
              });
              const msg = res?.ok
                ? `📥 解密拉取并合并完成（更新 ${res.appliedCount ?? 0} 项）`
                : `拉取失败：${res?.error || '口令错误或目标不可达'}`;
              setSyncStatusMsg(msg);
              onNotify(msg);
              if (res?.ok) onSynced();
            } catch (err: any) {
              const msg = `拉取失败：${err?.message || String(err)}`;
              setSyncStatusMsg(msg);
              onNotify(msg);
            } finally {
              setSyncBusy(false);
            }
          }}
        >
          ⬇️ 拉取合并 (Pull)
        </button>
      </div>
      {syncStatusMsg && (
        <div style={{ fontSize: 11.5, padding: '6px 10px', borderRadius: 6, background: 'var(--bg-subtle, rgba(128,128,128,0.1))' }}>
          {syncStatusMsg}
        </div>
      )}
    </div>
  );
}
