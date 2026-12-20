import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { ChatMessage } from '../../shared/types';
import { writeSpreadsheet, type SpreadsheetExport } from '../export/spreadsheetExport';
import { getSharedUndoLedger } from '../store/undoLedger';
import { assertTaskPath } from './taskPath';
import type { ToolExecutionContext } from './tools/builtinTools';

export interface TableRequest {
  filename?: string;
  tableIndex?: number;
}

function ordinal(value: string) {
  if (/^\d+$/.test(value)) return Number(value);
  const digits = '零一二三四五六七八九';
  const [tens, units] = value.split('十');
  if (units === undefined) return digits.indexOf(value);
  return (tens ? digits.indexOf(tens) : 1) * 10 + (units ? digits.indexOf(units) : 0);
}

/** Only a standalone request for an existing answer may reuse its visible data. */
export function chatTableRequest(prompt: string): TableRequest | undefined {
  if (prompt.length > 256 || /[\r\n]/.test(prompt)) return;
  const text = prompt.trim().replace(/[。!！.]$/, '');
  const subject = text
    .replace(/^(?:请)?(?:帮我|麻烦你|直接)?(?:把|将)?\s*/, '')
    .replace(
      /^(?:刚刚|刚才|上面|上边|以上|前面|上一个|上一条|上一份|这份|这个|这些|这张|这几张|本次)(?:查到|查询|得到|返回|列出|给出|回答)?的?\s*/,
      ''
    );
  const chinese =
    /^(?:所有|全部)?(?:第\s*(\d{1,3}|[一二三四五六七八九]?十[一二三四五六七八九]?|[一二三四五六七八九])\s*[个张份]?)?(?:查询结果|结果|表格?|数据|清单|列表|回答|回复)\s*(?:直接)?(?:另存|保存|存|导出|转|做)(?:成|为|到|至)?\s*(.+)$/.exec(
      subject
    );
  const english =
    /^(?:please\s+)?(?:save|export)\s+(?:the\s+)?(?:(?:previous|last|above|this|these|all)\s+)?(?:tables?|results?|data|answer|reply)\s+(?:as|to|into)\s+(.+)$/i.exec(
      text
    );
  const shorthand =
    /^(?:请)?(?:帮我|直接)?(?:导出|另存|保存)(?:成|为|到)?\s*(excel|\.?xlsx)(?:文件|表格?|工作簿|格式)?$/i.exec(
      text
    );
  const target = (chinese?.[2] ?? english?.[1] ?? shorthand?.[1])?.trim();
  if (!target) return;
  const tableIndex = chinese?.[1] ? ordinal(chinese[1]) - 1 : undefined;
  if (
    /^(?:一个|一份)?(?:excel|\.?xlsx)(?:\s*(?:文件|表格?|工作簿|格式|spreadsheet|workbook|file))?$/i.test(
      target
    )
  ) {
    return { tableIndex };
  }
  const named = /^(?:[“"「]([^“”"「」]+\.xlsx)[”"」]|([^“”"「」\s]+\.xlsx))$/i.exec(target);
  if (!named || /(?:并|然后|之后|再|，|,|；|;|覆盖|筛选|排序|新增|添加|修改|发送|上传)/.test(target)) return;
  return { filename: named[1] ?? named[2], tableIndex };
}

export function tableSource(message?: ChatMessage): string {
  if (
    message?.role !== 'assistant' ||
    message.inherited ||
    message.failed ||
    message.lookupCheck === 'ambiguous' ||
    !['answered', 'completed'].includes(message.runStatus ?? '') ||
    message.requirements?.some((check) => !check.passed)
  ) {
    throw new Error('上一条回复没有完整交付。请先取得完整表格，或在目标表格旁选择「保存 Excel」。');
  }
  return message.content;
}

export function tableDestination(request: TableRequest, workspace: string, cwd: string) {
  const folder = realpathSync(cwd);
  assertTaskPath(workspace, cwd);
  const filename = request.filename;
  if (
    filename &&
    (!/^[\p{L}\p{N}_()（） -][\p{L}\p{N}_()（） .-]{0,99}\.xlsx$/iu.test(filename) ||
      filename !== filename.trim() ||
      filename.includes('..') ||
      Buffer.byteLength(filename) > 240 ||
      /^(?:con|prn|aux|nul|com\d|lpt\d)\s*\./i.test(filename))
  ) {
    throw new Error('请只指定当前目录下的文件名。如需选择其他目录，请在表格旁点击「保存 Excel」。');
  }
  const verifyDestination = (file: string) => {
    if (realpathSync(cwd) !== folder) throw new Error('当前保存目录已变更，请重新选择。');
    assertTaskPath(workspace, file);
    if (lstatSync(file, { throwIfNoEntry: false })) throw new Error('同名文件已存在，请换个文件名。');
  };
  for (let i = 1; i <= 100; i++) {
    const basename = filename ?? (i === 1 ? '表格.xlsx' : '表格 (' + i + ').xlsx');
    const outputPath = path.join(cwd, basename);
    if (!filename && lstatSync(outputPath, { throwIfNoEntry: false })) continue;
    verifyDestination(outputPath);
    return { outputPath, verifyDestination };
  }
  throw new Error('目录里已有很多同名表格，请指定新文件名。');
}

type ExportContext = Pick<
  ToolExecutionContext,
  'signal' | 'store' | 'undoSession' | 'onUndoTransaction' | 'verifyNewFile'
>;

/** Both tool-based creation and local follow-ups publish a new, undoable file. */
export async function exportWorkbook(
  request: Omit<SpreadsheetExport, 'signal' | 'verifyDestination'>,
  ctx: ExportContext
) {
  const ledger = getSharedUndoLedger(path.dirname(ctx.store.getWorkflowFile()));
  const { outputPath } = request;
  const result = await writeSpreadsheet({
    ...request,
    signal: ctx.signal,
    verifyDestination: ctx.verifyNewFile
  });
  const transaction = ledger.recordCreatedFile(outputPath, '导出 Excel ' + path.basename(outputPath), {
    requireSeal: true,
    sessionId: ctx.undoSession?.id
  });
  ledger.sealTransaction(transaction.id);
  ctx.onUndoTransaction?.(transaction);
  return {
    text:
      '已保存 ' +
      path.basename(outputPath) +
      '，逐格核对了 ' +
      result.sheetCount +
      ' 张工作表、' +
      result.rowCount +
      ' 行数据。',
    data: { filePath: outputPath, format: 'xlsx', ...result }
  };
}
