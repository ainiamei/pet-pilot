import { useEffect, useState } from 'react';
import type { CanonicalBundleStatus, MacSystemPermission, SystemPermissions, WorkspaceAccessCheck } from '../../../shared/types';

const workspaceStatus: Record<WorkspaceAccessCheck['status'], string> = {
  readable: '当前工作目录可读取。',
  denied: '系统限制了当前工作目录的读取。请检查系统授权，或选择一个可访问的目录。',
  unavailable: '当前工作目录不可用。请确认目录仍存在，或重新选择。'
};

export function SystemPermissionsPanel({ permissions, setPermissions, workspaceDir }: {
  permissions: SystemPermissions;
  setPermissions: (value: SystemPermissions) => void;
  workspaceDir: string;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [workspace, setWorkspace] = useState<WorkspaceAccessCheck>();
  const [bundleInfo, setBundleInfo] = useState<CanonicalBundleStatus>();

  const refreshBundleInfo = () => {
    if (permissions.platform !== 'darwin') return;
    window.pilotAPI?.getAppBundleInfo?.().then((info: CanonicalBundleStatus) => {
      if (info?.currentBundlePath) setBundleInfo(info);
    }).catch(() => {});
  };

  useEffect(() => {
    refreshBundleInfo();
  }, [permissions.platform]);

  const status = (granted?: boolean) => granted === undefined ? '待检查' : granted ? '已授权' : '待开启';
  const rows: Array<{ target: MacSystemPermission; label: string; detail: string; status: string }> = [
    { target: 'accessibility', label: '辅助功能', detail: '识别和操作桌面控件。', status: status(permissions.accessibility) },
    { target: 'screen-recording', label: '屏幕录制', detail: '识别截图和自绘界面。', status: status(permissions.screenRecording) },
    { target: 'input-monitoring', label: '输入监控', detail: '录制键鼠示范。', status: status(permissions.inputMonitoring) },
    { target: 'full-disk-access', label: '完全磁盘访问权限', detail: '访问受保护的文件。请在列表中开启 PetPilot，缺少该项时用「+」添加应用。', status: '在系统设置确认' }
  ];

  async function run(action: () => Promise<void>, failure: string) {
    setBusy(true);
    setError('');
    setNotice('');
    try { await action(); }
    catch { setError(failure); }
    finally { setBusy(false); }
  }

  return (
    <div className="system-permissions">
      <h3 className="settings-subhead">系统授权与固定路径签名固化</h3>
      {permissions.platform === 'darwin' && <>
        <p className="settings-hint">固定安装在 <code>/Applications/PetPilot.app</code> 并清理散落副本后，macOS 隐私授权一次即可长期稳定生效。</p>
        {bundleInfo && (
          <div style={{ margin: '8px 0 12px', padding: '10px 12px', borderRadius: 8, background: bundleInfo.isCanonical && bundleInfo.duplicateBundles.length === 0 ? 'var(--panel-2, rgba(34,197,94,0.08))' : 'var(--warning-bg)', border: '1px solid var(--line)', fontSize: 12, lineHeight: 1.6 }}>
            <div>
              <strong>{bundleInfo.isCanonical ? '✅ 已运行在唯一标准路径：' : '📍 当前运行实例路径：'}</strong>
              <code>{bundleInfo.currentBundlePath}</code>
            </div>
            <div>
              <strong>🔐 签名身份：</strong>
              <span>{bundleInfo.signingIdentity}</span>
              {bundleInfo.cdHash && <span style={{ marginLeft: 8, opacity: 0.75 }}>CDHash: <code>{bundleInfo.cdHash.slice(0, 12)}…</code></span>}
            </div>
            {(!bundleInfo.isCanonical || bundleInfo.duplicateBundles.length > 0) && (
              <div style={{ marginTop: 4, color: 'var(--danger-text)' }}>
                {!bundleInfo.isCanonical && <div>⚠️ 当前未从固定路径 <code>/Applications/PetPilot.app</code> 启动；建议点击下方「🚀 一键安装/迁移至 /Applications 并清理旧副本」。</div>}
                {bundleInfo.duplicateBundles.length > 0 && (
                  <div>⚠️ 检测到本机还存在 {bundleInfo.duplicateBundles.length} 个重复 <code>PetPilot.app</code> 副本（会导致 macOS 辅助功能/录屏开关绑错对象）。一键安装或清理会将旧副本安全移至废纸篓并注销残影。</div>
                )}
              </div>
            )}
          </div>
        )}
        <ul className="system-permissions-list">
          {rows.map((row) => <li key={row.target}>
            <div>
              <strong>{row.label}</strong>
              <p className="settings-hint">{row.detail}</p>
            </div>
            <span className="phase-badge">{row.status}</span>
            <button type="button" className={row.target === 'full-disk-access' ? 'btn btn-primary' : 'btn btn-ghost'}
              aria-label={`打开${row.label}设置`} disabled={busy}
              onClick={() => void run(() => window.pilotAPI.requestPermissions(row.target), '无法打开系统设置。请在 macOS 的「隐私与安全性」中查看这项授权。')}>
              打开设置
            </button>
          </li>)}
        </ul>
      </>}
      <div className="system-permissions-actions" style={{ flexWrap: 'wrap', gap: 8 }}>
        {permissions.platform === 'darwin' && <>
          {(!bundleInfo?.isCanonical || (bundleInfo?.duplicateBundles.length ?? 0) > 0) && (
            <button type="button" className="btn btn-primary" disabled={busy}
              onClick={() => void run(async () => {
                const res = await window.pilotAPI.installCanonicalApp({ relaunch: !bundleInfo?.isCanonical });
                if (!res.ok) throw new Error(res.error || '安装失败');
                setNotice(`已固化至 ${res.canonicalPath}，清理了 ${res.cleanedDuplicates.length} 个旧副本${res.relaunching ? '，正在切换至标准应用重启…' : '。'}`);
                refreshBundleInfo();
              }, '安装至 /Applications/PetPilot.app 失败，请检查 /Applications 写入权限。')}>
              🚀 {bundleInfo?.isCanonical ? `清理 ${bundleInfo.duplicateBundles.length} 个旧副本并校验签名` : '一键安装/迁移至 /Applications 并清理旧副本'}
            </button>
          )}
          <button type="button" className="btn btn-ghost" disabled={busy}
            onClick={() => void window.pilotAPI?.revealRunningApp?.()}>
            📂 在访达定位标准应用 (拖入系统权限)
          </button>
          <button type="button" className="btn btn-ghost" disabled={busy}
            onClick={() => void window.pilotAPI?.relaunchApp?.()}>
            🔄 授权后重启生效
          </button>
          <button type="button" className="btn btn-ghost" disabled={busy}
            onClick={() => void run(async () => {
              setPermissions(await window.pilotAPI.checkPermissions());
              refreshBundleInfo();
            }, '暂时无法检查授权状态。')}>
            刷新授权状态
          </button>
        </>}
        <button type="button" className="btn btn-ghost" disabled={busy}
          onClick={() => void run(async () => setWorkspace(await window.pilotAPI.checkWorkspaceAccess()), '暂时无法检查工作目录。')}>
          检查当前工作目录
        </button>
      </div>
      <div className="settings-hint" role="status" aria-live="polite">
        {error || notice || (workspace?.directory === workspaceDir && workspaceStatus[workspace.status])}
      </div>
    </div>
  );
}
