import { desktopPermissionIssue, type DesktopPermissionIssue } from '../../shared/desktopAccess';
import type { OSDriver } from '../drivers/osDriver';

/** An unavailable native bridge must not be treated as an authorization. */
export async function checkDesktopAccess(
  driver: Partial<Pick<OSDriver, 'checkPermissions'>>
): Promise<DesktopPermissionIssue | undefined> {
  if (!driver.checkPermissions) return;
  try {
    const status = await driver.checkPermissions();
    if (process.platform === 'darwin' && status?.platform !== 'darwin')
      return { missing: [], unavailable: true };
    return desktopPermissionIssue(status);
  } catch {
    return { missing: [], unavailable: true };
  }
}
