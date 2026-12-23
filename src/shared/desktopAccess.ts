import type { SystemPermissions } from './types';

export type DesktopPermission = 'accessibility' | 'screen-recording';

export interface DesktopPermissionIssue {
  missing: DesktopPermission[];
  unavailable?: true;
}

export const desktopPermissionLabels: Record<DesktopPermission, string> = {
  accessibility: '辅助功能',
  'screen-recording': '屏幕录制'
};

export function macSystemPermissions(value: unknown): SystemPermissions {
  if (
    !value ||
    typeof value !== 'object' ||
    !('accessibility' in value) ||
    typeof value.accessibility !== 'boolean' ||
    !('screenRecording' in value) ||
    typeof value.screenRecording !== 'boolean'
  ) {
    return { platform: 'darwin', accessibility: false, screenRecording: false, unavailable: true };
  }
  return {
    platform: 'darwin',
    accessibility: value.accessibility,
    screenRecording: value.screenRecording,
    inputMonitoring:
      'inputMonitoring' in value && typeof value.inputMonitoring === 'boolean'
        ? value.inputMonitoring
        : undefined
  };
}

export function desktopPermissionIssue(status?: SystemPermissions): DesktopPermissionIssue | undefined {
  if (
    !status ||
    status.unavailable ||
    typeof status.accessibility !== 'boolean' ||
    typeof status.screenRecording !== 'boolean'
  )
    return { missing: [], unavailable: true };
  if (status.platform !== 'darwin') return;
  const missing: DesktopPermission[] = [];
  if (!status.accessibility) missing.push('accessibility');
  if (!status.screenRecording) missing.push('screen-recording');
  return missing.length ? { missing } : undefined;
}

export function desktopPermissionNotice(issue: DesktopPermissionIssue) {
  if (issue.unavailable) return '暂时无法检测桌面权限，请重新检查。';
  const labels = issue.missing.map((name) => '「' + desktopPermissionLabels[name] + '」').join('和');
  return (
    `请在 macOS 系统设置中为当前运行的 PetPilot.app 开启${labels}。` +
    '如有多个副本，可在工作台「设置 → 系统权限」中点「在访达中显示当前应用」核对。'
  );
}
