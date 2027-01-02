import { randomUUID } from 'node:crypto';
import { linkSync, lstatSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ToolCallEntry } from '../../shared/types';
import { captureFileVersion, matchesFileVersion } from '../store/fileVersionGuard';
import { getSharedUndoLedger } from '../store/undoLedger';
import { copyDestination, type LocalFileContext } from '../agent/localFileTurn';
import { rememberWord } from '../agent/wordRequest';
import { estimate } from './estimate';
import { materials } from './materials';
import { inspectEvidence, quotes } from './evidence';
import { industrialDocument } from './documents';
import type { IndustrialRequest } from './intent';
import type { Attachment } from './tables';

function snapshot(paths: string[]) {
  if (paths.length > 12) throw Error('每次最多添加 12 个附件。');
  let remaining = 48 * 1024 * 1024;
  const seen = new Set<string>();
  return paths.map((file) => {
    if (!path.isAbsolute(file)) throw Error('请直接添加本地文件。');
    const info = lstatSync(file, { bigint: true });
    const chunks: Buffer[] = [];
    const version = captureFileVersion(
      file,
      { realPath: realpathSync.native(file), maxBytes: Math.min(remaining, 16 * 1024 * 1024), chunks },
      info
    );
    if (!version.exists || !version.identity || seen.has(version.identity))
      throw Error('同一文件不可重复添加。');
    seen.add(version.identity);
    remaining -= Number(info.size);
    return {
      name: path.basename(file),
      bytes: Buffer.concat(chunks),
      verify: () => matchesFileVersion(file, version)
    };
  });
}

function prepare({ task, title, prompt }: IndustrialRequest, files: Attachment[], signal: AbortSignal) {
  switch (task) {
    case 'bom':
    case 'shortage':
      return materials(files, task === 'shortage', signal);
    case 'drawing':
    case 'agreement':
      return inspectEvidence(files, task === 'agreement', signal);
    case 'estimate':
      return estimate(prompt, files, signal);
    case 'quotes':
      return quotes(files, signal);
    default:
      return industrialDocument(task, title, prompt, files);
  }
}

function requestedName(prompt: string, extension: string) {
  const value = prompt.match(/(?:另存为|命名为|保存为|文件名为)\s*["“「]?([^”」"\n，。；,;]+)/u)?.[1]?.trim();
  if (!value) return;
  const base = value.toLowerCase().endsWith(extension) ? value.slice(0, -extension.length) : value;
  if (!/^[\p{L}\p{N} _()（）-]{1,60}$/u.test(base) || /^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(base.trim()))
    throw Error('请指定工作区内的新文件名，扩展名应为 ' + extension + '。');
  return base + extension;
}

export async function runIndustryTurn(request: IndustrialRequest, ctx: LocalFileContext) {
  const { session, assistantMsg: reply, signal } = ctx;
  const { task, title, files, prompt } = request;
  const excel = ['bom', 'shortage', 'quotes', 'estimate', 'drawing', 'agreement'].includes(task);
  const ext = excel ? '.xlsx' : '.docx';
  reply.routeBadge = '本地 · ' + title;
  reply.firstTokenMs = Date.now() - ctx.startedAt;
  const call: ToolCallEntry = {
    id: randomUUID(),
    name: 'export_office_document',
    args: { format: ext.slice(1), title },
    status: 'running'
  };
  try {
    if (request.clarify) throw Error(request.clarify);
    if (!files.length && excel)
      throw Error(
        task === 'bom' || task === 'shortage'
          ? '请按顺序附上两份表格，或一个有两张工作表的 XLSX。'
          : '请将待处理的本地文件拖到聊天框。'
      );
    signal.throwIfAborted();
    const { file, verify } = copyDestination(session, requestedName(prompt, ext), title, ext);
    call.args.outputPath = file;
    (reply.toolCalls ??= []).push(call);
    ctx.markTool(false);
    ctx.onPresenceChange({
      phase: 'planning',
      statusText: '正在本机处理' + title + '…',
      sessionId: session.id
    });
    ctx.publishReply();
    const inputs = snapshot(files);
    const result = await prepare(request, inputs, signal);
    signal.throwIfAborted();
    const denied = await ctx.authorize(call, (waiting) => {
      call.status = waiting ? 'awaiting_approval' : 'running';
      if (waiting) reply.assistedExecution = true;
      ctx.publishReply();
    });
    if (denied) throw Error(denied);
    signal.throwIfAborted();
    verify(file);
    if (inputs.some((input) => !input.verify())) throw Error('核对期间附件已变化，请重新添加。');
    ctx.markTool(true);
    const temp = path.join(path.dirname(file), '.intovo-' + randomUUID() + '.tmp');
    writeFileSync(temp, result.bytes, { flag: 'wx', mode: 0o600 });
    try {
      if (!readFileSync(temp).equals(result.bytes)) throw Error('暂存文件回读失败。');
      signal.throwIfAborted();
      verify(file);
      linkSync(temp, file);
    } finally {
      unlinkSync(temp);
    }
    reply.artifacts = [file];
    const ledger = getSharedUndoLedger(path.dirname(ctx.store.getWorkflowFile()));
    const transaction = ledger.recordCreatedFile(file, '生成 ' + path.basename(file), {
      requireSeal: true,
      sessionId: session.id
    });
    ledger.sealTransaction(transaction.id);
    ctx.registerUndo(transaction);
    if (!excel) rememberWord(reply, file);
    const incomplete =
      'incomplete' in result && typeof result.incomplete === 'string' ? result.incomplete : undefined;
    reply.requirements = [{ label: '核对生成内容与来源', passed: true, detail: result.check }];
    if (incomplete)
      reply.requirements.push({ label: '核对估价参数并计算金额', passed: false, detail: incomplete });
    reply.content = '已在本机生成 ' + path.basename(file) + '。' + result.summary + '\n\n' + result.check;
    call.status = 'done';
    call.result = result.check;
    call.verification = 'artifact';
    if (incomplete) {
      reply.runStatus = 'needs_verification';
      ctx.onPresenceChange({
        phase: 'needs_verification',
        statusText: '已整理图纸，计价参数待补充',
        sessionId: session.id
      });
      return;
    }
    reply.runStatus = 'completed';
    ctx.onPresenceChange({ phase: 'completed', statusText: title + '已保存', sessionId: session.id });
  } catch (error) {
    call.status = 'error';
    signal.throwIfAborted();
    call.result = error instanceof Error ? error.message : '请检查输入文件。';
    reply.content =
      (reply.artifacts?.length ? '文件已写入，后续核对未完成。' : '未生成' + title + '。') + call.result;
    reply.runStatus = 'needs_verification';
    ctx.onPresenceChange({ phase: 'needs_verification', statusText: reply.content, sessionId: session.id });
  }
}
