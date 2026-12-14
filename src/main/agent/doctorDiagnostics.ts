import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { discoverAgentSkills } from './agentSkillsLoader';
import { discoverClaudeSlashCommands, loadClaudePermissionRules } from './claudeCompatLoader';
import { loadLayeredCodexConfig } from './codexConfigToml';
import { discoverCustomAgents } from './customAgentsLoader';
import { loadLifecycleHooks } from './lifecycleHooks';
import { readProjectMemoryIndex } from './projectAutoMemory';
import { discoverProjectInstructions } from './projectContext';

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail';

export interface DoctorCheckItem {
  id: string;
  category: 'runtime' | 'toolchain' | 'sandbox' | 'config' | 'governance' | 'provider' | 'disk';
  name: string;
  status: DoctorCheckStatus;
  detail: string;
  fixHint?: string;
}

export interface DoctorReport {
  ok: boolean;
  cwd: string;
  platform: string;
  generatedAt: string;
  summary: { pass: number; warn: number; fail: number; total: number };
  checks: DoctorCheckItem[];
}

function probeBinary(bin: string, args: string[]): { ok: boolean; version?: string } {
  try {
    const out = execFileSync(bin, args, {
      encoding: 'utf-8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
    return { ok: true, version: out.split(/\r?\n/)[0]?.slice(0, 80) || 'ok' };
  } catch {
    return { ok: false };
  }
}

export function runPetPilotDoctor(
  cwd: string,
  opts?: { userHome?: string; env?: NodeJS.ProcessEnv }
): DoctorReport {
  const workspaceDir = path.resolve(cwd || process.cwd());
  const home = opts?.userHome || os.homedir();
  const env = opts?.env || process.env;
  const checks: DoctorCheckItem[] = [];

  // 1. Node.js runtime
  const nodeMajor = Number(process.versions.node.split('.')[0] || 0);
  checks.push({
    id: 'runtime-node',
    category: 'runtime',
    name: 'Node.js Runtime',
    status: nodeMajor >= 18 ? 'pass' : 'fail',
    detail: `v${process.versions.node} (${process.arch})`,
    fixHint: nodeMajor < 18 ? '请升级至 Node.js >= 18 LTS。' : undefined
  });

  // 2. Git CLI & Repo
  const gitBin = probeBinary('git', ['--version']);
  let isGitRepo = false;
  if (gitBin.ok) {
    try {
      const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
        cwd: workspaceDir,
        encoding: 'utf-8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'pipe']
      }).trim();
      isGitRepo = Boolean(top);
    } catch {
      isGitRepo = false;
    }
  }
  checks.push({
    id: 'toolchain-git',
    category: 'toolchain',
    name: 'Git CLI & Repository',
    status: gitBin.ok ? (isGitRepo ? 'pass' : 'warn') : 'fail',
    detail: gitBin.ok
      ? `${gitBin.version} · ${isGitRepo ? 'Git 仓库已识别' : '当前目录非 Git 仓库（/rewind 仅支持对话回溯）'}`
      : '未检测到 git 命令',
    fixHint: !gitBin.ok ? '请安装 Git（xcode-select --install）。' : undefined
  });

  // 3. Search & GitHub CLI (rg / gh)
  const rgBin = probeBinary('rg', ['--version']);
  const ghBin = probeBinary('gh', ['--version']);
  checks.push({
    id: 'toolchain-rg-gh',
    category: 'toolchain',
    name: 'Search & PR Tooling (rg / gh)',
    status: rgBin.ok || ghBin.ok ? 'pass' : 'warn',
    detail: `rg: ${rgBin.ok ? rgBin.version : '未安装（自动降级 Node 检索）'} | gh: ${ghBin.ok ? ghBin.version : '未安装（pr-fix 可用 --log）'}`
  });

  // 4. OS Sandbox Engine
  if (process.platform === 'darwin') {
    const hasSeatbelt = fs.existsSync('/usr/bin/sandbox-exec');
    checks.push({
      id: 'sandbox-os',
      category: 'sandbox',
      name: 'macOS Seatbelt Kernel Sandbox',
      status: hasSeatbelt ? 'pass' : 'warn',
      detail: hasSeatbelt ? '/usr/bin/sandbox-exec 可用（read-only / workspace-write 内核强制隔离）' : '未检测到 sandbox-exec，将使用应用层安全护栏'
    });
  } else {
    const bwrap = probeBinary('bwrap', ['--version']);
    checks.push({
      id: 'sandbox-os',
      category: 'sandbox',
      name: 'OS Sandbox Engine',
      status: bwrap.ok ? 'pass' : 'warn',
      detail: bwrap.ok ? `bubblewrap 可用 (${bwrap.version})` : '未检测到内核沙箱，当前使用应用层路径与命令策略护栏'
    });
  }

  // 5. Project Instructions (AGENTS.md / CLAUDE.md)
  const instructions = discoverProjectInstructions(workspaceDir, workspaceDir, { homeDir: home });
  checks.push({
    id: 'config-instructions',
    category: 'config',
    name: 'Project Instructions (AGENTS.md / CLAUDE.md)',
    status: instructions.files.length > 0 ? 'pass' : 'warn',
    detail:
      instructions.files.length > 0
        ? `已加载 ${instructions.files.length} 份指令文件（${instructions.files.map((f) => path.basename(f.path)).join(', ')}）`
        : '未发现 AGENTS.md / CLAUDE.md（运行 `petpilot init` 可自动生成）',
    fixHint: instructions.files.length === 0 ? '运行 `petpilot init` 一键初始化工程规范。' : undefined
  });

  // 6. Layered config.toml
  const tomlCfg = loadLayeredCodexConfig(workspaceDir, { userHome: home });
  checks.push({
    id: 'config-toml',
    category: 'config',
    name: 'Layered config.toml',
    status: tomlCfg.sources.length > 0 ? 'pass' : 'warn',
    detail:
      tomlCfg.sources.length > 0
        ? `已加载 ${tomlCfg.sources.length} 层配置（shell_env=${tomlCfg.shellEnvironmentPolicy.inherit || 'core'}）`
        : '使用默认内置配置（运行 `petpilot init` 可生成 .petpilot/config.toml）'
  });

  // 7. Claude Code Compatibility (.claude/settings.json & commands)
  const claudePerms = loadClaudePermissionRules(workspaceDir, home);
  const claudeCmds = discoverClaudeSlashCommands(workspaceDir, home);
  const permTotal = claudePerms.allow.length + claudePerms.ask.length + claudePerms.deny.length;
  checks.push({
    id: 'governance-claude-compat',
    category: 'governance',
    name: 'Claude Code Compat (.claude/settings & commands)',
    status: 'pass',
    detail: `权限规则 ${permTotal} 条（allow:${claudePerms.allow.length} / ask:${claudePerms.ask.length} / deny:${claudePerms.deny.length}）· 自定义命令 ${claudeCmds.length} 个`
  });

  // 8. Lifecycle Hooks (8 events)
  const hooks = loadLifecycleHooks(workspaceDir, { userHome: home });
  checks.push({
    id: 'governance-hooks',
    category: 'governance',
    name: 'Lifecycle Hooks (8-Event Engine)',
    status: 'pass',
    detail:
      hooks.length > 0
        ? `已挂载 ${hooks.length} 条 Hook（事件：${[...new Set(hooks.map((h) => h.event))].join(', ')}）`
        : '暂无自定义 Hook（支持 .petpilot/hooks.json 与 .claude/settings.json）'
  });

  // 9. Skills, Subagents & Project Auto-Memory
  const skills = discoverAgentSkills(workspaceDir, { userHome: home });
  const agents = discoverCustomAgents(workspaceDir, home);
  const memIdx = readProjectMemoryIndex(workspaceDir, { userHome: home });
  checks.push({
    id: 'governance-extensions',
    category: 'governance',
    name: 'Skills, Custom Subagents & Project Memory',
    status: 'pass',
    detail: `Skills: ${skills.length} | Subagents: ${agents.length} | Auto-Memory: ${memIdx.noteCount} 条 (${memIdx.memoryDir})`
  });

  // 10. Model Provider Env Readiness (never expose key values)
  const detectedProviders: string[] = [];
  if (env.OPENAI_API_KEY) detectedProviders.push('OpenAI');
  if (env.ANTHROPIC_API_KEY) detectedProviders.push('Anthropic');
  if (env.GEMINI_API_KEY || env.GOOGLE_API_KEY) detectedProviders.push('Gemini');
  if (env.PETPILOT_API_KEY || env.PETPILOT_API_BASE) detectedProviders.push('PetPilot Custom');
  checks.push({
    id: 'provider-env',
    category: 'provider',
    name: 'Model Provider Environment',
    status: detectedProviders.length > 0 ? 'pass' : 'warn',
    detail:
      detectedProviders.length > 0
        ? `已检测到环境变量配置：${detectedProviders.join(', ')}`
        : '当前 Shell 未设置云端 API Key（桌面端离线模型或 --profile 仍可正常运行）',
    fixHint:
      detectedProviders.length === 0
        ? '如需命令行直连云端，可配置 OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY 或 --profile。'
        : undefined
  });

  // 11. Disk Free Space
  try {
    const st = fs.statfsSync(workspaceDir);
    const freeGb = (Number(st.bavail) * Number(st.bsize)) / (1024 ** 3);
    const status: DoctorCheckStatus = freeGb >= 5 ? 'pass' : freeGb >= 1 ? 'warn' : 'fail';
    checks.push({
      id: 'disk-free',
      category: 'disk',
      name: 'Workspace Disk Free Space',
      status,
      detail: `${freeGb.toFixed(2)} GB 可用`,
      fixHint: status !== 'pass' ? '可用空间偏低，建议清理旧构建产物以保证沙箱与安装包构建顺畅。' : undefined
    });
  } catch {
    checks.push({
      id: 'disk-free',
      category: 'disk',
      name: 'Workspace Disk Free Space',
      status: 'warn',
      detail: '无法读取磁盘剩余空间'
    });
  }

  const summary = {
    pass: checks.filter((c) => c.status === 'pass').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
    total: checks.length
  };

  return {
    ok: summary.fail === 0,
    cwd: workspaceDir,
    platform: `${process.platform}/${process.arch}`,
    generatedAt: new Date().toISOString(),
    summary,
    checks
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const icon = (s: DoctorCheckStatus) => (s === 'pass' ? '✅' : s === 'warn' ? '⚠️' : '❌');
  const lines: string[] = [
    `🩺 PetPilot Doctor 环境健康体检（${report.cwd} · ${report.platform}）`,
    `   结果：${report.summary.pass} PASS · ${report.summary.warn} WARN · ${report.summary.fail} FAIL（共 ${report.summary.total} 项）`,
    ''
  ];
  for (const c of report.checks) {
    lines.push(`${icon(c.status)} [${c.status.toUpperCase()}] ${c.name}: ${c.detail}`);
    if (c.fixHint) lines.push(`     ↳ 建议：${c.fixHint}`);
  }
  return lines.join('\n');
}
