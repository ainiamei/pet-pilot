import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface AgentSkillSummary {
  name: string;
  description: string;
  dir: string;
  skillFile: string;
  scope: 'user' | 'project';
  triggers: string[];
  allowedTools?: string[];
  hasScripts: boolean;
  hasReferences: boolean;
}

export interface AgentSkillDetail extends AgentSkillSummary {
  body: string;
  scripts: string[];
  references: string[];
}

function parseSimpleFrontmatter(raw: string): { meta: Record<string, string | string[]>; body: string } {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { meta: {}, body: normalized.trim() };
  }
  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx < 0) {
    return { meta: {}, body: normalized.trim() };
  }
  const yamlBlock = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 4).replace(/^\s*\n/, '').trim();
  const meta: Record<string, string | string[]> = {};
  let currentListKey: string | null = null;

  for (const line of yamlBlock.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const listItem = /^-\s+(.*)$/.exec(trimmed);
    if (listItem && currentListKey) {
      const val = listItem[1].trim().replace(/^["']|["']$/g, '');
      const arr = Array.isArray(meta[currentListKey]) ? (meta[currentListKey] as string[]) : [];
      arr.push(val);
      meta[currentListKey] = arr;
      continue;
    }

    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1].trim().toLowerCase();
    const rawVal = kv[2].trim();
    if (!rawVal) {
      meta[key] = [];
      currentListKey = key;
      continue;
    }
    currentListKey = null;
    if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      meta[key] = rawVal
        .slice(1, -1)
        .split(',')
        .map((s) => s.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean);
    } else {
      meta[key] = rawVal.replace(/^["']|["']$/g, '');
    }
  }

  return { meta, body };
}

function listSubdirFiles(dir: string, maxFiles = 20): string[] {
  if (!fs.existsSync(dir)) return [];
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.startsWith('.'))
      .slice(0, maxFiles)
      .map((e) => path.join(dir, e.name));
  } catch {
    return [];
  }
}

