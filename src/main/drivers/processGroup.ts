import { setTimeout as delay } from 'node:timers/promises';

export const stopTimeoutMs = 2000;

export function signalGroup(pid: number, signal: 'SIGTERM' | 'SIGKILL' | 0) {
  // Only address a detached POSIX child's own group. Neither 0 nor -1
  // identifies an individual process group.
  if (!Number.isSafeInteger(pid) || pid <= 1) return 'unknown';
  try {
    process.kill(-pid, signal);
    return 'present';
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ESRCH' ? 'gone' : 'unknown';
  }
}

/** The initiating thread already sent SIGTERM. Keep the grace period even
 * when the caller is busy. Never signal a group again after losing it. */
export async function escalateGroup(pid: number, started: bigint) {
  const elapsed = () => Number(process.hrtime.bigint() - started) / 1e6;
  while (signalGroup(pid, 0) === 'present') {
    const remaining = 350 - elapsed();
    if (remaining <= 0) {
      // A suspended computer may have resumed long after the stop deadline.
      if (elapsed() < stopTimeoutMs) signalGroup(pid, 'SIGKILL');
      return;
    }
    await delay(Math.min(remaining, 20));
  }
}
