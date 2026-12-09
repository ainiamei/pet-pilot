import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildMacSeatbeltProfile, redactSecrets } from '../../security/securityGuard';

export interface CodeInterpreterArgs {
  language: 'python' | 'node';
  code: string;
  workingDir?: string;
  inputs?: Record<string, unknown>;
  timeoutMs?: number;
  allowNetwork?: boolean;
  purpose?: string;
}

export interface CodeInterpreterResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  artifacts: string[];
  durationMs: number;
  text: string;
}

const BLOCKED_CODE_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(?:\/|~|\$HOME|\*)(?=\s|$|['";&|])/i, reason: '禁止递归删除根目录或主目录' },
  { pattern: /\b(?:mkfs|diskutil\s+erase|dd\s+if=|shutdown|reboot|halt)\b/i, reason: '禁止破坏性磁盘或系统关机操作' },
  { pattern: /\/etc\/shadow|\/etc\/sudoers|\.ssh\/id_(?:rsa|ed25519)|security\s+find-(?:generic|internet)-password/i, reason: '禁止读取系统密钥或私密凭据' },
  { pattern: /:\(\)\s*\{\s*:\|:&\s*\};:/, reason: '禁止 fork 炸弹' },
  { pattern: /(?:curl|wget)[^|\n]+\|\s*(?:sh|bash|zsh)\b/i, reason: '禁止直接管道执行远程未校验脚本' }
];

export function checkCodeSafety(code: string): { safe: boolean; reason?: string } {
  const src = String(code || '');
  if (!src.trim()) return { safe: false, reason: '代码内容为空。' };
  if (src.length > 64000) return { safe: false, reason: '单次代码长度超过 64KB 上限。' };
  for (const rule of BLOCKED_CODE_PATTERNS) {
    if (rule.pattern.test(src)) {
      return { safe: false, reason: `安全沙箱拦截：${rule.reason}。` };
    }
  }
  return { safe: true };
}

function expandHome(raw: string, fallback: string): string {
  const clean = String(raw || '').trim();
  if (!clean) return fallback;
  if (clean === '~') return os.homedir();
  if (clean.startsWith('~/') || clean.startsWith('~\\')) {
    return path.join(os.homedir(), clean.slice(2));
  }
  return path.isAbsolute(clean) ? clean : path.resolve(fallback, clean);
}

const ARTIFACT_EXT_RE = /\.(?:csv|tsv|xlsx|xls|docx|pptx|pdf|png|jpe?g|webp|svg|html?|json|md|txt|zip|mp3|wav)$/i;

function snapshotDirFiles(dir: string): Map<string, string> {
  const snap = new Map<string, string>();
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue;
      if (!ARTIFACT_EXT_RE.test(entry.name)) continue;
      const full = path.join(dir, entry.name);
      try {
        const st = fs.statSync(full);
        snap.set(full, `${st.size}:${Math.floor(st.mtimeMs)}`);
      } catch {}
    }
  } catch {}
  return snap;
}

