import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import { smartHeadTailTruncate } from '../agent/tools/toolResilience';

export interface ManagedProcessInfo {
  id: string;
  label: string;
  command: string;
  cwd: string;
  pid?: number;
  running: boolean;
  exitCode: number | null;
  startedAt: number;
  exitedAt?: number;
  port?: number;
  portReady?: boolean;
  pty?: boolean;
}

export function stripAnsiSequences(text: string): string {
  return text
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g, '')
    .replace(/\r/g, '');
}

const PYTHON_PTY_BRIDGE = [
  'import os, pty, select, signal, subprocess, sys',
  'cmd = sys.argv[1]',
  'shell = sys.argv[2]',
  'master, slave = pty.openpty()',
  'proc = subprocess.Popen([shell, "-lc", cmd], stdin=slave, stdout=slave, stderr=slave, start_new_session=True, close_fds=True)',
  'os.close(slave)',
  'def fwd(sig, _f):',
  '    try: os.killpg(proc.pid, sig)',
  '    except Exception: pass',
  'signal.signal(signal.SIGTERM, fwd)',
  'signal.signal(signal.SIGINT, fwd)',
  'in_fd = sys.stdin.fileno()',
  'stdin_open = True',
  'while True:',
  '    rlist = [master] + ([in_fd] if stdin_open else [])',
  '    try: ready, _, _ = select.select(rlist, [], [], 0.1)',
  '    except Exception: break',
  '    if master in ready:',
  '        try:',
  '            data = os.read(master, 4096)',
  '            if not data: break',
  '            os.write(1, data)',
  '        except OSError: break',
  '    if stdin_open and in_fd in ready:',
  '        try:',
  '            inp = os.read(in_fd, 4096)',
  '            if not inp: stdin_open = False',
  '            else: os.write(master, inp)',
  '        except OSError: stdin_open = False',
  '    if proc.poll() is not None and not ready: break',
  'try: os.close(master)',
  'except Exception: pass',
  'sys.exit(proc.wait())'
].join('\n');

function resolvePython3Binary(): string | null {
  for (const cand of ['/usr/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3']) {
    if (fs.existsSync(cand)) return cand;
  }
  return null;
}

interface ManagedProcessEntry {
  info: ManagedProcessInfo;
  child: ChildProcess;
  logs: string[];
}

function probeLocalPort(port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, '127.0.0.1');
  });
}

export class BackgroundProcessManager {
  private entries = new Map<string, ManagedProcessEntry>();
  private maxEntries = 16;
  private maxLogLines = 350;

  private appendLog(entry: ManagedProcessEntry, chunk: string): void {
    const cleaned = stripAnsiSequences(chunk).replace(/\r\n/g, '\n');
    const lines = cleaned.split('\n');
    for (const l of lines) {
      if (!l) continue;
      entry.logs.push(l.slice(0, 500));
    }
    if (entry.logs.length > this.maxLogLines) {
      entry.logs.splice(0, entry.logs.length - this.maxLogLines);
    }
  }

