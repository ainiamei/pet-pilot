import * as fs from 'node:fs';
import * as path from 'node:path';
import { scaffoldGitHubCiWorkflows } from './ciWorkflowGenerator';
import { buildWorkspaceRepoMap } from './projectContext';

export interface ProjectScaffoldResult {
  ok: boolean;
  workspaceDir: string;
  stacks: string[];
  created: string[];
  skipped: string[];
  summary: string;
}

/**
 * Generates tailored Codex/PetPilot engineering governance scaffolding for any repository:
 * - `AGENTS.md`: auto-populated with detected tech stack, verification commands, and repo structure
 * - `.petpilot/config.toml`: safe defaults (`workspace-write`, `on-request`, `shell_environment_policy.inherit = "core"`)
 * - `.agents/agents/code-reviewer.md`: starter read-only PR/diff reviewer custom subagent
 *
 * Non-destructive by default (skips existing files unless `force: true`).
 */
export function scaffoldCodexProject(
  workspaceDir: string,
  opts?: { force?: boolean; includeCi?: boolean }
): ProjectScaffoldResult {
  const root = path.resolve(workspaceDir || process.cwd());
  if (!fs.existsSync(root)) {
    return {
      ok: false,
      workspaceDir: root,
      stacks: [],
      created: [],
      skipped: [],
      summary: `目录不存在：${root}`
    };
  }

  const force = Boolean(opts?.force);
  const map = buildWorkspaceRepoMap(root, root);
  const projectName = path.basename(root);

  const verifyLines: string[] = [];
  if (map.typecheckCmd) verifyLines.push(`- 类型检查：\`${map.typecheckCmd}\``);
  if (map.lintCmd) verifyLines.push(`- 代码规范：\`${map.lintCmd}\``);
  if (map.buildCmd) verifyLines.push(`- 生产构建：\`${map.buildCmd}\``);
  if (map.testCmd) verifyLines.push(`- 自动化测试：\`${map.testCmd}\``);
  if (verifyLines.length === 0) {
    verifyLines.push('- 请在此补充项目的构建与测试命令（如 `npm test` / `pytest` / `go test ./...`）');
  }

  const agentsMd = [
    `# ${projectName} — AGENTS.md`,
    '',
    '> 由 PetPilot `/init` 自动扫描生成，可自由补充团队规范并提交至 Git 仓库共享。',
    '',
    '## 技术栈与目录结构',
    `- **检测技术栈**：${map.stacks.length ? map.stacks.join(' / ') : '通用项目'}`,
    map.treeSummary.length ? `- **核心目录**：${map.treeSummary.slice(0, 12).join(' · ')}` : '',
    '',
    '## 改动后必须运行的验证命令',
    ...verifyLines,
    '',
    '## 编码与安全约束',
    '- 优先使用 `apply_patch` 做最小化、原子级文件改动，避免顺手重构无关代码。',
    '- 修改完成后务必执行 `code_diagnostics` 或 `verify_project` 确认零回归，再交付结论。',
    '- 禁止在代码或日志中硬编码任何 API Key、Token、密码或私钥。',
    ''
  ]
    .filter((l, idx, arr) => !(l === '' && arr[idx - 1] === ''))
    .join('\n');

  const configToml = [
    '# PetPilot / Codex 项目级分层配置（覆盖用户全局配置）',
    'approval_policy = "on-request"',
    'sandbox_mode = "workspace-write"',
    'model_reasoning_effort = "medium"',
    '',
    '[sandbox_workspace_write]',
    'network_access = false',
    '',
    '[shell_environment_policy]',
    '# 默认剥离宿主机 *API_KEY* / *SECRET* / *TOKEN* / AWS_* / DATABASE_URL 等高危凭据变量',
    'inherit = "core"',
    ''
  ].join('\n');

  const reviewerAgentMd = [
    '---',
    'name: code-reviewer',
    'description: 只读代码审阅专家，检查 P0 安全漏洞、边界条件 Bug 与测试覆盖缺口',
    'sandbox_mode: read-only',
    'reasoning_effort: high',
    'max_rounds: 6',
    'tools:',
    '  - read_file',
    '  - grep_search',
    '  - code_symbols',
    '  - code_diagnostics',
    '  - git_ops',
    '  - verify_project',
    '---',
    '你是团队的只读代码审阅专家。',
    '1. 使用 `git_ops` / `verify_project(action="review_diff")` 检视全部改动。',
    '2. 按 P0（阻断/安全漏洞）、P1（逻辑/边界缺陷）、P2（可维护性）分级输出具体文件与行号建议。',
    '3. 不要直接修改文件，仅给出清晰可执行的修复建议。',
    ''
  ].join('\n');

  const targets: Array<{ rel: string; content: string }> = [
    { rel: 'AGENTS.md', content: agentsMd },
    { rel: path.join('.petpilot', 'config.toml'), content: configToml },
    { rel: path.join('.agents', 'agents', 'code-reviewer.md'), content: reviewerAgentMd }
  ];

  const created: string[] = [];
  const skipped: string[] = [];

  for (const item of targets) {
    const full = path.join(root, item.rel);
    const relPosix = item.rel.split(path.sep).join('/');
    if (!force && fs.existsSync(full)) {
      skipped.push(relPosix);
      continue;
    }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, item.content, 'utf-8');
    created.push(relPosix);
  }

  if (opts?.includeCi) {
    const ciRes = scaffoldGitHubCiWorkflows(root, { force });
    created.push(...ciRes.created);
    skipped.push(...ciRes.skipped);
  }

  const summary =
    created.length > 0
      ? `✅ 已为「${projectName}」初始化 Codex 工程脚手架：创建 ${created.join(', ')}${
          skipped.length ? `（已存在跳过：${skipped.join(', ')}）` : ''
        }`
      : `ℹ️ 所有工程脚手架文件均已存在（${skipped.join(', ')}），如需覆盖请传入 --force。`;

  return {
    ok: true,
    workspaceDir: root,
    stacks: map.stacks,
    created,
    skipped,
    summary
  };
}
