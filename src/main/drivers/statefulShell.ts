import { exec, execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { CommandTextFilter } from '../agent/commandOutput';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import { escalateGroup, signalGroup, stopTimeoutMs } from './processGroup';
import { MAX_TERMINAL_DETAIL, type TerminalDetailOutput } from '../../shared/terminalDetail';
import type { SandboxMode, TestSummary } from '../../shared/types';
import { combineTests } from '../../shared/testEvidence';
import { TestSummaryReader } from '../agent/testSummary';
import { loadLayeredCodexConfig, type ShellEnvPolicyConfig } from '../agent/codexConfigToml';
import { resolvePlatformSandboxInvocation } from '../security/crossPlatformSandbox';
import { buildSanitizedShellEnv } from '../security/shellEnvPolicy';

const execAsync = promisify(exec);
const MAX_OUTPUT_CHARS = 6000;
const OMISSION = '\n…（已省略中间输出）…\n';
const DIAGNOSTIC =
  /\b(?:error TS\d+|error(?:\[E\d+\])?:|\w+Error:|FAIL(?:ED)?\b|panic:|Traceback|not ok\b|ERR_|fatal:|permission denied|operation not permitted)|错误|失败/i;

export interface ShellSandboxOptions {
  mode: SandboxMode;
  allowNetwork?: boolean;
  extraWritablePaths?: string[];
  envPolicy?: ShellEnvPolicyConfig;
  timeoutMs?: number;
  /** Filter the two streams before cutting excerpts. The live callback has its own stream filter. */
  sanitizeOutput?: boolean;
  /** Local foreground terminal only. Requires the per-stream output filter. */
  collectTerminalDetail?: boolean;
  /** Evaluate runner summaries before reducing output to the terminal excerpt. */
  collectTests?: boolean;
  signal?: AbortSignal;
  onOutputChunk?: (chunk: string, stream: 'stdout' | 'stderr') => void;
}

export interface ShellRunResult {
  tests?: TestSummary;
  output: string;
  detailOutput?: TerminalDetailOutput;
  exitCode: number;
  newCwd: string;
  durationMs: number;
  /** First process output, excluding the shell's private working directory marker. */
  firstOutputMs?: number;
  sandboxed?: boolean;
  sandboxMode?: SandboxMode;
  sandboxViolation?: boolean;
  aborted?: boolean;
  timedOut?: boolean;
  /** Only for aborted runs. The process group/tree stopped, or the command never started. */
  stopConfirmed?: boolean;
}

// Reserve half for each pipe. If one is short, let the other use the rest.
function stdoutBudget(stdout: number, stderr: number, budget: number) {
  return Math.min(stdout, budget - Math.min(stderr, Math.ceil(budget / 2)));
}

// Grow on demand. Evict in large batches so tiny writes don't repeatedly
// copy the entire window. Only filtered, line-normalized text enters here.
class DetailStream {
  private head = '';
  private tail = '';
  length = 0;

  append(chunk: string) {
    this.length += chunk.length;
    const half = MAX_TERMINAL_DETAIL / 2;
    const take = half - this.head.length;
    this.head += chunk.slice(0, take);
    this.tail += chunk.slice(take);
    if (this.tail.length > MAX_TERMINAL_DETAIL) {
      this.tail = Buffer.from(this.tail.slice(-half), 'utf16le').toString('utf16le');
    }
  }

  endsLine() {
    return (this.tail || this.head).endsWith('\n');
  }

  render(limit: number) {
    const text = this.head + this.tail;
    if (this.length <= limit) return text;
    const available = limit - OMISSION.length;
    const start = Math.floor(available / 2);
    const prefix = text.slice(0, start).replace(/[\uD800-\uDBFF]$/, '');
    const suffix = text.slice(start - available).replace(/^[\uDC00-\uDFFF]/, '');
    return prefix + OMISSION + suffix;
  }
}

function renderDetail(
  stdout: DetailStream,
  stderr: DetailStream,
  status: string
): TerminalDetailOutput | undefined {
  // Mirror the excerpt budget so short commands never create a duplicate.
  if (stdout.length + stderr.length <= MAX_OUTPUT_CHARS - status.length - 2) return;
  const separator = stdout.length && stderr.length && !stdout.endsLine() ? '\n' : '';
  const budget = MAX_TERMINAL_DETAIL - separator.length;
  const limit = stdoutBudget(stdout.length, stderr.length, budget);
  const text = stdout.render(limit) + separator + stderr.render(budget - limit);
  if (!text.replaceAll(OMISSION, '').trim()) return;
  return { text, truncated: stdout.length + stderr.length > budget };
}

// Keep independent excerpts so a noisy stdout cannot consume stderr's budget.
class OutputExcerpt {
  private head = '';
  private tail = '';
  private partialLine = '';
  private readonly diagnostics: string[] = [];
  length = 0;

  append(chunk: string) {
    this.length += chunk.length;
    this.head += chunk.slice(0, MAX_OUTPUT_CHARS - this.head.length);
    this.tail = (this.tail + chunk).slice(-MAX_OUTPUT_CHARS);
    const lines = (this.partialLine + chunk).split('\n');
    this.partialLine = lines.pop() ?? '';
    // Do not retain an unbounded single line for a command dumping binary or minified data.
    if (this.partialLine.length > 1024) {
      lines.push(this.partialLine);
      this.partialLine = this.partialLine.slice(-128);
    }
    for (const line of lines) {
      const index = line.search(DIAGNOSTIC);
      if (index < 0) continue;
      const start = Math.max(0, index - 100);
      const clue = line
        .slice(start, start + 240)
        .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '')
        .trim();
      if (this.diagnostics.includes(clue)) continue;
      // Keep the first cause and the latest failures.
      if (this.diagnostics.length === 5) this.diagnostics.splice(1, 1);
      this.diagnostics.push(clue);
    }
  }

  render(limit: number) {
    if (this.length <= limit) return this.head.trim();
    const available = limit - OMISSION.length;
    const prefix = Math.floor(available / 3);
    // Slice only between Unicode characters, even at a truncation boundary.
    const head = this.head.slice(0, prefix).replace(/[\uD800-\uDBFF]$/, '');
    const end = this.tail.slice(-prefix);
    const clues = this.diagnostics.filter((line) => !head.includes(line) && !end.includes(line));
    const middle = clues.length ? clues.join('\n') + '\n…\n' : '';
    const tail = this.tail.slice(prefix + middle.length - available).replace(/^[\uDC00-\uDFFF]/, '');
    return (head + OMISSION + middle + tail).trim();
  }
}