  async start(opts: {
    command: string;
    cwd: string;
    label?: string;
    waitPort?: number;
    waitTimeoutMs?: number;
    usePty?: boolean;
  }): Promise<{ ok: boolean; info: ManagedProcessInfo; initialLogs: string; message: string }> {
    const cmd = (opts.command || '').trim();
    if (!cmd) {
      throw new Error('command 不能为空');
    }

    // Prune oldest stopped entries if at capacity
    if (this.entries.size >= this.maxEntries) {
      const oldestStopped = [...this.entries.values()]
        .filter((e) => !e.info.running)
        .sort((a, b) => a.info.startedAt - b.info.startedAt)[0];
      if (oldestStopped) this.entries.delete(oldestStopped.info.id);
    }

    const id = `bg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
    const isWin = process.platform === 'win32';
    const pyBin = !isWin && opts.usePty ? resolvePython3Binary() : null;
    const ptyActive = Boolean(pyBin);
    const posixShell = fs.existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/sh';

    const child = isWin
      ? spawn('powershell.exe', ['-NoProfile', '-Command', cmd], {
          cwd: opts.cwd,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe']
        })
      : ptyActive && pyBin
        ? spawn(pyBin, ['-u', '-c', PYTHON_PTY_BRIDGE, cmd, posixShell], {
            cwd: opts.cwd,
            detached: true,
            env: { ...process.env, TERM: 'xterm-256color' },
            stdio: ['pipe', 'pipe', 'pipe']
          })
        : spawn(posixShell, ['-lc', cmd], {
            cwd: opts.cwd,
            detached: true,
            stdio: ['pipe', 'pipe', 'pipe']
          });

    const info: ManagedProcessInfo = {
      id,
      label: (opts.label || cmd.slice(0, 36)).trim(),
      command: cmd,
      cwd: opts.cwd,
      pid: child.pid,
      running: true,
      exitCode: null,
      startedAt: Date.now(),
      port: opts.waitPort,
      pty: ptyActive
    };

    const entry: ManagedProcessEntry = { info, child, logs: [] };
    this.entries.set(id, entry);

    child.stdout?.on('data', (d: Buffer) => this.appendLog(entry, d.toString('utf-8')));
    child.stderr?.on('data', (d: Buffer) => this.appendLog(entry, d.toString('utf-8')));
    child.once('exit', (code) => {
      entry.info.running = false;
      entry.info.exitCode = code;
      entry.info.exitedAt = Date.now();
    });
    child.once('error', (err) => {
      this.appendLog(entry, `[spawn error] ${err.message}`);
      entry.info.running = false;
      entry.info.exitCode = -1;
      entry.info.exitedAt = Date.now();
    });

    // Wait briefly for startup output or optional TCP port readiness
    const waitMs = Math.max(300, Math.min(20_000, opts.waitTimeoutMs ?? (opts.waitPort ? 8000 : 600)));
    const deadline = Date.now() + waitMs;

    if (opts.waitPort && opts.waitPort > 0) {
      while (Date.now() < deadline && entry.info.running) {
        const up = await probeLocalPort(opts.waitPort, 300);
        if (up) {
          entry.info.portReady = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
    } else {
      await new Promise((r) => setTimeout(r, Math.min(500, waitMs)));
    }

    const initialLogs = entry.logs.slice(-40).join('\n');
    const portNote = opts.waitPort
      ? entry.info.portReady
        ? ` · 端口 ${opts.waitPort} 已就绪 ✅`
        : ` · 端口 ${opts.waitPort} 尚未就绪（可用 logs 查看启动进度）`
      : '';

    return {
      ok: entry.info.running || entry.info.exitCode === 0,
      info: { ...entry.info },
      initialLogs,
      message: `🚀 后台进程 [${id}]「${info.label}」已${entry.info.running ? '启动运行' : `退出 (exit=${entry.info.exitCode})`}${portNote}${initialLogs ? `\n\n【初始输出】\n${smartHeadTailTruncate(initialLogs, 2500)}` : ''}`
    };
  }

  getLogs(id: string, tailLines = 80): { ok: boolean; info?: ManagedProcessInfo; logs: string } {
    const entry = this.entries.get(id);
    if (!entry) return { ok: false, logs: `未找到后台进程：${id}` };
    const slice = entry.logs.slice(-Math.max(10, Math.min(300, tailLines))).join('\n');
    return {
      ok: true,
      info: { ...entry.info },
      logs: `📜 [${id}] ${entry.info.running ? '运行中' : `已退出 (exit=${entry.info.exitCode})`} · ${entry.info.label}\n${smartHeadTailTruncate(slice || '(暂无输出)', 6000)}`
    };
  }

  sendInput(id: string, input: string): { ok: boolean; message: string } {
    const entry = this.entries.get(id);
    if (!entry) return { ok: false, message: `未找到后台进程：${id}` };
    if (!entry.info.running || !entry.child.stdin || entry.child.stdin.destroyed) {
      return { ok: false, message: `后台进程 ${id} 已退出或无法接收输入。` };
    }
    entry.child.stdin.write(input.endsWith('\n') ? input : `${input}\n`);
    return { ok: true, message: `已向后台进程 [${id}] 发送输入（${input.length} 字符）。` };
  }

  stop(id: string): { ok: boolean; message: string } {
    const entry = this.entries.get(id);
    if (!entry) return { ok: false, message: `未找到后台进程：${id}` };
    if (!entry.info.running) {
      return { ok: true, message: `后台进程 [${id}] 已处于停止状态 (exit=${entry.info.exitCode})。` };
    }
    this.killTree(entry.child);
    entry.info.running = false;
    entry.info.exitedAt = Date.now();
    return { ok: true, message: `⏹ 已终止后台进程 [${id}]「${entry.info.label}」及其子进程树。` };
  }

  list(): ManagedProcessInfo[] {
    return [...this.entries.values()].map((e) => ({ ...e.info }));
  }

  stopAll(): void {
    for (const entry of this.entries.values()) {
      if (entry.info.running) {
        this.killTree(entry.child);
        entry.info.running = false;
      }
    }
  }

  private killTree(child: ChildProcess): void {
    const pid = child.pid;
    try {
      if (process.platform !== 'win32' && pid) {
        process.kill(-pid, 'SIGTERM');
      } else {
        child.kill('SIGTERM');
      }
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {}
    }
  }
}

let sharedBgManager: BackgroundProcessManager | undefined;

export function getSharedBackgroundProcessManager(): BackgroundProcessManager {
  if (!sharedBgManager) {
    sharedBgManager = new BackgroundProcessManager();
  }
  return sharedBgManager;
}
