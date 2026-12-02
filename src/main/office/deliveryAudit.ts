import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspectOfficeDelivery } from './officeFile';

const exec = promisify(execFile);

function officeExecutable() {
  if (process.env.PETPILOT_OFFICE_CLI) return process.env.PETPILOT_OFFICE_CLI;
  const candidates = process.platform === 'darwin' ? ['/Applications/LibreOffice.app/Contents/MacOS/soffice'] :
    process.platform === 'win32' ? [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'LibreOffice', 'program', 'soffice.com')] : [];
  return candidates.find(existsSync) || 'soffice';
}

export async function auditOfficeDelivery(file: string, action: 'audit' | 'recalculate', outputPath: string | undefined, signal: AbortSignal) {
  let inspection = await inspectOfficeDelivery(file);
  if (action === 'recalculate' && (inspection.format !== 'xlsx' || !outputPath || path.extname(outputPath).toLowerCase() !== '.xlsx')) {
    throw new Error('重算需要 .xlsx 源文件和另一份 .xlsx 输出路径。');
  }
  if (action === 'audit' && outputPath && path.extname(outputPath).toLowerCase() !== '.pdf') throw new Error('预览文件需要 .pdf 扩展名。');
  if (inspection.externalContent) {
    if (outputPath) throw new Error('文件含外部链接数据或宏，只能执行结构检查。');
    return { ...inspection, rendered: false, issues: ['文件含外部链接数据或宏，已完成结构检查。'] };
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'petpilot-office-qa-'));
  try {
    signal.throwIfAborted();
    const input = path.join(dir, `input.${inspection.format}`);
    const out = path.join(dir, 'out');
    await mkdir(out);
    await copyFile(file, input);
    const format = action === 'recalculate' ? 'xlsx' : 'pdf';
    try {
      await exec(officeExecutable(), [`-env:UserInstallation=${pathToFileURL(path.join(dir, 'profile')).href}`, '--headless',
        '--convert-to', format, '--outdir', out, input], { timeout: 55000, signal, windowsHide: true, maxBuffer: 1000000 });
    } catch (error) {
      signal.throwIfAborted();
      if (outputPath || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('LibreOffice 无法重新打开或转换该文件。');
      return { ...inspection, rendered: false, issues: ['未找到 LibreOffice，已完成结构检查。'] };
    }
    const result = path.join(out, `input.${format}`);
    const info = await stat(result);
    if (!info.isFile() || !info.size || info.size > 100 * 1024 * 1024) throw new Error('输出文件为空或过大。');
    const issues: string[] = [];
    let renderedPages: number | undefined;
    if (format === 'pdf') {
      const pdf = (await readFile(result)).toString('latin1');
      if (!pdf.startsWith('%PDF-')) throw new Error('LibreOffice 未生成有效 PDF。');
      renderedPages = (pdf.match(/\/Type\s*\/Page\b/g) ?? []).length;
      if (!renderedPages) issues.push('无法核对 PDF 页数。');
      else if (inspection.format === 'pptx' && renderedPages !== inspection.pages.length) issues.push('源幻灯片数和渲染页数不一致。');
      for (const page of inspection.pages) {
        if (page.outsideCanvas) issues.push(`第 ${page.page} 页有 ${page.outsideCanvas} 个文本框越过画布。`);
      }
    } else {
      inspection = await inspectOfficeDelivery(result);
      if (inspection.unresolvedFormulas) issues.push(`仍有 ${inspection.unresolvedFormulas} 个公式缺少已重算结果。`);
    }
    if (outputPath) {
      signal.throwIfAborted();
      await mkdir(path.dirname(outputPath), { recursive: true });
      const stage = path.join(path.dirname(outputPath), `.petpilot-${path.basename(dir)}.${format}`);
      try { await copyFile(result, stage); signal.throwIfAborted(); await link(stage, outputPath); }
      finally { await rm(stage, { force: true }); }
    }
    return { ...inspection, rendered: format === 'pdf', renderedPages, calculated: format === 'xlsx', issues, filePath: outputPath };
  } finally { await rm(dir, { recursive: true, force: true }); }
}