function scanSkillsRoot(rootDir: string, scope: 'user' | 'project'): AgentSkillSummary[] {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const out: AgentSkillSummary[] = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
    const skillDir = path.join(rootDir, ent.name);
    const skillFile = path.join(skillDir, 'SKILL.md');
    if (!fs.existsSync(skillFile)) continue;
    try {
      const stat = fs.statSync(skillFile);
      if (!stat.isFile() || stat.size > 512 * 1024) continue;
      const raw = fs.readFileSync(skillFile, 'utf-8');
      const { meta, body } = parseSimpleFrontmatter(raw);
      const name = typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : ent.name;
      const firstLine = body
        .split('\n')
        .map((l) => l.replace(/^#+\s*/, '').trim())
        .find(Boolean);
      const description =
        (typeof meta.description === 'string' && meta.description.trim()) ||
        (firstLine ? firstLine.slice(0, 180) : `Skill from ${ent.name}`);

      const rawTriggers = meta.triggers ?? meta.tags;
      const triggers = Array.isArray(rawTriggers)
        ? rawTriggers
        : typeof rawTriggers === 'string'
          ? rawTriggers.split(',').map((s) => s.trim()).filter(Boolean)
          : [];

      const rawAllowed = meta['allowed-tools'] ?? meta.allowed_tools;
      const allowedTools = Array.isArray(rawAllowed)
        ? rawAllowed
        : typeof rawAllowed === 'string'
          ? rawAllowed.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
          : undefined;

      out.push({
        name,
        description: description.slice(0, 240),
        dir: skillDir,
        skillFile,
        scope,
        triggers,
        allowedTools,
        hasScripts: listSubdirFiles(path.join(skillDir, 'scripts'), 1).length > 0,
        hasReferences: listSubdirFiles(path.join(skillDir, 'references'), 1).length > 0
      });
    } catch {
      // skip unreadable skill
    }
  }
  return out;
}

/**
 * Discovers open-standard SKILL.md agent skills across user and project directories.
 * Priority (later overrides earlier by normalized name):
 *   ~/.codex/skills -> ~/.agents/skills -> ~/.petpilot/skills
 *   -> <workspace>/.codex/skills -> <workspace>/.agents/skills -> <workspace>/.petpilot/skills
 */
export function discoverAgentSkills(
  workspaceDir: string,
  opts?: { userHome?: string }
): AgentSkillSummary[] {
  const home = opts?.userHome || os.homedir();
  const roots: Array<{ dir: string; scope: 'user' | 'project' }> = [
    { dir: path.join(home, '.codex', 'skills'), scope: 'user' },
    { dir: path.join(home, '.agents', 'skills'), scope: 'user' },
    { dir: path.join(home, '.petpilot', 'skills'), scope: 'user' }
  ];
  if (workspaceDir) {
    const resolvedWs = path.resolve(workspaceDir);
    roots.push(
      { dir: path.join(resolvedWs, '.codex', 'skills'), scope: 'project' },
      { dir: path.join(resolvedWs, '.agents', 'skills'), scope: 'project' },
      { dir: path.join(resolvedWs, '.petpilot', 'skills'), scope: 'project' }
    );
  }

  const byName = new Map<string, AgentSkillSummary>();
  for (const r of roots) {
    for (const skill of scanSkillsRoot(r.dir, r.scope)) {
      byName.set(skill.name.toLowerCase(), skill);
    }
  }
  return Array.from(byName.values());
}

/**
 * Builds a compact progressive-disclosure index block for the system prompt.
 * Only names & one-line descriptions are included until the model calls `load_skill`.
 */
export function buildAgentSkillsIndexPrompt(
  workspaceDir: string,
  opts?: { userHome?: string; maxSkills?: number }
): string {
  const skills = discoverAgentSkills(workspaceDir, opts).slice(0, opts?.maxSkills ?? 24);
  if (skills.length === 0) return '';

  const lines = skills.map((s) => {
    const tag = s.scope === 'project' ? '项目' : '全局';
    const extras = [s.hasScripts ? 'scripts' : '', s.hasReferences ? 'refs' : ''].filter(Boolean);
    const extraTag = extras.length ? ` [${extras.join('+')}]` : '';
    return `- **${s.name}** (${tag}${extraTag}): ${s.description}`;
  });

  return [
    '【🧩 可用 SKILL.md 开放技能目录（渐进式按需加载）】',
    '若当前任务命中以下技能，请先调用 `load_skill(name)` 加载完整技能规范与配套脚本路径，再严格按技能步骤执行：',
    ...lines
  ].join('\n');
}

export function loadAgentSkillBody(
  workspaceDir: string,
  skillName: string,
  opts?: { userHome?: string; maxChars?: number }
): { ok: boolean; skill?: AgentSkillDetail; text: string } {
  const target = (skillName || '').trim().toLowerCase();
  const skills = discoverAgentSkills(workspaceDir, opts);
  if (!target) {
    const listText = skills.length
      ? skills.map((s) => `- ${s.name}: ${s.description}`).join('\n')
      : '(当前工作区与全局目录下未发现 SKILL.md 技能)';
    return { ok: true, text: `可用技能列表 (${skills.length})：\n${listText}` };
  }

  const found =
    skills.find((s) => s.name.toLowerCase() === target) ||
    skills.find((s) => s.name.toLowerCase().includes(target));

  if (!found) {
    const available = skills.map((s) => s.name).join(', ') || '无';
    return { ok: false, text: `未找到名为 "${skillName}" 的 SKILL.md 技能。当前可用技能：${available}` };
  }

  const raw = fs.readFileSync(found.skillFile, 'utf-8');
  const { body } = parseSimpleFrontmatter(raw);
  const maxChars = opts?.maxChars ?? 12_000;
  const clippedBody = body.length > maxChars ? `${body.slice(0, maxChars)}\n\n...(已截断，完整文件位于 ${found.skillFile})` : body;
  const scripts = listSubdirFiles(path.join(found.dir, 'scripts'));
  const references = listSubdirFiles(path.join(found.dir, 'references'));

  const detail: AgentSkillDetail = {
    ...found,
    body: clippedBody,
    scripts,
    references
  };

  const parts = [
    `# 🧩 Skill: ${detail.name} (${detail.scope === 'project' ? '项目级' : '用户全局'})`,
    `- 技能目录：\`${detail.dir}\``,
    `- 规范文件：\`${detail.skillFile}\``,
    detail.allowedTools?.length ? `- 建议工具集：${detail.allowedTools.join(', ')}` : '',
    scripts.length ? `- 配套脚本：\n${scripts.map((p) => `  - \`${p}\``).join('\n')}` : '',
    references.length ? `- 参考文档：\n${references.map((p) => `  - \`${p}\``).join('\n')}` : '',
    '',
    clippedBody
  ].filter((v) => v !== '');

  return { ok: true, skill: detail, text: parts.join('\n') };
}
