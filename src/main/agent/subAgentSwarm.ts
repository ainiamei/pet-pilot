import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { AIModelConfig, SubAgentWorkerStatus } from '../../shared/types';
import { PluginManager } from '../plugins/pluginManager';
import { LocalKnowledgeBase } from '../rag/localKnowledgeBase';
import { ModelRouter } from './modelRouter';
import { evaluateToolSafety } from './safetyGuard';
import { BUILTIN_TOOL_SPECS, executeBuiltinTool, ToolExecutionContext } from './tools/builtinTools';

const execFileAsync = promisify(execFile);

export interface SubAgentTaskInput {
  title: string;
  role?: string;
  prompt: string;
  isolateGitWorktree?: boolean;
}

const SUBAGENT_ALLOWED_TOOLS = new Set([
  'run_shell',
  'find_files',
  'grep_search',
  'read_file',
  'write_file',
  'edit_file',
  'web_search_and_read',
  'knowledge_base_search'
]);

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
    const sliced = tasks.slice(0, 5);
    const workers: SubAgentWorkerStatus[] = sliced.map((t, idx) => ({
      id: `sub_${Date.now().toString(36)}_${idx + 1}`,
      title: t.title || `子任务 #${idx + 1}`,
      role: t.role || '并行工作专员',
      status: 'running',
      stepText: '正在初始化并行工作区…'
    }));

    onProgress([...workers]);

    const subTools = [
      ...BUILTIN_TOOL_SPECS.filter((s) => SUBAGENT_ALLOWED_TOOLS.has(s.function.name)),
      ...this.pluginManager.getDynamicToolSpecs()
    ];

    const outputs = await Promise.all(
      sliced.map(async (task, idx) => {
        const w = workers[idx];
        let workerCwd = baseCtx.currentCwd || baseCtx.workspaceDir;

        if (task.isolateGitWorktree) {
          const wt = await this.tryCreateGitWorktree(workerCwd, w.id);
          if (wt) {
            workerCwd = wt;
            w.worktreePath = wt;
            w.stepText = `已挂载独立 Git Worktree: ${path.basename(wt)}`;
            onProgress([...workers]);
          }
        }

        const messages: Record<string, any>[] = [
          {
            role: 'system',
            content: [
              `你是 PetPilot 多智能体协同集群中的并行子智能体「${w.role}」（负责子任务：${w.title}）。`,
              `当前独立工作目录：${workerCwd}${w.worktreePath ? '（已启用 Git Worktree 文件隔离）' : ''}。`,
              `请聚焦高效完成分配给你的子任务，输出结构化结论与关键数据，供主控 Agent 汇总。`
            ].join('\n')
          },
          { role: 'user', content: task.prompt }
        ];

        try {
          let finalAnswer = '';
          for (let round = 1; round <= 6; round++) {
            if (baseCtx.signal.aborted) break;
            w.stepText = `推理第 ${round} 步…`;
            onProgress([...workers]);

            const res = await this.modelRouter.streamChatWithTools(
              aiConfig,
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
              const safety = await evaluateToolSafety(
                tc.name,
                pArgs,
                workerCwd,
                Boolean(aiConfig.requireApprovalForSensitive),
                { currentCwd: workerCwd, osDriver: baseCtx.osDriver, somAnnotator: baseCtx.somAnnotator }
              );
              if (safety.requiresApproval) {
                toolResultText = `安全护栏已拦截子智能体敏感操作（${safety.title}: ${safety.detail}）。请交由主控 Agent 请求用户审批。`;
              } else if (this.pluginManager.isDynamicPluginTool(tc.name)) {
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

          w.status = 'done';
          w.stepText = '已完成 ✓';
          w.summary = finalAnswer.slice(0, 240);
          onProgress([...workers]);

          return `### 🐝 子智能体 #${idx + 1}：${w.title} (${w.role})${w.worktreePath ? `\n- **独立 Git Worktree**: \`${w.worktreePath}\`` : ''}\n${finalAnswer}`;
        } catch (err: any) {
          w.status = 'error';
          w.stepText = `异常: ${err?.message || 'failed'}`;
          onProgress([...workers]);
          return `### ❌ 子智能体 #${idx + 1}：${w.title} 执行异常\n${err?.message || String(err)}`;
        }
      })
    );

    return [
      `✅ 已并行完成 ${sliced.length} 个子智能体协同任务：`,
      ...outputs
    ].join('\n\n---\n\n');
  }
}
