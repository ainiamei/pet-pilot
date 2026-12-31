import { BrowserWindow } from 'electron';
import { execFile } from 'child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import {
  AIModelConfig,
  ParallelBoardState,
  ParallelTaskCreateItem,
  ParallelTaskItem,
  PlanStep,
  TerminalLogRecord,
  ToolCallEntry,
  WorktreeDiffHunk,
  WorktreeDiffLine,
  WorktreeFileDiff
} from '../../shared/types';
import { assertTaskPath } from './taskPath';
import { testCounts, testIssue } from '../../shared/testEvidence';
import { isPlaceholderScript } from './projectContext';
import { failedTests, qualifyTestClaims, requiresEveryTest } from './testOutcome';
import { SemanticBrowserEngine } from '../drivers/browserEngine';
import { OSDriver } from '../drivers/osDriver';
import { SoMAnnotator } from '../drivers/somAnnotator';
import { StatefulWorkspaceTools } from '../drivers/statefulShell';
import { PluginManager } from '../plugins/pluginManager';
import { LocalKnowledgeBase } from '../rag/localKnowledgeBase';
import { AppStore } from '../store/appStore';
import { ModelRouter } from './modelRouter';
import { evaluateToolSafety } from './safetyGuard';
import { BUILTIN_TOOL_SPECS, executeBuiltinTool, ToolExecutionContext } from './tools/builtinTools';

const execFileAsync = promisify(execFile);

const noWorktree = '没有可用的独立 Git Worktree。请在已有提交的 Git 仓库中重新派发任务。';

function missingIsolation(task: ParallelTaskItem) {
  return (task.useWorktree || task.requireWorktree) && !task.worktreePath;
}

const PARALLEL_TASK_TOOLS = new Set([
  'update_plan',
  'run_shell',
  'find_files',
  'code_symbols',
  'grep_search',
  'read_file',
  'write_file',
  'edit_file',
  'web_search_and_read',
  'knowledge_base_search'
]);

export function parseUnifiedGitDiff(rawDiff: string): WorktreeFileDiff[] {
  if (!rawDiff || !rawDiff.trim()) return [];
  const files: WorktreeFileDiff[] = [];
  const chunks = rawDiff.split(/^diff --git /m).filter((c) => c.trim().length > 0);

  for (const chunk of chunks) {
    const fullChunk = `diff --git ${chunk}`;
    const lines = fullChunk.split('\n');
    const headerLine = lines[0] || '';
    const matchPath = headerLine.match(/^diff --git a\/(.+?) b\/(.+)$/);
    const filePath = matchPath ? matchPath[2].trim() : headerLine.replace(/^diff --git /, '').trim();
    if (!filePath) continue;

    let status: 'modified' | 'added' | 'deleted' = 'modified';
    let oldHeader = `--- a/${filePath}`;
    let newHeader = `+++ b/${filePath}`;

    for (let i = 1; i < Math.min(lines.length, 10); i++) {
      const l = lines[i];
      if (l.startsWith('new file mode')) status = 'added';
      else if (l.startsWith('deleted file mode')) status = 'deleted';
      else if (l.startsWith('--- ')) {
        oldHeader = l;
        if (l === '--- /dev/null') status = 'added';
      } else if (l.startsWith('+++ ')) {
        newHeader = l;
        if (l === '+++ /dev/null') status = 'deleted';
      }
    }

    const hunks: WorktreeDiffHunk[] = [];
    let additions = 0;
    let deletions = 0;

    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const hunkMatch = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
      if (!hunkMatch) {
        i++;
        continue;
      }

      const oldStart = parseInt(hunkMatch[1], 10);
      const oldLines = hunkMatch[2] !== undefined ? parseInt(hunkMatch[2], 10) : 1;
      const newStart = parseInt(hunkMatch[3], 10);
      const newLines = hunkMatch[4] !== undefined ? parseInt(hunkMatch[4], 10) : 1;
      const header = line;

      const hunkRawLines: string[] = [header];
      const parsedLines: WorktreeDiffLine[] = [];
      let curOld = oldStart;
      let curNew = newStart;

      i++;
      while (i < lines.length && !lines[i].startsWith('@@ ') && !lines[i].startsWith('diff --git ')) {
        const hl = lines[i];
        if (hl === '' && i === lines.length - 1) {
          i++;
          break;
        }
        hunkRawLines.push(hl);
        if (hl.startsWith('+')) {
          additions++;
          parsedLines.push({ type: 'add', content: hl.slice(1), newLine: curNew++ });
        } else if (hl.startsWith('-')) {
          deletions++;
          parsedLines.push({ type: 'del', content: hl.slice(1), oldLine: curOld++ });
        } else if (hl.startsWith('\\ No newline at end of file')) {
          // Keep in raw patchText for git apply accuracy, omit from visual line numbers
        } else {
          parsedLines.push({
            type: 'context',
            content: hl.startsWith(' ') ? hl.slice(1) : hl,
            oldLine: curOld++,
            newLine: curNew++
          });
        }
        i++;
      }

      const hunkIdx = hunks.length;
      const patchText = `${headerLine}\n${oldHeader}\n${newHeader}\n${hunkRawLines.join('\n')}\n`;
      hunks.push({
        id: `${filePath}::hunk_${hunkIdx}`,
        header,
        oldStart,
        oldLines,
        newStart,
        newLines,
        lines: parsedLines,
        patchText
      });
    }

    files.push({
      filePath,
      status,
      additions,
      deletions,
      hunks,
      fullPatch: fullChunk.endsWith('\n') ? fullChunk : `${fullChunk}\n`
    });
  }

  return files;
}

function hasValidCheck(task: ParallelTaskItem): boolean {
  const check = task.lastCheck;
  return task.testPassed === true && check?.status === 'passed' && check.exitCode === 0 &&
    !testIssue(check.tests, requiresEveryTest(task.prompt));
}

function qualifyBoardSummary(task: ParallelTaskItem) {
  if (!task.summary) return;
  task.summary = qualifyTestClaims(task.summary, '测试结果见工程核验');
}

function interruptVerification(task: ParallelTaskItem, detail: string) {
  qualifyBoardSummary(task);
  task.testedTree = undefined;
  task.testPassed = false;
  task.lastCheck = { label: '验证命令', status: 'stale', detail };
  task.stepText = detail;
}

