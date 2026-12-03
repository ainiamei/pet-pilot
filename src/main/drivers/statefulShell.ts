import { exec, execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);
const CWD_SENTINEL = '__PETPILOT_CWD_MARKER__';

export interface ShellRunResult {
  output: string;
  exitCode: number;
  newCwd: string;
  durationMs: number;
  sandboxed?: boolean;
}

// Codex-style Stateful Shell (with optional macOS seatbelt workspace write-isolation!) + Fast Workspace Search
export class StatefulWorkspaceTools {
  async runCommand(
    command: string,
    currentCwd: string,
    workspaceRoot?: string,
    enableSandbox = false
  ): Promise<ShellRunResult> {
    const startTs = Date.now();
    const safeCwd = fs.existsSync(currentCwd) ? currentCwd : process.cwd();
    const wsRoot = workspaceRoot && fs.existsSync(workspaceRoot) ? workspaceRoot : safeCwd;

    if (process.platform === 'win32') {
      const wrapped = [
        '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
        '$global:LASTEXITCODE = 0',
        command,
        '$pilotSuccess = $?',
        '$pilotExitCode = if ($pilotSuccess) { 0 } elseif ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }',
        `Write-Output "${CWD_SENTINEL}$((Get-Location).Path)"`,
        'exit $pilotExitCode'
      ].join('\n');
      const encoded = Buffer.from(wrapped, 'utf16le').toString('base64');
      try {
        const { stdout, stderr } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
          cwd: safeCwd,
          windowsHide: true,
          timeout: 45000,
          maxBuffer: 4 * 1024 * 1024
        });
        return this.parseShellOut(stdout, stderr, 0, safeCwd, startTs, false);
      } catch (err: any) {
        return this.parseShellOut(
          err.stdout || '',
          err.stderr || err.message || '',
          typeof err.code === 'number' ? err.code : 1,
          safeCwd,
          startTs,
          false
        );
      }
    } else {
      const innerScript = `${command}\n__ec=$?\necho "${CWD_SENTINEL}$(pwd)"\nexit $__ec`;
      let finalCmd = innerScript;
      let sandboxUsed = false;

      if (enableSandbox && fs.existsSync('/usr/bin/sandbox-exec')) {
        const escapedWs = wsRoot.replace(/"/g, '\\"');
        const profile = `(version 1)(allow default)(deny file-write* (subpath "/Users"))(allow file-write* (subpath "${escapedWs}") (subpath "/tmp") (subpath "/private/tmp") (subpath "/var/folders") (literal "/dev/null"))`;
        const b64Script = Buffer.from(innerScript, 'utf-8').toString('base64');
        finalCmd = `/usr/bin/sandbox-exec -p '${profile}' /bin/zsh -c "echo ${b64Script} | base64 -d | /bin/zsh"`;
        sandboxUsed = true;
      }

      try {
        const { stdout, stderr } = await execAsync(finalCmd, {
          cwd: safeCwd,
          shell: '/bin/zsh',
          timeout: 45000,
          maxBuffer: 4 * 1024 * 1024
        });
        return this.parseShellOut(stdout, stderr, 0, safeCwd, startTs, sandboxUsed);
      } catch (err: any) {
        return this.parseShellOut(
          err.stdout || '',
          err.stderr || err.message || '',
          typeof err.code === 'number' ? err.code : 1,
          safeCwd,
          startTs,
          sandboxUsed
        );
      }
    }
  }

  private parseShellOut(
    stdout: string,
    stderr: string,
    exitCode: number,
    fallbackCwd: string,
    startTs: number,
    sandboxed: boolean
  ): ShellRunResult {
    let detectedCwd = fallbackCwd;
    const cleanLines: string[] = [];

    for (const line of stdout.split(/\r?\n/)) {
      const idx = line.indexOf(CWD_SENTINEL);
      if (idx >= 0) {
        const candidate = line.slice(idx + CWD_SENTINEL.length).trim();
        if (candidate && fs.existsSync(candidate)) detectedCwd = candidate;
        const prefix = line.slice(0, idx);
        if (prefix) cleanLines.push(prefix);
      } else {
        cleanLines.push(line);
      }
    }

    const merged = [cleanLines.join('\n').trim(), stderr.trim()].filter(Boolean).join('\n');
    return {
      output: merged ? merged.slice(0, 6000) : `(命令执行完毕，退出码 ${exitCode})`,
      exitCode,
      newCwd: detectedCwd,
      durationMs: Date.now() - startTs,
      sandboxed
    };
  }

  // Fast recursive file finder (skips node_modules, .git, dist, build)
  findFiles(rootDir: string, keyword = '', maxResults = 100): string[] {
    const ignore = new Set(['node_modules', '.git', 'dist', 'out', '.next', 'Library', 'Caches']);
    const matches: string[] = [];
    const lowerKw = keyword.toLowerCase();

    const walk = (dir: string, depth: number) => {
      if (depth > 6 || matches.length >= maxResults) return;
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (matches.length >= maxResults) break;
        if (ignore.has(ent.name)) continue;
        const full = path.join(dir, ent.name);
        const rel = path.relative(rootDir, full);
        if (!lowerKw || rel.toLowerCase().includes(lowerKw)) {
          matches.push(ent.isDirectory() ? `${rel}/` : rel);
        }
        if (ent.isDirectory()) {
          walk(full, depth + 1);
        }
      }
    };

    walk(rootDir, 0);
    return matches;
  }

  // Fast content search across text files in directory
  grepText(rootDir: string, query: string, maxMatches = 60): string[] {
    if (!query.trim()) return [];
    const ignore = new Set(['node_modules', '.git', 'dist', 'out', 'Library']);
    const results: string[] = [];
    const lowerQ = query.toLowerCase();

    const walk = (dir: string, depth: number) => {
      if (depth > 5 || results.length >= maxMatches) return;
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (results.length >= maxMatches) break;
        if (ignore.has(ent.name)) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(full, depth + 1);
        } else if (ent.isFile()) {
          try {
            const st = fs.statSync(full);
            if (st.size > 512 * 1024) continue;
            const buf = fs.readFileSync(full, 'utf-8');
            if (buf.includes('\u0000')) continue; // skip binary
            const lines = buf.split('\n');
            for (let i = 0; i < lines.length; i++) {
              if (lines[i].toLowerCase().includes(lowerQ)) {
                results.push(`${path.relative(rootDir, full)}:${i + 1}: ${lines[i].trim().slice(0, 140)}`);
                if (results.length >= maxMatches) break;
              }
            }
          } catch {}
        }
      }
    };

    walk(rootDir, 0);
    return results;
  }

  // Tier 1 OS Native Programmatic Automation (AppleScript / JXA on macOS, PowerShell COM on Windows)
  async runOsScript(language: 'applescript' | 'jxa' | 'powershell', script: string): Promise<string> {
    if (process.platform === 'darwin') {
      const b64 = Buffer.from(script, 'utf-8').toString('base64');
      const flag = language === 'jxa' ? '-l JavaScript' : '';
      const cmd = `echo "${b64}" | base64 -d | osascript ${flag} -`;
      const { stdout, stderr } = await execAsync(cmd, { timeout: 20000 });
      return [stdout.trim(), stderr.trim()].filter(Boolean).join('\n') || '(OS 脚本执行成功)';
    } else if (process.platform === 'win32') {
      const encoded = Buffer.from(script, 'utf16le').toString('base64');
      const { stdout, stderr } = await execAsync(
        `powershell.exe -NoProfile -EncodedCommand ${encoded}`,
        { timeout: 20000 }
      );
      return [stdout.trim(), stderr.trim()].filter(Boolean).join('\n') || '(PowerShell 脚本执行成功)';
    }
    return '当前平台不支持该脚本类型';
  }
}