function renderOutput(stdout: OutputExcerpt, stderr: OutputExcerpt, status: string): string {
  const budget = MAX_OUTPUT_CHARS - status.length - 2;
  const outputLimit = stdoutBudget(stdout.length, stderr.length, budget);
  return [stdout.render(outputLimit), stderr.render(budget - outputLimit), status]
    .filter(Boolean)
    .join('\n')
    .replaceAll('\r\n', '\n');
}

function directoryExists(value: string): boolean {
  try {
    return fs.statSync(value).isDirectory();
  } catch {
    return false;
  }
}

/** Strip exactly one per-run cwd record before streaming or shortening output. */
class WorkingDirectoryReader {
  private pending = '';
  private done = false;

  constructor(
    private readonly marker: string,
    public cwd: string,
    private readonly emit: (text: string) => void
  ) {}

  write(chunk: string) {
    if (this.done) return this.emit(chunk);
    const text = this.pending + chunk;
    this.pending = '';
    const start = text.indexOf(this.marker);
    if (start < 0) {
      // A record separator can start a marker split over consecutive reads.
      const last = text.lastIndexOf(this.marker[0]);
      if (last >= 0 && this.marker.startsWith(text.slice(last))) {
        this.pending = text.slice(last);
        this.emit(text.slice(0, last));
      } else this.emit(text);
      return;
    }
    this.emit(text.slice(0, start));
    const end = text.indexOf('\0', start + this.marker.length);
    if (end < 0) {
      if (text.length - start < 65536) this.pending = text.slice(start);
      else this.done = true;
      return;
    }
    const candidate = text.slice(start + this.marker.length, end);
    if (path.isAbsolute(candidate) && directoryExists(candidate)) this.cwd = candidate;
    this.done = true;
    this.emit(text.slice(end + 1));
  }

