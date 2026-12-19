import { ipcMain, shell } from 'electron';
import * as fs from 'node:fs';
import type { AgentSession } from '../../shared/types';

export interface SessionIpcStoreLike {
  createSession: (title?: string) => AgentSession;
  deleteSession: (id: string) => void;
  getSession: (id: string) => AgentSession | undefined;
  upsertSession: (session: AgentSession) => void;
  revertFileSnapshot: (sessionId: string, diffId: string) => { ok: boolean; session?: AgentSession; error?: string };
}

export interface SessionIpcDeps {
  store: SessionIpcStoreLike;
  isBusy: () => boolean;
  ownsSession: (id: string) => boolean;
  onSessionDeleted?: () => void;
  broadcastToAll: (channel: string, payload: unknown) => void;
  readGeneratedImage: (file: string) => Promise<string | null> | string | null;
  revealFile?: (file: string) => void;
  ipc?: Pick<typeof ipcMain, 'handle'>;
}

export const SESSION_IPC_CHANNELS = [
  'pilot:create-session',
  'pilot:delete-session',
  'pilot:set-session-goal',
  'pilot:reveal-artifact',
  'pilot:preview-generated-image',
  'pilot:revert-snapshot'
] as const;

/**
 * Modular Session Lifecycle & Artifact IPC registry extracted from `src/main/index.ts`.
 */
export function registerSessionIpc(deps: SessionIpcDeps): void {
  const ipc = deps.ipc || ipcMain;
  const reveal = deps.revealFile || ((file: string) => shell.showItemInFolder(file));

  ipc.handle('pilot:create-session', (_e: unknown, title?: string) => {
    return deps.store.createSession(title);
  });

  ipc.handle('pilot:delete-session', (_e: unknown, id: string) => {
    if (deps.isBusy() || deps.ownsSession(id)) return false;
    deps.store.deleteSession(id);
    deps.onSessionDeleted?.();
    return true;
  });

  ipc.handle('pilot:set-session-goal', (_e: unknown, { sessionId, goal }: { sessionId?: string; goal: string }) => {
    const text = String(goal ?? '').trim().slice(0, 1600);
    const session = (sessionId && deps.store.getSession(sessionId)) || deps.store.createSession('目标会话');
    session.goal = text || undefined;
    deps.store.upsertSession(session);
    deps.broadcastToAll('pilot:session-updated', session);
    return session;
  });

  ipc.handle('pilot:reveal-artifact', async (_e: unknown, { sessionId, file }: { sessionId: string; file: string }) => {
    const session = deps.store.getSession(sessionId);
    if (!session?.messages.some((message) => message.artifacts?.includes(file))) return false;
    if (!(await fs.promises.stat(file).then((entry) => entry.isFile()).catch(() => false))) return false;
    reveal(file);
    return true;
  });

  ipc.handle('pilot:preview-generated-image', async (_e: unknown, { sessionId, file }: { sessionId: string; file: string }) => {
    const session = deps.store.getSession(sessionId);
    if (!session?.messages.some((message) => message.artifacts?.includes(file))) return null;
    return deps.readGeneratedImage(file);
  });

  ipc.handle('pilot:revert-snapshot', (_e: unknown, data: { sessionId: string; diffId: string }) => {
    const res = deps.store.revertFileSnapshot(data.sessionId, data.diffId);
    if (res.session) {
      deps.broadcastToAll('pilot:session-updated', res.session);
    }
    return res;
  });
}
