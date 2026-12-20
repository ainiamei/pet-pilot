import { lstatSync, realpathSync, statSync } from 'node:fs';
import * as path from 'node:path';
import type { AgentSession } from '../../shared/types';
import { evaluateExecPolicy, saveExecPolicyRule, splitShellSegments } from './execPolicy';
import { captureCheckInputs, sameCheckInputs } from './projectEvidence';

/** Remember the script the user saw, never an entire interpreter or an inline command flag. */
export function approvalPrefix(command: string, suggested?: string) {
  if (!suggested) return;
  const segments = splitShellSegments(command);
  if (segments.length !== 1 || segments[0] !== command.trim()) return;
  const [executable, script] = command.trim().split(/\s+/);
  const name = path.basename(executable).replace(/\.exe$/i, '');
  if (!/^(?:node|nodejs|python(?:\d+(?:\.\d+)?)?|ruby|perl|php|bash|zsh|sh|pwsh|powershell)$/i.test(name))
    return suggested;
  if (!script || !/^[\p{L}\p{N}_./\\][\p{L}\p{N}_./\\-]*\.[a-z0-9]+$/iu.test(script)) return;
  return executable + ' ' + script;
}

function directoryId(dir: string) {
  const info = statSync(dir, { bigint: true });
  if (!info.isDirectory()) throw new Error('命令工作目录已变化。');
  return [realpathSync.native(dir), info.dev, info.ino].join('/');
}

/** Recheck the command before executing it or persisting a decision, including escalation retries. */
export function guardCommandApproval(
  session: Pick<AgentSession, 'currentCwd' | 'workspaceDir'>,
  command: string
) {
  const workspace = session.workspaceDir;
  const cwd = session.currentCwd || workspace;
  const workspaceId = directoryId(workspace);
  const cwdId = directoryId(cwd);
  const inputs = captureCheckInputs(cwd, command);
  return (rememberPrefix?: string, escalation = false): string | undefined => {
    try {
      if (
        workspace !== session.workspaceDir ||
        cwd !== (session.currentCwd || session.workspaceDir) ||
        workspaceId !== directoryId(workspace) ||
        cwdId !== directoryId(cwd) ||
        !sameCheckInputs(cwd, inputs)
      ) {
        return '审批期间验收脚本或项目目录发生变化，未执行。';
      }
      if (evaluateExecPolicy(command, workspace).effect === 'deny') {
        return '当前策略已禁止该命令，未执行或记住授权。';
      }
    } catch {
      return '无法核对审批时的项目目录和命令策略，未执行。';
    }
    if (!rememberPrefix) return;
    try {
      const dir = path.join(workspace, '.petpilot');
      const entry = lstatSync(dir, { throwIfNoEntry: false });
      const file = lstatSync(path.join(dir, 'execpolicy.json'), { throwIfNoEntry: false });
      if ((entry && !entry.isDirectory()) || (file && (!file.isFile() || file.nlink !== 1))) {
        return '项目授权保存位置异常，未执行或记住授权。';
      }
      // The escalation runner persists its own prefix exactly once before retrying.
      if (!escalation)
        saveExecPolicyRule(
          workspace,
          {
            prefix: rememberPrefix,
            effect: 'allow',
            reason: '用户审批并记住该命令前缀'
          },
          { scope: 'project' }
        );
    } catch {
      return '无法保存项目授权，命令未执行。请检查项目目录的写入权限。';
    }
  };
}
