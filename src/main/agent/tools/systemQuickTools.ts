import { clipboard, nativeImage } from 'electron';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface SystemQuickToolArgs {
  action:
    | 'system_health'
    | 'set_volume'
    | 'set_dark_mode'
    | 'compress_convert_image'
    | 'zip_files'
    | 'save_clipboard_image';
  volume?: number;
  muted?: boolean;
  darkMode?: 'dark' | 'light' | 'toggle';
  inputPath?: string;
  inputPaths?: string[];
  outputPath?: string;
  format?: 'jpg' | 'png';
  maxWidth?: number;
  maxSizeKb?: number;
}

function resolvePath(raw: string, workspaceDir: string): string {
  const expanded = raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
  return path.isAbsolute(expanded) ? expanded : path.resolve(workspaceDir, expanded);
}

export async function executeSystemQuickTool(
  args: SystemQuickToolArgs,
  workspaceDir: string
): Promise<{ ok: boolean; text: string; outputPath?: string }> {
  switch (args.action) {
    case 'system_health': {
      const totalMemGb = (os.totalmem() / 1024 ** 3).toFixed(1);
      const freeMemGb = (os.freemem() / 1024 ** 3).toFixed(1);
      const usedPct = Math.round(((os.totalmem() - os.freemem()) / Math.max(1, os.totalmem())) * 100);
      let topProcs = '';
      try {
        if (process.platform === 'darwin') {
          const { stdout } = await execFileAsync(
            '/bin/ps',
            ['-Aceo', 'pid,%cpu,%mem,comm', '-r'],
            { timeout: 4000 }
          );
          topProcs = stdout.split('\n').slice(0, 9).join('\n');
        } else if (process.platform === 'win32') {
          const { stdout } = await execFileAsync(
            'powershell.exe',
            [
              '-NoProfile',
              '-Command',
              'Get-Process | Sort-Object CPU -Descending | Select-Object -First 8 Id,CPU,WorkingSet64,ProcessName | Format-Table -AutoSize | Out-String'
            ],
            { timeout: 5000, windowsHide: true }
          );
          topProcs = stdout.trim();
        }
      } catch {}

      return {
        ok: true,
        text: [
          `📊 本机实时资源状态（${os.platform()}-${os.arch()}，CPU 核数: ${os.cpus().length}）：`,
          `- 内存使用: 已用 ${usedPct}%（总计 ${totalMemGb} GB，空闲 ${freeMemGb} GB）`,
          topProcs ? `- CPU 占用前 8 进程:\n${topProcs}` : ''
        ]
          .filter(Boolean)
          .join('\n')
      };
    }

    case 'set_volume': {
      if (process.platform === 'darwin') {
        const scripts: string[] = [];
        if (typeof args.volume === 'number' && Number.isFinite(args.volume)) {
          const v = Math.max(0, Math.min(100, Math.round(args.volume)));
          scripts.push(`set volume output volume ${v}`);
        }
        if (typeof args.muted === 'boolean') {
          scripts.push(`set volume ${args.muted ? 'with' : 'without'} output muted`);
        }
        if (scripts.length === 0) {
          const { stdout } = await execFileAsync(
            '/usr/bin/osascript',
            ['-e', 'get volume settings'],
            { timeout: 3000 }
          );
          return { ok: true, text: `当前系统音量状态: ${stdout.trim()}` };
        }
        await execFileAsync('/usr/bin/osascript', ['-e', scripts.join('\n')], { timeout: 3000 });
        return {
          ok: true,
          text: `🔊 已更新系统音量${typeof args.volume === 'number' ? `为 ${Math.round(args.volume)}%` : ''}${typeof args.muted === 'boolean' ? (args.muted ? '（已静音）' : '（已取消静音）') : ''}。`
        };
      }
      return { ok: false, text: '当前平台音量快捷调节请使用系统快捷键。' };
    }

    case 'set_dark_mode': {
      const mode = args.darkMode || 'toggle';
      if (process.platform === 'darwin') {
        const val =
          mode === 'dark' ? 'true' : mode === 'light' ? 'false' : 'not dark mode';
        const { stdout } = await execFileAsync(
          '/usr/bin/osascript',
          [
            '-e',
            `tell application "System Events" to tell appearance preferences\nset dark mode to ${val}\nreturn dark mode\nend tell`
          ],
          { timeout: 4000 }
        );
        const isDark = stdout.trim() === 'true';
        return {
          ok: true,
          text: `🌓 系统外观已切换为「${isDark ? '深色模式' : '浅色模式'}」。`
        };
      }
      return { ok: false, text: '当前平台暂不支持一键切换系统深浅色外观。' };
    }

    case 'compress_convert_image': {
      const rawIn = String(args.inputPath || '').trim();
      if (!rawIn) return { ok: false, text: '请提供要处理的源图片路径（inputPath）。' };
      const inPath = resolvePath(rawIn, workspaceDir);
      if (!fs.existsSync(inPath)) return { ok: false, text: `找不到源图片文件：${inPath}` };

      let img = nativeImage.createFromPath(inPath);
      if (img.isEmpty()) return { ok: false, text: `无法解码图片文件：${inPath}` };

      const origStat = fs.statSync(inPath);
      const origSize = img.getSize();
      if (args.maxWidth && args.maxWidth > 32 && origSize.width > args.maxWidth) {
        img = img.resize({ width: Math.round(args.maxWidth), quality: 'best' });
      }

      const fmt =
        args.format ||
        (args.maxSizeKb ? 'jpg' : path.extname(inPath).toLowerCase() === '.png' ? 'png' : 'jpg');
      const defaultOut = path.join(
        path.dirname(inPath),
        `${path.basename(inPath, path.extname(inPath))}_optimized.${fmt}`
      );
      const outPath = args.outputPath ? resolvePath(args.outputPath, workspaceDir) : defaultOut;

      let outBuf: Buffer;
      if (fmt === 'png' && !args.maxSizeKb) {
        outBuf = img.toPNG();
      } else {
        const targetBytes = args.maxSizeKb ? Math.max(8, args.maxSizeKb) * 1024 : Infinity;
        let working = img;
        outBuf = working.toJPEG(86);
        for (const q of [78, 68, 56, 44, 32]) {
          if (outBuf.length <= targetBytes) break;
          outBuf = working.toJPEG(q);
        }
        // If still larger than targetBytes, progressively scale down width
        let scale = 0.82;
        while (outBuf.length > targetBytes && scale >= 0.3) {
          const curSz = working.getSize();
          working = img.resize({
            width: Math.max(160, Math.round(curSz.width * scale)),
            quality: 'good'
          });
          outBuf = working.toJPEG(55);
          scale -= 0.18;
        }
      }

      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, outBuf);
      const finalSz = img.getSize();
      return {
        ok: true,
        outputPath: outPath,
        text: `🖼️ 图片处理完成：${outPath}\n- 原始体积: ${(origStat.size / 1024).toFixed(1)} KB (${origSize.width}×${origSize.height}) → 处理后体积: ${(outBuf.length / 1024).toFixed(1)} KB (${finalSz.width}×${finalSz.height})`
      };
    }

    case 'save_clipboard_image': {
      const img = clipboard.readImage();
      if (!img || img.isEmpty()) {
        return { ok: false, text: '当前系统剪贴板中没有图片数据。' };
      }
      const outPath = args.outputPath
        ? resolvePath(args.outputPath, workspaceDir)
        : path.join(workspaceDir, `clipboard_${Date.now()}.png`);
      const ext = path.extname(outPath).toLowerCase();
      const buf = ext === '.jpg' || ext === '.jpeg' ? img.toJPEG(88) : img.toPNG();
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, buf);
      const sz = img.getSize();
      return {
        ok: true,
        outputPath: outPath,
        text: `📋 已将剪贴板图片保存至：${outPath}（${sz.width}×${sz.height}，${(buf.length / 1024).toFixed(1)} KB）`
      };
    }

    case 'zip_files': {
      const inputs = (
        Array.isArray(args.inputPaths) && args.inputPaths.length > 0
          ? args.inputPaths
          : args.inputPath
            ? [args.inputPath]
            : []
      )
        .map((p) => resolvePath(String(p), workspaceDir))
        .filter((p) => fs.existsSync(p));

      if (inputs.length === 0) {
        return { ok: false, text: '未找到要压缩打包的有效文件或目录（inputPaths）。' };
      }

      const defaultZip = path.join(
        path.dirname(inputs[0]),
        inputs.length === 1
          ? `${path.basename(inputs[0], path.extname(inputs[0]))}.zip`
          : `archive_${new Date().toISOString().slice(0, 10)}.zip`
      );
      const zipPath = args.outputPath ? resolvePath(args.outputPath, workspaceDir) : defaultZip;
      fs.mkdirSync(path.dirname(zipPath), { recursive: true });

      if (process.platform === 'darwin') {
        const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-zip-'));
        try {
          for (const src of inputs) {
            fs.cpSync(src, path.join(stageDir, path.basename(src)), { recursive: true });
          }
          await execFileAsync('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', stageDir, zipPath], {
            timeout: 30000
          });
        } finally {
          fs.rmSync(stageDir, { recursive: true, force: true });
        }
      } else if (process.platform === 'win32') {
        const quoted = inputs.map((p) => `'${p.replace(/'/g, "''")}'`).join(', ');
        const dst = zipPath.replace(/'/g, "''");
        await execFileAsync(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            `Compress-Archive -LiteralPath @(${quoted}) -DestinationPath '${dst}' -Force`
          ],
          { timeout: 30000, windowsHide: true }
        );
      } else {
        return { ok: false, text: '当前平台暂不支持内置打包。' };
      }

      const stat = fs.statSync(zipPath);
      return {
        ok: true,
        outputPath: zipPath,
        text: `📦 已将 ${inputs.length} 个项目打包为 ZIP：${zipPath}（${(stat.size / 1024).toFixed(1)} KB）`
      };
    }

    default:
      return { ok: false, text: `未知的 system_quick_tools 动作: ${String(args.action)}` };
  }
}
