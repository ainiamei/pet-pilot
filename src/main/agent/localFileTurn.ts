import { lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { AgentSession, ChatMessage, PetPresenceState, ToolCallEntry } from '../../shared/types';
import type { AppStore } from '../store/appStore';
import { assertTaskPath } from './taskPath';

export interface LocalFileContext {
  session: AgentSession;
  assistantMsg: ChatMessage;
  store: AppStore;
  startedAt: number;
  signal: AbortSignal;
  authorize: (call: ToolCallEntry, waiting: (pending: boolean) => void) => Promise<string | undefined>;
  publishReply: () => void;
  onPresenceChange: (state: PetPresenceState) => void;
  markTool: (mutating: boolean) => void;
  registerUndo: (transaction: { id: string; label: string }) => void;
}

export function copyDestination(
  session: AgentSession,
  filename: string | undefined,
  title: string,
  extension: '.dwg' | '.docx' | '.xlsx' | '.pptx'
) {
  const cwd = session.currentCwd || session.workspaceDir;
  assertTaskPath(session.workspaceDir, cwd);
  const folder = realpathSync(cwd);
  const identity = statSync(folder, { bigint: true });
  const verify = (file: string) => {
    const current = statSync(cwd, { bigint: true });
    if (
      realpathSync(cwd) !== folder ||
      current.dev !== identity.dev ||
      current.ino !== identity.ino ||
      path.dirname(file) !== folder
    )
      throw Error('当前目录已变更，请重新确认。');
    assertTaskPath(session.workspaceDir, file);
    if (lstatSync(file, { throwIfNoEntry: false })) throw Error('同名文件已存在，请指定新文件名。');
  };
  for (let i = 1; i <= 100; i++) {
    const file = path.join(folder, filename ?? title + (i === 1 ? '' : ' (' + i + ')') + extension);
    if (!filename && lstatSync(file, { throwIfNoEntry: false })) continue;
    verify(file);
    return { file, verify };
  }
  throw Error('同名文件过多，请指定新文件名。');
}