export async function executeCodeInterpreter(
  args: CodeInterpreterArgs,
  ctx: { workspaceDir: string; signal?: AbortSignal }
): Promise<CodeInterpreterResult> {
  const startedAt = Date.now();
  const language = args.language === 'python' ? 'python' : 'node';
  const safety = checkCodeSafety(args.code);
  if (!safety.safe) {
    return {
      ok: false,
      exitCode: -1,
      stdout: '',
      stderr: safety.reason || '代码被安全沙箱拒绝。',
      artifacts: [],
      durationMs: Date.now() - startedAt,
      text: safety.reason || '代码被安全沙箱拒绝。'
    };
  }

  const baseWorkDir = ctx.workspaceDir && fs.existsSync(ctx.workspaceDir) ? ctx.workspaceDir : os.homedir();
  const runCwd = expandHome(args.workingDir || '', baseWorkDir);
  fs.mkdirSync(runCwd, { recursive: true });

  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-ci-'));
  const ext = language === 'python' ? 'py' : 'cjs';
  const scriptPath = path.join(sandboxDir, `task.${ext}`);

  const prelude =
    language === 'python'
      ? `# -*- coding: utf-8 -*-\nimport os, json\nPETPILOT_INPUTS = json.loads(os.environ.get('PETPILOT_INPUTS_JSON', '{}'))\nPETPILOT_OUTPUT_DIR = os.environ.get('PETPILOT_OUTPUT_DIR', os.getcwd())\n`
      : `const PETPILOT_INPUTS = JSON.parse(process.env.PETPILOT_INPUTS_JSON || '{}');\nconst PETPILOT_OUTPUT_DIR = process.env.PETPILOT_OUTPUT_DIR || process.cwd();\n`;

  fs.writeFileSync(scriptPath, `${prelude}\n${args.code}`, 'utf-8');

  const beforeSnap = snapshotDirFiles(runCwd);
  const timeoutMs = Math.min(120000, Math.max(2000, Number(args.timeoutMs) || 30000));

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PETPILOT_INPUTS_JSON: JSON.stringify(args.inputs || {}),
    PETPILOT_OUTPUT_DIR: runCwd,
    PYTHONUTF8: '1'
  };

  let cmd: string;
  let cmdArgs: string[];
  if (language === 'node') {
    cmd = process.execPath;
    env.ELECTRON_RUN_AS_NODE = '1';
    cmdArgs = [scriptPath];
  } else {
    cmd = process.platform === 'win32' ? 'python' : 'python3';
    cmdArgs = [scriptPath];
  }

  // Enforce OS kernel-level filesystem & network sandbox on macOS via Seatbelt (sandbox-exec)
  let kernelSandboxed = false;
  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
    const profilePath = path.join(sandboxDir, 'seatbelt.sb');
    const realRunCwd = fs.existsSync(runCwd) ? fs.realpathSync(runCwd) : runCwd;
    const realSandboxDir = fs.realpathSync(sandboxDir);
    const profile = buildMacSeatbeltProfile({
      writeDirs: [runCwd, realRunCwd, sandboxDir, realSandboxDir],
      allowNetwork: args.allowNetwork === true
    });
    fs.writeFileSync(profilePath, profile, 'utf-8');
    cmdArgs = ['-f', profilePath, cmd, ...cmdArgs];
    cmd = '/usr/bin/sandbox-exec';
    kernelSandboxed = true;
  }

  return await new Promise<CodeInterpreterResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const child = spawn(cmd, cmdArgs, {
      cwd: runCwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const cleanup = () => {
      try {
        fs.rmSync(sandboxDir, { recursive: true, force: true });
      } catch {}
    };

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort);

      const afterSnap = snapshotDirFiles(runCwd);
      const artifacts: string[] = [];
      for (const [filePath, sig] of afterSnap.entries()) {
        if (beforeSnap.get(filePath) !== sig) {
          artifacts.push(filePath);
        }
      }
      cleanup();

      const durationMs = Date.now() - startedAt;
      const ok = !timedOut && exitCode === 0;
      const trimmedOut = redactSecrets(stdout.trim()).slice(0, 10000);
      const trimmedErr = redactSecrets(stderr.trim()).slice(0, 4000);
      const parts: string[] = [];
      if (ok) {
        parts.push(`✅ 代码沙箱执行成功（${language}${kernelSandboxed ? ' · macOS 内核沙箱' : ''}，耗时 ${durationMs}ms，目录：${runCwd}）`);
      } else {
        parts.push(
          timedOut
            ? `⏱️ 代码沙箱执行超时（超过 ${Math.round(timeoutMs / 1000)}s 已终止）`
            : `❌ 代码沙箱执行失败（${language}${kernelSandboxed ? ' · macOS 内核沙箱' : ''}，退出码 ${exitCode ?? 'unknown'}）`
        );
      }
      if (trimmedOut) parts.push(`【标准输出】\n${trimmedOut}`);
      if (trimmedErr) parts.push(`【错误输出】\n${trimmedErr}`);
      if (artifacts.length > 0) {
        parts.push(`【新生成/更新产物（共 ${artifacts.length} 个）】\n${artifacts.slice(0, 20).map((f) => `- ${f}`).join('\n')}`);
      }
      resolve({
        ok,
        exitCode,
        stdout: trimmedOut,
        stderr: trimmedErr,
        artifacts: artifacts.slice(0, 20),
        durationMs,
        text: parts.join('\n\n')
      });
    };

    const onAbort = () => {
      try {
        child.kill('SIGKILL');
      } catch {}
      stderr += '\n任务已被用户取消。';
      finish(-1);
    };
    if (ctx.signal) {
      if (ctx.signal.aborted) {
        onAbort();
        return;
      }
      ctx.signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {}
      finish(-1);
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 16000) stdout += chunk.toString('utf-8');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 8000) stderr += chunk.toString('utf-8');
    });
    child.on('error', (err) => {
      stderr += `\n启动 ${cmd} 失败：${err.message}`;
      finish(-1);
    });
    child.on('close', (code) => finish(code));
  });
}
