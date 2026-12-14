import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { AIModelConfig, SubAgentWorkerStatus } from '../../shared/types';
import { PluginManager } from '../plugins/pluginManager';
import { LocalKnowledgeBase } from '../rag/localKnowledgeBase';
import { compactToolSpecsForLocalModel } from './contextBudget';
import { resolveCustomAgentByName } from './customAgentsLoader';
import { runLifecycleHooks } from './lifecycleHooks';
import { ModelRouter } from './modelRouter';
import { isToolAllowedInPlanMode } from './planAndSteering';
import { evaluateToolSafety } from './safetyGuard';
import { BUILTIN_TOOL_SPECS, executeBuiltinTool, ToolExecutionContext } from './tools/builtinTools';
import { applyWorktreePatch, collectWorktreeArtifact } from './worktreeDelivery';

const execFileAsync = promisify(execFile);

export type SubAgentSpecialty = 'researcher' | 'analyst' | 'writer' | 'files' | 'coder' | 'reviewer' | 'general';

export interface SubAgentTaskInput {
  id?: string;
  title: string;
  role?: string;
  specialty?: SubAgentSpecialty;
  customAgent?: string;
  dependsOn?: string[];
  prompt: string;
  isolateGitWorktree?: boolean;
  autoMergeOnSuccess?: boolean;
}

export const SPECIALIST_TOOLSETS: Record<SubAgentSpecialty, Set<string>> = {
  researcher: new Set([
    'web_search_and_read',
    'knowledge_base_search',
    'read_file',
    'find_files',
    'grep_search'
  ]),
  analyst: new Set([
    'code_interpreter',
    'table_aggregate',
    'universal_file_pipeline',
    'render_interactive_canvas',
    'read_file',
    'write_file',
    'find_files'
  ]),
  writer: new Set([
    'office_file',
    'export_office_document',
    'render_interactive_canvas',
    'write_file',
    'read_file'
  ]),
  files: new Set([
    'universal_file_pipeline',
    'table_aggregate',
    'find_files',
    'grep_search',
    'read_file',
    'write_file',
    'edit_file'
  ]),
  coder: new Set([
    'read_file',
    'find_files',
    'grep_search',
    'code_symbols',
    'code_diagnostics',
    'apply_patch',
    'write_file',
    'edit_file',
    'verify_project',
    'git_ops',
    'run_shell'
  ]),
  reviewer: new Set([
    'read_file',
    'find_files',
    'grep_search',
    'code_symbols',
    'code_diagnostics',
    'git_ops',
    'verify_project'
  ]),
  general: new Set([
    'run_shell',
    'find_files',
    'code_symbols',
    'grep_search',
    'read_file',
    'write_file',
    'edit_file',
    'apply_patch',
    'verify_project',
    'git_ops',
    'web_search_and_read',
    'knowledge_base_search',
    'code_interpreter',
    'table_aggregate',
    'universal_file_pipeline',
    'office_file',
    'export_office_document',
    'render_interactive_canvas'
  ])
};

const SPECIALTY_DEFAULT_ROLES: Record<SubAgentSpecialty, string> = {
  researcher: '🔍 资料调研专家',
  analyst: '📊 数据分析专家',
  writer: '📝 文档与看板设计师',
  files: '🗂️ 文件批处理专家',
  coder: '💻 编码实现专家',
  reviewer: '🔎 代码审查专家',
  general: '🐝 通用并行专员'
};

export interface ScheduledDagNode {
  index: number;
  taskId: string;
  task: SubAgentTaskInput;
  dependsOn: string[];
}

/**
 * Topologically partitions subagent tasks into parallel execution waves.
 * Tasks with no unmet dependencies run together in the earliest wave;
 * malformed or cyclic dependencies gracefully fall back to the next wave without deadlocking.
 */