  finish() {
    if (!this.pending.startsWith(this.marker)) this.emit(this.pending);
  }
}

function escapeSeatbeltPath(targetPath: string): string {
  return targetPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function resolveRealAndRawPaths(targetPath: string): string[] {
  const set = new Set<string>([path.resolve(targetPath)]);
  try {
    set.add(fs.realpathSync(targetPath));
  } catch {
    // ignore
  }
  return Array.from(set);
}

/**
 * Generates a macOS Seatbelt (.sb) profile for Codex-style 3-tier sandboxing:
 * - read-only: denies all file writes (except /dev/null and /dev/tty)
 * - workspace-write: allows writes only inside workspaceRoot + temp dirs (+ extraWritablePaths)
 * - danger-full-access: returns empty string (no seatbelt wrapper)
 */
export function buildSeatbeltProfile(wsRoot: string, opts: ShellSandboxOptions): string {
  if (opts.mode === 'danger-full-access') return '';
  const networkClause = opts.allowNetwork === false ? '(deny network-outbound)' : '';

  if (opts.mode === 'read-only') {
    return `(version 1)(allow default)(deny file-write*)(allow file-write* (literal "/dev/null") (subpath "/dev/tty"))${networkClause}`;
  }

  const allowedSubpaths = new Set<string>([
    ...resolveRealAndRawPaths(wsRoot),
    '/tmp',
    '/private/tmp',
    '/var/folders',
    '/private/var/folders'
  ]);
  for (const extra of opts.extraWritablePaths || []) {
    if (!extra) continue;
    for (const p of resolveRealAndRawPaths(extra)) allowedSubpaths.add(p);
  }
  const subpathRules = Array.from(allowedSubpaths)
    .map((p) => `(subpath "${escapeSeatbeltPath(p)}")`)
    .join(' ');
  return `(version 1)(allow default)(deny file-write*)(allow file-write* ${subpathRules} (literal "/dev/null") (subpath "/dev/tty"))${networkClause}`;
}

export function detectSandboxViolation(output: string, exitCode: number, mode?: SandboxMode): boolean {
  if (!mode || mode === 'danger-full-access' || exitCode === 0) return false;
  return /operation not permitted|eperm|sandbox|read-only file system|permission denied/i.test(output);
}

/** The main loop can stall during local inference or a large export. Move
 * only the bounded escalation timer to a short-lived worker. */
function monitorGroup(pid: number, started: bigint, confirm: () => void) {
  const fallback = () => void escalateGroup(pid, started).then(confirm);
  let worker: Worker;
  try {
    worker = new Worker(path.join(__dirname, 'commandStopWorker.js'), {
      workerData: { pid, started },
      execArgv: [],
      env: {}
    });
  } catch {
    fallback();
    return;
  }
  let armed = false;
  worker.once('message', (message: unknown) => {
    armed = message === 'armed';
  });
  worker.once('error', () => {
    // After arming, the worker may already have signalled the group. Only
    // fall back when it failed before taking ownership (e.g. missing file).
    if (!armed) {
      worker.off('exit', confirm);
      fallback();
    }
  });
  worker.once('exit', confirm);
}

export class StatefulWorkspaceTools {
  async runCommand(
    command: string,
    currentCwd: string,
    workspaceRoot?: string,
    sandboxInput: boolean | ShellSandboxOptions = false
  ): Promise<ShellRunResult> {
    const startTs = performance.now();
    const elapsed = () => Math.round(performance.now() - startTs);
    const opts: ShellSandboxOptions =
      typeof sandboxInput === 'boolean'
        ? { mode: sandboxInput ? 'workspace-write' : 'danger-full-access', allowNetwork: true }
        : sandboxInput;
    const wsRoot = workspaceRoot ?? currentCwd;
    const result = (exitCode: number, output: string): ShellRunResult => ({
      exitCode,
      output: output || `(命令执行完毕，退出码 ${exitCode})`,
      newCwd: currentCwd,
      durationMs: elapsed(),
      sandboxMode: opts.mode
    });
    const cancelled = '[命令已取消]';
    if (opts.signal?.aborted) return { ...result(130, cancelled), aborted: true, stopConfirmed: true };
    if (!directoryExists(currentCwd) || !directoryExists(wsRoot)) {
      return result(1, '工作目录不存在或无法访问，未执行命令。请核对当前目录和工作区。');
    }

    const policy = opts.envPolicy ?? loadLayeredCodexConfig(wsRoot).shellEnvironmentPolicy;
    const { env } = buildSanitizedShellEnv(process.env, policy);
    const timeoutMs = Math.max(1000, opts.timeoutMs ?? 45000);
    const marker = '\x1e' + randomUUID() + ':';
    const script = `${command}\n__ec=$?\nprintf '%s%s\\0' '${marker}' "$PWD"\nexit "$__ec"`;
    const invocation = resolvePlatformSandboxInvocation({
      platform: process.platform,
      wsRoot,
      command,
      innerPosixScript: script,
      cwdSentinel: marker,
      seatbeltProfile: process.platform === 'darwin' ? buildSeatbeltProfile(wsRoot, opts) : undefined,
      opts
    });

    return new Promise((resolve) => {
      const stdout = new OutputExcerpt();
      const stderr = new OutputExcerpt();
      let stopped: 'aborted' | 'timeout' | undefined;
      let finished = false;
      let closed = false;
      let treeStopped: boolean | undefined;
      let groupCheck: NodeJS.Timeout | undefined;
      let release: NodeJS.Timeout | undefined;

      const child = spawn(invocation.bin, invocation.args, {
        cwd: currentCwd,
        env,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe']
      });

      const runners = opts.collectTests
        ? { stdout: new TestSummaryReader(), stderr: new TestSummaryReader() }
        : undefined;
      const detail =
        opts.sanitizeOutput === true && opts.collectTerminalDetail === true
          ? { stdout: new DetailStream(), stderr: new DetailStream() }
          : undefined;
      const filters = opts.sanitizeOutput
        ? {
            stdout: new CommandTextFilter((text) => {
              stdout.append(text);
              detail?.stdout.append(text);
            }),
            stderr: new CommandTextFilter((text) => {
              stderr.append(text);
              detail?.stderr.append(text);
            })
          }
        : undefined;
      let firstOutputMs: number | undefined;
      const receive = (chunk: string, stream: 'stdout' | 'stderr') => {
        if (!chunk || finished) return;
        if (!stopped && child.pid) firstOutputMs ??= elapsed();
        runners?.[stream].write(chunk);
        if (filters) filters[stream].write(chunk);
        else (stream === 'stdout' ? stdout : stderr).append(chunk);
        if (!stopped) opts.onOutputChunk?.(chunk, stream);
      };
      const reader = new WorkingDirectoryReader(marker, currentCwd, (text) => receive(text, 'stdout'));
      // Let Node preserve split UTF-8 codepoints independently on both pipes.
      child.stdout.setEncoding('utf8').on('data', (text: string) => reader.write(text));
      child.stderr.setEncoding('utf8').on('data', (text: string) => receive(text, 'stderr'));

      const finalize = (code: number) => {
        if (finished) return;
        opts.signal?.removeEventListener('abort', onAbort);
        clearTimeout(timer);
        clearTimeout(groupCheck);
        clearTimeout(release);
        reader.finish();
        filters?.stdout.finish();
        filters?.stderr.finish();
        finished = true;
        const timedOut = stopped === 'timeout';
        const stopConfirmed = closed && treeStopped === true;
        let status = timedOut ? `[命令超时，已等待 ${timeoutMs}ms]` : stopped ? cancelled : '';
        if (stopped && !stopConfirmed) {
          status = (timedOut ? status : '') + '[未能确认命令已停止，请先核对进程和操作结果。]';
        }
        const output = renderOutput(stdout, stderr, status);
        const detailOutput = detail && renderDetail(detail.stdout, detail.stderr, status);
        const tests = runners && combineTests(runners.stdout.finish(), runners.stderr.finish());
        resolve({
          ...result(timedOut ? 124 : stopped ? 130 : code, output),
          newCwd: stopped ? currentCwd : reader.cwd,
          ...(firstOutputMs !== undefined && { firstOutputMs }),
          ...(detailOutput && { detailOutput }),
          ...(tests && { tests }),
          sandboxed: invocation.sandboxed,
          sandboxViolation:
            !stopped && invocation.sandboxed && detectSandboxViolation(output, code, opts.mode),
          ...(stopped && { aborted: true, timedOut, stopConfirmed })
        });
      };

      // A child with redirected stdio can outlive both the shell and its pipes.
      // Wait for independent cleanup evidence even when 'close' arrives first.
      const cleanupComplete = (confirmed: boolean) => {
        treeStopped = confirmed;
        if (closed) finalize(1);
      };

      const stopGroup = (pid: number) => {
        const started = process.hrtime.bigint();
        const sent = signalGroup(pid, 'SIGTERM');
        if (sent !== 'present') return cleanupComplete(sent === 'gone');
        // macOS can report EPERM while a dead shell is awaiting reaping.
        // Only ESRCH plus the child's close event authorizes a replacement.
        const confirm = () => {
          if (finished) return;
          if (signalGroup(pid, 0) === 'gone') return cleanupComplete(true);
          groupCheck = setTimeout(confirm, 20);
        };
        monitorGroup(pid, started, confirm);
      };

      const stop = (reason: 'aborted' | 'timeout') => {
        if (finished || stopped) return;
        stopped = reason;
        clearTimeout(timer);
        if (!child.pid) {
          closed = true;
          return cleanupComplete(true);
        }
        if (process.platform === 'win32') {
          // Killing only PowerShell leaves test runners running with inherited output handles.
          const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
          if (child.exitCode !== null || child.signalCode !== null) {
            // The shell exited while another process kept a pipe open. Its old
            // PID is no longer a reliable taskkill target.
            cleanupComplete(false);
          } else {
            execFile(
              taskkill,
              ['/PID', String(child.pid), '/T', '/F'],
              { windowsHide: true, timeout: 1500 },
              (error, _stdout, stderr) => {
                if (finished) return;
                if (error && !closed) child.kill();
                cleanupComplete(!error && !stderr.trim());
              }
            );
          }
        } else {
          stopGroup(child.pid);
        }
        // A detached descendant can keep the pipes open after the shell has exited.
        // Do not make cancellation wait forever for its streams to close.
        const releasePipes = () => {
          if (finished) return;
          child.stdout.destroy();
          child.stderr.destroy();
          child.unref();
          finalize(1);
        };
        // Timers can all expire in the same tick after a stall. Give queued
        // close/worker events one bounded opportunity to deliver proof.
        release = setTimeout(() => {
          if (process.platform === 'win32') releasePipes();
          else release = setTimeout(releasePipes, 100);
        }, stopTimeoutMs);
      };

      const timer = setTimeout(() => stop('timeout'), timeoutMs);
      timer.unref();
      const onAbort = () => stop('aborted');
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      child.on('error', (error) => {
        receive('\n' + error.message, 'stderr');
        if (!stopped) finalize(1);
      });
      child.on('close', (code) => {
        closed = true;
        if (!stopped || treeStopped !== undefined) finalize(code ?? 1);
      });
    });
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
      const { stdout, stderr } = await execAsync(`powershell.exe -NoProfile -EncodedCommand ${encoded}`, {
        timeout: 20000
      });
      return [stdout.trim(), stderr.trim()].filter(Boolean).join('\n') || '(PowerShell 脚本执行成功)';
    }
    return '当前平台不支持该脚本类型';
  }
}
