import { useCallback, useEffect, useRef, useState } from 'react';
import {
  desktopPermissionIssue,
  desktopPermissionLabels,
  type DesktopPermission
} from '../../../shared/desktopAccess';
import type { SystemPermissions, TaskCheckpoint } from '../../../shared/types';
import './desktopPermissionRecovery.css';

interface Props {
  checkpoint: TaskCheckpoint;
  update: (next: SystemPermissions) => void;
  resume: () => Promise<void>;
  resuming: boolean;
  settings: () => void;
}

export function DesktopPermissionRecovery({ checkpoint, update, resume, resuming, settings }: Props) {
  const [permissions, setPermissions] = useState<SystemPermissions>();
  const [checking, setChecking] = useState(true);
  const [opening, setOpening] = useState(false);
  const [notice, setNotice] = useState('');
  const revision = useRef(0);
  const refresh = useCallback(async () => {
    const current = ++revision.current;
    setChecking(true);
    setNotice('');
    let next: SystemPermissions | undefined;
    try {
      next = await window.pilotAPI.checkPermissions();
    } catch {
      // A bridge failure is not evidence of denial or approval.
    }
    if (current !== revision.current) return;
    const status: SystemPermissions =
      next?.platform === 'darwin' && !desktopPermissionIssue(next)?.unavailable
        ? next
        : { platform: 'darwin', accessibility: false, screenRecording: false, unavailable: true };
    setPermissions(status);
    update(status);
    setChecking(false);
  }, [update]);
  useEffect(() => {
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => {
      revision.current++;
      window.removeEventListener('focus', onFocus);
    };
  }, [refresh]);

  const dispatch = checkpoint.weChatDispatch;
  const draft = checkpoint.weChatDraft;
  const target = dispatch ?? draft ?? checkpoint.weChatTarget;
  const issue = desktopPermissionIssue(permissions);
  const missing = issue?.missing ?? [];
  const next = missing[0];
  const busy = opening || checking || resuming;
  async function open(permission: DesktopPermission) {
    setOpening(true);
    setNotice('');
    try {
      await window.pilotAPI.requestPermissions(permission);
      await refresh();
    } catch {
      setNotice('无法打开系统设置。请在“隐私与安全性”中检查 PetPilot 的授权。');
    } finally {
      setOpening(false);
    }
  }

  const status = checking
    ? '正在核对桌面权限…'
    : issue?.unavailable
      ? '暂时无法检测桌面权限。'
      : next
        ? '待开启' + missing.map((key) => '「' + desktopPermissionLabels[key] + '」').join('和')
        : '辅助功能和屏幕录制均已开启';
  return (
    <section className="permission-recovery" aria-label="微信任务授权">
      <strong>{dispatch ? '核对原发送记录' : draft ? '核对微信草稿' : '微信消息尚未发送'}</strong>
      {target && (
        <div className="permission-target">
          收件人 <bdi>{target.recipient}</bdi> · <bdi>{target.text}</bdi>
        </div>
      )}
      <div role="status" aria-live="polite">
        {notice || status}
      </div>
      <div className="permission-hint">
        {dispatch
          ? '继续后只查询原会话，不会再次发送。'
          : draft
            ? '继续时不会重新粘贴。若原草稿仍在，需再次确认才会发送。'
            : '授权后不会自动发送。继续时会再次核对联系人和消息。'}
      </div>
      <div className="permission-actions">
        {next && (
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void open(next)}>
            打开{desktopPermissionLabels[next]}设置
          </button>
        )}
        {!issue && (
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void resume()}>
            {dispatch ? '只核对发送记录' : draft ? '核对原草稿' : '核对并继续发送'}
          </button>
        )}
        <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void refresh()}>
          重新检查权限
        </button>
        <button type="button" className="link-btn" onClick={settings}>
          管理权限
        </button>
      </div>
    </section>
  );
}
