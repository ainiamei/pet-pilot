import * as path from 'path';
import { getSharedBackgroundProcessManager } from '../../drivers/backgroundProcessManager';
import { getSharedUndoLedger } from '../../store/undoLedger';
import { loadAgentSkillBody } from '../agentSkillsLoader';
import { getCodeDiagnostics } from '../codeDiagnostics';
import { runPostEditAutoDiagnostics } from '../editDiagnosticsAndCompaction';
import { applyWorktreePatch, discardWorktreeDelivery } from '../worktreeDelivery';
import type { ToolExecutionContext, ToolExecutionOutput } from './builtinTools';
import { applyCodexPatch } from './codexPatchEngine';
import {
  executeVerifyProject,
  inspectGitDiffForReview,
  type VerifyCheckKind
} from './codexVerifyAndReview';
import { executeGitOpsTool, type GitOpsArgs } from './gitOpsTool';

export const CODEX_DISPATCHED_TOOL_NAMES = new Set([
  'apply_patch',
  'verify_project',
  'background_process',
  'git_ops',
  'load_skill',
  'code_diagnostics'
]);

/**
 * Modular dispatcher for Codex-grade engineering built-in tools.
 * Returns `null` when `name` is not handled by this module so `builtinTools.ts`
 * can continue through its main switch without coupling.
 */
export async function tryExecuteCodexBuiltinTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolExecutionContext
): Promise<ToolExecutionOutput | null> {
  switch (name) {
    case 'apply_patch': {
      const patchText = String(args.patch || '');
      const ledger = getSharedUndoLedger(path.dirname(ctx.store.getWorkflowFile()));
      let sharedTxId: string | undefined;
      const res = applyCodexPatch(patchText, {
        workspaceDir: ctx.currentCwd || ctx.workspaceDir,
        dryRun: Boolean(args.dryRun),
        onBeforeFileWrite: (fp) => {
          const tx = ledger.recordFileBeforeChange(fp, {
            txId: sharedTxId,
            label: `原子多文件补丁 (${path.basename(fp)})`
          });
          sharedTxId = tx.id;
        },
        onFileMove: (fromPath, toPath) => {
          const tx = ledger.recordFileMove(fromPath, toPath, {
            txId: sharedTxId,
            label: `补丁重命名 ${path.basename(fromPath)}`
          });
          sharedTxId = tx.id;
        }
      });
      const diagSuffix =
        res.ok && !args.dryRun
          ? runPostEditAutoDiagnostics(ctx.currentCwd || ctx.workspaceDir, [...res.updated, ...res.added])
          : '';
      return {
        outcome: res.ok ? 'ok' : 'blocked',
        text: `${res.summary}${diagSuffix}`,
        data: res
      };
    }

    case 'verify_project': {
      const act = String(args.action || 'verify');
      const cwd = ctx.currentCwd || ctx.workspaceDir;
      if (act === 'review_diff') {
        const rev = inspectGitDiffForReview({
          workspaceDir: cwd,
          baseRef: typeof args.baseRef === 'string' ? args.baseRef : undefined,
          mergeBase: typeof args.mergeBase === 'string' ? args.mergeBase : undefined,
          prNumber:
            typeof args.prNumber === 'number' || typeof args.prNumber === 'string'
              ? args.prNumber
              : undefined,
          stagedOnly: Boolean(args.stagedOnly)
        });
        return { outcome: rev.ok ? 'ok' : 'blocked', text: rev.report, data: rev.audit };
      }
      const verifyRes = await executeVerifyProject(
        {
          checks: Array.isArray(args.checks) ? (args.checks as VerifyCheckKind[]) : undefined,
          customCommand: typeof args.customCommand === 'string' ? args.customCommand : undefined
        },
        {
          workspaceDir: cwd,
          runCommand: async (command) => {
            const r = await ctx.workspaceTools.runCommand(
              command,
              cwd,
              ctx.workspaceDir,
              Boolean(ctx.aiConfig.enableOsSandbox)
            );
            return { exitCode: r.exitCode, output: r.output, durationMs: r.durationMs };
          }
        }
      );
      return {
        outcome: verifyRes.ok ? 'ok' : 'blocked',
        text: verifyRes.summary,
        data: verifyRes
      };
    }

    case 'background_process': {
      const mgr = getSharedBackgroundProcessManager();
      const act = String(args.action || 'list');
      if (act === 'start') {
        const res = await mgr.start({
          command: String(args.command || ''),
          cwd: ctx.currentCwd || ctx.workspaceDir,
          label: typeof args.label === 'string' ? args.label : undefined,
          waitPort: typeof args.waitPort === 'number' ? args.waitPort : undefined,
          waitTimeoutMs: typeof args.waitTimeoutMs === 'number' ? args.waitTimeoutMs : undefined,
          usePty: Boolean(args.usePty)
        });
        return { outcome: res.ok ? 'ok' : 'blocked', text: res.message, data: res.info };
      }
      if (act === 'logs') {
        const res = mgr.getLogs(
          String(args.id || ''),
          typeof args.tailLines === 'number' ? args.tailLines : 80
        );
        return { outcome: res.ok ? 'ok' : 'blocked', text: res.logs, data: res.info };
      }
      if (act === 'send_input') {
        const res = mgr.sendInput(String(args.id || ''), String(args.input ?? ''));
        return { outcome: res.ok ? 'ok' : 'blocked', text: res.message };
      }
      if (act === 'stop') {
        const res = mgr.stop(String(args.id || ''));
        return { outcome: res.ok ? 'ok' : 'blocked', text: res.message };
      }
      const list = mgr.list();
      return {
        text: list.length
          ? `🖥️ 后台托管进程（共 ${list.length} 个）：\n${list
              .map(
                (p) =>
                  `- [${p.id}] ${p.running ? '🟢 运行中' : `⚪ 已退出(${p.exitCode})`} ${p.label}${
                    p.port ? ` (:${p.port})` : ''
                  }`
              )
              .join('\n')}`
          : '当前没有后台托管进程。',
        data: list
      };
    }

    case 'git_ops': {
      const repoDir = ctx.currentCwd || ctx.workspaceDir;
      if (args.action === 'worktree_merge') {
        const mergeRes = await applyWorktreePatch(repoDir, String(args.patchPath || ''), {
          threeWay: Boolean(args.threeWay),
          cleanupWorktreePath: typeof args.worktreePath === 'string' ? args.worktreePath : undefined
        });
        return { outcome: mergeRes.ok ? 'ok' : 'blocked', text: mergeRes.summary };
      }
      if (args.action === 'worktree_discard') {
        const discRes = await discardWorktreeDelivery(repoDir, {
          worktreePath: typeof args.worktreePath === 'string' ? args.worktreePath : undefined,
          patchPath: typeof args.patchPath === 'string' ? args.patchPath : undefined
        });
        return { outcome: discRes.ok ? 'ok' : 'blocked', text: discRes.summary };
      }
      const gitRes = executeGitOpsTool(args as unknown as GitOpsArgs, repoDir);
      return {
        outcome: gitRes.ok ? 'ok' : 'blocked',
        text: gitRes.text,
        data: gitRes.data
      };
    }

    case 'load_skill': {
      const skillRes = loadAgentSkillBody(ctx.workspaceDir, String(args.name || ''));
      return {
        outcome: skillRes.ok ? 'ok' : 'blocked',
        text: skillRes.text,
        data: skillRes.skill
      };
    }

    case 'code_diagnostics': {
      const files = Array.isArray(args.files)
        ? args.files.map(String).filter(Boolean)
        : typeof args.file === 'string' && args.file.trim()
          ? [args.file.trim()]
          : [];
      const diag = getCodeDiagnostics(ctx.currentCwd || ctx.workspaceDir, files);
      return {
        outcome: diag.ok ? 'ok' : 'blocked',
        text: diag.summary,
        data: diag
      };
    }

    default:
      return null;
  }
}
