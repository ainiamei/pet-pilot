import { spawn, type ChildProcess } from 'node:child_process';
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
    const lines = chunk.replace(/\r\n/g, '\n').split('\n');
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
    const child = isWin
      ? spawn('powershell.exe', ['-NoProfile', '-Command', cmd], {
          cwd: opts.cwd,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe']
        })
      : spawn('/bin/zsh', ['-lc', cmd], {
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
      port: opts.waitPort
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