export function scheduleDagWaves(tasks: SubAgentTaskInput[]): ScheduledDagNode[][] {
  const nodes: ScheduledDagNode[] = tasks.map((task, index) => ({
    index,
    taskId: String(task.id || `task_${index + 1}`).trim(),
    task,
    dependsOn: Array.isArray(task.dependsOn)
      ? task.dependsOn.map((d) => String(d || '').trim()).filter(Boolean)
      : []
  }));
  const knownIds = new Set(nodes.map((n) => n.taskId));
  for (const n of nodes) {
    n.dependsOn = n.dependsOn.filter((dep) => dep !== n.taskId && knownIds.has(dep));
  }

  const completed = new Set<string>();
  const remaining = new Map(nodes.map((n) => [n.taskId, n]));
  const waves: ScheduledDagNode[][] = [];

  while (remaining.size > 0) {
    const ready: ScheduledDagNode[] = [];
    for (const node of remaining.values()) {
      if (node.dependsOn.every((dep) => completed.has(dep))) {
        ready.push(node);
      }
    }
    if (ready.length === 0) {
      // Break dependency cycles safely by releasing all remaining tasks together
      const fallback = Array.from(remaining.values());
      waves.push(fallback);
      break;
    }
    waves.push(ready);
    for (const node of ready) {
      completed.add(node.taskId);
      remaining.delete(node.taskId);
    }
  }
  return waves;
}

export class SubAgentSwarmRunner {
  private modelRouter: ModelRouter;
  private pluginManager: PluginManager;
  private knowledgeBase: LocalKnowledgeBase;

  constructor(deps: {
    modelRouter: ModelRouter;
    pluginManager: PluginManager;
    knowledgeBase: LocalKnowledgeBase;
  }) {
    this.modelRouter = deps.modelRouter;
    this.pluginManager = deps.pluginManager;
    this.knowledgeBase = deps.knowledgeBase;
  }

