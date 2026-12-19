import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ProjectCheck, ProjectReceipt, TaskCheckpoint } from '../../shared/types';
import type { VerifyCheckKind } from './tools/codexVerifyAndReview';

type Kind = ProjectReceipt['kind'];
type CheckState = NonNullable<TaskCheckpoint['project']>;
const labels: Record<Kind, string> = {
  typecheck: '类型检查',
  build: '项目构建',
  test: '自动化测试',
  lint: '静态检查',
  custom: '自定义验收'
};

export interface CheckEvent {
  kind?: Kind;
  command: string;
  cwd: string;
  status: 'pending' | 'failed' | 'passed' | 'missing';
  exitCode?: number;
  durationMs?: number;
  detail?: string;
}

// Never accept a textual mention of a test command or the exit code of a trailing command.
export function commandKind(command: string): VerifyCheckKind | undefined {
  const text = command.trim();
  if (/[;&|<>\r\n$\x60]/.test(text)) return;
  if (
    /\s['"]?(?:-[hVvC]|--(?:help|version|collect-only|dry-run|if-present|listTests|list|listFilesOnly|showConfig|prefix|workspace|dir|cwd|passWithNoTests|no-tests))['"]?(?:=|\s|$)/i.test(
      text
    )
  )
    return;
  if (/\s(?:-C\S+|-w(?:\s|=)|--workspace(?:s)?\b|['"]?(?:\/|[a-z]:[\\/]|\.\.[\\/]))/i.test(text)) return;
  const script =
    /^(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?(test|build|typecheck|lint)(?::[\w.-]+)?(?:\s|$)/.exec(
      text
    );
  if (script) {
    switch (script[1]) {
      case 'test':
        return 'test';
      case 'build':
        return 'build';
      case 'lint':
        return 'lint';
      case 'typecheck':
        return 'typecheck';
    }
  }
  if (
    /^(?:node --test|(?:python3? -m )?(?:pytest|unittest)|(?:npx )?(?:jest|vitest(?: run)?)|(?:go|cargo|swift|dotnet) test)(?:\s|$)/.test(
      text
    )
  )
    return 'test';
  if (/^(?:(?:npx )?tsc --noEmit|cargo check)(?:\s|$)/.test(text)) return 'typecheck';
  if (/^(?:go|cargo|swift|dotnet) build(?:\s|$)/.test(text)) return 'build';
  if (/^(?:npx )?(?:eslint|biome lint)(?:\s|$)/.test(text)) return 'lint';
}

/** Require a real test run even when a runner returns zero for an empty suite. */
export function emptyTestRun(output: string): boolean {
  const text = output.replace(/\u001b\[[0-9;]*m/g, '');
  if (/^(?:#|ℹ)\s+tests\s+[1-9]\d*\s*$/m.test(text)) return false;
  return /^(?:(?:#|ℹ)\s+tests\s+0|(?:No tests found|No test files found|no tests ran|collected 0 items)\b.*)$/im.test(
    text
  );
}

// PowerShell expands 8.3 names while Electron may supply the short path for the same folder.
function projectPath(cwd: string): string {
  try {
    return realpathSync.native(cwd);
  } catch {
    return resolve(cwd);
  }
}

function keyFor(cwd: string, command: string): string {
  const normalized = command
    .trim()
    .replace(/^npm\.cmd\b/i, 'npm')
    .replace(/^npm run test(?=\s|$)/, 'npm test');
  return createHash('sha256')
    .update(JSON.stringify([resolve(cwd), normalized]))
    .digest('hex');
}

// Only a standalone run-and-report request can be proven by a script exit.
// Never infer the target from the model's command, stdout or a loose filename.
function requestedScript(prompt: string) {
  if (prompt.length > 2048 || /[\r\n]/.test(prompt)) return;
  const request = prompt.trim().replace(/[。.!！]$/, '');
  const prefix =
    /^(?:请\s*)?(?:帮我\s*)?(?:在(工作区)(?:里|内|中)?\s*)?(?:运行|执行|跑)(?:一次|一下)?\s*(?:(工作区)的\s*)?|^(?:please\s+)?(?:run|execute)\s+/i.exec(
      request
    );
  if (!prefix) return;
  let command = request
    .slice(prefix[0].length)
    .replace(
      /\s*(?:[，,]\s*)?(?:(?:再|并|然后)?(?:汇报|报告|告诉我|返回|展示)(?:执行|运行)?(?:结果|输出|退出码)|\band report (?:the )?(?:result|output|exit code))$/i,
      ''
    )
    .trim();
  if (command.startsWith('\x60') && command.endsWith('\x60')) command = command.slice(1, -1).trim();
  if (commandKind(command) || /(?:^|\s)(?:-h|--help|--version|--dry-run)(?:\s|$)/i.test(command)) return;
  // Single workspace-relative script and literal options only. Keep case and
  // argument boundaries intact and leave shell expressions to normal review.
  const [runner, target, ...args] = command.split(/\s+/);
  if (!target || !/^(?:node|python3?|bash|sh|zsh|ruby|bun)$/.test(runner)) return;
  if (!/^(?:\.\/)?(?:[\w-]+\/)*[\w][\w.-]*\.(?:[cm]?js|ts|py|sh|zsh|rb)$/.test(target)) return;
  if (args.some((arg) => !/^(?:--?[\w-]+(?:=[\w./-]+)?|\d+|[\w/-]+\.[\w.-]+)$/.test(arg))) return;
  return { command, workspace: Boolean(prefix[1] || prefix[2]) };
}

interface Requirement {
  kind: Kind;
  key?: string;
}

function requestedChecks(prompt: string, cwd: string): Requirement[] {
  const checks: Requirement[] = [];
  for (const clause of prompt.split(/[，,。！？；;!?\n]/)) {
    if (
      /不要|无需|不必|不用|禁止|别(?:再)?(?:跑|运行|执行)|不(?:执行|运行|跑)|如何|怎么(?:才能)?(?:跑|运行|执行)|解释|\b(?:don't|do not|without|skip|explain|how (?:do|to|can)|what does)\b/i.test(
        clause
      )
    )
      continue;
    const add = (kind: VerifyCheckKind, command?: string) => {
      const key = command ? keyFor(cwd, command) : undefined;
      if (!checks.some((item) => item.kind === kind && (!key || item.key === key)))
        checks.push({ kind, key });
    };
    const text = clause.trim();
    if (
      /为什么|什么意思|是什么|有何区别|哪个|有必要|要不要|是否|怎么|能否解释|如何|\b(?:why|what|does|should|how|meaning|example|difference)\b/i.test(
        text
      )
    )
      continue;
    const commands =
      /\b(?:npm|yarn|pnpm|bun) (?:run )?(?:test|typecheck|build|lint)(?::[\w.-]+)?\b|\b(?:node --test|npx tsc --noEmit|pytest|cargo test|go test \.\/\.\.\.)/g;
    for (const match of text.matchAll(commands)) {
      const kind = commandKind(match[0]);
      if (!kind) continue;
      const before = text.slice(0, match.index);
      if (
        !/^(?:[\s`"'“「]*)$/.test(before) &&
        !/(?:执行|运行|通过|跑|复验|验证|\b(?:run|execute|pass|rerun)\b)/i.test(before)
      )
        continue;
      const rest = text.slice(match.index);
      const quote = before.at(-1);
      const closing = quote === '“' ? '”' : quote === '「' ? '」' : quote;
      const quoted =
        closing && ['`', '"', "'", '”', '」'].includes(closing) ? rest.split(closing, 1)[0] : undefined;
      const args =
        rest
          .slice(match[0].length)
          .match(/^(?:\s+(?:-{1,2}[\w.=-]*|(?:\.{0,2}\/)?[\w./-]+\.[a-z0-9]+|["'][^"']+["']))*/i)?.[0] ?? '';
      const exact = quoted ?? match[0] + args;
      if (commandKind(exact) === kind) add(kind, exact);
    }
    if (
      /(?:运行|执行|跑(?:一遍|一下|通)?|通过|重跑|复跑|跑完|跑下|跑全)\s*(?:所有|项目|全部|现有|相关|自动化|单元|集成|回归|代码|的|全量|一遍|一下|以下|该|次|再|完|下|一轮|\s)*(?:测试|单测)|\b(?:run|pass|rerun|execute) (?:all |the |unit |project |integration |regression )*(?:tests?|test suite)\b/i.test(
        text
      )
    )
      add('test');
    if (
      /(?:类型检查|类型校验|\btype-?check(?:ing)?\b)/i.test(text) &&
      /运行|执行|通过|跑|检查|校验|\b(?:run|pass|execute|type-?check)\b/i.test(text)
    )
      add('typecheck');
    if (
      /(?:运行|执行|通过|跑|完成)(?:项目)?构建|构建(?:当前)?项目|\b(?:run (?:the )?build|build the project)\b/i.test(
        text
      )
    )
      add('build');
    if (/(?:运行|执行|跑|通过|\b(?:run|pass|execute)\s+)\s*(?:eslint|lint|静态检查)/i.test(text)) add('lint');
  }
  return checks;
}

/** Only process exit records from the current turn or its checkpoint can satisfy a check. */
export class ProjectVerification {
  private readonly required: Requirement[];
  private readonly scriptKey?: string;
  constructor(
    private readonly state: CheckState,
    prompt: string,
    workspaceDir?: string
  ) {
    const script = requestedScript(prompt);
    state.cwd = projectPath(script?.workspace && workspaceDir ? workspaceDir : state.cwd);
    this.scriptKey = script && keyFor(state.cwd, script.command);
    this.required = this.scriptKey
      ? [{ kind: 'custom', key: this.scriptKey }]
      : requestedChecks(prompt, state.cwd);
    for (const receipt of state.receipts) {
      if (receipt.status === 'pending') {
        receipt.status = 'failed';
        receipt.detail = '上次执行已中断，未收到退出状态。';
      }
    }
  }

  addRequirements(instruction: string) {
    for (const item of requestedChecks(instruction, this.state.cwd)) {
      if (!this.required.some((prior) => prior.kind === item.kind && (!item.key || prior.key === item.key)))
        this.required.push(item);
    }
  }

  get singleScript() {
    return Boolean(this.scriptKey);
  }

  get scriptReceipt() {
    return this.scriptKey
      ? this.state.receipts.find((row) => row.key === this.scriptKey && row.status !== 'missing')
      : undefined;
  }

  matchesScript(command: unknown, cwd: string) {
    return typeof command === 'string' && this.scriptKey === keyFor(projectPath(cwd), command);
  }

  record(event: CheckEvent): boolean {
    const kind = this.scriptKey ? 'custom' : (commandKind(event.command) ?? event.kind);
    if (!kind) return false;
    const cwd = projectPath(event.cwd);
    const key = keyFor(cwd, event.command || 'missing:' + kind);
    if (this.scriptKey) {
      if (this.scriptKey !== key) return false;
      const previous = this.scriptReceipt;
      if (
        previous &&
        (previous.status !== 'pending' || event.status === 'missing' || event.status === 'pending')
      )
        return false;
    }
    const status = event.status === 'passed' && event.exitCode !== 0 ? 'failed' : event.status;
    const receipt: ProjectReceipt = {
      key,
      inProject: cwd === this.state.cwd,
      kind,
      status,
      label: this.scriptKey ? '指定脚本' : labels[kind],
      exitCode: event.exitCode,
      durationMs: event.durationMs,
      detail: event.detail
    };
    const receipts = this.state.receipts;
    const index = receipts.findIndex((row) => row.key === key);
    if (index >= 0) receipts[index] = receipt;
    else receipts.push(receipt);
    if (event.command)
      this.state.receipts = receipts.filter(
        (row) => row.key !== keyFor(cwd, 'missing:' + kind) && row.key !== keyFor(cwd, 'missing:custom')
      );
    return true;
  }

  invalidate() {
    for (const receipt of this.state.receipts) {
      if (receipt.status === 'passed') {
        receipt.status = 'stale';
        receipt.detail = '验收后文件又有改动，需要重新检查。';
      }
    }
  }

  rows(): ProjectCheck[] {
    const receipts = this.state.receipts;
    const rows: ProjectCheck[] = receipts.map(({ label, status, exitCode, durationMs, detail }) => ({
      label,
      status,
      exitCode,
      durationMs,
      detail
    }));
    for (const { kind, key } of this.required) {
      if (
        receipts.some(
          (row) => row.inProject && row.kind === kind && (!key || row.key === key || row.status === 'missing')
        )
      )
        continue;
      rows.push({
        label: key && key === this.scriptKey ? '指定脚本' : labels[kind],
        status: 'missing',
        detail: key ? '还未在原项目执行指定命令。' : '还未取得原项目的检查结果。'
      });
    }
    return rows;
  }
}
