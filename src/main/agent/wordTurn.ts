import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { AgentSession, ToolCallEntry } from '../../shared/types';
import type { WordSource } from '../../shared/wordRevision';
import { locateWordChanges, patchOfficeFile } from '../office/officeFile';
import { captureFileVersion, matchesFileVersion } from '../store/fileVersionGuard';
import { getSharedUndoLedger } from '../store/undoLedger';
import { assertTaskPath } from './taskPath';
import { copyDestination, type LocalFileContext } from './localFileTurn';
import { wordLimit, wordSource, type WordRequest } from './wordRequest';

const stale = '原稿已被修改、替换或移动，请重新添加 Word 文档并核对目标。';
function original(session: AgentSession, source: WordSource) {
  const { file, version, attachmentId } = source;
  if (attachmentId) {
    const input = session.messages.find((item) => item.id === attachmentId);
    if (
      !input ||
      input.role !== 'user' ||
      input.inherited ||
      input.attachments?.length !== 1 ||
      input.attachments[0] !== file ||
      !input.wordFiles?.some(
        (item) =>
          item.file === file &&
          item.attachmentId === attachmentId &&
          item.version.identity === version.identity &&
          item.version.digest === version.digest
      )
    )
      throw Error(stale);
  } else {
    assertTaskPath(session.workspaceDir, file);
    if (
      !session.messages.some(
        (item) =>
          item.role === 'assistant' &&
          !item.inherited &&
          item.runStatus === 'completed' &&
          item.artifacts?.includes(file) &&
          item.wordFiles?.some(
            (record) =>
              record.file === file &&
              record.version.digest === version.digest &&
              record.version.identity === version.identity
          )
      )
    )
      throw Error(stale);
  }
  const chunks: Buffer[] = [];
  try {
    const current = captureFileVersion(file, { realPath: version.realPath, maxBytes: wordLimit, chunks });
    if (
      current.exists &&
      version.exists &&
      current.identity === version.identity &&
      current.digest === version.digest &&
      current.size === version.size
    )
      return Buffer.concat(chunks);
  } catch {
    throw Error(stale);
  }
  throw Error(stale);
}

export async function runWordTurn(request: WordRequest, ctx: LocalFileContext) {
  const { session, assistantMsg: reply, signal } = ctx;
  reply.routeBadge = '本地修订 Word';
  reply.firstTokenMs = Date.now() - ctx.startedAt;
  if ('clarify' in request) {
    reply.content = request.clarify;
    reply.runStatus = 'answered';
    ctx.onPresenceChange({ phase: 'idle', statusText: '', sessionId: session.id });
    return;
  }
  const { source, changes, filename } = request;
  const call: ToolCallEntry = {
    id: randomUUID(),
    name: 'office_file',
    args: { action: 'inspect', path: source.file },
    status: 'running'
  };
  (reply.toolCalls ??= []).push(call);
  let current = call;
  try {
    signal.throwIfAborted();
    ctx.markTool(false);
    ctx.onPresenceChange({
      phase: 'planning',
      statusText: '正在原稿中核对段落和表格…',
      sessionId: session.id
    });
    ctx.publishReply();
    const bytes = original(session, source);
    const plan = await locateWordChanges(source.file, bytes, changes);
    signal.throwIfAborted();
    call.status = 'done';
    if (plan.question) {
      const { choices, index } = plan.question;
      reply.wordQuestion = { source, changes, filename, index, choices };
      call.result = '原稿中有 ' + choices.length + ' 处匹配。';
      reply.content =
        call.result +
        '请确认第 ' +
        (index + 1) +
        ' 项修改的位置。可以回复「第 2 处」或「全部替换」。确认前不会写入文件。';
      reply.runStatus = 'answered';
      ctx.onPresenceChange({ phase: 'idle', statusText: '', sessionId: session.id });
      return;
    }
    const { edits } = plan;
    call.result = '已定位 ' + edits.length + ' 处匹配。';
    const stem =
      path
        .basename(source.file, path.extname(source.file))
        .replace(/[^\p{L}\p{N} _()（）-]+/gu, '')
        .slice(0, 60)
        .trim() || '文档';
    const { file, verify } = copyDestination(session, filename, stem + '-修订', '.docx');
    const locations = Array.from(new Set(edits.map((item) => item.location)));
    const detail =
      locations.slice(0, 6).join('、') + (locations.length > 6 ? '等' : '') + '，共 ' + edits.length + ' 处';
    const patch: ToolCallEntry = {
      id: randomUUID(),
      name: 'office_file',
      args: { action: 'patch', path: source.file, outputPath: file, edits, wordLocations: detail },
      status: 'running'
    };
    current = patch;
    reply.toolCalls?.push(patch);
    const denied = await ctx.authorize(patch, (waiting) => {
      patch.status = waiting ? 'awaiting_approval' : 'running';
      if (waiting) reply.assistedExecution = true;
      ctx.publishReply();
    });
    signal.throwIfAborted();
    if (denied) throw Error(denied);
    const check = (input: string, output: string) => {
      signal.throwIfAborted();
      if (input !== source.file || output !== file || !matchesFileVersion(input, source.version))
        throw Error(stale);
      verify(output);
    };
    ctx.onPresenceChange({
      phase: 'planning',
      statusText: '正在核对改动、文字格式和表格结构…',
      sessionId: session.id
    });
    ctx.markTool(true);
    ctx.publishReply();
    let expected: string | undefined;
    await patchOfficeFile(source.file, file, edits, signal, {
      source: bytes,
      wordOffsets: true,
      check,
      verify: async (staged) => {
        expected = captureFileVersion(staged).digest;
      }
    });
    const saved = wordSource(file);
    if (!expected || saved.version.digest !== expected) throw Error('副本已变化，请重新核对。');
    const ledger = getSharedUndoLedger(path.dirname(ctx.store.getWorkflowFile()));
    const transaction = ledger.recordCreatedFile(file, '修订 Word ' + path.basename(file), {
      requireSeal: true,
      sessionId: session.id
    });
    ledger.sealTransaction(transaction.id);
    ctx.registerUndo(transaction);
    reply.wordFiles = [saved];
    reply.artifacts = [file];
    reply.requirements = changes.map((_, i) => ({
      label: '核对第 ' + (i + 1) + ' 项文字修改',
      passed: true,
      detail: edits
        .filter((e) => e.changeIndex === i)
        .map((e) => e.location)
        .slice(0, 10)
        .join('、')
    }));
    reply.content = '已修改' + detail + '。已另存为 ' + path.basename(file) + '，原稿保留。';
    reply.runStatus = 'completed';
    patch.verification = 'artifact';
    patch.result = reply.content;
    patch.status = 'done';
    ctx.onPresenceChange({ phase: 'completed', statusText: '已核对 Word 副本', sessionId: session.id });
  } catch (error) {
    current.status = 'error';
    signal.throwIfAborted();
    current.result = error instanceof Error ? error.message : '无法安全保存修订稿。';
    reply.content = 'Word 修订未完成。' + current.result;
    reply.runStatus = 'needs_verification';
    ctx.onPresenceChange({ phase: 'needs_verification', statusText: current.result, sessionId: session.id });
  }
}
