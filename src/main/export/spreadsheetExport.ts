import { randomUUID } from 'node:crypto';
import { linkSync, lstatSync, unlinkSync } from 'node:fs';
import { mkdir, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { verifyTableWorkbook } from '../office/officeFile';
import { markdownTables } from './markdownTables';
import { buildWorkbook, classifyWorkbookCell } from './spreadsheetWorkbook';

interface SpreadsheetExport {
  markdown: string;
  tableIndex?: number;
  outputPath: string;
  signal?: AbortSignal;
  verifyDestination?: (file: string) => void;
}

/** Publish the verified file exclusively. Never replace a previous export or a late writer. */
export async function writeSpreadsheet(params: SpreadsheetExport) {
  const { outputPath, signal, verifyDestination } = params;
  signal?.throwIfAborted();
  const sheets = markdownTables(params.markdown, params.tableIndex);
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
    try {
      linkSync(staged, path.join(parent, path.basename(outputPath)));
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
