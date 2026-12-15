import * as fs from 'node:fs';
import * as path from 'node:path';

export interface CiWorkflowScaffoldOptions {
  force?: boolean;
  nodeVersion?: string;
}

export interface CiWorkflowScaffoldResult {
  ok: boolean;
  created: string[];
  skipped: string[];
  summary: string;
}

/**
 * Generates `.github/workflows/petpilot-review.yml`:
 * Automated Codex-style P0–P3 structured PR diff reviewer triggered on PR open/sync
 * or `@petpilot review` issue comments with least-privilege GitHub token permissions.
 */
export function buildGitHubReviewWorkflowYaml(opts?: { nodeVersion?: string }): string {
  const nodeVer = opts?.nodeVersion || '22';
  return [
    'name: PetPilot PR Review',
    '',
    'on:',
    '  pull_request:',
    '    types: [opened, synchronize, reopened]',
    '  issue_comment:',
    '    types: [created]',
    '',
    'permissions:',
    '  contents: read',
    '  pull-requests: write',
    '',
    'jobs:',
    '  petpilot-review:',
    "    if: >-",
    "      github.event_name == 'pull_request' ||",
    "      (github.event.issue.pull_request && contains(github.event.comment.body, '@petpilot review'))",
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - name: Checkout repository',
    '        uses: actions/checkout@v4',
    '        with:',
    '          fetch-depth: 0',
    '',
    '      - name: Setup Node.js',
    '        uses: actions/setup-node@v4',
    '        with:',
    `          node-version: '${nodeVer}'`,
    '',
    '      - name: Run PetPilot Structured P0-P3 Review',
    '        env:',
    '          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}',
    '          PR_NUMBER: ${{ github.event.pull_request.number || github.event.issue.number }}',
    '        run: |',
    '          npx --yes petpilot review --post-pr "$PR_NUMBER"',
    ''
  ].join('\n');
}

/**
 * Generates `.github/workflows/petpilot-ci-fix.yml`:
 * Comment-triggered (`@petpilot fix`) and manual CI failure triage & self-heal workflow
 * restricted to trusted repository maintainers (`OWNER` / `MEMBER` / `COLLABORATOR`).
 */
export function buildGitHubCiFixWorkflowYaml(opts?: { nodeVersion?: string }): string {
  const nodeVer = opts?.nodeVersion || '22';
  return [
    'name: PetPilot CI Self-Heal',
    '',
    'on:',
    '  issue_comment:',
    '    types: [created]',
    '  workflow_dispatch:',
    '    inputs:',
    '      pr_number:',
    '        description: "Pull Request number to triage and fix"',
    '        required: true',
    '        type: string',
    '',
    'permissions:',
    '  contents: write',
    '  pull-requests: write',
    '  actions: read',
    '',
    'jobs:',
    '  petpilot-pr-fix:',
    '    if: >-',
    "      github.event_name == 'workflow_dispatch' ||",
    "      (github.event.issue.pull_request && contains(github.event.comment.body, '@petpilot fix') &&",
    "      contains(fromJSON('[\"OWNER\",\"MEMBER\",\"COLLABORATOR\"]'), github.event.comment.author_association))",
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - name: Checkout repository',
    '        uses: actions/checkout@v4',
    '        with:',
    '          fetch-depth: 0',
    '',
    '      - name: Setup Node.js',
    '        uses: actions/setup-node@v4',
    '        with:',
    `          node-version: '${nodeVer}'`,
    '',
    '      - name: Triage CI Failure & Apply Verified Fix',
    '        env:',
    '          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}',
    '          OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}',
    '          OPENAI_BASE_URL: ${{ vars.OPENAI_BASE_URL || \'https://api.openai.com/v1\' }}',
    '          OPENAI_MODEL: ${{ vars.OPENAI_MODEL || \'gpt-5-codex\' }}',
    '          PR_NUMBER: ${{ inputs.pr_number || github.event.issue.number }}',
    '        run: |',
    '          gh pr checkout "$PR_NUMBER"',
    '          npx --yes petpilot pr-fix --pr "$PR_NUMBER"',
    ''
  ].join('\n');
}

export function scaffoldGitHubCiWorkflows(
  workspaceDir: string,
  opts: CiWorkflowScaffoldOptions = {}
): CiWorkflowScaffoldResult {
  const root = path.resolve(workspaceDir || process.cwd());
  const targets = [
    {
      rel: '.github/workflows/petpilot-review.yml',
      content: buildGitHubReviewWorkflowYaml({ nodeVersion: opts.nodeVersion })
    },
    {
      rel: '.github/workflows/petpilot-ci-fix.yml',
      content: buildGitHubCiFixWorkflowYaml({ nodeVersion: opts.nodeVersion })
    }
  ];

  const created: string[] = [];
  const skipped: string[] = [];
  for (const t of targets) {
    const abs = path.join(root, t.rel);
    if (!opts.force && fs.existsSync(abs)) {
      skipped.push(t.rel);
      continue;
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, t.content, 'utf-8');
    created.push(t.rel);
  }

  return {
    ok: true,
    created,
    skipped,
    summary: created.length
      ? `✅ 已生成 GitHub Actions CI 工作流：${created.join(', ')}`
      : `ℹ️ CI 工作流已存在（${skipped.join(', ')}），如需覆盖请传 --force。`
  };
}
