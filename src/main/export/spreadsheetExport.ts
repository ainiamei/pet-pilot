import { createHash, randomUUID } from 'node:crypto';
import { linkSync, lstatSync, unlinkSync } from 'node:fs';
import { mkdir, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { FileVersionGuard } from '../../shared/fileReview';
import { captureFileVersion, matchesFileVersion } from '../store/fileVersionGuard';
import { verifyTableWorkbook } from '../office/officeFile';
import { markdownTables } from './markdownTables';
import { buildWorkbook, classifyWorkbookCell } from './spreadsheetWorkbook';

export interface SpreadsheetExport {
  markdown: string;
  tableIndex?: number;
  outputPath: string;
  signal?: AbortSignal;
  verifyDestination?: (file: string) => void;
  expectedRows?: string[][];
  beforePublish?: (proof: FileVersionGuard) => void;
}

/** Publish the verified file exclusively. Never replace a previous export or a late writer. */
export async function writeSpreadsheet(params: SpreadsheetExport) {
  const { outputPath, signal, verifyDestination } = params;
  signal?.throwIfAborted();
  const sheets = markdownTables(params.markdown, params.tableIndex);
  if (
    params.expectedRows &&
    (sheets.length !== 1 || JSON.stringify(sheets[0].rows) !== JSON.stringify(params.expectedRows))
  ) {
    throw new Error('表格排版后的行列或内容与网页原文不一致，已停止保存。');
  }
  const bytes = await buildWorkbook(sheets);
  signal?.throwIfAborted();
  const directory = path.dirname(outputPath);
  verifyDestination?.(outputPath);
  await mkdir(directory, { recursive: true });
  const parent = await realpath(directory);
  const staged = path.join(parent, '.petpilot-' + randomUUID() + '.xlsx');
  const temporary = await open(staged, 'wx', 0o600);
  try {
    try {
      await temporary.writeFile(bytes, { signal });
    } finally {
      await temporary.close();
    }
    await verifyTableWorkbook(
      staged,
      sheets.map(({ name, rows }) => ({
        name,
        rows: rows.map((row, index) =>
          index === 0 ? row : row.map((value, col) => classifyWorkbookCell(value, rows[0][col]).value)
        )
      })),
      signal
    );
    if ((await realpath(directory)) !== parent) throw new Error('保存目录已改变，请重新选择。');
    signal?.throwIfAborted();
    verifyDestination?.(outputPath);
    const target = path.join(parent, path.basename(outputPath));
    if (params.beforePublish) {
      // A hard link retains the identity and bytes of the file we inspected.
      // Persist that evidence before making the final name visible, even on a crash.
      const verified = captureFileVersion(staged);
      if (verified.digest !== createHash('sha256').update(bytes).digest('hex')) {
        throw new Error('核验期间工作簿发生变化。');
      }
      params.beforePublish({
        ...verified,
        realPath: path.join(path.dirname(verified.realPath), path.basename(target))
      });
      signal?.throwIfAborted();
      verifyDestination?.(outputPath);
      if (!matchesFileVersion(staged, verified)) throw new Error('暂存工作簿已被替换。');
    }
    try {
      linkSync(staged, target);
    } catch (error) {
      if (lstatSync(outputPath, { throwIfNoEntry: false })) throw new Error('同名文件已存在，请换个文件名。');
      throw error;
    }
    return {
      sheetCount: sheets.length,
      rowCount: sheets.reduce((sum, sheet) => sum + sheet.rows.length - 1, 0)
    };
  } finally {
    unlinkSync(staged);
  }
}
