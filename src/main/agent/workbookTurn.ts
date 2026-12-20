import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type {
  AgentSession,
  ChatMessage,
  PetPresenceState,
  TaskCheckpoint,
  ToolCallEntry
} from '../../shared/types';
import type { AppStore } from '../store/appStore';
import { exportWorkbook, tableDestination, tableSource, type TableRequest } from './chatTableExport';
import type { TabExport } from './tabExportIntent';
import type { PageLookup } from './tabLookupIntent';
import type { readTabPage, TabReadOptions } from './tabPageLookup';
import { bindTabWorkbook, recoveredUndo } from './tabWorkbook';

type WorkbookSource = { tabExport: TabExport } | { tableExport: TableRequest; tableReply?: ChatMessage };

interface WorkbookContext {
  session: AgentSession;
  assistantMsg: ChatMessage;
  original: ChatMessage;
  checkpoint: TaskCheckpoint;
  keepCheckpoint: boolean;
  lookupOrigin?: string;
  startedAt: number;
  store: AppStore;
  signal: AbortSignal;
  authorize: (call: ToolCallEntry, waiting: (pending: boolean) => void) => Promise<string | undefined>;
  readPage: (query: PageLookup, origin: string, options: TabReadOptions) => ReturnType<typeof readTabPage>;
  activeOrigin: () => string | undefined;
  onPresenceChange: (state: PetPresenceState) => void;
  publishReply: () => void;
  registerUndo: (transaction: { id: string; label: string }) => void;
  markTool: (mutating: boolean) => void;
  persist: (reason: string) => void;
  pauseForTakeover: (detail: string) => void;
}

