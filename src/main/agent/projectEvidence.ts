import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { detailDiagnostic, compactDiagnostic } from '../../shared/terminalDiagnostics';
import { retainedDiagnostic } from './terminalReferences';
import type { TerminalDetailReader } from '../store/terminalDetails';
import { testCounts } from '../../shared/testEvidence';
import type { AgentSession, ProjectReceipt, TaskCheckpoint, TerminalLogRecord } from '../../shared/types';
import { sanitizeCommandText } from './commandOutput';
import { projectDirectory, scriptName } from './projectContext';
import { fileVersion } from './taskChecks';
import { protectedCheckPath } from './repairSource';
import { assertTaskPath } from './taskPath';
import { parseCodexOrUnifiedPatch } from './tools/codexPatchEngine';
import { extractErrorDiagnostics } from './tools/codexVerifyAndReview';

type Inputs = NonNullable<ProjectReceipt['inputs']>;
const manifests = [
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'tsconfig.json',
  'pyproject.toml',
  'pytest.ini',
  'requirements.txt',
  'uv.lock',
  'poetry.lock',
  'Cargo.toml',
  'Cargo.lock',
  'go.mod',
  'go.sum',
  'Package.swift',
  'Package.resolved'
];

function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function projectPath(cwd: string): string {
  try {
    return realpathSync.native(cwd);
  } catch {
    return path.resolve(cwd);
  }
}

function inputVersion(file: string) {
  const entry = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!entry) return null;
  if (!entry.isFile()) throw new Error('验收入口不是普通文件，请核对项目目录。');
  return [realpathSync.native(file), fileVersion(entry)];
}

function stamp(cwd: string, paths: string[]) {
  const dir = statSync(cwd, { bigint: true });
  return hash([
    projectPath(cwd),
    String(dir.dev),
    String(dir.ino),
    paths.map((file) => [file, inputVersion(file)])
  ]);
}

/** Pin manifests and explicit check entry points, without walking the tree or hashing generated output. */
export function captureCheckInputs(cwd: string, command: string): Inputs {
  const root = projectDirectory(cwd);
  const paths = new Set(manifests.map((file) => path.resolve(root, file)));
  const inputs = (text: string, dir: string) => {
    const tokens = /(?:^|\s|=)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([\p{L}\p{N}_./\\-]+))(?=[\s;&|]|$)/gu;
    for (const match of text.matchAll(tokens)) {
      const token = match[1] ?? match[2] ?? match[3];
      if (!/\.[a-z0-9]+$/i.test(token)) continue;
      const file = path.resolve(dir, token);
      const relative = path.relative(root, file);
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) continue;
      if (lstatSync(file, { throwIfNoEntry: false })?.isDirectory()) continue;
      paths.add(file);
    }
  };
  inputs(command, cwd);
  const manifest = path.join(root, 'package.json');
  const script = scriptName(command);
  if (script && lstatSync(manifest, { throwIfNoEntry: false })?.isFile()) {
    const config: unknown = JSON.parse(readFileSync(manifest, 'utf8'));
    if (
      config &&
      typeof config === 'object' &&
      'scripts' in config &&
      config.scripts &&
      typeof config.scripts === 'object'
    ) {
      // A test script may delegate its actual entry point to another package script.
      // Follow literal local aliases, including hooks, without executing manifest content.
      const scripts = new Map<string, unknown>(Object.entries(config.scripts));
      const pending = new Set([script]);
      for (const name of pending) {
        for (const key of [name, 'pre' + name, 'post' + name]) {
          const body = scripts.get(key);
          if (typeof body !== 'string') continue;
          inputs(body, root);
          for (const segment of body.split(/[;&|\r\n]/u)) {
            const nested = scriptName(segment.trim());
            if (nested && scripts.has(nested)) pending.add(nested);
          }
        }
      }
    }
  }
  return { paths: [...paths], stamp: stamp(cwd, [...paths]) };
}

export function sameCheckInputs(cwd: string, inputs: Inputs) {
  try {
    return inputs.stamp === stamp(cwd, inputs.paths);
  } catch {
    return false;
  }
}

function fileRevision(file: string) {
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return info?.isFile() && info.nlink === 1n ? fileVersion(info) : null;
}

export function priorEdits(checkpoint: TaskCheckpoint) {
  return checkpoint.fileOutputs?.flatMap((file) => {
    const version = file.content && fileRevision(file.path);
    return version ? [{ path: file.path, version }] : [];
  });
}

export function terminalDigest(log: TerminalLogRecord, withdrawnBy?: string) {
  return hash([
    log.id,
    log.messageId,
    log.toolIndex,
    log.toolId,
    log.cwd,
    log.command,
    log.exitCode,
    ...(log.withdrawn ? ['withdrawn', log.stopConfirmed, withdrawnBy] : []),
    ...(log.tests === undefined ? [] : [log.tests]),
    log.output
  ]);
}

