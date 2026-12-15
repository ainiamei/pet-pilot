import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as path from 'node:path';
import { stripAnsiSequences } from './backgroundProcessManager';

export interface InteractiveTerminalSnapshot {
  sessionId: string;
  command: string;
  cwd: string;
  pid?: number;
  running: boolean;
  exitCode: number | null;
  startedAt: number;
  lineCount: number;
}

interface InternalPtySession {
  id: string;
  command: string;
  cwd: string;
  proc: ChildProcessWithoutNullStreams;
  startedAt: number;
  running: boolean;
  exitCode: number | null;
  buffer: string;
  waiters: Array<{ regex: RegExp; resolve: (matched: boolean) => void; timer: NodeJS.Timeout }>;
}

/**
 * Persistent interactive terminal session manager (`writeStdin`, `readScreen`,
 * `waitForPattern`, `sendSignal`) so agents can cleanly interact with REPLs,
 * DB shells, dev servers, and interactive CLI prompts.
 */
export class InteractiveTerminalManager {
  private sessions = new Map<string, InternalPtySession>();
  private readonly maxBufferChars = 128_000;

  startSession(opts: {
    command: string;
    args?: string[];
    cwd: string;
    env?: NodeJS.ProcessEnv;
  }): InteractiveTerminalSnapshot {
    const id = `pty_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const cwd = path.resolve(opts.cwd || process.cwd());
    const proc = spawn(opts.command, opts.args || [], {
      cwd,
      env: { ...process.env, ...(opts.env || {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32'
    });

    const entry: InternalPtySession = {
      id,
      command: [opts.command, ...(opts.args || [])].join(' '),
      cwd,
      proc,
      startedAt: Date.now(),
      running: true,
      exitCode: null,
      buffer: '',
      waiters: []
    };

    const onChunk = (chunk: Buffer) => {
      const text = chunk.toString('utf-8');
      entry.buffer += text;
      if (entry.buffer.length > this.maxBufferChars) {
        entry.buffer = entry.buffer.slice(-this.maxBufferChars);
      }
      const cleanBuf = stripAnsiSequences(entry.buffer);
      entry.waiters = entry.waiters.filter((w) => {
        if (w.regex.test(cleanBuf)) {
          clearTimeout(w.timer);
          w.resolve(true);
          return false;
        }
        return true;
      });
    };

    proc.stdout.on('data', onChunk);
    proc.stderr.on('data', onChunk);
    proc.once('exit', (code) => {
      entry.running = false;
      entry.exitCode = code;
      for (const w of entry.waiters) {
        clearTimeout(w.timer);
        w.resolve(false);
      }
      entry.waiters = [];
    });

    this.sessions.set(id, entry);
    return this.snapshot(entry);
  }

  private snapshot(s: InternalPtySession): InteractiveTerminalSnapshot {
    return {
      sessionId: s.id,
      command: s.command,
      cwd: s.cwd,
      pid: s.proc.pid,
      running: s.running,
      exitCode: s.exitCode,
      startedAt: s.startedAt,
      lineCount: s.buffer ? s.buffer.split(/\r?\n/).length : 0
    };
  }

  writeStdin(sessionId: string, input: string, appendNewline = true): boolean {
    const s = this.sessions.get(sessionId);
    if (!s || !s.running || !s.proc.stdin.writable) return false;
    s.proc.stdin.write(appendNewline && !input.endsWith('\n') ? `${input}\n` : input, 'utf-8');
    return true;
  }

  readScreen(sessionId: string, opts?: { maxLines?: number; stripAnsi?: boolean }): {
    found: boolean;
    running?: boolean;
    exitCode?: number | null;
    output: string;
  } {
    const s = this.sessions.get(sessionId);
    if (!s) return { found: false, output: '' };
    const raw = opts?.stripAnsi === false ? s.buffer : stripAnsiSequences(s.buffer);
    const maxLines = opts?.maxLines ?? 120;
    const lines = raw.split(/\r?\n/);
    const sliced = lines.slice(-maxLines).join('\n');
    return {
      found: true,
      running: s.running,
      exitCode: s.exitCode,
      output: sliced
    };
  }

  waitForPattern(sessionId: string, pattern: RegExp | string, timeoutMs = 5000): Promise<boolean> {
    const s = this.sessions.get(sessionId);
    if (!s) return Promise.resolve(false);
    const regex = typeof pattern === 'string' ? new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) : pattern;
    if (regex.test(stripAnsiSequences(s.buffer))) return Promise.resolve(true);
    if (!s.running) return Promise.resolve(false);

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        s.waiters = s.waiters.filter((w) => w.timer !== timer);
        resolve(false);
      }, timeoutMs);
      s.waiters.push({ regex, resolve, timer });
    });
  }

  sendSignal(sessionId: string, signal: 'SIGINT' | 'SIGTERM' = 'SIGINT'): boolean {
    const s = this.sessions.get(sessionId);
    if (!s || !s.running) return false;
    if (signal === 'SIGINT' && s.proc.stdin.writable) {
      try {
        s.proc.stdin.write('\x03');
      } catch {
        // ignore
      }
    }
    try {
      if (process.platform !== 'win32' && s.proc.pid) {
        process.kill(-s.proc.pid, signal);
      } else {
        s.proc.kill(signal);
      }
    } catch {
      try {
        s.proc.kill(signal);
      } catch {
        // ignore
      }
    }
    return true;
  }

  listSessions(): InteractiveTerminalSnapshot[] {
    return [...this.sessions.values()].map((s) => this.snapshot(s));
  }

  closeAll(): void {
    for (const s of this.sessions.values()) {
      if (s.running) this.sendSignal(s.id, 'SIGTERM');
    }
    this.sessions.clear();
  }
}

export const sharedInteractiveTerminalManager = new InteractiveTerminalManager();