/** A chat export uses the previous reply. A live export must establish fresh evidence in this turn. */
export async function runWorkbookTurn(source: WorkbookSource, ctx: WorkbookContext) {
  const { session, assistantMsg, original, checkpoint, keepCheckpoint, lookupOrigin, startedAt } = ctx;
  const calls = (assistantMsg.toolCalls ??= []);
  const recovery = checkpoint.pageExport?.publication;
  const tableExport = 'tableExport' in source ? source.tableExport : undefined;
  assistantMsg.routeBadge = 'tabExport' in source ? '网页表格导出' : '本地表格导出';
  const call: ToolCallEntry = {
    id: randomUUID(),
    name: 'export_office_document',
    args: { format: 'xlsx' },
    status: 'running'
  };
  const showCall = () => {
    if (!calls.includes(call)) calls.push(call);
  };
  let approved = false;
  const approve = async () => {
    const denied = await ctx.authorize(call, (waiting) => {
      showCall();
      call.status = waiting ? 'awaiting_approval' : 'running';
      if (waiting) assistantMsg.assistedExecution = true;
    });
    if (denied) throw new Error(denied);
    approved = true;
  };
  const finishWorkbook = (file: string, text: string) => {
    call.status = 'done';
    call.verification = 'artifact';
    call.result = text;
    assistantMsg.artifacts = [file];
    (assistantMsg.requirements ??= []).push({
      label: '核对 Excel 工作表、行列顺序和单元格内容',
      passed: true,
      detail: text
    });
    assistantMsg.runStatus = 'completed';
    assistantMsg.content = [assistantMsg.content, text].filter(Boolean).join('\n\n');
    delete session.checkpoint;
    ctx.onPresenceChange({ phase: 'completed', statusText: '已保存并核对 Excel', sessionId: session.id });
  };
  try {
    if (keepCheckpoint)
      throw new Error('已保留原任务的检查点。请先完成原任务或在目标表格旁选择「保存 Excel」。');
    let markdown: string;
    let expectedRows: string[][] | undefined;
    let destination: ReturnType<typeof tableDestination>;
    if ('tabExport' in source) {
      const { tabExport } = source;
      if ('clarification' in tabExport) throw new Error(tabExport.clarification);
      if (!lookupOrigin) throw new Error('需要原网页的授权。');
      const bound = bindTabWorkbook(tabExport, session, original, lookupOrigin, checkpoint.pageExport);
      call.args.outputPath = bound.outputPath;
      if (bound.recovered) {
        call.name = 'office_file';
        call.args = { action: 'inspect', path: bound.outputPath };
        showCall();
        ctx.markTool(false);
        const tx = recoveredUndo(
          path.dirname(ctx.store.getWorkflowFile()),
          session.id,
          bound.outputPath,
          bound.publication
        );
        if (tx) ctx.registerUndo(tx);
        finishWorkbook(
          bound.outputPath,
          '已核对上次保存的 ' + path.basename(bound.outputPath) + '，没有再次写入。'
        );
        return;
      }
      destination = bound;
      checkpoint.pageLookupOrigin = lookupOrigin;
      checkpoint.pageExport = bound.pin;
      const answer = await ctx.readPage(tabExport.lookup, lookupOrigin, {
        spreadsheet: true,
        pagination: tabExport.pagination,
        scrollRows: tabExport.scrollRows,
        beforeConfirmation: async (pageCount, rowCount) => {
          if (rowCount) call.args.rowCount = rowCount;
          if (pageCount) call.args.pageCount = pageCount;
          checkpoint.pageExport = { ...bound.pin, observed: true };
          ctx.persist('请核实原页面后再导出。');
          await approve();
        },
        beforeAdvance: () => {
          if (!approved || session.tabHandoffOrigin !== lookupOrigin || ctx.activeOrigin() !== lookupOrigin)
            throw new Error('原网页的授权已改变，已停止读取。');
          bound.verifyDestination(bound.outputPath);
          if (!checkpoint.actionAttempted) {
            checkpoint.actionAttempted = true;
            ctx.persist('表格读取已开始。中断后请回到列表开头重新发起导出。');
          }
        }
      });
      ctx.signal.throwIfAborted();
      if (answer.login) {
        ctx.pauseForTakeover(answer.content);
        return;
      }
      assistantMsg.requirements = answer.checks;
      if (
        answer.reason ||
        !answer.matrix ||
        !answer.checks.length ||
        answer.checks.some((item) => !item.passed || !item.pageSource) ||
        !approved
      ) {
        throw new Error(answer.reason || '当前页没有符合条件的已核实记录。请检查筛选条件。');
      }
      markdown = answer.content;
      assistantMsg.content = markdown;
      assistantMsg.firstTokenMs = Date.now() - startedAt;
      expectedRows = answer.matrix;
    } else {
      markdown = tableSource(source.tableReply);
      destination = tableDestination(
        source.tableExport,
        session.workspaceDir,
        session.currentCwd || session.workspaceDir
      );
      call.args.outputPath = destination.outputPath;
      if (tableExport?.tableIndex !== undefined) call.args.tableIndex = tableExport.tableIndex;
      showCall();
      await approve();
    }
    showCall();
    ctx.onPresenceChange({ phase: 'computer_use', statusText: '正在保存并核对表格…', sessionId: session.id });
    ctx.publishReply();
    ctx.markTool(true);
    const pin = checkpoint.pageExport;
    const result = await exportWorkbook(
      {
        markdown,
        outputPath: destination.outputPath,
        tableIndex: tableExport?.tableIndex,
        expectedRows,
        beforePublish: pin
          ? (publication) => {
              checkpoint.actionAttempted = true;
              checkpoint.pageExport = { ...pin, publication };
              ctx.persist('正在核实工作簿写入结果。');
            }
          : undefined
      },
      {
        store: ctx.store,
        signal: ctx.signal,
        undoSession: session,
        verifyNewFile: (file) => {
          if (
            'tabExport' in source &&
            (session.tabHandoffOrigin !== lookupOrigin || ctx.activeOrigin() !== lookupOrigin)
          )
            throw new Error('原网页的授权已改变。');
          destination.verifyDestination(file);
        },
        onUndoTransaction: ctx.registerUndo
      }
    );
    finishWorkbook(result.data.filePath, result.text);
  } catch (error) {
    ctx.signal.throwIfAborted();
    call.status = 'error';
    call.result = error instanceof Error ? error.message : '无法导出表格。';
    const interrupted = Boolean(checkpoint.pageExport?.publication && !recovery);
    if (interrupted) ctx.persist('保存结果待核实，继续时只检查原文件。');
    else if (!keepCheckpoint) delete session.checkpoint;
    const summary = interrupted ? 'Excel 保存结果待核实。' : '未能导出 Excel。';
    assistantMsg.content = [assistantMsg.content, summary + call.result].filter(Boolean).join('\n\n');
    (assistantMsg.requirements ??= []).push({
      label: '导出 Excel 工作簿',
      passed: false,
      detail: call.result
    });
    assistantMsg.runStatus = assistantMsg.requirements.some((item) => item.passed && item.pageSource)
      ? 'partially_completed'
      : 'needs_verification';
    ctx.onPresenceChange({ phase: 'needs_verification', statusText: call.result, sessionId: session.id });
  } finally {
    call.durationMs = Date.now() - startedAt;
    assistantMsg.firstTokenMs ??= call.durationMs;
  }
}
