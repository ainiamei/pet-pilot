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

interface Requirement {
  kind: VerifyCheckKind;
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
  constructor(
    private readonly state: CheckState,
    prompt: string
  ) {
    state.cwd = projectPath(state.cwd);
    this.required = requestedChecks(prompt, state.cwd);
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

  record(event: CheckEvent) {
    const kind = commandKind(event.command) ?? event.kind;
    if (!kind) return;
    const cwd = projectPath(event.cwd);
    const key = keyFor(cwd, event.command || 'missing:' + kind);
    const status = event.status === 'passed' && event.exitCode !== 0 ? 'failed' : event.status;
    const receipt: ProjectReceipt = {
      key,
      inProject: cwd === this.state.cwd,
      kind,
      status,
      label: labels[kind],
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
        label: labels[kind],
        status: 'missing',
        detail: key ? '还未在原项目执行指定命令。' : '还未取得原项目的检查结果。'
      });
    }
    return rows;
  }
}
