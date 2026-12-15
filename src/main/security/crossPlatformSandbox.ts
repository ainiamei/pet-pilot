import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SandboxMode } from '../../shared/types';

export interface CrossPlatformSandboxOptions {
  mode: SandboxMode;
  allowNetwork?: boolean;
  extraWritablePaths?: string[];
  bwrapBinaryPath?: string;
}

export interface PlatformSandboxInvocation {
  backend: 'macos-seatbelt' | 'linux-bwrap' | 'windows-restricted-ps' | 'none';
  sandboxed: boolean;
  bin: string;
  args: string[];
}

/**
 * Builds Linux Bubblewrap (`bwrap`) CLI arguments enforcing Codex-grade 3-tier isolation:
 * - `read-only`: mounts `/` read-only + fresh `/tmp`, optional `--unshare-net`
 * - `workspace-write`: mounts `/` read-only + writable `--bind` ONLY for workspaceRoot & extraWritablePaths
 */
export function buildLinuxBwrapSandboxArgs(
  wsRoot: string,
  innerScript: string,
  opts: CrossPlatformSandboxOptions
): string[] {
  if (opts.mode === 'danger-full-access') return [];
  const absWs = path.resolve(wsRoot);
  const args: string[] = [
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
    '--die-with-parent'
  ];

  if (opts.mode === 'workspace-write') {
    args.push('--bind', absWs, absWs);
    for (const extra of opts.extraWritablePaths || []) {
      if (!extra) continue;
      const absExtra = path.resolve(extra);
      if (absExtra !== absWs) {
        args.push('--bind', absExtra, absExtra);
      }
    }
  }

  if (opts.allowNetwork === false) {
    args.push('--unshare-net');
  }

  args.push('--', '/bin/sh', '-c', innerScript);
  return args;
}

/**
 * Builds a Windows PowerShell restricted execution wrapper enforcing `read-only` write blocks
 * and optional outbound-network command blocking when running outside danger-full-access.
 */
export function buildWindowsRestrictedScript(
  wsRoot: string,
  command: string,
  cwdSentinel: string,
  opts: CrossPlatformSandboxOptions
): string {
  const guards: string[] = [
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '$global:LASTEXITCODE = 0',
    `$env:PETPILOT_SANDBOX_MODE = "${opts.mode}"`,
    `$env:PETPILOT_WORKSPACE_ROOT = "${path.resolve(wsRoot).replace(/"/g, '`"')}"`
  ];

  if (opts.mode === 'read-only') {
    guards.push(
      'function Set-Content { throw "SANDBOX_VIOLATION: read-only mode blocks Set-Content" }',
      'function Add-Content { throw "SANDBOX_VIOLATION: read-only mode blocks Add-Content" }',
      'function Out-File { throw "SANDBOX_VIOLATION: read-only mode blocks Out-File" }',
      'function Remove-Item { throw "SANDBOX_VIOLATION: read-only mode blocks Remove-Item" }',
      'function New-Item { throw "SANDBOX_VIOLATION: read-only mode blocks New-Item" }'
    );
  }

  if (opts.mode !== 'danger-full-access' && opts.allowNetwork === false) {
    guards.push(
      'function Invoke-WebRequest { throw "SANDBOX_VIOLATION: network disabled in sandbox" }',
      'function Invoke-RestMethod { throw "SANDBOX_VIOLATION: network disabled in sandbox" }',
      'function curl { throw "SANDBOX_VIOLATION: network disabled in sandbox" }',
      'function wget { throw "SANDBOX_VIOLATION: network disabled in sandbox" }'
    );
  }

  guards.push(
    command,
    '$pilotSuccess = $?',
    '$pilotExitCode = if ($pilotSuccess) { 0 } elseif ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }',
    `Write-Output "${cwdSentinel}$((Get-Location).Path)"`,
    'exit $pilotExitCode'
  );
  return guards.join('\n');
}

export function detectLinuxBwrapPath(override?: string): string | null {
  if (override) return override;
  for (const candidate of ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolves the appropriate OS-level sandbox wrapper across macOS (Seatbelt),
 * Linux (Bubblewrap `bwrap`), and Windows (Restricted PowerShell guard).
 */
export function resolvePlatformSandboxInvocation(params: {
  platform: NodeJS.Platform;
  wsRoot: string;
  command: string;
  innerPosixScript: string;
  cwdSentinel: string;
  seatbeltProfile?: string;
  opts: CrossPlatformSandboxOptions;
  hasSeatbelt?: boolean;
  bwrapBinaryPath?: string | null;
}): PlatformSandboxInvocation {
  const { platform, wsRoot, command, innerPosixScript, cwdSentinel, opts } = params;

  if (platform === 'win32') {
    const script = buildWindowsRestrictedScript(wsRoot, command, cwdSentinel, opts);
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    return {
      backend: opts.mode === 'danger-full-access' ? 'none' : 'windows-restricted-ps',
      sandboxed: opts.mode !== 'danger-full-access',
      bin: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded]
    };
  }

  if (platform === 'darwin') {
    const seatbeltAvailable = params.hasSeatbelt ?? fs.existsSync('/usr/bin/sandbox-exec');
    if (opts.mode !== 'danger-full-access' && seatbeltAvailable && params.seatbeltProfile) {
      const b64Script = Buffer.from(innerPosixScript, 'utf-8').toString('base64');
      return {
        backend: 'macos-seatbelt',
        sandboxed: true,
        bin: '/usr/bin/sandbox-exec',
        args: ['-p', params.seatbeltProfile, '/bin/zsh', '-c', `echo ${b64Script} | base64 -d | /bin/zsh`]
      };
    }
    return {
      backend: 'none',
      sandboxed: false,
      bin: '/bin/zsh',
      args: ['-c', innerPosixScript]
    };
  }

  // Linux / other POSIX
  const bwrap = params.bwrapBinaryPath !== undefined ? params.bwrapBinaryPath : detectLinuxBwrapPath(opts.bwrapBinaryPath);
  if (opts.mode !== 'danger-full-access' && bwrap) {
    return {
      backend: 'linux-bwrap',
      sandboxed: true,
      bin: bwrap,
      args: buildLinuxBwrapSandboxArgs(wsRoot, innerPosixScript, opts)
    };
  }

  return {
    backend: 'none',
    sandboxed: false,
    bin: '/bin/sh',
    args: ['-c', innerPosixScript]
  };
}
