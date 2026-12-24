import { useEffect, useState } from 'react';
import { copyText } from '../../shared/copyText';

export interface LicenseExpiryWarningInfo {
  daysLeft: number;
  expiresDate: string;
  licenseId: string;
  machineId: string;
  urgent: boolean;
  message: string;
}

const DAY_MS = 86_400_000;

/**
 * Computes a gentle pre-expiry renewal notice when an activated offline license
 * has between 0 and `warnDays` (default 7) days remaining.
 */
export function computeLicenseExpiryWarning(
  status: {
    activated?: boolean;
    machineId?: string;
    license?: { id?: string; expiresAt?: string };
  } | null | undefined,
  nowMs = Date.now(),
  warnDays = 7
): LicenseExpiryWarningInfo | null {
  if (!status || status.activated !== true || !status.license?.expiresAt) return null;
  const expMs = Date.parse(status.license.expiresAt);
  if (!Number.isFinite(expMs)) return null;
  const remainingMs = expMs - nowMs;
  if (remainingMs <= 0 || remainingMs > warnDays * DAY_MS) return null;
  const daysLeft = Math.max(1, Math.ceil(remainingMs / DAY_MS));
  const expiresDate = status.license.expiresAt.slice(0, 10);
  const licenseId = status.license.id || 'PRO';
  const machineId = status.machineId || '';
  const urgent = daysLeft <= 2;
  return {
    daysLeft,
    expiresDate,
    licenseId,
    machineId,
    urgent,
    message: urgent
      ? `⚠️ 离线授权（${licenseId}）仅剩 ${daysLeft} 天到期（${expiresDate}），请尽快更换新激活码以免中断工作流。`
      : `⏳ 离线授权（${licenseId}）将于 ${expiresDate} 到期（剩余 ${daysLeft} 天），建议提前联系续期。`
  };
}

export function LicenseExpiryBanner({
  desktopAvailable,
  onOpenSettings,
  onNotify
}: {
  desktopAvailable: boolean;
  onOpenSettings: () => void;
  onNotify: (msg: string) => void;
}) {
  const [warning, setWarning] = useState<LicenseExpiryWarningInfo | null>(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (!desktopAvailable) return;
    let alive = true;
    const apply = (st: any) => {
      if (!alive) return;
      setWarning(computeLicenseExpiryWarning(st));
    };
    void window.pilotAPI?.getLicenseStatus?.().then(apply).catch(() => {});
    const unsub = window.pilotAPI?.onLicenseUpdate?.(apply);
    return () => {
      alive = false;
      unsub?.();
    };
  }, [desktopAvailable]);

  if (!warning || dismissed) return null;

  return (
    <div
      role="status"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
        flexWrap: 'wrap',
        padding: '7px 14px',
        fontSize: 12.5,
        background: warning.urgent ? 'rgba(239, 68, 68, 0.14)' : 'rgba(245, 158, 11, 0.14)',
        borderBottom: warning.urgent
          ? '1px solid rgba(239, 68, 68, 0.35)'
          : '1px solid rgba(245, 158, 11, 0.35)'
      }}
    >
      <span>{warning.message}</span>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        {warning.machineId && (
          <button
            type="button"
            className="btn btn-ghost"
            style={{ fontSize: 11.5, padding: '2px 8px' }}
            onClick={async () => {
              await copyText(warning.machineId);
              onNotify(`📋 已复制本机设备码：${warning.machineId}`);
            }}
          >
            📋 复制设备码
          </button>
        )}
        <button
          type="button"
          className="btn btn-primary"
          style={{ fontSize: 11.5, padding: '2px 9px' }}
          onClick={onOpenSettings}
        >
          前往续期
        </button>
        <button
          type="button"
          className="btn btn-ghost"
          aria-label="暂时忽略到期提醒"
          style={{ fontSize: 11.5, padding: '2px 6px' }}
          onClick={() => setDismissed(true)}
        >
          ✕
        </button>
      </div>
    </div>
  );
}
