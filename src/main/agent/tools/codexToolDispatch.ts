import * as fs from 'node:fs';
import * as path from 'path';
import { getSharedBackgroundProcessManager } from '../../drivers/backgroundProcessManager';
import { getSharedUndoLedger } from '../../store/undoLedger';
import { loadAgentSkillBody } from '../agentSkillsLoader';
import { appendAuditEntry } from '../auditTrailStore';
import { sharedBackgroundSubagentManager } from '../backgroundSubagentManager';
import { getCodeDiagnostics } from '../codeDiagnostics';
import { sanitizeCommandText } from '../commandOutput';
import { runPostEditAutoDiagnostics } from '../editDiagnosticsAndCompaction';
import { applySelectiveHunkDecisions, preparePatchHunkReview } from '../hunkApprovalEngine';
import {
  detectInstalledLanguageServers,
  LspBridgeManager,
  selectLanguageServerForFile
} from '../lspClientBridge';
import { applyWorktreePatch, discardWorktreeDelivery } from '../worktreeDelivery';
import type { ToolExecutionContext, ToolExecutionOutput } from './builtinTools';
import { runToolCommand } from './toolCommand';
import { resolveEffectiveSandboxMode } from '../execPolicy';
import { applyCodexPatch, type PatchOptions } from './codexPatchEngine';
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
  'code_diagnostics',
  'lsp_query',
  'background_agent'
]);

const sharedLspBridgeManager = new LspBridgeManager();

export async function disposeSharedLspBridge(): Promise<void> {
  await sharedLspBridgeManager.disposeAll();
}

