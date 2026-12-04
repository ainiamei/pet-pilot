import { useState } from 'react';
import type { MacSystemPermission, SystemPermissions, WorkspaceAccessCheck } from '../../../shared/types';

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
  const [error, setError] = useState('');
  const [workspace, setWorkspace] = useState<WorkspaceAccessCheck>();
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
    try { await action(); }
    catch { setError(failure); }
    finally { setBusy(false); }
  }

  return (
    <div className="system-permissions">
      <h3 className="settings-subhead">系统授权</h3>
      {permissions.platform === 'darwin' && <>
        <p className="settings-hint">在 macOS 的「隐私与安全性」中为 PetPilot 授权。若系统提示退出应用，请重新打开 PetPilot。</p>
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
      <div className="system-permissions-actions">
        {permissions.platform === 'darwin' && <button type="button" className="btn btn-ghost" disabled={busy}
          onClick={() => void run(async () => setPermissions(await window.pilotAPI.checkPermissions()), '暂时无法检查授权状态。')}>
          刷新授权状态
        </button>}
        <button type="button" className="btn btn-ghost" disabled={busy}
          onClick={() => void run(async () => setWorkspace(await window.pilotAPI.checkWorkspaceAccess()), '暂时无法检查工作目录。')}>
          检查当前工作目录
        </button>
      </div>
      <div className="settings-hint" role="status" aria-live="polite">
        {error || (workspace?.directory === workspaceDir && workspaceStatus[workspace.status])}
      </div>
    </div>
  );
}