export function linkedCheckOutput(session: AgentSession, receipt: ProjectReceipt) {
  if (!receipt.terminalLogId || !receipt.outputDigest) return;
  const log = session.terminalLogs?.find((entry) => entry.id === receipt.terminalLogId);
  if (
    !log ||
    log.toolIndex === undefined ||
    Boolean(log.aborted) !== Boolean(receipt.withdrawnBy) ||
    Boolean(log.withdrawn) !== Boolean(receipt.withdrawnBy) ||
    log.timedOut ||
    log.exitCode !== receipt.exitCode ||
    terminalDigest(log, receipt.withdrawnBy) !== receipt.outputDigest
  )
    return;
  const owner = session.messages.find(
    (message) => message.role === 'assistant' && message.id === log.messageId
  );
  if (
    receipt.withdrawnBy &&
    (!log.stopConfirmed ||
      log.exitCode !== 130 ||
      receipt.status !== 'failed' ||
      !owner?.steeringNotes?.some((note) => note.id === receipt.withdrawnBy))
  )
    return;
  const call = owner?.toolCalls?.[log.toolIndex];
  if (!call || call.id !== log.toolId || !['run_shell', 'verify_project'].includes(call.name)) return;
  return { log, call };
}

/** After a user stops a repair, report only already verified, local
 * diagnostics. Never start another inference or interpret the log as markup. */
export function failureExcerpts(
  session: AgentSession,
  failures: readonly ProjectReceipt[],
  details: TerminalDetailReader
) {
  return failures
    .slice(-4)
    .flatMap((receipt) => {
      const log = linkedCheckOutput(session, receipt)?.log;
      if (!log) return [];
      let output = sanitizeCommandText(log.output);
      if (log.detail?.diagnostic) {
        try {
          output = retainedDiagnostic(session, log, details) ?? output;
        } catch {
          // The retained detail may have expired. The signed summary is independent.
        }
      }
      const range = detailDiagnostic(output, '') ?? { start: 0, end: output.length };
      const { start, end } = compactDiagnostic(output, range) ?? range;
      const excerpt = output.slice(start, end).trim().replaceAll('`', 'ˋ');
      return [failureHeader(receipt) + (excerpt ? '\n```text\n' + excerpt + '\n```' : '，未找到具体报错。')];
    })
    .join('\n\n');
}

/** Use tool messages, not higher-priority instructions, for untrusted diagnostic text. */
export function failureMessages(
  session: AgentSession,
  receipts: ProjectReceipt[],
  outputs?: Map<string, Record<string, unknown>>
) {
  // A combined repair may have four distinct failed checks on the same revision.
  return receipts.slice(-4).flatMap((receipt) => {
    const linked = linkedCheckOutput(session, receipt);
    if (!linked) return [];
    const { log, call } = linked;
    const id = 'check_' + log.id;
    const output = extractErrorDiagnostics(sanitizeCommandText(log.output), 2600);
    const result = {
      role: 'tool',
      tool_call_id: id,
      content: failureHeader(receipt) + '\n' + output
    };
    if (log.detail?.diagnostic) outputs?.set(log.id, result);
    return [
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id,
            type: 'function',
            function: {
              name: call.name,
              arguments: JSON.stringify(call.args)
            }
          }
        ]
      },
      result
    ];
  });
}

export function failureHeader(receipt: ProjectReceipt) {
  return (
    '上次' +
    receipt.label +
    '失败，退出码 ' +
    receipt.exitCode +
    (receipt.tests ? '\n' + testCounts(receipt.tests) : '')
  );
}

export function repairPaths(name: string, args: Record<string, unknown>, cwd: string) {
  if (name === 'edit_file' && typeof args.path === 'string') return [path.resolve(cwd, args.path.trim())];
  if (name !== 'apply_patch' || typeof args.patch !== 'string' || args.dryRun) return [];
  const ops = parseCodexOrUnifiedPatch(args.patch);
  if (ops.some((op) => op.kind !== 'update' || op.moveTo || !op.hunks?.length)) return [];
  return ops.map((op) => path.resolve(cwd, op.filePath));
}

/** A failed check may justify a fresh, exact correction to its own source files only. */
export function prepareProjectRepair(
  session: AgentSession,
  receipts: ProjectReceipt[],
  name: string,
  args: Record<string, unknown>
) {
  const cwd = session.currentCwd || session.workspaceDir;
  const files = repairPaths(name, args, cwd);
  if (!files.length) return;
  const versions = new Map(
    receipts.flatMap((receipt) => receipt.edited ?? []).map((file) => [file.path, file.version])
  );
  const protectedFiles = new Set(receipts.flatMap((receipt) => receipt.inputs?.paths ?? []).map(projectPath));
  for (const file of files) {
    const relative = path.relative(cwd, file);
    if (
      !versions.has(file) ||
      !relative ||
      path.isAbsolute(relative) ||
      relative.startsWith('..') ||
      protectedFiles.has(projectPath(file)) ||
      protectedCheckPath(relative)
    )
      return;
  }
  const verify = () => {
    if (
      (session.currentCwd || session.workspaceDir) !== cwd ||
      receipts.some((r) => !r.inputs || !sameCheckInputs(cwd, r.inputs) || !linkedCheckOutput(session, r))
    ) {
      throw new Error('测试入口或原始执行记录已变化，停止自动修复。');
    }
    for (const file of files) {
      // The command may have established a canonical cwd under a workspace
      // spelled through a system alias (e.g. /var and /private/var).
      const root = session.workspaceDir;
      const relative = path.relative(root, file);
      const outside = path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep);
      assertTaskPath(outside ? projectPath(root) : root, file);
      if (fileRevision(file) !== versions.get(file)) throw new Error('上次测试后文件已变化，保留现有内容。');
    }
  };
  return { files, verify };
}
