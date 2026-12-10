import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { OSDriver } from '../../drivers/osDriver';

const execFileAsync = promisify(execFile);

export interface UniversalFilePipelineArgs {
  action:
    | 'batch_organize_folder'
    | 'batch_rename'
    | 'undo_last_batch'
    | 'pdf_merge'
    | 'ocr_folder_to_csv'
    | 'transcribe_media';
  dir?: string;
  inputPaths?: string[];
  inputPath?: string;
  outputPath?: string;
  dryRun?: boolean;
  findRegex?: string;
  replaceWith?: string;
  prefix?: string;
  suffix?: string;
  addDatePrefix?: boolean;
}

const UNDO_MANIFEST_NAME = '.petpilot-batch-undo.json';

const CATEGORY_MAP: Array<{ folder: string; exts: Set<string> }> = [
  { folder: '文档与表格', exts: new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.csv', '.tsv', '.md', '.txt', '.rtf', '.pages', '.numbers', '.key']) },
  { folder: '图片与截图', exts: new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.heic', '.svg', '.tiff']) },
  { folder: '压缩包与安装包', exts: new Set(['.zip', '.rar', '.7z', '.tar', '.gz', '.tgz', '.dmg', '.pkg', '.exe', '.msi']) },
  { folder: '音视频', exts: new Set(['.mp3', '.m4a', '.wav', '.aac', '.flac', '.ogg', '.mp4', '.mov', '.mkv', '.avi', '.webm']) },
  { folder: '代码与配置', exts: new Set(['.ts', '.tsx', '.js', '.jsx', '.py', '.swift', '.go', '.java', '.rs', '.json', '.yaml', '.yml', '.sql', '.sh', '.html', '.css']) }
];

function resolveLocalPath(raw: string | undefined, workspaceDir: string): string {
  if (!raw || !raw.trim()) return workspaceDir;
  const trimmed = raw.trim();
  const expanded = trimmed.startsWith('~/') ? path.join(os.homedir(), trimmed.slice(2)) : trimmed;
  return path.isAbsolute(expanded) ? expanded : path.resolve(workspaceDir, expanded);
}

function classifyExt(ext: string): string {
  const lower = ext.toLowerCase();
  for (const group of CATEGORY_MAP) {
    if (group.exts.has(lower)) return group.folder;
  }
  return '其他文件';
}

function uniqueDestPath(destPath: string): string {
  if (!fs.existsSync(destPath)) return destPath;
  const dir = path.dirname(destPath);
  const ext = path.extname(destPath);
  const base = path.basename(destPath, ext);
  for (let i = 1; i < 1000; i++) {
    const candidate = path.join(dir, `${base}_${i}${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, `${base}_${Date.now()}${ext}`);
}

function csvCell(value: string): string {
  const clean = value.replace(/\r?\n/g, ' ').trim();
  return /[",]/.test(clean) ? `"${clean.replace(/"/g, '""')}"` : clean;
}

function extractAmountAndDate(text: string): { amount: string; date: string } {
  const amountMatch =
    /(?:合计|总计|金额|实付|小写|¥|￥|RMB)\s*[:：]?\s*[¥￥]?\s*(\d{1,7}(?:,\d{3})*(?:\.\d{1,2})?)/iu.exec(text) ||
    /[¥￥]\s*(\d{1,7}(?:,\d{3})*(?:\.\d{1,2})?)/.exec(text);
  const dateMatch = /(\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?)/.exec(text);
  return {
    amount: amountMatch ? amountMatch[1].replace(/,/g, '') : '',
    date: dateMatch ? dateMatch[1] : ''
  };
}

export async function executeUniversalFilePipeline(
  args: UniversalFilePipelineArgs,
  deps: {
    workspaceDir: string;
    osDriver?: Partial<OSDriver>;
    signal?: AbortSignal;
    onBatchMoves?: (label: string, moves: Array<{ from: string; to: string }>) => void;
  }
): Promise<{ ok: boolean; text: string; outputPath?: string }> {
  const targetDir = resolveLocalPath(args.dir, deps.workspaceDir);

  switch (args.action) {
    case 'batch_organize_folder': {
      if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
        return { ok: false, text: `目标文件夹不存在：${targetDir}` };
      }
      const entries = fs.readdirSync(targetDir, { withFileTypes: true }).filter(
        (e) => e.isFile() && !e.name.startsWith('.') && e.name !== UNDO_MANIFEST_NAME
      );
      if (entries.length === 0) {
        return { ok: true, text: `目录 ${targetDir} 中没有需要归类的散落文件。` };
      }
      const plan: Array<{ from: string; to: string; category: string }> = [];
      for (const entry of entries) {
        const from = path.join(targetDir, entry.name);
        const category = classifyExt(path.extname(entry.name));
        const toDir = path.join(targetDir, category);
        const to = args.dryRun ? path.join(toDir, entry.name) : uniqueDestPath(path.join(toDir, entry.name));
        plan.push({ from, to, category });
      }
      if (args.dryRun) {
        const preview = plan.slice(0, 20).map((p) => `- ${path.basename(p.from)} -> ${p.category}/`).join('\n');
        return {
          ok: true,
          text: `【预演模式】将在 ${targetDir} 按类型归类 ${plan.length} 个文件（未实际移动，传 dryRun=false 执行）：\n${preview}${plan.length > 20 ? `\n…等共 ${plan.length} 项` : ''}`
        };
      }
      const moved: Array<{ from: string; to: string }> = [];
      for (const item of plan) {
        fs.mkdirSync(path.dirname(item.to), { recursive: true });
        const finalTo = uniqueDestPath(item.to);
        fs.renameSync(item.from, finalTo);
        moved.push({ from: item.from, to: finalTo });
      }
      fs.writeFileSync(
        path.join(targetDir, UNDO_MANIFEST_NAME),
        JSON.stringify({ createdAt: Date.now(), action: 'batch_organize_folder', moves: moved }, null, 2),
        'utf-8'
      );
      deps.onBatchMoves?.(`批量归类 ${path.basename(targetDir)}（${moved.length} 个文件）`, moved);
      const counts = new Map<string, number>();
      for (const p of plan) counts.set(p.category, (counts.get(p.category) || 0) + 1);
      const summary = [...counts.entries()].map(([k, v]) => `${k} ${v} 个`).join('、');
      return {
        ok: true,
        text: `✅ 已将 ${targetDir} 中的 ${moved.length} 个文件归类完毕（${summary}）。已生成撤销清单，随时可调用 undo_last_batch 一键恢复原位。`
      };
    }

    case 'batch_rename': {
      if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
        return { ok: false, text: `目标文件夹不存在：${targetDir}` };
      }
      const entries = fs.readdirSync(targetDir, { withFileTypes: true }).filter(
        (e) => e.isFile() && !e.name.startsWith('.') && e.name !== UNDO_MANIFEST_NAME
      );
      if (entries.length === 0) return { ok: true, text: `目录 ${targetDir} 中没有可重命名的文件。` };

      let findRe: RegExp | undefined;
      if (args.findRegex) {
        try {
          findRe = new RegExp(args.findRegex, 'g');
        } catch {
          return { ok: false, text: `正则表达式无效：${args.findRegex}` };
        }
      }
      const todayStamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const plan: Array<{ from: string; to: string }> = [];
      for (const entry of entries) {
        const ext = path.extname(entry.name);
        let stem = path.basename(entry.name, ext);
        if (findRe) stem = stem.replace(findRe, args.replaceWith ?? '');
        if (args.addDatePrefix && !stem.startsWith(todayStamp)) stem = `${todayStamp}_${stem}`;
        if (args.prefix) stem = `${args.prefix}${stem}`;
        if (args.suffix) stem = `${stem}${args.suffix}`;
        const nextName = `${stem}${ext}`;
        if (nextName !== entry.name && nextName.trim()) {
          plan.push({ from: path.join(targetDir, entry.name), to: path.join(targetDir, nextName) });
        }
      }
      if (plan.length === 0) return { ok: true, text: '没有文件名发生变化。' };
      if (args.dryRun) {
        return {
          ok: true,
          text: `【预演模式】拟重命名 ${plan.length} 个文件：\n${plan.slice(0, 20).map((p) => `- ${path.basename(p.from)} -> ${path.basename(p.to)}`).join('\n')}`
        };
      }
      const renamed: Array<{ from: string; to: string }> = [];
      for (const item of plan) {
        const finalTo = uniqueDestPath(item.to);
        fs.renameSync(item.from, finalTo);
        renamed.push({ from: item.from, to: finalTo });
      }
      fs.writeFileSync(
        path.join(targetDir, UNDO_MANIFEST_NAME),
        JSON.stringify({ createdAt: Date.now(), action: 'batch_rename', moves: renamed }, null, 2),
        'utf-8'
      );
      deps.onBatchMoves?.(`批量重命名 ${path.basename(targetDir)}（${renamed.length} 个文件）`, renamed);
      return {
        ok: true,
        text: `✅ 已完成 ${renamed.length} 个文件的批量重命名（已生成撤销清单，支持 undo_last_batch 一键恢复）。`
      };
    }

    case 'undo_last_batch': {
      const manifestPath = path.join(targetDir, UNDO_MANIFEST_NAME);
      if (!fs.existsSync(manifestPath)) {
        return { ok: false, text: `在 ${targetDir} 未找到可撤销的批处理记录。` };
      }
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as {
        moves: Array<{ from: string; to: string }>;
      };
      let restored = 0;
      const touchedDirs = new Set<string>();
      for (const item of [...(manifest.moves || [])].reverse()) {
        if (fs.existsSync(item.to) && !fs.existsSync(item.from)) {
          fs.mkdirSync(path.dirname(item.from), { recursive: true });
          fs.renameSync(item.to, item.from);
          touchedDirs.add(path.dirname(item.to));
          restored++;
        }
      }
      for (const dir of touchedDirs) {
        if (dir !== targetDir) {
          try {
            if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
          } catch {}
        }
      }
      fs.rmSync(manifestPath, { force: true });
      return { ok: true, text: `↩️ 已将 ${restored} 个文件恢复至批处理前的原始路径。` };
    }

    case 'pdf_merge': {
      const inputs = (args.inputPaths || [])
        .map((p) => resolveLocalPath(p, deps.workspaceDir))
        .filter((p) => fs.existsSync(p) && /\.pdf$/i.test(p));
      if (inputs.length < 2) {
        return { ok: false, text: '合并 PDF 至少需要提供 2 个存在的本地 .pdf 文件路径（inputPaths）。' };
      }
      const outPath = resolveLocalPath(args.outputPath || `merged_${Date.now()}.pdf`, deps.workspaceDir);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      if (process.platform === 'darwin') {
        const swiftCode = `
import Foundation
import PDFKit
let args = Array(CommandLine.arguments.dropFirst())
let outUrl = URL(fileURLWithPath: args[0])
let merged = PDFDocument()
var idx = 0
for p in args.dropFirst() {
  if let doc = PDFDocument(url: URL(fileURLWithPath: p)) {
    for i in 0..<doc.pageCount {
      if let page = doc.page(at: i) {
        merged.insert(page, at: idx)
        idx += 1
      }
    }
  }
}
guard merged.write(to: outUrl) else { exit(1) }
print("MERGED_PAGES=\\(idx)")
`;
        try {
          const { stdout } = await execFileAsync('/usr/bin/swift', ['-e', swiftCode, outPath, ...inputs], {
            timeout: 30_000
          });
          return {
            ok: true,
            outputPath: outPath,
            text: `✅ 已将 ${inputs.length} 份 PDF 合并保存至 ${outPath}（${stdout.trim()}）。`
          };
        } catch (err: any) {
          return { ok: false, text: `PDF 合并失败：${err?.message || err}` };
        }
      }
      return { ok: false, text: '当前平台暂不支持原生 PDFKit 合并，可使用 Python pypdf 完成。' };
    }

    case 'ocr_folder_to_csv': {
      if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
        return { ok: false, text: `待识别图片目录不存在：${targetDir}` };
      }
      const imageFiles = fs
        .readdirSync(targetDir, { withFileTypes: true })
        .filter((e) => e.isFile() && /\.(png|jpe?g|webp|heic|bmp)$/i.test(e.name))
        .map((e) => path.join(targetDir, e.name))
        .slice(0, 60);
      if (imageFiles.length === 0) {
        return { ok: false, text: `目录 ${targetDir} 中没有可 OCR 识别的图片文件（支持 png/jpg/webp）。` };
      }
      if (!deps.osDriver?.recognizeImageText) {
        return { ok: false, text: '当前驱动未启用端侧 OCR 识别引擎。' };
      }
      const rows: string[] = ['文件名,日期,识别金额,OCR全文摘要,文件路径'];
      let totalAmount = 0;
      for (const file of imageFiles) {
        deps.signal?.throwIfAborted();
        const ocr = await deps.osDriver.recognizeImageText(file, undefined, deps.signal).catch(() => '');
        const { amount, date } = extractAmountAndDate(ocr || '');
        if (amount && Number.isFinite(Number(amount))) totalAmount += Number(amount);
        rows.push(
          [
            csvCell(path.basename(file)),
            csvCell(date),
            csvCell(amount),
            csvCell((ocr || '').slice(0, 320)),
            csvCell(file)
          ].join(',')
        );
      }
      const outCsv = resolveLocalPath(
        args.outputPath || path.join(targetDir, `ocr_summary_${Date.now()}.csv`),
        deps.workspaceDir
      );
      fs.mkdirSync(path.dirname(outCsv), { recursive: true });
      fs.writeFileSync(outCsv, '\uFEFF' + rows.join('\n') + '\n', 'utf-8');
      return {
        ok: true,
        outputPath: outCsv,
        text: `✅ 已批量 OCR 识别 ${imageFiles.length} 张图片并汇总生成表格：${outCsv}${totalAmount > 0 ? `（识别到金额合计约 ¥${totalAmount.toFixed(2)}）` : ''}。`
      };
    }

    case 'transcribe_media': {
      const mediaPath = resolveLocalPath(args.inputPath, deps.workspaceDir);
      if (!fs.existsSync(mediaPath)) {
        return { ok: false, text: `找不到音视频文件：${mediaPath}` };
      }
      if (!deps.osDriver?.transcribeWavNative) {
        return { ok: false, text: '当前驱动不支持端侧离线语音转写。' };
      }
      let wavPath = mediaPath;
      let tmpWav = '';
      if (!/\.wav$/i.test(mediaPath)) {
        tmpWav = path.join(os.tmpdir(), `petpilot_media_${process.pid}_${Date.now()}.wav`);
        let converted = false;
        if (process.platform === 'darwin') {
          try {
            await execFileAsync('/usr/bin/afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', mediaPath, tmpWav], {
              timeout: 45_000
            });
            converted = fs.existsSync(tmpWav);
          } catch {}
        }
        if (!converted) {
          try {
            await execFileAsync('ffmpeg', ['-y', '-i', mediaPath, '-ar', '16000', '-ac', '1', tmpWav], {
              timeout: 60_000
            });
            converted = fs.existsSync(tmpWav);
          } catch {}
        }
        if (!converted) {
          return { ok: false, text: `无法将 ${path.basename(mediaPath)} 转换为音频（macOS afconvert/ffmpeg 不可用或格式受限）。` };
        }
        wavPath = tmpWav;
      }
      try {
        const res = await deps.osDriver.transcribeWavNative(wavPath);
        if (!res.ok || !res.text?.trim()) {
          return { ok: false, text: `音视频转写失败：${res.error || '未识别到有效语音内容'}` };
        }
        const outMd = resolveLocalPath(
          args.outputPath || `${mediaPath}.transcript.md`,
          deps.workspaceDir
        );
        fs.writeFileSync(
          outMd,
          `# 音视频转写纪要：${path.basename(mediaPath)}\n\n- 转写引擎：${res.engine || '本机端侧语音'}\n- 源文件：${mediaPath}\n\n## 转写正文\n\n${res.text.trim()}\n`,
          'utf-8'
        );
        return {
          ok: true,
          outputPath: outMd,
          text: `✅ 已完成离线转写并保存至 ${outMd}：\n\n${res.text.trim().slice(0, 1200)}`
        };
      } finally {
        if (tmpWav) fs.rmSync(tmpWav, { force: true });
      }
    }

    default:
      return { ok: false, text: `未知的文件管道动作：${String(args.action)}` };
  }
}
