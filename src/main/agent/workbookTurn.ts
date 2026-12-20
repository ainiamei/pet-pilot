import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type {
  AgentSession,
  ChatMessage,
  PetPresenceState,
  TaskCheckpoint,
  ToolCallEntry
} from '../../shared/types';
import { markdownTables } from '../export/markdownTables';
import type { AppStore } from '../store/appStore';
import { exportWorkbook, tableDestination, tableSource, type TableRequest } from './chatTableExport';
import type { LiveSteering } from './liveSteering';
import { parseTableRevision } from './tableRevision';
import {
  previewText,
  reviseSelection,
  selectColumns,
  type WorkbookSelection,
  type WorkbookContent
} from './workbookSelection';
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
  steering: LiveSteering;
  openSteering: (onInstruction?: (text: string) => void) => void;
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

class StopExport extends Error {}
class RevisedDuringSave extends Error {}

/** A chat export uses the previous reply. A live export must establish fresh evidence in this turn. */
export async function runWorkbookTurn(source: WorkbookSource, ctx: WorkbookContext) {
  const { session, assistantMsg, original, checkpoint, keepCheckpoint, lookupOrigin, startedAt } = ctx;
  const calls = (assistantMsg.toolCalls ??= []);
  const recovery = checkpoint.pageExport?.publication;
  const { steering, signal } = ctx;
  const tab = 'tabExport' in source && 'lookup' in source.tabExport ? source.tabExport : undefined;
  const tableExport = 'tableExport' in source ? source.tableExport : undefined;
  const list = tab?.lookup.scope.kind === 'list' ? tab.lookup.scope : undefined;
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
  const withdrawCall = () => {
    const index = calls.indexOf(call);
    if (index >= 0) calls.splice(index, 1);
  };
  let destination: ReturnType<typeof tableDestination>;
  let selection: WorkbookSelection = {};
  let headers: string[] | undefined;
  let content: WorkbookContent;
  let approved = false;
  let navigationApproved = false;
  const navigation: { pageCount?: number; rowCount?: number } = {};
  let remember: (() => void) | undefined;
  const workspace = session.workspaceDir;
  const cwd = session.currentCwd || workspace;
  const chatTarget = (name?: string) =>
    tableDestination({ filename: name ?? tableExport?.filename }, workspace, cwd);

  const open = (listener?: (text: string) => void) => {
    assistantMsg.steeringHint =
      list || tableExport
        ? '按 Enter 补充，如「只保留金额」「改名为清单.xlsx」「只预览」或「停止」'
        : '按 Enter 补充，如「改名为清单.xlsx」「只预览」或「停止」';
    ctx.openSteering(listener);
  };

  const revise = () => {
    const pending = steering.pending();
    const edits = pending.map((note) => parseTableRevision(note.text));
    let next = selection;
    for (const edit of edits) {
      if (!edit)
        throw new Error('未能安全应用这条补充，已停止原操作。请单独说明文件名、保留的列或是否只预览。');
      if (edit.kind === 'stop') throw new StopExport();
      if (edit.kind === 'columns' && tableExport && !headers) {
        const sheets = markdownTables(content.markdown, tableExport.tableIndex);
        if (sheets.length === 1) {
          content.expectedRows = sheets[0].rows;
          headers = sheets[0].rows[0];
        }
      }
      next = reviseSelection(next, edit, headers);
    }
    // Keep the original directory and account across approvals, even if the
    // basename changes. Previously confirmed rows remain local to this turn.
    if (!next.preview) {
      destination.verifyDestination(destination.outputPath);
      if (session.workspaceDir !== workspace || (session.currentCwd || workspace) !== cwd)
        throw new Error('原保存目录已改变。');
      if (tab && lookupOrigin) {
        const bound = bindTabWorkbook(tab, session, original, lookupOrigin, undefined, {
          filename: next.filename ?? path.basename(destination.outputPath),
          notes: [...steering.applied, ...pending]
        });
        if (bound.recovered) throw new Error('无法核实更改后的文件名。');
        destination = bound;
        checkpoint.pageExport = { ...bound.pin, observed: true };
      } else if (next.filename !== selection.filename) {
        destination = chatTarget(next.filename);
      }
    }
    selection = next;
    if (selection.preview) assistantMsg.steeringHint = '正在预览，不会写文件。输入「停止」可结束读取。';
    approved = false;
    withdrawCall();
    steering.deliver(pending);
  };

  const approve = async () => {
    for (;;) {
      signal.throwIfAborted();
      if (steering.changed) revise();
      if (steering.changed) continue;
      const moving = Boolean(navigation.rowCount || (navigation.pageCount ?? 0) > 1);
      if (selection.preview ? !moving || navigationApproved : approved) return;
      call.name = selection.preview ? 'preview_tab_table' : 'export_office_document';
      call.args = selection.preview
        ? { ...navigation }
        : {
            format: 'xlsx',
            outputPath: destination.outputPath,
            ...(tableExport?.tableIndex !== undefined && { tableIndex: tableExport.tableIndex }),
            ...(selection.columns && { columns: selection.columns }),
            ...navigation
          };
      const denied = await ctx.authorize(call, (waiting) => {
        showCall();
        call.status = waiting ? 'awaiting_approval' : 'running';
        if (waiting) assistantMsg.assistedExecution = true;
      });
      signal.throwIfAborted();
      if (steering.changed) continue;
      if (denied) throw new Error(denied);
      navigationApproved = moving;
      approved = !selection.preview;
      return;
    }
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
    if ('tabExport' in source) {
      if ('clarification' in source.tabExport) throw new Error(source.tabExport.clarification);
      if (!tab || !lookupOrigin) throw new Error('需要原网页的授权。');
      if (steering.changed) throw new Error('上次中断时有尚未处理的补充，请重新发起导出。');
      const bound = bindTabWorkbook(tab, session, original, lookupOrigin, checkpoint.pageExport, {
        notes: steering.applied
      });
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
      const interrupted = new AbortController();
      open((text) => {
        const edit = parseTableRevision(text);
        if (!edit || edit.kind === 'stop') interrupted.abort();
      });
      const answer = await ctx.readPage(tab.lookup, lookupOrigin, {
        spreadsheet: true,
        readSignal: AbortSignal.any([signal, interrupted.signal]),
        onFollowUp: (save) => {
          remember = save;
        },
        pagination: tab.pagination,
        scrollRows: tab.scrollRows,
        beforeConfirmation: async (pageCount, rowCount, columns) => {
          if (list) headers = columns;
          if (rowCount) navigation.rowCount = rowCount;
          if (pageCount) navigation.pageCount = pageCount;
          checkpoint.pageExport = { ...bound.pin, observed: true };
          ctx.persist('请核实原页面后再导出。');
          await approve();
        },
        beforeNextRead: () => (steering.changed ? approve() : undefined),
        beforeAdvance: () => {
          if (
            steering.changed ||
            !navigationApproved ||
            session.tabHandoffOrigin !== lookupOrigin ||
            ctx.activeOrigin() !== lookupOrigin
          )
            throw new Error('原网页的授权已改变，已停止读取。');
          if (!selection.preview) destination.verifyDestination(destination.outputPath);
          if (!checkpoint.actionAttempted) {
            checkpoint.actionAttempted = true;
            ctx.persist('表格读取已开始。中断后请回到列表开头重新发起导出。');
          }
        }
      });
      signal.throwIfAborted();
      if (interrupted.signal.aborted) revise();
      if (answer.login && !steering.changed) {
        ctx.pauseForTakeover(answer.content);
        return;
      }
      if (
        answer.reason ||
        !answer.matrix ||
        !answer.checks.length ||
        answer.checks.some((item) => !item.passed || !item.pageSource)
      ) {
        if (!selection.columns && !steering.changed) assistantMsg.requirements = answer.checks;
        throw new Error(answer.reason || '当前页没有符合条件的已核实记录。请检查筛选条件。');
      }
      content = { markdown: answer.content, expectedRows: answer.matrix, checks: answer.checks };
      assistantMsg.firstTokenMs = Date.now() - startedAt;
    } else {
      content = { markdown: tableSource(source.tableReply), tableIndex: tableExport?.tableIndex };
      destination = chatTarget();
      open();
    }
    for (;;) {
      await approve();
      signal.throwIfAborted();
      if (steering.changed) continue;
      const selected = selection.columns
        ? selectColumns(content, selection.columns, list?.filter?.label)
        : content;
      if (selection.preview) {
        steering.close();
        withdrawCall();
        assistantMsg.requirements = selected.checks;
        if (!selection.columns) remember?.();
        assistantMsg.content = previewText(selected);
        assistantMsg.runStatus = 'completed';
        delete session.checkpoint;
        ctx.onPresenceChange({ phase: 'completed', statusText: '仅预览，未保存文件', sessionId: session.id });
        return;
      }
      if (!approved) throw new Error('没有获得保存授权。');
      showCall();
      ctx.onPresenceChange({
        phase: 'computer_use',
        statusText: '正在保存并核对表格…',
        sessionId: session.id
      });
      ctx.publishReply();
      if (steering.changed) continue;
      ctx.markTool(true);
      const pin = checkpoint.pageExport;
      try {
        const result = await exportWorkbook(
          {
            markdown: selected.markdown,
            outputPath: destination.outputPath,
            tableIndex: selected.tableIndex,
            expectedRows: selected.expectedRows,
            beforePublish: (publication) => {
              if (steering.changed) throw new RevisedDuringSave();
              // No await between this seal and exclusive publication.
              steering.close();
              if (pin) {
                checkpoint.actionAttempted = true;
                checkpoint.pageExport = { ...pin, publication };
                ctx.persist('正在核实工作簿写入结果。');
              }
            }
          },
          {
            store: ctx.store,
            signal,
            undoSession: session,
            verifyNewFile: (file) => {
              if (steering.changed) throw new RevisedDuringSave();
              if (tab && (session.tabHandoffOrigin !== lookupOrigin || ctx.activeOrigin() !== lookupOrigin))
                throw new Error('原网页的授权已改变。');
              destination.verifyDestination(file);
            },
            onUndoTransaction: ctx.registerUndo
          }
        );
        assistantMsg.requirements = selected.checks;
        if (tab) assistantMsg.content = selected.markdown;
        if (!selection.columns) remember?.();
        finishWorkbook(result.data.filePath, result.text);
        return;
      } catch (error) {
        // writeSpreadsheet has already removed any unpublished temporary file.
        if (!(error instanceof RevisedDuringSave)) throw error;
      }
    }
  } catch (error) {
    steering.close();
    if (error instanceof StopExport) {
      withdrawCall();
      steering.deliver(steering.pending().filter((note) => parseTableRevision(note.text)?.kind === 'stop'));
      delete session.checkpoint;
      assistantMsg.content = '已按补充要求停止导出，未保存文件。';
      assistantMsg.runStatus = 'stopped';
      ctx.onPresenceChange({ phase: 'idle', statusText: '', sessionId: session.id });
      return;
    }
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
