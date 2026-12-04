import { opendir } from 'node:fs/promises';
import type { WorkspaceAccessCheck } from '../../shared/types';

export function isFilesystemAccessDenied(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'EACCES' || code === 'EPERM';
}

export async function checkWorkspaceAccess(directory: string): Promise<WorkspaceAccessCheck> {
  try {
    const handle = await opendir(directory);
    await handle.close();
    return { directory, status: 'readable' };
  } catch (error) {
    return { directory, status: isFilesystemAccessDenied(error) ? 'denied' : 'unavailable' };
  }
}
