import { useEffect, useRef, useState } from 'react';
import type { CanonicalBundleStatus, MacSystemPermission, SystemPermissions, WorkspaceAccessCheck } from '../../../shared/types';

const workspaceStatus: Record<WorkspaceAccessCheck['status'], string> = {
  readable: '当前工作目录可读取。',
  denied: '系统限制了当前工作目录的读取。请检查系统授权，或选择一个可访问的目录。',
  unavailable: '当前工作目录不可用。请确认目录仍存在，或重新选择。'
};

export function SystemPermissionsPanel({ permissions, setPermissions, workspaceDir, backToDraft }: {
  backToDraft?: () => void;
  permissions: SystemPermissions;
  setPermissions: (value: SystemPermissions) => void;
  workspaceDir: string;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const fromChat = Boolean(backToDraft);
  useEffect(() => {
    if (!fromChat) return;
    heading.current?.focus({ preventScroll: true });
    heading.current?.scrollIntoView({ block: 'start' });
  }, [fromChat]);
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

  const status = (granted?: boolean) => permissions.unavailable ? '暂时无法检测' : granted === undefined ? '待检查' : granted ? '已授权' : '待开启';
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
      <div className="permission-heading">
        <h3 className="settings-subhead" ref={heading} tabIndex={-1}>系统权限</h3>
        {backToDraft && <button type="button" className="link-btn" onClick={backToDraft}>返回聊天</button>}
      </div>
      {permissions.platform === 'darwin' && <>
        <p className="settings-hint">桌面操作用到辅助功能和屏幕录制，录制示范时才需要输入监控。完全磁盘访问用于受保护的文件。请在系统设置中选中当前使用的 PetPilot。</p>
        {bundleInfo && (
          <div style={{ margin: '8px 0 12px', padding: '10px 12px', borderRadius: 8, background: bundleInfo.isCanonical && bundleInfo.duplicateBundles.length === 0 ? 'var(--panel-2, rgba(34,197,94,0.08))' : 'var(--warning-bg)', border: '1px solid var(--line)', fontSize: 12, lineHeight: 1.6 }}>
            <div>
              <strong>当前应用路径 </strong>
              <code>{bundleInfo.currentBundlePath}</code>
            </div>
            <div>
              <strong>签名身份 </strong>
              <span>{bundleInfo.signingIdentity}</span>
              {bundleInfo.cdHash && <span style={{ marginLeft: 8, opacity: 0.75 }}>CDHash: <code>{bundleInfo.cdHash.slice(0, 12)}…</code></span>}
            </div>
            {(!bundleInfo.isCanonical || bundleInfo.duplicateBundles.length > 0) && (
              <div style={{ marginTop: 4, color: 'var(--danger-text)' }}>
                {!bundleInfo.isCanonical && <div>当前应用在「应用程序」目录之外。可点「在访达中显示当前应用」核对授权对象。</div>}
                {bundleInfo.duplicateBundles.length > 0 && (
                  <div>检测到 {bundleInfo.duplicateBundles.length} 个其他副本。清理前请确认不再需要这些副本。</div>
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
            <button type="button" className={row.status === '待开启' && (row.target === 'accessibility' || row.target === 'screen-recording') ? 'btn btn-primary' : 'btn btn-ghost'}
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
                const warning = bundleInfo?.isCanonical
                  ? '确认清理其他 PetPilot 应用副本并校验当前签名吗？'
                  : '确认安装到「应用程序」、清理其他 PetPilot 应用副本并重新启动吗？';
                if (!window.confirm(warning)) return;
                const res = await window.pilotAPI.installCanonicalApp({ relaunch: !bundleInfo?.isCanonical });
                if (!res.ok) throw new Error(res.error || '安装失败');
                setNotice(`已安装至 ${res.canonicalPath}，清理了 ${res.cleanedDuplicates.length} 个旧副本${res.relaunching ? '，正在切换至标准应用重启…' : '。'}`);
                refreshBundleInfo();
              }, '安装至 /Applications/PetPilot.app 失败，请检查 /Applications 写入权限。')}>
              {bundleInfo?.isCanonical ? `清理 ${bundleInfo.duplicateBundles.length} 个旧副本并校验签名` : '安装到「应用程序」并清理其他副本'}
            </button>
          )}
          <button type="button" className="btn btn-ghost" disabled={busy}
            onClick={() => void window.pilotAPI?.revealRunningApp?.()}>
            在访达中显示当前应用
          </button>
          <button type="button" className="btn btn-ghost" disabled={busy}
            onClick={() => void window.pilotAPI?.relaunchApp?.()}>
            重新启动 PetPilot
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