  private async tryCreateGitWorktree(baseDir: string, workerId: string): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], {
        cwd: baseDir,
        timeout: 3000
      });
      if (stdout.trim() !== 'true') return null;

      const wtDir = path.join(os.tmpdir(), `petpilot-wt-${workerId}`);
      fs.rmSync(wtDir, { recursive: true, force: true });
      await execFileAsync('git', ['worktree', 'add', '--detach', wtDir, 'HEAD'], {
        cwd: baseDir,
        timeout: 8000
      });
      return wtDir;
    } catch {
      return null;
    }
  }

  async runParallelTasks(
    tasks: SubAgentTaskInput[],
    aiConfig: AIModelConfig,
    baseCtx: ToolExecutionContext,
    onProgress: (workers: SubAgentWorkerStatus[]) => void
  ): Promise<string> {
    const sliced = tasks.slice(0, 6);
    const waves = scheduleDagWaves(sliced);
    const workers: SubAgentWorkerStatus[] = sliced.map((t, idx) => {
      const spec: SubAgentSpecialty = t.specialty && t.specialty in SPECIALIST_TOOLSETS ? t.specialty : 'general';
      return {
        id: `sub_${Date.now().toString(36)}_${idx + 1}`,
        title: t.title || `子任务 #${idx + 1}`,
        role: t.role || SPECIALTY_DEFAULT_ROLES[spec],
        status: t.dependsOn?.length ? 'running' : 'running',
        stepText: t.dependsOn?.length ? `等待上游依赖（${t.dependsOn.join(', ')}）…` : '排队启动中…'
      };
    });

    onProgress([...workers]);

    const dynamicTools = this.pluginManager?.getDynamicToolSpecs?.() || [];
    const isLocal4B = Boolean(this.modelRouter?.usesBundledText?.(aiConfig));
    const resultsByTaskId = new Map<string, string>();
    const formattedByIndex: string[] = new Array(sliced.length).fill('');

    for (let waveIdx = 0; waveIdx < waves.length; waveIdx++) {
      const wave = waves[waveIdx];
      await Promise.all(
        wave.map(async (node) => {
          const { index: idx, taskId, task, dependsOn } = node;
          const w = workers[idx];
          const customDef = resolveCustomAgentByName(
            baseCtx.workspaceDir,
            task.customAgent || task.role || ''
          );
          const specialty: SubAgentSpecialty =
            task.specialty && task.specialty in SPECIALIST_TOOLSETS ? task.specialty : 'general';
          const allowedSet = customDef?.tools?.length
            ? new Set(customDef.tools)
            : SPECIALIST_TOOLSETS[specialty];
          const effectiveAiConfig: AIModelConfig = customDef
            ? {
                ...aiConfig,
                ...(customDef.model ? { mainModel: customDef.model } : {}),
                ...(customDef.reasoningEffort ? { reasoningEffort: customDef.reasoningEffort } : {}),
                ...(customDef.sandboxMode ? { sandboxMode: customDef.sandboxMode } : {})
              }
            : aiConfig;
          const rawSubTools = [
            ...BUILTIN_TOOL_SPECS.filter((s) => allowedSet.has(s.function.name)),
            ...dynamicTools.filter((d) => !customDef?.tools?.length || allowedSet.has(d.function.name))
          ];
          const subTools = isLocal4B ? compactToolSpecsForLocalModel(rawSubTools) : rawSubTools;

          let workerCwd = baseCtx.currentCwd || baseCtx.workspaceDir;
          const shouldIsolate = task.isolateGitWorktree ?? (specialty === 'coder' && sliced.length > 1);
          if (shouldIsolate) {
            const wt = await this.tryCreateGitWorktree(workerCwd, w.id);
            if (wt) {
              workerCwd = wt;
              w.worktreePath = wt;
              w.stepText = `已挂载独立 Git Worktree: ${path.basename(wt)}`;
              onProgress([...workers]);
            }
          }

          const upstreamBlocks = dependsOn
            .map((depId) => {
              const out = resultsByTaskId.get(depId);
              return out ? `【上游专家产出 (${depId})】\n${out.slice(0, 3500)}` : '';
            })
            .filter(Boolean);

          const effectivePrompt = upstreamBlocks.length
            ? `${task.prompt}\n\n---\n以下为已完成的上游并行专家产出，请直接基于这些实证结果推进你的步骤：\n\n${upstreamBlocks.join('\n\n')}`
            : task.prompt;

          const messages: Record<string, any>[] = [
            {
              role: 'system',
              content: [
                `你是 PetPilot 多专家并行军团（第 ${waveIdx + 1}/${waves.length} 阶段）中的「${customDef?.name || w.role}」（子任务：${w.title}）。`,
                `独立工作目录：${workerCwd}${w.worktreePath ? '（已启用 Git Worktree 隔离）' : ''}。`,
                customDef?.instructions ? `【自定义子代理专属规范】\n${customDef.instructions}` : '',
                `请聚焦高效完成分配给你的子任务，输出结构化结论、关键数据与实际生成的文件路径，供下游专家或主控汇总。`
              ]
                .filter(Boolean)
                .join('\n\n')
            },
            { role: 'user', content: effectivePrompt }
          ];

          const maxWorkerRounds = customDef?.maxRounds ?? 6;
          try {
            let finalAnswer = '';
            for (let round = 1; round <= maxWorkerRounds; round++) {
              if (baseCtx.signal.aborted) break;
              w.stepText = `第 ${waveIdx + 1} 阶段 · 推理第 ${round} 步…`;
              onProgress([...workers]);

              const res = await this.modelRouter.streamChatWithTools(
                effectiveAiConfig,
                messages,
                subTools,
                () => {},
                baseCtx.signal
              );

              if (res.toolCalls.length === 0) {
                finalAnswer = res.content || '(子任务已完成)';
                break;
              }

              messages.push({
                role: 'assistant',
                content: res.content || null,
                tool_calls: res.toolCalls.map((tc) => ({
                  id: tc.id,
                  type: 'function',
                  function: { name: tc.name, arguments: tc.argumentsJson || '{}' }
                }))
              });

              for (const tc of res.toolCalls) {
                if (baseCtx.signal.aborted) break;
                let pArgs: Record<string, unknown> = {};
                try {
                  pArgs = JSON.parse(tc.argumentsJson || '{}');
                } catch {}

                w.stepText = `调用 ${tc.name}…`;
                onProgress([...workers]);

                let toolResultText = '';
                if (specialty === 'reviewer') {
                  const roGate = isToolAllowedInPlanMode(tc.name, pArgs);
                  if (!roGate.allowed) {
                    toolResultText = `代码审查专家（reviewer）为严格只读角色：${roGate.reason}`;
                    messages.push({ role: 'tool', tool_call_id: tc.id, content: toolResultText });
                    continue;
                  }
                }
                const safety = await evaluateToolSafety(
                  tc.name,
                  pArgs,
                  workerCwd,
                  Boolean(aiConfig.requireApprovalForSensitive),
                  { currentCwd: workerCwd, osDriver: baseCtx.osDriver }
                );
                if (safety.requiresApproval) {
                  toolResultText = `安全护栏已拦截子智能体敏感操作（${safety.title}: ${safety.detail}）。请交由主控 Agent 请求用户审批。`;
                } else if (this.pluginManager?.isDynamicPluginTool?.(tc.name)) {
                  toolResultText = await this.pluginManager.executeDynamicTool(
                    tc.name,
                    pArgs,
                    workerCwd
                  );
                } else {
                  const subOut = await executeBuiltinTool(tc.name, pArgs, {
                    ...baseCtx,
                    workspaceDir: workerCwd,
                    currentCwd: workerCwd,
                    setCurrentCwd: (next) => {
                      workerCwd = next;
                    },
                    knowledgeBase: this.knowledgeBase
                  });
                  toolResultText = subOut.text;
                }

                messages.push({
                  role: 'tool',
                  tool_call_id: tc.id,
                  content: toolResultText
                });
              }
            }

            let deliveryNote = '';
            if (w.worktreePath) {
              const artifact = await collectWorktreeArtifact(
                baseCtx.currentCwd || baseCtx.workspaceDir,
                w.worktreePath,
                w.id,
                w.title
              ).catch(() => undefined);
              if (artifact?.hasChanges) {
                w.worktreePatchPath = artifact.patchPath;
                w.changedFiles = artifact.filesChanged;
                w.diffStat = `${artifact.filesChanged.length} files (+${artifact.additions} / -${artifact.deletions})`;
                w.conflictFree = artifact.conflictFree;
                if (task.autoMergeOnSuccess && artifact.conflictFree && artifact.patchPath) {
                  const mergeRes = await applyWorktreePatch(
                    baseCtx.currentCwd || baseCtx.workspaceDir,
                    artifact.patchPath,
                    { cleanupWorktreePath: w.worktreePath }
                  );
                  w.merged = mergeRes.ok;
                  deliveryNote = `\n- **Worktree 改动**：${w.diffStat}（${mergeRes.ok ? '✅ 已自动无冲突合入主工作区' : `⚠️ 自动合入失败: ${mergeRes.summary}`}）`;
                } else {
                  deliveryNote = [
                    `\n- **Worktree 改动**：${w.diffStat}（变更文件：\`${artifact.filesChanged.slice(0, 8).join('`, `')}\`）`,
                    `- **冲突预检**：${artifact.conflictFree ? '✅ 可无冲突合入主工作区' : `⚠️ 存在冲突：${artifact.conflictDetail}`}`,
                    artifact.patchPath ? `- **补丁路径**：\`${artifact.patchPath}\`（可调用 \`git_ops(action="worktree_merge", patchPath=...)\` 一键合入）` : ''
                  ].filter(Boolean).join('\n');
                }
              }
            }

            w.status = 'done';
            w.stepText = w.merged ? '已完成并合入 ✓' : w.worktreePatchPath ? '已完成（待审查合入）✓' : '已完成 ✓';
            w.summary = finalAnswer.slice(0, 240);
            onProgress([...workers]);

            resultsByTaskId.set(taskId, `${finalAnswer}${deliveryNote}`);
            formattedByIndex[idx] = `### 🐝 [阶段 ${waveIdx + 1}] ${w.title} (${w.role} · \`${taskId}\`)${w.worktreePath ? `\n- **独立 Git Worktree**: \`${w.worktreePath}\`` : ''}${deliveryNote}\n${finalAnswer}`;
            await runLifecycleHooks({
              event: 'SubagentStop',
              workspaceDir: baseCtx.workspaceDir,
              cwd: workerCwd,
              subagentId: w.id,
              subagentRole: customDef?.name || w.role,
              subagentOutput: finalAnswer.slice(0, 1000)
            }).catch(() => {});
          } catch (err: any) {
            w.status = 'error';
            w.stepText = `异常: ${err?.message || 'failed'}`;
            onProgress([...workers]);
            resultsByTaskId.set(taskId, `执行异常：${err?.message || String(err)}`);
            formattedByIndex[idx] = `### ❌ [阶段 ${waveIdx + 1}] ${w.title} 执行异常\n${err?.message || String(err)}`;
          }
        })
      );
    }

    return [
      `✅ 多专家 DAG 并行军团已完成（共 ${waves.length} 个阶段 / ${sliced.length} 名专家协同）：`,
      ...formattedByIndex.filter(Boolean)
    ].join('\n\n---\n\n');
  }
}