function resolveAuditFilePath(ctx: ToolExecutionContext): string | undefined {
  try {
    const wf = ctx.store?.getWorkflowFile?.();
    if (wf) return path.join(path.dirname(wf), 'audit-trail.jsonl');
  } catch {
    // ignore in minimal unit-test contexts
  }
  return undefined;
}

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
      const cwd = ctx.currentCwd || ctx.workspaceDir;
      const ledger = getSharedUndoLedger(path.dirname(ctx.store.getWorkflowFile()));
      let sharedTxId: string | undefined;
      const patchOptions: PatchOptions = {
        onPlannedEdits: ctx.onPlannedEdits,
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
      };

      // Live Pre-Apply Hunk Approval Gate (Codex / Claude Code parity)
      if (!args.dryRun && (ctx.authorizePatchHunks || ctx.permissionMode === 'plan')) {
        const reviewPlan = preparePatchHunkReview(patchText, ctx.permissionMode || 'default');
        if (reviewPlan.action === 'blocked') {
          return {
            outcome: 'blocked',
            text: `🚫 ${reviewPlan.reason || '当前处于只读 Plan 模式，禁止直接写入补丁。'}`,
            data: reviewPlan
          };
        }
        if (reviewPlan.action === 'require_approval' && reviewPlan.hunks.length > 0 && ctx.authorizePatchHunks) {
          const decisions = await ctx.authorizePatchHunks(reviewPlan, patchText);
          if (!decisions) {
            return {
              outcome: 'blocked',
              text: '❌ 用户取消了落盘前逐块补丁审批，未修改任何文件。',
              data: { cancelled: true, hunks: reviewPlan.hunks.length }
            };
          }
          const selective = applySelectiveHunkDecisions(patchText, cwd, decisions, patchOptions);
          const touched = selective.patchResult
            ? [...selective.patchResult.updated, ...selective.patchResult.added]
            : [];
          const diagSuffix =
            selective.ok && touched.length > 0 ? runPostEditAutoDiagnostics(cwd, touched) : '';
          const feedbackSuffix = selective.reworkFeedbackPrompt
            ? `\n\n${selective.reworkFeedbackPrompt}`
            : '';
          return {
            outcome: selective.ok ? 'ok' : 'blocked',
            text: `${selective.summary}${diagSuffix}${feedbackSuffix}`,
            data: selective
          };
        }
      }

      const res = applyCodexPatch(patchText, { ...patchOptions, workspaceDir: cwd });
      const diagSuffix =
        res.ok && !args.dryRun
          ? runPostEditAutoDiagnostics(cwd, [...res.updated, ...res.added])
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
      const checks = args.checks;
      const validCheck = (item: unknown): item is VerifyCheckKind =>
        item === 'test' || item === 'typecheck' || item === 'build' || item === 'lint';
      if (act !== 'verify' || (checks !== undefined && (!Array.isArray(checks) || !checks.every(validCheck))) ||
          (args.customCommand !== undefined && (typeof args.customCommand !== 'string' || !args.customCommand.trim()))) {
        throw new Error('验收参数无效，请明确指定 test、typecheck、build、lint 或自定义命令。');
      }
      const verifyRes = await executeVerifyProject(
        {
          checks: Array.isArray(checks) ? checks.filter(validCheck) : undefined,
          customCommand: typeof args.customCommand === 'string' ? args.customCommand : undefined
        },
        {
          workspaceDir: cwd,
          onUnavailable: (kind) => ctx.onProjectCheck?.({ cwd, kind, command: '', status: 'missing', detail: '未找到对应的项目命令。' }),
          onPlanned: (kind, command) => ctx.onProjectCheck?.({ cwd, kind, command, status: 'missing', detail: '尚未执行。' }),
          runCommand: async (command, kind) => {
            const r = await runToolCommand(command, ctx, kind);
            return { ok: r.ok, exitCode: r.exitCode, output: r.output, durationMs: r.durationMs };
          }
        }
      );
      return {
        outcome: verifyRes.ok ? 'ok' : 'blocked',
        text: sanitizeCommandText(verifyRes.summary),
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

    case 'lsp_query': {
      const action = String(args.action || 'servers');
      const cwd = ctx.currentCwd || ctx.workspaceDir;
      const auditFilePath = resolveAuditFilePath(ctx);
      const startedAt = Date.now();

      if (action === 'servers') {
        const servers = detectInstalledLanguageServers();
        const lines = servers.map(
          (s) =>
            `- ${s.languageId} (${s.command}): ${s.available ? `✅ 已就绪 (${s.resolvedPath || s.command})` : '⚪ 未安装'}`
        );
        return {
          outcome: 'ok',
          text: `🧠 本机 LSP 语言服务器探测结果：\n${lines.join('\n')}`,
          data: { servers }
        };
      }

      const rawFile = String(args.file || '').trim();
      if (!rawFile) {
        return { outcome: 'blocked', text: '❌ lsp_query 缺少必填参数 file。' };
      }
      const absFile = path.isAbsolute(rawFile) ? rawFile : path.resolve(cwd, rawFile);
      if (!fs.existsSync(absFile)) {
        return { outcome: 'blocked', text: `❌ 文件不存在：${rawFile}` };
      }

      const spec = selectLanguageServerForFile(absFile);
      if (!spec) {
        return {
          outcome: 'blocked',
          text: `⚠️ 暂未为扩展名 "${path.extname(absFile)}" 配置内置 LSP 语言服务器，可改用 code_symbols 或 grep_search。`
        };
      }
      const detected = detectInstalledLanguageServers().find((s) => s.command === spec.command);
      if (!detected?.available) {
        return {
          outcome: 'blocked',
          text: `⚠️ 语言服务器 "${spec.command}"（${spec.languageId}）尚未安装。安装后即可启用跨文件精确语义查询，当前可先用 code_diagnostics / code_symbols 替代。`,
          data: { languageId: spec.languageId, command: spec.command, available: false }
        };
      }

      const line = Math.max(1, Number(args.line || 1));
      const character = Math.max(1, Number(args.character || 1));
      const client = sharedLspBridgeManager.getOrCreateClient(cwd, spec);

      try {
        if (action === 'definition') {
          const locs = await client.gotoDefinition(absFile, line, character);
          const formatted = locs.length
            ? locs.map((l) => `- ${path.relative(cwd, l.filePath)}:${l.line}:${l.character}`).join('\n')
            : '（未找到符号定义位置）';
          if (auditFilePath) {
            appendAuditEntry(
              {
                category: 'agent',
                toolName: 'lsp_query',
                workspaceDir: cwd,
                summary: `definition ${path.relative(cwd, absFile)}:${line}:${character} -> ${locs.length} hits`,
                status: 'ok',
                durationMs: Date.now() - startedAt
              },
              { filePath: auditFilePath }
            );
          }
          return { outcome: 'ok', text: `📍 LSP 定义跳转（${locs.length} 处）：\n${formatted}`, data: { locations: locs } };
        }
        if (action === 'references') {
          const locs = await client.findReferences(absFile, line, character);
          const formatted = locs.length
            ? locs
                .slice(0, 60)
                .map((l) => `- ${path.relative(cwd, l.filePath)}:${l.line}:${l.character}`)
                .join('\n')
            : '（未找到引用位置）';
          return {
            outcome: 'ok',
            text: `🔗 LSP 引用检索（共 ${locs.length} 处${locs.length > 60 ? '，展示前 60 处' : ''}）：\n${formatted}`,
            data: { locations: locs }
          };
        }
        if (action === 'hover') {
          const hover = await client.hover(absFile, line, character);
          return {
            outcome: 'ok',
            text: hover
              ? `💡 LSP 类型悬停 (${path.relative(cwd, absFile)}:${line}:${character})：\n${hover.contents}`
              : '（该光标位置无悬停类型信息）',
            data: { hover }
          };
        }
        if (action === 'diagnostics') {
          await client.initialize();
          await client.ensureDocumentOpen(absFile);
          await new Promise((r) => setTimeout(r, 250));
          const diags = client.getDiagnostics(absFile);
          const formatted = diags.length
            ? diags.map((d) => `- [${d.severity}] ${path.relative(cwd, d.filePath)}:${d.line}:${d.character} ${d.message}`).join('\n')
            : '✅ 当前文件无 LSP 诊断告警。';
          return { outcome: 'ok', text: `🩺 LSP 实时诊断（${diags.length} 项）：\n${formatted}`, data: { diagnostics: diags } };
        }
        return { outcome: 'blocked', text: `❌ 不支持的 lsp_query action: ${action}` };
      } catch (err: any) {
        return {
          outcome: 'blocked',
          text: `⚠️ LSP 查询失败（${spec.command}）：${err?.message || String(err)}`
        };
      }
    }

    case 'background_agent': {
      const action = String(args.action || 'list');
      const cwd = ctx.currentCwd || ctx.workspaceDir;
      const auditFilePath = resolveAuditFilePath(ctx);

      if (action === 'list') {
        const tasks = sharedBackgroundSubagentManager.listTasks();
        if (!tasks.length) {
          return { outcome: 'ok', text: '当前没有后台子代理任务。', data: { tasks: [] } };
        }
        const badge = (s: string) =>
          s === 'running' ? '🟢 运行中' : s === 'completed' ? '✅ 已完成' : s === 'stopped' ? '🛑 已终止' : '❌ 失败';
        const lines = tasks.map((t) => {
          const dur = t.durationMs != null ? `${(t.durationMs / 1000).toFixed(1)}s` : `${((Date.now() - t.startedAt) / 1000).toFixed(1)}s`;
          return `- [${t.taskId}] ${badge(t.status)} [${t.role}] ${t.title} (${dur})`;
        });
        return {
          outcome: 'ok',
          text: `🐝 后台子代理任务列表（共 ${tasks.length} 个）：\n${lines.join('\n')}`,
          data: { tasks }
        };
      }

      if (action === 'output') {
        const taskId = String(args.taskId || '').trim();
        if (!taskId) return { outcome: 'blocked', text: '❌ background_agent output 缺少 taskId。' };
        const offset = typeof args.offset === 'number' ? args.offset : 0;
        const waitMs = typeof args.waitMs === 'number' ? Math.min(15_000, Math.max(0, args.waitMs)) : 0;
        const out = await sharedBackgroundSubagentManager.getOutput(taskId, { offset, waitMs });
        if (!out.found) {
          return { outcome: 'blocked', text: `❌ 未找到后台子代理任务：${taskId}` };
        }
        const parts: string[] = [`🐝 后台子代理 [${taskId}] 状态：${out.status}（nextOffset=${out.nextOffset}）`];
        if (out.lines.length) parts.push(`--- 增量日志 ---\n${out.lines.join('\n')}`);
        if (out.finalResult) parts.push(`--- 最终结果 ---\n${out.finalResult}`);
        if (out.error) parts.push(`--- 错误/终止说明 ---\n${out.error}`);
        return { outcome: 'ok', text: parts.join('\n\n'), data: out };
      }

      if (action === 'send_input') {
        const taskId = String(args.taskId || '').trim();
        const message = String(args.message || args.prompt || '').trim();
        if (!taskId || !message) {
          return { outcome: 'blocked', text: '❌ background_agent send_input 需要提供 taskId 和 message。' };
        }
        const res = sharedBackgroundSubagentManager.sendInput(taskId, message);
        return {
          outcome: res.ok ? 'ok' : 'blocked',
          text: res.ok
            ? `📨 已向运行中的子代理 [${taskId}] 注入实时指令（队列待吸收 ${res.queued} 条）。`
            : `⚠️ ${res.error || '发送失败'}`,
          data: res
        };
      }

      if (action === 'wait') {
        const ids = Array.isArray(args.taskIds)
          ? args.taskIds.map(String).filter(Boolean)
          : typeof args.taskId === 'string' && args.taskId.trim()
            ? [args.taskId.trim()]
            : [];
        if (!ids.length) {
          return { outcome: 'blocked', text: '❌ background_agent wait 需要提供 taskIds 数组或 taskId。' };
        }
        const waitMs = typeof args.waitMs === 'number' ? args.waitMs : 15_000;
        const waited = await sharedBackgroundSubagentManager.waitForAny(ids, waitMs);
        const lines = waited.completed.map(
          (t) => `- [${t.taskId}] ${t.status} [${t.role}] ${t.title}: ${(t.finalResult || t.error || '').slice(0, 300)}`
        );
        return {
          outcome: 'ok',
          text: waited.timedOut
            ? `⏳ 等待超时（仍在运行：${waited.pending.join(', ')}）。`
            : `🐝 已等到 ${waited.completed.length} 个子代理完成（仍在运行 ${waited.pending.length} 个）：\n${lines.join('\n')}`,
          data: waited
        };
      }

      if (action === 'stop') {
        const taskId = String(args.taskId || '').trim();
        if (!taskId) return { outcome: 'blocked', text: '❌ background_agent stop 缺少 taskId。' };
        const ok = sharedBackgroundSubagentManager.stop(taskId);
        return {
          outcome: ok ? 'ok' : 'blocked',
          text: ok ? `🛑 已向后台子代理 [${taskId}] 发送中断信号。` : `⚠️ 任务 [${taskId}] 不存在或已结束。`,
          data: { taskId, stopped: ok }
        };
      }

      if (action === 'spawn') {
        const title = String(args.title || '后台子代理任务').trim();
        const role = String(args.role || 'specialist').trim();
        const prompt = String(args.prompt || '').trim();
        const command = typeof args.command === 'string' ? args.command.trim() : '';
        const modelOverride = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined;
        const reasoningEffort =
          args.reasoningEffort === 'low' || args.reasoningEffort === 'medium' || args.reasoningEffort === 'high'
            ? args.reasoningEffort
            : undefined;
        const useWorktree = Boolean(args.useWorktree);
        const maxRounds = typeof args.maxRounds === 'number' ? args.maxRounds : undefined;

        if (!prompt && !command) {
          return { outcome: 'blocked', text: '❌ background_agent spawn 需要提供 prompt 或 command。' };
        }

        // Autonomous multi-turn subagent when cloud API config is available and no raw command override
        if (!command && ctx.aiConfig?.apiKey && ctx.aiConfig?.baseUrl && args.autonomous !== false) {
          const providerMap =
            ctx.aiConfig.provider === 'anthropic'
              ? 'anthropic'
              : ctx.aiConfig.provider === 'gemini'
                ? 'gemini'
                : ctx.aiConfig.provider === 'openai_responses'
                  ? 'openai_responses'
                  : 'openai';
          const spawned = sharedBackgroundSubagentManager.spawnAutonomousAgent(
            {
              title,
              role,
              prompt,
              workspaceDir: cwd,
              model: modelOverride,
              reasoningEffort,
              useWorktree,
              maxRounds
            },
            {
              baseUrl: ctx.aiConfig.baseUrl,
              apiKey: ctx.aiConfig.apiKey,
              provider: providerMap,
              defaultModel: ctx.aiConfig.mainModel || 'gpt-4o-mini',
              auditFilePath
            }
          );
          return {
            outcome: 'ok',
            text: `🐝 已启动多轮自主后台子代理 [${spawned.taskId}]（角色：${role}，标题：${title}${useWorktree ? '，独立 Worktree' : ''}）。可用 send_input 追加指令或 wait 等待完成。`,
            data: spawned
          };
        }

        const spawned = sharedBackgroundSubagentManager.spawn(
          { title, role, prompt: prompt || `执行命令：${command}`, workspaceDir: cwd },
          async ({ signal, appendLog }) => {
            if (signal.aborted) return { result: '任务已取消' };
            if (command) {
              appendLog(`$ ${command}`);
              const cmdRes = await ctx.workspaceTools.runCommand(
                command,
                cwd,
                ctx.workspaceDir,
                { mode: resolveEffectiveSandboxMode(ctx.aiConfig), allowNetwork: ctx.aiConfig?.sandboxAllowNetwork, signal }
              );
              const outLines = String(cmdRes.output || '')
                .split(/\r?\n/)
                .filter(Boolean);
              for (const line of outLines.slice(-80)) appendLog(line);
              return {
                result: `命令退出码 ${cmdRes.exitCode}（耗时 ${cmdRes.durationMs}ms）\n${String(cmdRes.output || '').slice(-2000)}`
              };
            }

            appendLog(`[${role}] 正在后台分析任务：${title}`);
            if (ctx.modelRouter && ctx.aiConfig) {
              const streamRes = await ctx.modelRouter.streamChatWithTools(
                ctx.aiConfig,
                [
                  {
                    role: 'system',
                    content: `你是 PetPilot 后台专家子代理（角色：${role}，工作目录：${cwd}）。请直接、结构化、务实地完成主代理委派的分析/评审任务。`
                  },
                  { role: 'user', content: prompt }
                ],
                [],
                () => {},
                signal
              );
              const reply = String(streamRes.content || '').trim();
              appendLog(`[${role}] 分析完成（输出 ${reply.length} 字）`);
              return { result: reply };
            }
            appendLog(`[${role}] 无可用模型路由器，已记录任务摘要。`);
            return { result: `后台任务已记录：${prompt}` };
          },
          { auditFilePath }
        );

        return {
          outcome: 'ok',
          text: `🐝 已在后台启动非阻塞子代理 [${spawned.taskId}]（角色：${role}，标题：${title}）。可继续主线工作，稍后调用 background_agent(action="output", taskId="${spawned.taskId}") 查看增量输出。`,
          data: spawned
        };
      }

      return { outcome: 'blocked', text: `❌ 不支持的 background_agent action: ${action}` };
    }

    default:
      return null;
  }
}