export class ParallelTaskBoardManager {
  private store: AppStore;
  private modelRouter: ModelRouter;
  private osDriver: OSDriver;
  private somAnnotator: SoMAnnotator;
  private browserEngine: SemanticBrowserEngine;
  private pluginManager: PluginManager;
  private knowledgeBase: LocalKnowledgeBase;
  private getPetWindow: () => BrowserWindow | null;
  private getWorkbenchWindow: () => BrowserWindow | null;
  private onUpdate: (state: ParallelBoardState) => void;

  private storagePath: string;
  private tasks: ParallelTaskItem[] = [];
  private controllers = new Map<string, AbortController>();
  private maxConcurrency = 4;
  // Only Git registration in one repository is serialized. The tasks still execute concurrently.
  private readonly worktreeSetup = new Map<string, Promise<void>>();

  constructor(deps: {
    dataDir: string;
    store: AppStore;
    modelRouter: ModelRouter;
    osDriver: OSDriver;
    somAnnotator: SoMAnnotator;
    browserEngine: SemanticBrowserEngine;
    pluginManager: PluginManager;
    knowledgeBase: LocalKnowledgeBase;
    getPetWindow: () => BrowserWindow | null;
    getWorkbenchWindow: () => BrowserWindow | null;
    onUpdate: (state: ParallelBoardState) => void;
  }) {
    this.store = deps.store;
    this.modelRouter = deps.modelRouter;
    this.osDriver = deps.osDriver;
    this.somAnnotator = deps.somAnnotator;
    this.browserEngine = deps.browserEngine;
    this.pluginManager = deps.pluginManager;
    this.knowledgeBase = deps.knowledgeBase;
    this.getPetWindow = deps.getPetWindow;
    this.getWorkbenchWindow = deps.getWorkbenchWindow;
    this.onUpdate = deps.onUpdate;

    fs.mkdirSync(deps.dataDir, { recursive: true });
    this.storagePath = path.join(deps.dataDir, 'parallel-tasks.json');
    this.load();
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.storagePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.storagePath, 'utf-8'));
      if (!Array.isArray(parsed)) return;
      // Recover any interrupted 'running' / 'testing' / 'queued' tasks cleanly after app restart
      this.tasks = parsed.map((t: ParallelTaskItem) => {
        if ((t.testPassed && !hasValidCheck(t)) || t.lastCheck?.status === 'pending') {
          interruptVerification(t, '上次验证记录不完整，请重新运行验证。');
        }
        if (t.status === 'running' || t.status === 'testing' || t.status === 'queued') {
          return {
            ...t,
            status: t.diffs && t.diffs.length > 0 ? 'review' : 'cancelled',
            stepText: '应用重启，已暂停运行（可查看已生成改动或重新派发）'
          };
        }
        return t;
      });
    } catch {
      this.tasks = [];
    }
  }

  private persist(): void {
    try {
      fs.writeFileSync(this.storagePath, JSON.stringify(this.tasks.slice(0, 40), null, 2), 'utf-8');
    } catch {}
  }

  private emit(): void {
    this.persist();
    this.onUpdate(this.getState());
  }

  getState(): ParallelBoardState {
    const runningCount = this.tasks.filter(
      (t) => t.status === 'running' || t.status === 'testing'
    ).length;
    return {
      tasks: [...this.tasks],
      maxConcurrency: this.maxConcurrency,
      runningCount
    };
  }

  private async detectGitRepo(dir: string) {
    try {
      // Git and Node can use different spellings for a Windows temp directory.
      // Ask Git for the prefix instead of subtracting paths from the two APIs.
      const { stdout } = await execFileAsync(
        'git',
        ['rev-parse', '--show-toplevel', '--show-prefix', 'HEAD'],
        { cwd: dir, timeout: 4000 }
      );
      const lines = stdout.replace(/\r?\n$/u, '').split(/\r?\n/u);
      if (lines.length !== 3) return null;
      const [repoRoot, prefix, headSha] = lines;
      if (!path.isAbsolute(repoRoot) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(headSha)) return null;
      if (path.isAbsolute(prefix) || prefix.split(/[\\/]/u).includes('..')) return null;
      return { repoRoot, prefix, headSha };
    } catch {
      return null;
    }
  }

  private detectDefaultTestCommand(cwd: string): string {
    try {
      const pkgPath = path.join(cwd, 'package.json');
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
        const scripts = pkg?.scripts || {};
        if (
          typeof scripts.test === 'string' &&
          scripts.test.trim() &&
          !scripts.test.includes('no test specified')
        ) {
          return 'npm test';
        }
        if (typeof scripts['test:computer-use'] === 'string') {
          return 'npm run test:computer-use';
        }
        if (typeof scripts.typecheck === 'string') {
          return 'npm run typecheck';
        }
        if (typeof scripts.build === 'string') {
          return 'npm run build';
        }
      }
      if (fs.existsSync(path.join(cwd, 'tsconfig.json'))) {
        return 'npx tsc --noEmit';
      }
      if (
        fs.existsSync(path.join(cwd, 'pytest.ini')) ||
        fs.existsSync(path.join(cwd, 'pyproject.toml'))
      ) {
        return 'pytest';
      }
    } catch {}
    return '';
  }

  private async createIsolatedWorktree(
    repoRoot: string,
    shortId: string,
    baseCommit: string,
    signal: AbortSignal
  ): Promise<{ worktreePath: string; branchName: string }> {
    const previous = this.worktreeSetup.get(repoRoot) ?? Promise.resolve();
    const setup = previous.then(async () => {
      signal.throwIfAborted();
      const baseDir = path.join(os.tmpdir(), 'petpilot-worktrees');
      fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
      const worktreePath = path.join(baseDir, `wt-${shortId}`);
      const branchName = `petpilot/task-${shortId}`;

      // Neither remove a colliding directory nor prune somebody else's branch.
      fs.mkdirSync(worktreePath, { mode: 0o700 });
      try {
        await execFileAsync('git', ['worktree', 'add', '-b', branchName, worktreePath, baseCommit], {
          cwd: repoRoot,
          timeout: 12000
        });
      } catch (error) {
        // Only drop our empty reservation. Preserve any files Git or the user wrote.
        await fs.promises.rmdir(worktreePath).catch(() => {});
        throw error;
      }
      return { worktreePath, branchName };
    });
    const done = setup.then(
      () => {},
      () => {}
    );
    this.worktreeSetup.set(repoRoot, done);
    const { worktreePath, branchName } = await setup.finally(() => {
      if (this.worktreeSetup.get(repoRoot) === done) this.worktreeSetup.delete(repoRoot);
    });

    // Reuse only ignored dependencies in the new checkout.
    for (const depDir of ['node_modules', '.venv', 'venv']) {
      const srcDep = path.join(repoRoot, depDir);
      const dstDep = path.join(worktreePath, depDir);
      if (!fs.existsSync(srcDep) || fs.existsSync(dstDep)) continue;
      try {
        await execFileAsync('git', ['check-ignore', '-q', depDir], {
          cwd: repoRoot,
          timeout: 2500
        });
        fs.symlinkSync(srcDep, dstDep, process.platform === 'win32' ? 'junction' : 'dir');
      } catch {
        // Not git-ignored or unavailable. Keep the checkout usable without the link.
      }
    }
    return { worktreePath, branchName };
  }

  async aiSplitGoalIntoTasks(
    goalPrompt: string,
    workspaceDir?: string
  ): Promise<{ ok: boolean; tasks?: ParallelTaskCreateItem[]; error?: string }> {
    const cleanGoal = (goalPrompt || '').trim();
    if (!cleanGoal) return { ok: false, error: '请输入需要拆解的总任务描述' };

    const aiConfig = this.store.getSettings().ai;
    const ws = workspaceDir || this.store.getSettings().workspaceDir || os.homedir();

    try {
      const res = await this.modelRouter.streamChatWithTools(
        aiConfig,
        [
          {
            role: 'system',
            content: [
              '你是 Intovo 的并行研发任务架构师（对标 OpenAI Codex 多 Worktree 调度器）。',
              `当前工作区目录：${ws}。`,
              '请将用户的大目标拆解为 2 到 4 个相互独立、文件边界清晰、可同时在不同 Git Worktree 中并行执行的子任务。',
              '只输出严格合法的 JSON 数组（不要包裹额外说明），数组每项结构为：',
              '[{"title":"简短任务标题(15字内)","role":"专员角色(如前端重构专员/单测专员)","prompt":"清晰具体的执行指令与涉及模块边界","useWorktree":true,"autoTestHeal":true}]'
            ].join('\n')
          },
          { role: 'user', content: cleanGoal }
        ],
        [],
        () => {}
      );

      const raw = res.content.trim();
      const jsonMatch = raw.match(/\[[\s\S]*\]/);
      if (!jsonMatch) {
        return { ok: false, error: '模型未能生成合法的子任务 JSON 列表，请重试或手动添加' };
      }
      const arr = JSON.parse(jsonMatch[0]);
      if (!Array.isArray(arr) || arr.length === 0) {
        return { ok: false, error: '拆解结果为空' };
      }
      const tasks: ParallelTaskCreateItem[] = arr.slice(0, 5).map((item: any, idx: number) => ({
        title: String(item?.title || `并行子任务 #${idx + 1}`).slice(0, 48),
        role: String(item?.role || '并行研发专员').slice(0, 24),
        prompt: String(item?.prompt || cleanGoal),
        useWorktree: item?.useWorktree !== false,
        autoTestHeal: Boolean(item?.autoTestHeal)
      }));
      return { ok: true, tasks };
    } catch (err: any) {
      return { ok: false, error: err?.message || 'AI 拆解任务失败' };
    }
  }

  async dispatchTasks(
    inputs: ParallelTaskCreateItem[],
    overrideWorkspaceDir?: string,
    remote?: { onCreated: (ids: string[]) => void }
  ): Promise<ParallelBoardState> {
    const valid = (inputs || []).filter((i) => i && String(i.prompt || '').trim().length > 0);
    if (valid.length === 0) return this.getState();

    const workspaceDir =
      overrideWorkspaceDir || this.store.getSettings().workspaceDir || os.homedir();
    const now = Date.now();

    const created: ParallelTaskItem[] = valid.slice(0, 6).map((inp, idx) => {
      const shortId = `${now.toString(36).slice(-5)}${idx + 1}${randomUUID().slice(0, 6)}`;
      return {
        id: `ptask_${shortId}`,
        title: (inp.title || inp.prompt.slice(0, 28) || `并行任务 #${idx + 1}`).trim(),
        role: (inp.role || 'Codex 研发专员').trim(),
        prompt: inp.prompt.trim(),
        status: 'queued',
        stepText: '排队等待空闲并发槽…',
        workspaceDir,
        useWorktree: Boolean(remote) || inp.useWorktree !== false,
        requireWorktree: Boolean(remote),
        autoTestHeal: Boolean(inp.autoTestHeal),
        testCommand: inp.testCommand?.trim() || undefined,
        healAttempts: 0,
        toolCalls: [],
        terminalLogs: [],
        diffs: [],
        createdAt: now + idx,
        updatedAt: now + idx
      };
    });

    this.tasks = [...created, ...this.tasks];
    remote?.onCreated(created.map((item) => item.id));
    this.emit();
    this.pumpQueue();
    return this.getState();
  }

  private pumpQueue(): void {
    const activeCount = this.tasks.filter(
      (t) => t.status === 'running' || t.status === 'testing'
    ).length;
    const availableSlots = Math.max(0, this.maxConcurrency - activeCount);
    if (availableSlots === 0) return;

    const queued = this.tasks.filter((t) => t.status === 'queued').reverse().slice(0, availableSlots);
    for (const task of queued) {
      void this.executeTask(task.id);
    }
  }

  private findTask(taskId: string): ParallelTaskItem | undefined {
    return this.tasks.find((t) => t.id === taskId);
  }

  private async executeTask(taskId: string): Promise<void> {
    const task = this.findTask(taskId);
    if (!task) return;

    const startedAt = Date.now();
    const controller = new AbortController();
    this.controllers.set(taskId, controller);

    task.status = 'running';
    task.stepText = '正在初始化工作目录…';
    task.updatedAt = Date.now();
    this.emit();

    const aiConfig: AIModelConfig = this.store.getSettings().ai;
    let taskCwd = task.workspaceDir;

    try {
      const gitInfo = await this.detectGitRepo(task.workspaceDir);
      if (gitInfo) {
        task.repoRoot = gitInfo.repoRoot;
        task.baseCommit = gitInfo.headSha;
        if (task.useWorktree || task.requireWorktree) {
          task.stepText = '正在创建独立 Git Worktree 分支…';
          this.emit();
          const shortId = task.id.replace(/^ptask_/, '');
          const wt = await this.createIsolatedWorktree(
            gitInfo.repoRoot,
            shortId,
            gitInfo.headSha,
            controller.signal
          ).catch(() => {
            throw new Error(
              '无法创建独立 Git Worktree，请检查目录、分支名称冲突和写入权限。未在原目录执行任务。'
            );
          });
          task.worktreePath = wt.worktreePath;
          task.branchName = wt.branchName;
          task.worktreeSubdir = gitInfo.prefix;
          taskCwd = path.resolve(wt.worktreePath, gitInfo.prefix);
          assertTaskPath(wt.worktreePath, taskCwd);
          if (!fs.existsSync(taskCwd)) throw new Error('Git Worktree 中缺少所选子目录，请先提交该目录。');
        }
      }
      controller.signal.throwIfAborted();
      if (missingIsolation(task)) {
        throw new Error(
          task.requireWorktree ? noWorktree : noWorktree + '如要直接使用原目录，请取消勾选分支隔离。'
        );
      }

      if (task.autoTestHeal && !task.testCommand) {
        const autoCmd = this.detectDefaultTestCommand(taskCwd);
        if (autoCmd) task.testCommand = autoCmd;
      }

      const workspaceTools = new StatefulWorkspaceTools();
      const allowedTools = [
        ...BUILTIN_TOOL_SPECS.filter((s) => PARALLEL_TASK_TOOLS.has(s.function.name)),
        ...(task.requireWorktree ? [] : this.pluginManager.getDynamicToolSpecs())
      ];

      const messages: Record<string, any>[] = [
        {
          role: 'system',
          content: [
            `你是 Intovo 并行任务看板中的独立智能体「${task.role}」，负责任务：「${task.title}」。`,
            `工作目录：${taskCwd}${task.branchName ? `（独立 Git Worktree 分支：${task.branchName}，与主工作区物理隔离，可放心修改代码与运行检查）` : ''}。`,
            '请先按需调用 update_plan 制定清晰步骤，阅读相关文件后精准完成代码修改、验证或调研任务。',
            '不要执行 git commit 或 git push（代码审查与按 Hunk 提交将由用户在看板审阅台完成）。',
            '完成后给出简洁清晰的改动摘要与验证说明。'
          ].join('\n')
        },
        { role: 'user', content: task.prompt }
      ];

      await this.runAgentLoop(task, messages, allowedTools, aiConfig, workspaceTools, taskCwd, controller.signal, 10);

      if (controller.signal.aborted) {
        task.status = 'cancelled';
        task.stepText = '已手动取消';
        await this.refreshTaskDiff(task.id, false);
        return;
      }

      if (task.autoTestHeal && task.testCommand) {
        await this.performAutoTestAndHeal(
          task,
          messages,
          allowedTools,
          aiConfig,
          workspaceTools,
          taskCwd,
          controller.signal
        );
      }

      controller.signal.throwIfAborted();
      await this.refreshTaskDiff(task.id, false);
      controller.signal.throwIfAborted();
      task.durationMs = Date.now() - startedAt;
      task.status = 'review';
      if (task.autoTestHeal && !task.testCommand) {
        qualifyBoardSummary(task);
        task.stepText = '缺少验证命令，请填写后运行。';
        task.lastCheck = { label: '验证命令', status: 'missing', detail: task.stepText };
      } else if (!task.autoTestHeal) {
        task.stepText = task.testCommand ? '等待运行验证' : '已完成';
      }
      if (task.diffs.length) task.stepText += ' · ' + task.diffs.length + ' 个文件待审查';
      task.updatedAt = Date.now();
      this.emit();
    } catch (err: any) {
      if (task.lastCheck?.status === 'pending') interruptVerification(task, '验证已中断，请重新运行。');
      await this.refreshTaskDiff(task.id, false).catch(() => {});
      task.durationMs = Date.now() - startedAt;
      if (controller.signal.aborted) {
        task.status = 'cancelled';
        task.stepText = '已手动取消';
      } else {
        task.status = 'failed';
        const errMsg = err?.message || String(err);
        task.error = errMsg;
        task.stepText = `执行失败: ${errMsg.slice(0, 60)}`;
      }
      task.updatedAt = Date.now();
      this.emit();
    } finally {
      this.controllers.delete(taskId);
      this.pumpQueue();
    }
  }

  private async runAgentLoop(
    task: ParallelTaskItem,
    messages: Record<string, any>[],
    allowedTools: any[],
    aiConfig: AIModelConfig,
    workspaceTools: StatefulWorkspaceTools,
    initialCwd: string,
    signal: AbortSignal,
    maxRounds: number
  ): Promise<void> {
    let workerCwd = initialCwd;

    for (let round = 1; round <= maxRounds; round++) {
      if (signal.aborted) return;
      task.stepText = `推理与执行（第 ${round} 轮）…`;
      task.streamingOutput = '';
      task.updatedAt = Date.now();
      this.emit();

      let lastEmitTs = 0;
      const res = await this.modelRouter.streamChatWithTools(
        aiConfig,
        messages,
        allowedTools,
        (delta) => {
          task.streamingOutput = (task.streamingOutput || '') + delta;
          const now = Date.now();
          if (now - lastEmitTs >= 180) {
            lastEmitTs = now;
            this.onUpdate(this.getState());
          }
        },
        signal
      );

      if (res.toolCalls.length === 0) {
        task.summary = (res.content || task.streamingOutput || '任务已完成').trim();
        task.streamingOutput = '';
        return;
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
        if (signal.aborted) return;
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = JSON.parse(tc.argumentsJson || '{}');
        } catch {}

        const entry: ToolCallEntry = {
          id: tc.id,
          name: tc.name,
          args: parsedArgs,
          status: 'running'
        };
        task.toolCalls = [...task.toolCalls, entry];
        task.stepText = `执行工具 ${tc.name}…`;
        task.updatedAt = Date.now();
        this.emit();

        const toolStart = Date.now();
        let toolResultText = '';

        try {
          if (task.requireWorktree && !allowedTools.some((tool) => tool.function.name === tc.name)) throw new Error('远程工作树未授权此工具。');
          const safety = await evaluateToolSafety(
            tc.name,
            parsedArgs,
            workerCwd,
            task.requireWorktree || Boolean(aiConfig.requireApprovalForSensitive),
            { currentCwd: workerCwd, osDriver: this.osDriver }
          );

          if (safety.requiresApproval) {
            entry.status = 'error';
            toolResultText = `高危操作已由并行沙盒护栏拦截（${safety.title}: ${safety.detail}）。请仅在当前独立工作目录内执行安全命令。`;
          } else if (this.pluginManager.isDynamicPluginTool(tc.name)) {
            toolResultText = await this.pluginManager.executeDynamicTool(
              tc.name,
              parsedArgs,
              workerCwd
            );
            entry.status = 'done';
          } else {
            const ctx: ToolExecutionContext = {
              store: this.store,
              workspaceDir: task.worktreePath || task.workspaceDir,
              currentCwd: workerCwd,
              setCurrentCwd: (next) => {
                workerCwd = next;
              },
              aiConfig: task.requireWorktree ? { ...aiConfig, enableOsSandbox: true } : aiConfig,
              osDriver: this.osDriver,
              somAnnotator: this.somAnnotator,
              browserEngine: this.browserEngine,
              workspaceTools,
              modelRouter: this.modelRouter,
              knowledgeBase: this.knowledgeBase,
              getPetWindow: this.getPetWindow,
              getWorkbenchWindow: this.getWorkbenchWindow,
              onSettingsChanged: () => {},
              onPlanUpdate: (steps: PlanStep[]) => {
                task.plan = steps;
                this.emit();
              },
              onScreenAction: () => {},
              onTerminalLog: (log: TerminalLogRecord) => {
                task.terminalLogs = [...task.terminalLogs.slice(-29), log];
                this.emit();
              },
              onFileDiff: () => {},
              signal
            };
            const out = await executeBuiltinTool(tc.name, parsedArgs, ctx);
            toolResultText = out.text;
            entry.status = out.outcome === 'blocked' ? 'error' : 'done';
          }
        } catch (toolErr: any) {
          entry.status = 'error';
          toolResultText = `工具异常: ${toolErr?.message || String(toolErr)}`;
        }

        entry.durationMs = Date.now() - toolStart;
        entry.result = toolResultText.slice(0, 2400);
        task.updatedAt = Date.now();
        this.emit();

        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: toolResultText
        });
      }
    }
  }

  private async readWorktreeTree(directory: string): Promise<string> {
    const scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'petpilot-test-index-'));
    const options = { cwd: directory, timeout: 10000, env: { ...process.env, GIT_INDEX_FILE: path.join(scratch, 'index') } };
    try {
      await execFileAsync('git', ['read-tree', 'HEAD'], options);
      await execFileAsync('git', ['add', '-A', '--', '.'], options);
      const { stdout } = await execFileAsync('git', ['write-tree'], options);
      return stdout.trim();
    } finally { await fs.promises.rm(scratch, { force: true, recursive: true }); }
  }

  private async performAutoTestAndHeal(
    task: ParallelTaskItem,
    messages: Record<string, any>[],
    allowedTools: any[],
    aiConfig: AIModelConfig,
    workspaceTools: StatefulWorkspaceTools,
    taskCwd: string,
    signal: AbortSignal
  ): Promise<void> {
    const cmd = (task.testCommand || '').trim();
    if (!cmd) return;

    const directory = task.worktreePath || task.repoRoot || task.workspaceDir;
    const strict = requiresEveryTest(task.prompt);
    for (let attempt = 0; attempt <= 2; attempt++) {
      signal.throwIfAborted();
      task.status = 'testing';
      task.testedTree = undefined;
      task.testPassed = undefined;
      qualifyBoardSummary(task);
      task.lastTestOutput = undefined;
      task.lastCheck = { label: '验证命令', status: 'pending' };
      task.stepText = attempt === 0 ? '正在验证改动' : '修复后重新验证（第 ' + attempt + '/2 次）';
      task.updatedAt = Date.now();
      this.emit();

      const tree = task.branchName ? await this.readWorktreeTree(directory).catch(() => undefined) : undefined;
      signal.throwIfAborted();
      if (task.branchName && !tree) {
        interruptVerification(task, '无法确定待验证的文件版本，请检查工作目录。');
        this.emit();
        return;
      }
      const placeholder = isPlaceholderScript(cmd, taskCwd);
      const res = await workspaceTools.runCommand(cmd, taskCwd, task.worktreePath || task.workspaceDir, {
        mode: aiConfig.enableOsSandbox ? 'workspace-write' : 'danger-full-access',
        allowNetwork: true,
        signal,
        collectTests: true,
        sanitizeOutput: true
      });
      const { tests, durationMs, exitCode, timedOut, aborted } = res;
      const logEntry: TerminalLogRecord = {
        id: 'tlog_' + randomUUID(),
        timestamp: Date.now(),
        cwd: taskCwd,
        command: cmd,
        output: res.output.slice(0, 6000),
        exitCode,
        durationMs,
        firstOutputMs: res.firstOutputMs,
        tests,
        timedOut,
        aborted,
        sandboxed: res.sandboxed
      };
      task.terminalLogs = [...task.terminalLogs.slice(-29), logEntry];
      task.lastTestOutput = res.output.slice(0, 4000);
      signal.throwIfAborted();

      // A command can edit inputs itself. Never certify a later tree with a prior result.
      const changed = tree && tree !== await this.readWorktreeTree(directory).catch(() => undefined);
      signal.throwIfAborted();
      const blocked = aborted ? '验证已取消。' : timedOut ? '验证超时。'
        : changed ? '验证期间文件版本发生变化，请重新运行。'
        : placeholder ? '命令没有实际执行检查。' : undefined;
      const issue = testIssue(tests, strict && exitCode === 0);
      const detail = blocked ?? issue;
      task.testPassed = exitCode === 0 && !detail;
      task.lastCheck = {
        label: '验证命令', status: changed ? 'stale' : task.testPassed ? 'passed' : 'failed',
        tests, exitCode, durationMs, detail
      };
      if (task.testPassed) {
        task.testedTree = tree;
        task.stepText = tests ? testCounts(tests) : '验证命令通过';
        this.emit();
        return;
      }
      if (blocked || (issue && !failedTests(tests)) || attempt >= 2) {
        task.stepText = detail || '验证未通过，请审阅日志与改动。';
        this.emit();
        return;
      }

      task.healAttempts += 1;
      task.status = 'running';
      task.stepText = `🛠️ 测试报错，正在启动第 ${attempt + 1} 轮 AI 自愈修复…`;
      this.emit();

      messages.push({
        role: 'user',
        content: [
          `验证命令 \`${cmd}\` 执行失败（exitCode=${res.exitCode}），报错输出如下：`,
          '```',
          tests ? testCounts(tests) : '',
          res.output.slice(-3200),
          '```',
          '请定位失败根因并直接调用 edit_file / write_file 修复，修复后简要说明原因。'
        ].join('\n')
      });

      await this.runAgentLoop(
        task,
        messages,
        allowedTools,
        aiConfig,
        workspaceTools,
        taskCwd,
        signal,
        5
      );
    }
  }

  async runManualTestAndHeal(
    taskId: string,
    overrideCommand?: string
  ): Promise<{ ok: boolean; testPassed?: boolean; error?: string }> {
    const task = this.findTask(taskId);
    if (!task) return { ok: false, error: '找不到该任务' };
    if (this.controllers.has(taskId) || ['queued', 'running', 'testing'].includes(task.status)) {
      return { ok: false, error: '该任务正在运行中' };
    }

    if (missingIsolation(task)) return { ok: false, error: noWorktree };
    let targetRoot = task.worktreePath || task.workspaceDir;
    if (task.worktreePath && task.repoRoot) {
      const relative = task.worktreeSubdir ?? path.relative(task.repoRoot, task.workspaceDir);
      targetRoot = path.resolve(task.worktreePath, relative);
      try {
        assertTaskPath(task.worktreePath, targetRoot);
      } catch {
        return { ok: false, error: '无法核对 Git Worktree 中的任务目录，请重新派发。' };
      }
    }
    if (!fs.existsSync(targetRoot)) {
      return { ok: false, error: '任务对应的 Worktree 目录已被清理' };
    }

    const cmd = (overrideCommand || task.testCommand || this.detectDefaultTestCommand(targetRoot)).trim();
    if (!cmd) {
      return { ok: false, error: '未检测到测试命令，请在输入框填写例如 npm test 或 npx tsc --noEmit' };
    }
    task.testCommand = cmd;

    const controller = new AbortController();
    this.controllers.set(taskId, controller);
    try {
      const aiConfig = this.store.getSettings().ai;
      const workspaceTools = new StatefulWorkspaceTools();
      const allowedTools = [
        ...BUILTIN_TOOL_SPECS.filter((s) => PARALLEL_TASK_TOOLS.has(s.function.name)),
        ...this.pluginManager.getDynamicToolSpecs()
      ];
      const messages: Record<string, any>[] = [
        {
          role: 'system',
          content: `你是 Intovo 代码测试自愈引擎。当前工作目录：${targetRoot}。负责任务：${task.title}。`
        }
      ];

      await this.performAutoTestAndHeal(
        task,
        messages,
        allowedTools,
        aiConfig,
        workspaceTools,
        targetRoot,
        controller.signal
      );
      controller.signal.throwIfAborted();
      await this.refreshTaskDiff(taskId, false);
      controller.signal.throwIfAborted();
      task.status = task.commitSha && task.diffSource === 'branch_commits' ? 'committed' : 'review';
      this.emit();
      return { ok: true, testPassed: task.testPassed };
    } catch (err) {
      const cancelled = controller.signal.aborted;
      task.status = cancelled ? 'cancelled' : 'review';
      interruptVerification(task, cancelled ? '验证已取消。' : '验证中断，请重新运行。');
      this.emit();
      return { ok: false, error: !cancelled && err instanceof Error ? err.message : task.stepText };
    } finally {
      this.controllers.delete(taskId);
    }
  }

  async refreshTaskDiff(taskId: string, shouldEmit = true): Promise<WorktreeFileDiff[]> {
    const task = this.findTask(taskId);
    if (!task || missingIsolation(task)) return [];
    const targetDir = task.worktreePath || task.repoRoot || task.workspaceDir;
    if (!fs.existsSync(targetDir)) return task.diffs;

    try {
      // 1. Diff tracked working tree changes against HEAD
      const { stdout: trackedDiff } = await execFileAsync(
        'git',
        ['diff', 'HEAD', '--no-ext-diff', '--unified=3'],
        { cwd: targetDir, timeout: 8000, maxBuffer: 8 * 1024 * 1024 }
      );
      const parsedDiffs = parseUnifiedGitDiff(trackedDiff);

      // 2. Include untracked new files so new files are also inspectable & selectable!
      const { stdout: untrackedOut } = await execFileAsync(
        'git',
        ['ls-files', '--others', '--exclude-standard'],
        { cwd: targetDir, timeout: 5000 }
      );
      const untrackedFiles = untrackedOut
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 35);

      for (const relPath of untrackedFiles) {
        const absPath = path.join(targetDir, relPath);
        try {
          const stat = fs.statSync(absPath);
          if (!stat.isFile() || stat.size > 256 * 1024) continue;
          const content = fs.readFileSync(absPath, 'utf-8');
          if (content.includes('\u0000')) continue; // Skip binary
          const rawLines = content.replace(/\r\n/g, '\n').split('\n');
          if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();

          const diffLines: WorktreeDiffLine[] = rawLines.map((line, idx) => ({
            type: 'add',
            content: line,
            newLine: idx + 1
          }));
          const header = `@@ -0,0 +1,${rawLines.length} @@`;
          const bodyPlus = rawLines.map((l) => `+${l}`).join('\n');
          const patchText = `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n${header}\n${bodyPlus}\n`;

          parsedDiffs.push({
            filePath: relPath,
            status: 'added',
            additions: rawLines.length,
            deletions: 0,
            hunks: [
              {
                id: `${relPath}::hunk_0`,
                header,
                oldStart: 0,
                oldLines: 0,
                newStart: 1,
                newLines: rawLines.length,
                lines: diffLines,
                patchText
              }
            ],
            fullPatch: patchText
          });
        } catch {}
      }

      if (parsedDiffs.length > 0) {
        task.diffs = parsedDiffs;
        task.diffSource = 'working_tree';
      } else if (task.baseCommit) {
        // Working tree is clean — check committed changes on this task branch relative to baseCommit!
        const { stdout: headShaOut } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
          cwd: targetDir,
          timeout: 4000
        });
        const headSha = headShaOut.trim();
        if (headSha && headSha !== task.baseCommit) {
          const { stdout: branchDiff } = await execFileAsync(
            'git',
            ['diff', `${task.baseCommit}..HEAD`, '--no-ext-diff', '--unified=3'],
            { cwd: targetDir, timeout: 8000, maxBuffer: 8 * 1024 * 1024 }
          );
          task.diffs = parseUnifiedGitDiff(branchDiff);
          task.diffSource = 'branch_commits';
          task.commitSha = headSha.slice(0, 7);
        } else {
          task.diffs = [];
          task.diffSource = 'working_tree';
        }
      } else {
        task.diffs = [];
      }

      if (shouldEmit) this.emit();
      return task.diffs;
    } catch {
      return task.diffs;
    }
  }

  async commitSelectedHunks(params: {
    taskId: string;
    selectedHunkIds: string[];
    commitMessage: string;
  }): Promise<{ ok: boolean; commitSha?: string; error?: string }> {
    const task = this.findTask(params.taskId);
    if (!task) return { ok: false, error: '找不到该并行任务' };

    if (missingIsolation(task)) return { ok: false, error: noWorktree };
    const targetDir = task.worktreePath || task.repoRoot || task.workspaceDir;
    if (!fs.existsSync(targetDir)) {
      return { ok: false, error: '目标工作区目录不存在' };
    }

    const msg = (params.commitMessage || '').trim() || `feat: ${task.title}`;
    await this.refreshTaskDiff(task.id, false);

    if (task.diffSource === 'branch_commits' && task.commitSha) {
      return { ok: true, commitSha: task.commitSha };
    }

    const selectedSet = new Set(params.selectedHunkIds || []);
    if (selectedSet.size === 0) {
      return { ok: false, error: '请至少勾选一个要提交的文件或代码 Hunk' };
    }

    try {
      // Reset index cleanly so only user-selected hunks/files are staged
      await execFileAsync('git', ['reset', 'HEAD'], { cwd: targetDir, timeout: 5000 }).catch(
        () => {}
      );

      for (const fileDiff of task.diffs) {
        const chosenHunks = fileDiff.hunks.filter((h) => selectedSet.has(h.id));
        if (chosenHunks.length === 0) continue;

        const allSelected = chosenHunks.length === fileDiff.hunks.length;
        if (allSelected || fileDiff.status === 'added' || fileDiff.status === 'deleted') {
          await execFileAsync('git', ['add', '--', fileDiff.filePath], {
            cwd: targetDir,
            timeout: 5000
          });
        } else {
          // Partial hunk staging via git apply --cached!
          const combinedHunkBodies = chosenHunks
            .map((h) => {
              const idx = h.patchText.indexOf('@@ ');
              return idx >= 0 ? h.patchText.slice(idx).trimEnd() : '';
            })
            .filter(Boolean)
            .join('\n');

          const patchContent = [
            `diff --git a/${fileDiff.filePath} b/${fileDiff.filePath}`,
            `--- a/${fileDiff.filePath}`,
            `+++ b/${fileDiff.filePath}`,
            combinedHunkBodies,
            ''
          ].join('\n');

          const tmpPatch = path.join(
            os.tmpdir(),
            `petpilot-hunk-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.patch`
          );
          fs.writeFileSync(tmpPatch, patchContent, 'utf-8');
          try {
            await execFileAsync('git', ['apply', '--cached', '--whitespace=nowarn', tmpPatch], {
              cwd: targetDir,
              timeout: 6000
            });
          } finally {
            fs.rmSync(tmpPatch, { force: true });
          }
        }
      }

      const { stdout: stagedFiles } = await execFileAsync('git', ['diff', '--cached', '--name-only'], {
        cwd: targetDir,
        timeout: 4000
      });
      if (!stagedFiles.trim()) {
        return { ok: false, error: '暂存区没有可提交的改动' };
      }

      await execFileAsync('git', ['commit', '-m', msg], { cwd: targetDir, timeout: 8000 });
      const { stdout: shaOut } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], {
        cwd: targetDir,
        timeout: 4000
      });
      const shortSha = shaOut.trim();

      task.commitSha = shortSha;
      task.commitMessage = msg;
      await this.refreshTaskDiff(task.id, false);
      task.status = 'committed';
      task.stepText = `已提交 (${shortSha})${task.diffSource === 'working_tree' ? ` · 剩余 ${task.diffs.length} 处未提交改动` : ' · 可一键合入主工作区或提 PR'}`;
      task.updatedAt = Date.now();
      this.emit();

      return { ok: true, commitSha: shortSha };
    } catch (err: any) {
      return { ok: false, error: err?.stderr || err?.message || '提交代码 Hunk 失败' };
    }
  }

  async mergeTaskToWorkspace(
    taskId: string
  ): Promise<{ ok: boolean; message?: string; error?: string }> {
    const task = this.findTask(taskId);
    if (!task) return { ok: false, error: '找不到该并行任务' };

    if (!task.worktreePath || !task.repoRoot) {
      return { ok: true, message: '该任务直接在主工作区执行，改动已就地生效' };
    }
    if (!fs.existsSync(task.worktreePath)) {
      return { ok: false, error: '该任务的独立 Worktree 目录不存在或已被清理' };
    }

    try {
      await this.refreshTaskDiff(task.id, false);

      // Case 1: Changes already committed on task.branchName and working tree in worktree is clean -> try fast merge or 3-way patch
      if (task.branchName && task.commitSha && task.diffSource === 'branch_commits') {
        try {
          await execFileAsync('git', ['merge', '--no-edit', task.branchName], {
            cwd: task.repoRoot,
            timeout: 10000
          });
          task.status = 'merged';
          task.stepText = `🎉 已合入主工作区分支 (${task.commitSha})`;
          task.updatedAt = Date.now();
          this.emit();
          return { ok: true, message: `已将分支 ${task.branchName} (${task.commitSha}) 合入主工作区` };
        } catch {
          // Abort partial merge if main workspace had uncommitted conflicting local edits, fallback to 3-way patch apply!
          await execFileAsync('git', ['merge', '--abort'], {
            cwd: task.repoRoot,
            timeout: 4000
          }).catch(() => {});
        }
      }

      // Case 2: Apply full patch (either committed branch diff or uncommitted working tree diff) directly into repoRoot via 3-way git apply!
      if (task.diffs.length === 0) {
        return { ok: false, error: '当前任务没有任何文件改动可合入' };
      }

      const fullPatch = task.diffs.map((d) => d.fullPatch).join('\n');
      const tmpPatch = path.join(os.tmpdir(), `petpilot-merge-${Date.now()}.patch`);
      fs.writeFileSync(tmpPatch, fullPatch.endsWith('\n') ? fullPatch : `${fullPatch}\n`, 'utf-8');
      try {
        await execFileAsync('git', ['apply', '--3way', '--whitespace=nowarn', tmpPatch], {
          cwd: task.repoRoot,
          timeout: 10000
        });
      } finally {
        fs.rmSync(tmpPatch, { force: true });
      }

      task.status = 'merged';
      task.stepText = '🎉 补丁已无冲突应用至主工作区';
      task.updatedAt = Date.now();
      this.emit();
      return { ok: true, message: `已将 ${task.diffs.length} 个文件的改动合入主工作区` };
    } catch (err: any) {
      return {
        ok: false,
        error: err?.stderr || err?.message || '合入主工作区时遇到冲突，请先检查主工作区未提交修改'
      };
    }
  }

  async pushBranchAndCreatePr(params: {
    taskId: string;
    title?: string;
    body?: string;
  }): Promise<{ ok: boolean; prUrl?: string; message?: string; error?: string }> {
    const task = this.findTask(params.taskId);
    if (!task) return { ok: false, error: '找不到该并行任务' };

    if (missingIsolation(task)) return { ok: false, error: noWorktree };
    const targetDir = task.worktreePath || task.repoRoot || task.workspaceDir;
    if (!task.branchName) {
      return { ok: false, error: '该任务未启用独立 Git Worktree 分支，请先提交至独立分支' };
    }

    try {
      await this.refreshTaskDiff(task.id, false);
      if (task.status === 'running' || task.status === 'testing' || task.status === 'queued') {
        return { ok: false, error: '等待该任务结束后再创建 Pull Request。' };
      }
      const branch = await execFileAsync('git', ['branch', '--show-current'], { cwd: targetDir, timeout: 5000 });
      if (branch.stdout.trim() !== task.branchName) return { ok: false, error: '工作树已切换分支，请切回该任务的分支。' };
      if (task.testCommand || task.autoTestHeal) {
        const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: targetDir, timeout: 5000 });
        if (!hasValidCheck(task) || task.testedTree !== stdout.trim()) {
          return { ok: false, error: '待推送提交与通过测试的文件版本不同。请先提交所选 Hunk，再运行测试。' };
        }
      }
      if (!task.commitSha) return { ok: false, error: '没有可推送的已提交变更。' };

      await execFileAsync('git', ['push', '-u', 'origin', task.branchName], {
        cwd: targetDir,
        timeout: 25000
      });

      const prTitle = (params.title || task.commitMessage || task.title).trim();
      const prBody = (params.body || task.summary || `Created by Intovo Parallel Task Board (${task.branchName})`).trim();

      // Try GitHub CLI (`gh pr create`) first
      try {
        const { stdout: ghOut } = await execFileAsync(
          'gh',
          ['pr', 'create', '--title', prTitle, '--body', prBody, '--head', task.branchName],
          { cwd: targetDir, timeout: 15000 }
        );
        const urlMatch = ghOut.trim().match(/https?:\/\/\S+/);
        if (urlMatch) {
          task.prUrl = urlMatch[0];
          task.stepText = `🚀 已推送并创建 PR`;
          this.emit();
          return { ok: true, prUrl: task.prUrl, message: '已成功推送分支并创建 Pull Request' };
        }
      } catch {
        // Fallback: derive GitHub / GitLab compare link directly from remote origin URL!
      }

      const { stdout: remoteOut } = await execFileAsync('git', ['remote', 'get-url', 'origin'], {
        cwd: targetDir,
        timeout: 4000
      });
      const remote = remoteOut.trim();
      let compareUrl = '';
      const httpsMatch = remote.match(/^https?:\/\/([^/]+)\/(.+?)(?:\.git)?$/);
      const sshMatch = remote.match(/^git@([^:]+):(.+?)(?:\.git)?$/);
      const host = httpsMatch?.[1] || sshMatch?.[1];
      const repoSlug = httpsMatch?.[2] || sshMatch?.[2];
      if (host && repoSlug) {
        compareUrl = `https://${host}/${repoSlug}/compare/${encodeURIComponent(task.branchName)}?expand=1`;
        task.prUrl = compareUrl;
      }

      task.stepText = `🚀 已推送远端分支 ${task.branchName}`;
      this.emit();
      return {
        ok: true,
        prUrl: compareUrl || undefined,
        message: compareUrl
          ? `分支 ${task.branchName} 已推送远端，点击即可打开 PR 页面`
          : `分支 ${task.branchName} 已推送至 origin`
      };
    } catch (err: any) {
      return { ok: false, error: err?.stderr || err?.message || '推送分支或创建 PR 失败' };
    }
  }

  cancelTask(taskId: string): ParallelBoardState {
    const ctrl = this.controllers.get(taskId);
    if (ctrl) ctrl.abort();
    const task = this.findTask(taskId);
    if (task && (task.status === 'queued' || task.status === 'running' || task.status === 'testing')) {
      task.status = 'cancelled';
      task.stepText = '已手动停止';
      task.updatedAt = Date.now();
      this.emit();
      this.pumpQueue();
    }
    return this.getState();
  }

  async deleteTask(taskId: string, cleanupWorktree = true): Promise<ParallelBoardState> {
    this.cancelTask(taskId);
    const task = this.findTask(taskId);
    if (task && cleanupWorktree && task.worktreePath && task.repoRoot) {
      try {
        await execFileAsync('git', ['worktree', 'remove', '--force', task.worktreePath], {
          cwd: task.repoRoot,
          timeout: 6000
        }).catch(() => {});
        fs.rmSync(task.worktreePath, { recursive: true, force: true });
        if (task.branchName && task.status !== 'merged' && !task.prUrl) {
          await execFileAsync('git', ['branch', '-D', task.branchName], {
            cwd: task.repoRoot,
            timeout: 4000
          }).catch(() => {});
        }
      } catch {}
    }
    this.tasks = this.tasks.filter((t) => t.id !== taskId);
    this.emit();
    return this.getState();
  }

  async clearFinishedTasks(): Promise<ParallelBoardState> {
    const finished = this.tasks.filter(
      (t) =>
        t.status === 'merged' ||
        t.status === 'cancelled' ||
        t.status === 'failed'
    );
    for (const f of finished) {
      await this.deleteTask(f.id, true);
    }
    return this.getState();
  }
}
