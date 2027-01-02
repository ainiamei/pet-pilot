import { lstatSync } from 'node:fs';
import path from 'node:path';
import type { PresentationDesign, PresentationFile, PresentationPreview } from '../../shared/presentation';
import type { AgentSession, ChatMessage } from '../../shared/types';
import { assertTaskPath } from '../agent/taskPath';
import { captureFileVersion } from '../store/fileVersionGuard';
import { readPresentation } from './officeFile';

const maxBytes = 12 * 1024 * 1024;
const stale = '这份演示文稿已移动或发生变化，请重新添加文件。';

/** Pin a single file chosen in this turn. An attachment never authorizes reading its siblings. */
export function attachedPresentation(file: string, attachmentId: string): PresentationFile {
  if (!path.isAbsolute(file) || !/\.pptx$/iu.test(file)) throw Error(stale);
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info?.isFile() || info.nlink !== 1n || info.size > BigInt(maxBytes))
    throw Error('请添加一份不超过 12 MB 的普通 PPTX 文件，不支持快捷方式或链接。');
  const version = captureFileVersion(file, undefined, info);
  if (!version.exists) throw Error(stale);
  return { file, version, attachmentId };
}

/** An imported chart grants read access to one user-selected attachment only.
 * Its evidence must never count as a generated deck or a chart write target. */
export function previousAttachment(messages: readonly ChatMessage[]) {
  const last = messages.at(-1);
  if (last?.role !== 'assistant' || last.inherited) return;
  const focus = last.chartEvidence;
  const preview = last.presentationFiles?.[0];
  if (!focus?.attachment) {
    if (
      last.runStatus === 'completed' &&
      preview?.attachmentId &&
      last.artifacts?.length === 1 &&
      last.artifacts[0] === preview.file
    )
      return { source: preview };
    return;
  }
  const i = messages.findIndex((item) => item.id === focus.messageId);
  const origin = messages[i];
  const source = origin?.presentationFiles?.[0];
  if (
    !source ||
    origin.role !== 'user' ||
    origin.inherited ||
    source.attachmentId !== origin.id ||
    source.version.digest !== focus.digest
  )
    return;
  for (const item of messages.slice(i + 1)) {
    if (item.inherited || item.attachments?.length || item.toolCalls?.length) return;
    if (item.role === 'user') continue;
    if (item.role !== 'assistant') return;
    if (
      item.runStatus === 'completed' &&
      item.presentationFiles?.[0]?.attachmentId === origin.id &&
      item.presentationFiles[0].version.digest === focus.digest
    )
      continue;
    if (
      (item.runStatus !== 'answered' &&
        !(item.runStatus === 'needs_verification' && item.chartEvidence?.table?.blocked)) ||
      item.artifacts?.length ||
      !item.chartEvidence?.attachment ||
      item.chartEvidence.messageId !== origin.id ||
      item.chartEvidence.digest !== focus.digest
    )
      return;
  }
  return { source, focus };
}

function pinnedInput(session: AgentSession, source: PresentationFile) {
  const message = session.messages.find((m) => m.id === source.attachmentId);
  if (
    !message ||
    message.role !== 'user' ||
    message.inherited ||
    message.attachments?.length !== 1 ||
    message.attachments[0] !== source.file
  )
    return;
  const original = message.presentationFiles?.find(
    (p) => p.attachmentId === message.id && p.file === source.file
  );
  if (
    original?.version.identity === source.version.identity &&
    original?.version.digest === source.version.digest &&
    original?.version.realPath === source.version.realPath &&
    original?.version.size === source.version.size
  )
    return message;
}

export function rememberPresentation(
  session: AgentSession,
  message: ChatMessage,
  file: string,
  slide?: number,
  provisional?: boolean,
  input?: PresentationFile,
  chartSource?: PresentationFile['chartSource'],
  changedSlides?: number[],
  design?: PresentationDesign,
  pageOrder?: readonly number[],
  tableHints?: string[]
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
      (input.attachmentId
        ? pinnedInput(session, input)
        : session.messages.find(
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
          ));
    const revisedFrom =
      previous && input && slide
        ? {
            messageId: previous.id,
            file: input.file,
            slide,
            ...(design && { design }),
            ...(pageOrder && { pageOrder: [...pageOrder] }),
            ...(changedSlides && changedSlides.length > 1 ? { slides: changedSlides } : {})
          }
        : undefined;
    message.presentationFiles = [
      ...(message.presentationFiles ?? []).filter((item) => item.file !== file),
      { file, version, slide, provisional, revisedFrom, chartSource, tableHints }
    ].slice(-12);
  } catch {
    // External and linked deliveries remain available through the normal file controls.
  }
}

export function presentationSnapshot(session: AgentSession, source: PresentationFile) {
  const { file, version } = source;
  const chunks: Buffer[] = [];
  try {
    if (source.attachmentId) {
      if (!pinnedInput(session, source)) throw Error(stale);
    } else assertTaskPath(session.workspaceDir, file);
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
  const message = session?.messages.find((m) => m.id === messageId);
  const source = message?.presentationFiles?.find((item) => item.file === file);
  const selected =
    message?.role === 'assistant'
      ? message.artifacts?.includes(file)
      : message?.role === 'user' && source?.attachmentId === message.id;
  if (!session || !selected || !source) return { ok: false, message: '当前会话中未找到这份演示文稿。' };
  try {
    const bytes = presentationSnapshot(session, source);
    const showEvidence =
      !!source.attachmentId &&
      session.messages.some(
        (item) =>
          item.role === 'assistant' &&
          !item.inherited &&
          item.chartEvidence?.messageId === messageId &&
          item.chartEvidence.digest === source.version.digest
      );
    const deck = await readPresentation(file, bytes, showEvidence);
    return { ok: true, deck };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error && error.message === stale ? stale : '预览不可用，请在本地查看原件。'
    };
  }
}
