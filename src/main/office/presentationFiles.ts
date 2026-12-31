import { lstatSync } from 'node:fs';
import path from 'node:path';
import type { PresentationFile, PresentationPreview } from '../../shared/presentation';
import type { AgentSession, ChatMessage } from '../../shared/types';
import { assertTaskPath } from '../agent/taskPath';
import { captureFileVersion } from '../store/fileVersionGuard';
import { readPresentation } from './officeFile';

const maxBytes = 12 * 1024 * 1024;
const stale = '这份演示文稿已移动或发生变化，请重新添加文件。';

export function rememberPresentation(
  session: AgentSession,
  message: ChatMessage,
  file: string,
  slide?: number,
  provisional?: boolean,
  input?: PresentationFile,
  chartSource?: PresentationFile['chartSource']
) {
  if (!/\.pptx$/i.test(file) || !path.isAbsolute(file)) return;
  try {
    assertTaskPath(session.workspaceDir, file);
    const info = lstatSync(file, { bigint: true });
    if (!info.isFile() || info.size > BigInt(maxBytes)) return;
    const version = captureFileVersion(file, undefined, info);
    if (!version.exists) return;
    // Persist the source reference only. Reopen both verified versions when the user asks for a comparison.
    const previous =
      input &&
      session.messages.find(
        (candidate) =>
          candidate.role === 'assistant' &&
          candidate.id !== message.id &&
          candidate.artifacts?.includes(input.file) &&
          candidate.presentationFiles?.some(
            (item) =>
              item.file === input.file &&
              item.version.identity === input.version.identity &&
              item.version.digest === input.version.digest
          )
      );
    const revisedFrom =
      previous && input && slide ? { messageId: previous.id, file: input.file, slide } : undefined;
    message.presentationFiles = [
      ...(message.presentationFiles ?? []).filter((item) => item.file !== file),
      { file, version, slide, provisional, revisedFrom, chartSource }
    ].slice(-12);
  } catch {
    // External and linked deliveries remain available through the normal file controls.
  }
}

export function presentationSnapshot(workspace: string, source: PresentationFile) {
  const { file, version } = source;
  const chunks: Buffer[] = [];
  try {
    assertTaskPath(workspace, file);
    const current = captureFileVersion(file, { realPath: version.realPath, maxBytes, chunks });
    if (
      current.exists &&
      version.exists &&
      current.identity === version.identity &&
      current.digest === version.digest &&
      current.size === version.size
    ) {
      return Buffer.concat(chunks);
    }
  } catch {
    /* Present the same error for a missing or changed file. */
  }
  throw Error(stale);
}

export async function previewPresentation(
  session: AgentSession | undefined,
  messageId: string,
  file: string
): Promise<PresentationPreview> {
  const message = session?.messages.find((m) => m.id === messageId && m.role === 'assistant');
  const source = message?.presentationFiles?.find((item) => item.file === file);
  if (!session || !message?.artifacts?.includes(file) || !source)
    return { ok: false, message: '当前会话中未找到这份演示文稿。' };
  try {
    const bytes = presentationSnapshot(session.workspaceDir, source);
    const deck = await readPresentation(file, bytes);
    return { ok: true, deck };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error && error.message === stale ? stale : '预览不可用，请在本地查看原件。'
    };
  }
}
