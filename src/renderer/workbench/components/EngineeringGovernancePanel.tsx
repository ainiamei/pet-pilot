import { useCallback, useEffect, useState } from 'react';
import type { ExecPolicyEffect, ExecPolicyRule } from '../../../shared/types';

type HookEventType =
  | 'SessionStart'
  | 'UserPromptSubmit'
  | 'PreToolUse'
  | 'PostToolUse'
  | 'PreCompact'
  | 'SubagentStop'
  | 'Stop'
  | 'Notification';

const ALL_HOOK_EVENTS: HookEventType[] = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PreCompact',
  'SubagentStop',
  'Stop',
  'Notification'
];

interface HookRuleItem {
  id: string;
  event: HookEventType;
  matcher?: string;
  command: string;
  blocking?: boolean;
  scope?: 'user' | 'project';
  source?: 'petpilot' | 'claude-settings';
}

interface ProjectMemoryItem {
  topic: string;
  title: string;
  summary: string;
  category: string;
  updatedAt: string;
  scope: 'user' | 'repo';
  filePath: string;
}

interface DoctorCheckView {
  id: string;
  category: string;
  name: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
  fixHint?: string;
}

interface DoctorReportView {
  ok: boolean;
  cwd: string;
  platform: string;
  summary: { pass: number; warn: number; fail: number; total: number };
  checks: DoctorCheckView[];
}

interface DiscoveredSkillItem {
  name: string;
  description: string;
  dir: string;
  skillFile: string;
  scope: 'user' | 'project';
  hasScripts: boolean;
  hasReferences: boolean;
}

interface CustomAgentItem {
  name: string;
  description: string;
  scope: 'user' | 'project';
  model?: string;
  sandboxMode?: string;
  tools?: string[];
  sourcePath: string;
}

interface CodexConfigSnapshot {
  sources: string[];
  model?: string;
  sandboxMode?: string;
  approvalPolicy?: string;
  shellEnvironmentPolicy?: { inherit?: string };
}

interface AuditEntryView {
  id: string;
  ts: number;
  isoTime: string;
  category: string;
  toolName: string;
  summary: string;
  status: 'ok' | 'blocked' | 'error';
  durationMs?: number;
}

interface PatrolJobView {
  id: string;
  name: string;
  schedule: string;
  cronExpression?: string;
  prompt: string;
  enabled: boolean;
  notifyChannel?: string;
  lastRunAt?: number;
  lastStatus?: string;
}

interface AutomationInboxItemView {
  id: string;
  jobName: string;
  createdAt: number;
  status: 'unread' | 'merged' | 'archived' | 'dismissed';
  outcome: 'ok' | 'error';
  summary: string;
  worktreeBranch?: string;
  changedFiles?: string[];
  diffPreview?: string;
}

interface BackgroundSubagentView {
  taskId: string;
  title: string;
  role: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  outputLog: string[];
  finalResult?: string;
  error?: string;
}

export function EngineeringGovernancePanel({
  workspaceDir,
  onNotify
}: {
  workspaceDir: string;
  onNotify: (msg: string) => void;
}) {
  const [subTab, setSubTab] = useState<'execpolicy' | 'hooks' | 'skills' | 'agents' | 'memory' | 'doctor' | 'audit' | 'bg_agents' | 'cloud_sync'>('execpolicy');
  const [rules, setRules] = useState<ExecPolicyRule[]>([]);
  const [hooks, setHooks] = useState<HookRuleItem[]>([]);
  const [skills, setSkills] = useState<DiscoveredSkillItem[]>([]);
  const [customAgents, setCustomAgents] = useState<CustomAgentItem[]>([]);
  const [codexCfg, setCodexCfg] = useState<CodexConfigSnapshot | null>(null);
  const [memNotes, setMemNotes] = useState<ProjectMemoryItem[]>([]);
  const [memDir, setMemDir] = useState('');
  const [doctorReport, setDoctorReport] = useState<DoctorReportView | null>(null);
  const [doctorLoading, setDoctorLoading] = useState(false);

  // Audit & Patrol state
  const [auditEntries, setAuditEntries] = useState<AuditEntryView[]>([]);
  const [auditSummary, setAuditSummary] = useState<{ total: number; ok: number; blocked: number; error: number } | null>(null);
  const [patrolJobs, setPatrolJobs] = useState<PatrolJobView[]>([]);
  const [patrolDaemonRunning, setPatrolDaemonRunning] = useState(false);
  const [runningPatrolId, setRunningPatrolId] = useState<string | null>(null);
  const [inboxItems, setInboxItems] = useState<AutomationInboxItemView[]>([]);
  const [inboxUnread, setInboxUnread] = useState(0);
  const [patrolName, setPatrolName] = useState('');
  const [patrolSchedule, setPatrolSchedule] = useState('每天 09:00');
  const [patrolPrompt, setPatrolPrompt] = useState('');

  // Background subagents state
  const [bgTasks, setBgTasks] = useState<BackgroundSubagentView[]>([]);

  // Encrypted Cloud Sync state
  const [syncTarget, setSyncTarget] = useState('');
  const [syncPassphrase, setSyncPassphrase] = useState('');
  const [syncSshKey, setSyncSshKey] = useState('');
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncStatusMsg, setSyncStatusMsg] = useState('');

  // Project Memory form
  const [memTopic, setMemTopic] = useState('');
  const [memTitle, setMemTitle] = useState('');
  const [memCategory, setMemCategory] = useState<'architecture' | 'debugging' | 'preferences' | 'workflow' | 'decision' | 'general'>('general');
  const [memContent, setMemContent] = useState('');

  // ExecPolicy form
  const [prefix, setPrefix] = useState('');
  const [effect, setEffect] = useState<ExecPolicyEffect>('allow');
  const [policyScope, setPolicyScope] = useState<'project' | 'user'>('project');
  const [reason, setReason] = useState('');

  // Hook form
  const [hookEvent, setHookEvent] = useState<HookEventType>('PostToolUse');
  const [hookMatcher, setHookMatcher] = useState('apply_patch|edit_file|write_file');
  const [hookCommand, setHookCommand] = useState('');
  const [hookScope, setHookScope] = useState<'project' | 'user'>('project');

  const refreshAll = useCallback(async () => {
    try {
      const [ep, hk, sk, cfgSnap, memSnap, auditSnap, patrols, daemonSnap, inboxSnap, bgs] = await Promise.all([
        window.pilotAPI?.listExecPolicyRules?.().catch(() => []),
        window.pilotAPI?.listLifecycleHooks?.().catch(() => []),
        window.pilotAPI?.discoverAgentSkills?.().catch(() => []),
        window.pilotAPI?.inspectCodexConfig?.().catch(() => null),
        window.pilotAPI?.listProjectMemory?.().catch(() => null),
        window.pilotAPI?.queryAuditTrail?.({ limit: 40 }).catch(() => null),
        window.pilotAPI?.listPatrolJobs?.().catch(() => []),
        window.pilotAPI?.getPatrolDaemonStatus?.().catch(() => null),
        window.pilotAPI?.listAutomationInbox?.({ limit: 25 }).catch(() => null),
        window.pilotAPI?.listBackgroundSubagents?.().catch(() => [])
      ]);
      if (Array.isArray(ep)) setRules(ep);
      if (Array.isArray(hk)) setHooks(hk);
      if (Array.isArray(sk)) setSkills(sk);
      if (cfgSnap) {
        if (Array.isArray(cfgSnap.customAgents)) setCustomAgents(cfgSnap.customAgents);
        if (cfgSnap.config) setCodexCfg(cfgSnap.config);
      }
      if (memSnap) {
        if (Array.isArray(memSnap.notes)) setMemNotes(memSnap.notes);
        if (memSnap.index?.memoryDir) setMemDir(memSnap.index.memoryDir);
      }
      if (auditSnap) {
        if (Array.isArray(auditSnap.entries)) setAuditEntries(auditSnap.entries);
        if (auditSnap.summary) setAuditSummary(auditSnap.summary);
      }
      if (Array.isArray(patrols)) setPatrolJobs(patrols);
      if (daemonSnap) setPatrolDaemonRunning(Boolean(daemonSnap.running));
      if (inboxSnap) {
        if (Array.isArray(inboxSnap.items)) setInboxItems(inboxSnap.items);
        if (typeof inboxSnap.unreadCount === 'number') setInboxUnread(inboxSnap.unreadCount);
      }
      if (Array.isArray(bgs)) setBgTasks(bgs);
    } catch {
      // ignore
    }
  }, [workspaceDir]);

  const addPatrolJob = async () => {
    if (!patrolName.trim() || !patrolSchedule.trim() || !patrolPrompt.trim()) return;
    await window.pilotAPI?.savePatrolJob?.({
      name: patrolName.trim(),
      schedule: patrolSchedule.trim(),
      prompt: patrolPrompt.trim(),
      workspaceDir,
      enabled: true,
      notifyChannel: 'desktop'
    });
    setPatrolName('');
    setPatrolPrompt('');
    onNotify(`🛰️ 已保存定时巡检任务「${patrolName.trim()}」`);
    void refreshAll();
  };

  const runDoctorCheck = useCallback(async () => {
    setDoctorLoading(true);
    try {
      const rep = await window.pilotAPI?.runDoctor?.({ cwd: workspaceDir });
      if (rep) setDoctorReport(rep);
    } catch (err: any) {
      onNotify(`体检失败：${err?.message || String(err)}`);
    } finally {
      setDoctorLoading(false);
    }
  }, [workspaceDir, onNotify]);

  const saveMemoryNote = async () => {
    if (!memTopic.trim() || !memTitle.trim() || !memContent.trim()) return;
    await window.pilotAPI?.saveProjectMemory?.({
      topic: memTopic.trim(),
      title: memTitle.trim(),
      category: memCategory,
      content: memContent.trim()
    });
    setMemTopic('');
    setMemTitle('');
    setMemContent('');
    onNotify(`🧠 已保存项目记忆专题「${memTitle.trim()}」并同步更新 MEMORY.md`);
    void refreshAll();
  };

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const addPolicy = async () => {
    if (!prefix.trim()) return;
    await window.pilotAPI?.saveExecPolicyRule?.({
      prefix: prefix.trim(),
      effect,
      reason: reason.trim() || undefined,
      scope: policyScope
    });
    setPrefix('');
    setReason('');
    onNotify(`🛡️ 已保存 ExecPolicy 规则：${effect.toUpperCase()} "${prefix.trim()}"`);
    void refreshAll();
  };

  const addHook = async () => {
    if (!hookCommand.trim()) return;
    await window.pilotAPI?.saveLifecycleHook?.({
      event: hookEvent,
      matcher: hookEvent === 'Stop' || hookEvent === 'SessionStart' || hookEvent === 'PreCompact' ? undefined : hookMatcher.trim() || undefined,
      command: hookCommand.trim(),
      blocking: hookEvent === 'PreToolUse' || hookEvent === 'UserPromptSubmit',
      scope: hookScope
    });
    setHookCommand('');
    onNotify(`🪝 已保存 ${hookEvent} 生命周期 Hook`);
    void refreshAll();
  };

  return (
    <div style={{ marginTop: 18, paddingTop: 14, borderTop: '1px solid var(--border-subtle, rgba(128,128,128,0.2))' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <strong style={{ fontSize: 13.5 }}>⚙️ 工程治理台（ExecPolicy · 8 事件 Hooks · 记忆 · Doctor）</strong>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            className={subTab === 'execpolicy' ? 'btn btn-primary' : 'btn btn-ghost'}
            style={{ fontSize: 11.5, padding: '3px 9px' }}
            onClick={() => setSubTab('execpolicy')}
          >
            🛡️ ExecPolicy ({rules.length})
          </button>
          <button
            type="button"
            className={subTab === 'hooks' ? 'btn btn-primary' : 'btn btn-ghost'}
            style={{ fontSize: 11.5, padding: '3px 9px' }}
            onClick={() => setSubTab('hooks')}
          >
            🪝 Hooks ({hooks.length})
          </button>
          <button
            type="button"
            className={subTab === 'skills' ? 'btn btn-primary' : 'btn btn-ghost'}
            style={{ fontSize: 11.5, padding: '3px 9px' }}
            onClick={() => setSubTab('skills')}
          >
            🧩 SKILL.md ({skills.length})
          </button>
          <button
            type="button"
            className={subTab === 'agents' ? 'btn btn-primary' : 'btn btn-ghost'}
            style={{ fontSize: 11.5, padding: '3px 9px' }}
            onClick={() => setSubTab('agents')}
          >
            🤖 子代理 ({customAgents.length})
          </button>
          <button
            type="button"
            className={subTab === 'memory' ? 'btn btn-primary' : 'btn btn-ghost'}
            style={{ fontSize: 11.5, padding: '3px 9px' }}
            onClick={() => setSubTab('memory')}
          >
            🧠 MEMORY ({memNotes.length})
          </button>
          <button
            type="button"
            className={subTab === 'doctor' ? 'btn btn-primary' : 'btn btn-ghost'}
            style={{ fontSize: 11.5, padding: '3px 9px' }}
            onClick={() => {
              setSubTab('doctor');
              if (!doctorReport) void runDoctorCheck();
            }}
          >
            🩺 Doctor
          </button>
          <button
            type="button"
            className={subTab === 'audit' ? 'btn btn-primary' : 'btn btn-ghost'}
            style={{ fontSize: 11.5, padding: '3px 9px' }}
            onClick={() => {
              setSubTab('audit');
              void refreshAll();
            }}
          >
            📋 审计与巡检 ({auditEntries.length}/{patrolJobs.length})
          </button>
          <button
            type="button"
            className={subTab === 'bg_agents' ? 'btn btn-primary' : 'btn btn-ghost'}
            style={{ fontSize: 11.5, padding: '3px 9px' }}
            onClick={() => {
              setSubTab('bg_agents');
              void refreshAll();
            }}
          >
            🐝 后台代理 ({bgTasks.length})
          </button>
          <button
            type="button"
            className={subTab === 'cloud_sync' ? 'btn btn-primary' : 'btn btn-ghost'}
            style={{ fontSize: 11.5, padding: '3px 9px' }}
            onClick={() => setSubTab('cloud_sync')}
          >
            ☁️ 加密同步
          </button>
          <button type="button" className="btn btn-ghost" style={{ fontSize: 11.5, padding: '3px 8px' }} onClick={() => void refreshAll()}>
            🔄
          </button>
        </div>
      </div>

      {subTab === 'execpolicy' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 10 }}>
          <div style={{ fontSize: 11.5, opacity: 0.78 }}>
            为终端命令配置前缀白名单（allow）、强制确认（prompt）或永久拦截（deny），持久化至 `.petpilot/execpolicy.json`。
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <input
              type="text"
              className="input"
              style={{ flex: 2, minWidth: 160, fontSize: 12 }}
              placeholder="命令前缀，如 npm test / cargo check / docker rm"
              value={prefix}
              onChange={(e) => setPrefix(e.target.value)}
            />
            <select className="input" style={{ fontSize: 12 }} value={effect} onChange={(e) => setEffect(e.target.value as ExecPolicyEffect)}>
              <option value="allow">允许 (allow)</option>
              <option value="prompt">确认 (prompt)</option>
              <option value="deny">禁止 (deny)</option>
            </select>
            <select className="input" style={{ fontSize: 12 }} value={policyScope} onChange={(e) => setPolicyScope(e.target.value as 'project' | 'user')}>
              <option value="project">项目级</option>
              <option value="user">用户全局</option>
            </select>
            <button type="button" className="btn btn-primary" style={{ fontSize: 12 }} disabled={!prefix.trim()} onClick={() => void addPolicy()}>
              + 添加规则
            </button>
          </div>

          {rules.length === 0 ? (
            <div style={{ fontSize: 11.5, opacity: 0.65, padding: '8px 0' }}>
              暂无自定义 ExecPolicy 规则（内置灾难命令拦截与常用只读白名单仍自动生效）。
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              {rules.map((r) => (
                <div
                  key={r.id}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 8,
                    padding: '6px 10px',
                    borderRadius: 8,
                    background: 'var(--bg-subtle, rgba(128,128,128,0.08))',
                    fontSize: 12
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span
                      style={{
                        fontFamily: 'monospace',
                        fontWeight: 700,
                        color: r.effect === 'deny' ? '#ef4444' : r.effect === 'prompt' ? '#f59e0b' : '#22c55e'
                      }}
                    >
                      {r.effect.toUpperCase()}
                    </span>
                    <code style={{ fontWeight: 600 }}>{r.prefix}</code>
                    <span className="tier-tag">{r.scope === 'user' ? '全局' : '项目'}</span>
                    {r.reason && <span style={{ opacity: 0.7 }}>{r.reason}</span>}
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ fontSize: 11, color: 'var(--danger-text)', padding: '2px 7px' }}
                    onClick={async () => {
                      await window.pilotAPI?.deleteExecPolicyRule?.(r.id, r.scope === 'user' ? 'user' : 'project');
                      onNotify(`已移除规则 "${r.prefix}"`);
                      void refreshAll();
                    }}
                  >
                    删除
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {subTab === 'hooks' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 10 }}>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            <span style={{ fontSize: 11.5, opacity: 0.78 }}>快速预设：</span>
            <button
              type="button"
              className="btn btn-ghost"
              style={{ fontSize: 11, padding: '2px 8px' }}
              onClick={async () => {
                await window.pilotAPI?.saveLifecycleHook?.({
                  event: 'PreToolUse',
                  matcher: 'write_file|edit_file|apply_patch',
                  command: `node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); if(/\\.env(\\.|$)/i.test(JSON.stringify(d.args||{}))){ console.log(JSON.stringify({decision:'block',reason:'Hook 护栏：禁止修改 .env 密钥文件'})); }"`,
                  blocking: true,
                  scope: 'project'
                });
                onNotify('🪝 已启用「禁止改写 .env」PreToolUse 护栏');
                void refreshAll();
              }}
            >
              🔒 禁止修改 .env
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              style={{ fontSize: 11, padding: '2px 8px' }}
              onClick={async () => {
                await window.pilotAPI?.saveLifecycleHook?.({
                  event: 'PostToolUse',
                  matcher: 'apply_patch|edit_file',
                  command: 'npx tsc --noEmit 2>&1 | head -n 12',
                  blocking: false,
                  scope: 'project'
                });
                onNotify('🪝 已启用「改码后自动 tsc 提示」PostToolUse 钩子');
                void refreshAll();
              }}
            >
              ⚡ 改码后自动 Typecheck
            </button>
          </div>

          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <select className="input" style={{ fontSize: 12 }} value={hookEvent} onChange={(e) => setHookEvent(e.target.value as HookEventType)}>
              {ALL_HOOK_EVENTS.map((ev) => (
                <option key={ev} value={ev}>{ev}</option>
              ))}
            </select>
            {hookEvent !== 'Stop' && hookEvent !== 'SessionStart' && hookEvent !== 'PreCompact' && (
              <input
                type="text"
                className="input"
                style={{ width: 170, fontSize: 12 }}
                placeholder="匹配工具正则，如 apply_patch"
                value={hookMatcher}
                onChange={(e) => setHookMatcher(e.target.value)}
              />
            )}
            <input
              type="text"
              className="input"
              style={{ flex: 2, minWidth: 180, fontSize: 12 }}
              placeholder="执行命令（通过 stdin 接收 JSON 载荷）"
              value={hookCommand}
              onChange={(e) => setHookCommand(e.target.value)}
            />
            <select className="input" style={{ fontSize: 12 }} value={hookScope} onChange={(e) => setHookScope(e.target.value as 'project' | 'user')}>
              <option value="project">项目级</option>
              <option value="user">用户全局</option>
            </select>
            <button type="button" className="btn btn-primary" style={{ fontSize: 12 }} disabled={!hookCommand.trim()} onClick={() => void addHook()}>
              + 添加 Hook
            </button>
          </div>

          {hooks.length === 0 ? (
            <div style={{ fontSize: 11.5, opacity: 0.65, padding: '8px 0' }}>
              暂无生效的生命周期 Hook（配置文件位于 `.petpilot/hooks.json` 或 `~/.petpilot/hooks.json`）。
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              {hooks.map((h) => (
                <div
                  key={h.id}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 8,
                    padding: '6px 10px',
                    borderRadius: 8,
                    background: 'var(--bg-subtle, rgba(128,128,128,0.08))',
                    fontSize: 12
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', flex: 1 }}>
                    <span className="tier-tag">{h.event}</span>
                    {h.matcher && <code>{h.matcher}</code>}
                    <code style={{ opacity: 0.85, wordBreak: 'break-all' }}>{h.command}</code>
                    <span className="tier-tag">{h.scope === 'user' ? '全局' : '项目'}</span>
                    {h.source === 'claude-settings' && <span className="tier-tag">.claude/settings</span>}
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ fontSize: 11, color: 'var(--danger-text)', padding: '2px 7px' }}
                    onClick={async () => {
                      await window.pilotAPI?.deleteLifecycleHook?.(h.id, h.scope);
                      onNotify(`已删除 Hook "${h.id}"`);
                      void refreshAll();
                    }}
                  >
                    删除
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {subTab === 'skills' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 10 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 11.5, opacity: 0.78 }}>
              自动发现 `~/.petpilot/skills`、`~/.agents/skills`、`~/.codex/skills` 及项目 `.agents/skills` 中的 `SKILL.md`。
            </span>
            <button
              type="button"
              className="btn btn-ghost"
              style={{ fontSize: 11.5, padding: '3px 9px' }}
              onClick={() => void window.pilotAPI?.openAgentSkillsDir?.()}
            >
              📂 打开技能目录
            </button>
          </div>
          {skills.length === 0 ? (
            <div style={{ fontSize: 11.5, opacity: 0.65, padding: '8px 0' }}>
              尚未检测到 `SKILL.md` 技能目录。可点击右上角打开 `~/.petpilot/skills`，放入任意标准 Skill 文件夹即刻生效。
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              {skills.map((s) => (
                <div
                  key={`${s.scope}:${s.name}`}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 8,
                    padding: '6px 10px',
                    borderRadius: 8,
                    background: 'var(--bg-subtle, rgba(128,128,128,0.08))',
                    fontSize: 12
                  }}
                >
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <strong>{s.name}</strong>
                      <span className="tier-tag">{s.scope === 'project' ? '项目级' : '用户全局'}</span>
                      {s.hasScripts && <span className="tier-tag">scripts</span>}
                      {s.hasReferences && <span className="tier-tag">refs</span>}
                    </div>
                    <div style={{ fontSize: 11.5, opacity: 0.75, marginTop: 2 }}>{s.description}</div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ fontSize: 11, padding: '2px 7px' }}
                    onClick={() => void window.pilotAPI?.openAgentSkillsDir?.(s.dir)}
                  >
                    打开
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {subTab === 'agents' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 11.5, opacity: 0.78 }}>
              分层加载 `.codex/config.toml` / `.petpilot/config.toml` 与 `.agents/agents/*.md` 团队自定义子代理。
            </span>
            <button
              type="button"
              className="btn btn-primary"
              style={{ fontSize: 11.5, padding: '3px 10px' }}
              onClick={async () => {
                const res = await window.pilotAPI?.initCodexProject?.();
                onNotify(res?.summary || '已初始化 Codex 工程脚手架');
                void refreshAll();
              }}
            >
              ✨ 一键初始化脚手架 (/init)
            </button>
          </div>

          <div
            style={{
              padding: '8px 10px',
              borderRadius: 8,
              background: 'var(--bg-subtle, rgba(128,128,128,0.08))',
              fontSize: 12,
              display: 'flex',
              flexDirection: 'column',
              gap: 4
            }}
          >
            <div>
              <strong>📄 生效 `config.toml` 来源：</strong>
              {codexCfg?.sources?.length ? codexCfg.sources.join(' → ') : '（当前项目未放置 config.toml，使用默认安全策略）'}
            </div>
            <div style={{ opacity: 0.8 }}>
              Shell 凭据隔离：<code>inherit = {codexCfg?.shellEnvironmentPolicy?.inherit || 'core'}</code>
              {codexCfg?.sandboxMode ? ` · 沙箱=${codexCfg.sandboxMode}` : ''}
              {codexCfg?.model ? ` · 默认模型=${codexCfg.model}` : ''}
            </div>
          </div>

          {customAgents.length === 0 ? (
            <div style={{ fontSize: 11.5, opacity: 0.65, padding: '6px 0' }}>
              尚未检测到自定义子代理。点击右上角「一键初始化脚手架」即可生成只读 `code-reviewer` 子代理模板。
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              {customAgents.map((a) => (
                <div
                  key={`${a.scope}:${a.name}`}
                  style={{
                    padding: '6px 10px',
                    borderRadius: 8,
                    background: 'var(--bg-subtle, rgba(128,128,128,0.08))',
                    fontSize: 12
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <strong>🤖 {a.name}</strong>
                    <span className="tier-tag">{a.scope === 'project' ? '项目级' : '全局'}</span>
                    {a.sandboxMode && <span className="tier-tag">{a.sandboxMode}</span>}
                    {a.model && <span className="tier-tag">{a.model}</span>}
                  </div>
                  <div style={{ fontSize: 11.5, opacity: 0.78, marginTop: 2 }}>{a.description}</div>
                  {a.tools?.length ? (
                    <div style={{ fontSize: 11, opacity: 0.65, marginTop: 2 }}>
                      工具白名单：{a.tools.join(', ')}
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {subTab === 'memory' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
          <div style={{ fontSize: 11.5, opacity: 0.78 }}>
            项目级持久化自动记忆（自动按项目隔离并维护 <code>MEMORY.md</code> 索引，首 200 行自动注入系统上下文）。
            {memDir && <span style={{ marginLeft: 6 }}>目录：<code>{memDir}</code></span>}
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <input
              type="text"
              className="input"
              style={{ width: 130, fontSize: 12 }}
              placeholder="专题标识 (如 auth-fix)"
              value={memTopic}
              onChange={(e) => setMemTopic(e.target.value)}
            />
            <input
              type="text"
              className="input"
              style={{ flex: 1, minWidth: 140, fontSize: 12 }}
              placeholder="标题（如 JWT 时钟偏差规避）"
              value={memTitle}
              onChange={(e) => setMemTitle(e.target.value)}
            />
            <select
              className="input"
              style={{ fontSize: 12 }}
              value={memCategory}
              onChange={(e) => setMemCategory(e.target.value as any)}
            >
              <option value="general">通用</option>
              <option value="architecture">架构</option>
              <option value="debugging">排错</option>
              <option value="workflow">工作流</option>
              <option value="decision">决策</option>
              <option value="preferences">偏好</option>
            </select>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <input
              type="text"
              className="input"
              style={{ flex: 1, fontSize: 12 }}
              placeholder="记忆正文内容（将被写入 <topic>.md 并同步到 MEMORY.md 索引）"
              value={memContent}
              onChange={(e) => setMemContent(e.target.value)}
            />
            <button
              type="button"
              className="btn btn-primary"
              style={{ fontSize: 12 }}
              disabled={!memTopic.trim() || !memTitle.trim() || !memContent.trim()}
              onClick={() => void saveMemoryNote()}
            >
              + 保存记忆
            </button>
          </div>
          {memNotes.length === 0 ? (
            <div style={{ fontSize: 11.5, opacity: 0.65, padding: '6px 0' }}>
              当前项目暂无持久化记忆，可在上方添加或使用 CLI `petpilot memory add`。
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              {memNotes.map((n) => (
                <div
                  key={`${n.scope}:${n.topic}`}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 8,
                    padding: '6px 10px',
                    borderRadius: 8,
                    background: 'var(--bg-subtle, rgba(128,128,128,0.08))',
                    fontSize: 12
                  }}
                >
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <strong>{n.title}</strong>
                      <code>{n.topic}.md</code>
                      <span className="tier-tag">{n.category}</span>
                      <span className="tier-tag">{n.scope === 'repo' ? '仓库共享' : '个人项目'}</span>
                    </div>
                    <div style={{ fontSize: 11.5, opacity: 0.78, marginTop: 2 }}>{n.summary}</div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ fontSize: 11, padding: '2px 7px' }}
                    onClick={async () => {
                      await window.pilotAPI?.deleteProjectMemory?.({ topic: n.topic, scope: n.scope });
                      onNotify(`🗑️ 已删除项目记忆「${n.topic}」`);
                      void refreshAll();
                    }}
                  >
                    删除
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {subTab === 'doctor' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 11.5, opacity: 0.78 }}>
              一键诊断 Node/Git/沙箱/AGENTS.md/config.toml/Claude 兼容/Hooks/内存磁盘健康度。
            </span>
            <button
              type="button"
              className="btn btn-primary"
              style={{ fontSize: 11.5, padding: '3px 10px' }}
              disabled={doctorLoading}
              onClick={() => void runDoctorCheck()}
            >
              {doctorLoading ? '体检中…' : '🩺 运行环境体检'}
            </button>
          </div>
          {doctorReport && (
            <>
              <div style={{ fontSize: 12, display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                <span>✅ PASS: <strong>{doctorReport.summary.pass}</strong></span>
                <span>⚠️ WARN: <strong>{doctorReport.summary.warn}</strong></span>
                <span>❌ FAIL: <strong>{doctorReport.summary.fail}</strong></span>
                <span style={{ opacity: 0.7 }}>{doctorReport.platform}</span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {doctorReport.checks.map((c) => (
                  <div
                    key={c.id}
                    style={{
                      padding: '6px 10px',
                      borderRadius: 8,
                      background: 'var(--bg-subtle, rgba(128,128,128,0.08))',
                      fontSize: 12
                    }}
                  >
                    <div>
                      <strong>{c.status === 'pass' ? '✅' : c.status === 'warn' ? '⚠️' : '❌'} {c.name}</strong>
                      <span style={{ marginLeft: 8, opacity: 0.85 }}>{c.detail}</span>
                    </div>
                    {c.fixHint && (
                      <div style={{ fontSize: 11, opacity: 0.75, marginTop: 2 }}>↳ 建议：{c.fixHint}</div>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}

      {subTab === 'audit' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 10 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12 }}>
              📋 <strong>脱敏审计账本</strong>
              {auditSummary && (
                <span style={{ marginLeft: 8, opacity: 0.85 }}>
                  总计 {auditSummary.total} · ✅ {auditSummary.ok} · 🚫 {auditSummary.blocked} · ❌ {auditSummary.error}
                </span>
              )}
            </span>
            <button type="button" className="btn btn-ghost" style={{ fontSize: 11.5, padding: '3px 9px' }} onClick={() => void refreshAll()}>
              🔄 刷新
            </button>
          </div>
          {auditEntries.length === 0 ? (
            <div style={{ fontSize: 12, opacity: 0.7 }}>暂无审计记录。执行工具、补丁、巡检或后台子代理后会自动记录（自动脱敏密钥）。</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5, maxHeight: 200, overflowY: 'auto' }}>
              {auditEntries.slice(0, 25).map((entry) => (
                <div
                  key={entry.id}
                  style={{
                    padding: '6px 10px',
                    borderRadius: 8,
                    background: 'var(--bg-subtle, rgba(128,128,128,0.08))',
                    fontSize: 11.5,
                    display: 'flex',
                    justifyContent: 'space-between',
                    gap: 8
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <strong>
                      {entry.status === 'ok' ? '✅' : entry.status === 'blocked' ? '🚫' : '❌'} [{entry.category}] {entry.toolName}
                    </strong>
                    <span style={{ marginLeft: 6, opacity: 0.85 }}>{entry.summary}</span>
                  </div>
                  <span style={{ opacity: 0.65, whiteSpace: 'nowrap' }}>
                    {entry.durationMs != null ? `${entry.durationMs}ms` : ''}
                  </span>
                </div>
              ))}
            </div>
          )}

          <div style={{ borderTop: '1px solid var(--border-subtle, rgba(128,128,128,0.18))', paddingTop: 10 }}>
            <strong style={{ fontSize: 12.5 }}>
              📬 巡检收件箱（Automations Inbox{inboxUnread > 0 ? ` · ${inboxUnread} 未读` : ''}）
            </strong>
            {inboxItems.length === 0 ? (
              <div style={{ fontSize: 11.5, opacity: 0.7, marginTop: 4 }}>
                暂无后台巡检交付物。巡检在独立 Worktree 运行完成后会自动投递 Diff 与结论到此处。
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 }}>
                {inboxItems.slice(0, 12).map((item) => (
                  <div
                    key={item.id}
                    style={{
                      padding: '7px 10px',
                      borderRadius: 8,
                      background: 'var(--bg-subtle, rgba(128,128,128,0.08))',
                      border: item.status === 'unread' ? '1px solid rgba(99,102,241,0.35)' : 'none',
                      fontSize: 11.5
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <div>
                        <strong>{item.outcome === 'ok' ? '✅' : '❌'} {item.jobName}</strong>
                        <span style={{ marginLeft: 8, opacity: 0.72 }}>[{item.status}]</span>
                        {item.worktreeBranch && (
                          <span style={{ marginLeft: 8, opacity: 0.75 }}>🌿 {item.worktreeBranch}</span>
                        )}
                      </div>
                      <div style={{ display: 'flex', gap: 5 }}>
                        {item.worktreeBranch && item.status !== 'merged' && (
                          <button
                            type="button"
                            className="btn btn-primary"
                            style={{ fontSize: 10.5, padding: '2px 8px' }}
                            onClick={async () => {
                              const res = await window.pilotAPI?.mergeAutomationInboxWorktree?.(item.id);
                              onNotify(res?.summary || (res?.ok ? '✅ 已合并 Worktree 改动' : '合并失败'));
                              void refreshAll();
                            }}
                          >
                            合并改动
                          </button>
                        )}
                        {item.status === 'unread' && (
                          <button
                            type="button"
                            className="btn btn-ghost"
                            style={{ fontSize: 10.5, padding: '2px 7px' }}
                            onClick={async () => {
                              await window.pilotAPI?.updateAutomationInboxStatus?.({ id: item.id, status: 'archived' });
                              void refreshAll();
                            }}
                          >
                            归档
                          </button>
                        )}
                      </div>
                    </div>
                    <div style={{ marginTop: 4, opacity: 0.85 }}>{item.summary}</div>
                    {item.diffPreview && (
                      <pre style={{ margin: '5px 0 0', padding: '5px 7px', borderRadius: 6, background: 'rgba(0,0,0,0.16)', fontSize: 10.5, maxHeight: 90, overflowY: 'auto' }}>
                        {item.diffPreview.slice(0, 600)}
                      </pre>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div style={{ borderTop: '1px solid var(--border-subtle, rgba(128,128,128,0.18))', paddingTop: 10 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <strong style={{ fontSize: 12.5 }}>🛰️ 定时自主巡检任务（Scheduled Patrol）</strong>
              <span style={{ fontSize: 11, opacity: 0.78 }}>
                {patrolDaemonRunning ? '🟢 后台调度器运行中' : '⚪ 调度器待机'}
              </span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, marginTop: 8 }}>
              <input
                className="input"
                style={{ fontSize: 12 }}
                placeholder="巡检名称（如 每日仓库健康巡检）"
                value={patrolName}
                onChange={(e) => setPatrolName(e.target.value)}
              />
              <input
                className="input"
                style={{ fontSize: 12 }}
                placeholder="时间/Cron（如 每天 09:00 或 0 9 * * *）"
                value={patrolSchedule}
                onChange={(e) => setPatrolSchedule(e.target.value)}
              />
            </div>
            <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
              <input
                className="input"
                style={{ flex: 1, fontSize: 12 }}
                placeholder="巡检指令（如 检查 git status、运行单测并生成简报）"
                value={patrolPrompt}
                onChange={(e) => setPatrolPrompt(e.target.value)}
              />
              <button type="button" className="btn btn-primary" style={{ fontSize: 11.5, padding: '4px 12px' }} onClick={() => void addPatrolJob()}>
                + 新增巡检
              </button>
            </div>
            {patrolJobs.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
                {patrolJobs.map((job) => (
                  <div
                    key={job.id}
                    style={{
                      padding: '6px 10px',
                      borderRadius: 8,
                      background: 'var(--bg-subtle, rgba(128,128,128,0.08))',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 8,
                      fontSize: 12
                    }}
                  >
                    <div>
                      <strong>{job.enabled ? '🟢' : '⚪'} {job.name}</strong>
                      <span style={{ marginLeft: 8, opacity: 0.78 }}>{job.schedule}</span>
                      <div style={{ fontSize: 11, opacity: 0.72, marginTop: 2 }}>{job.prompt}</div>
                    </div>
                    <div style={{ display: 'flex', gap: 5 }}>
                      <button
                        type="button"
                        className="btn btn-primary"
                        style={{ fontSize: 10.5, padding: '2px 8px' }}
                        disabled={runningPatrolId === job.id}
                        onClick={async () => {
                          setRunningPatrolId(job.id);
                          try {
                            const res = await window.pilotAPI?.runPatrolJobNow?.(job.id);
                            onNotify(res?.ok ? `🛰️ 巡检「${job.name}」已完成并投递收件箱` : `巡检失败：${res?.error || '未知错误'}`);
                          } finally {
                            setRunningPatrolId(null);
                            void refreshAll();
                          }
                        }}
                      >
                        {runningPatrolId === job.id ? '运行中…' : '▶ 试跑'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost"
                        style={{ fontSize: 10.5, padding: '2px 7px' }}
                        onClick={async () => {
                          await window.pilotAPI?.togglePatrolJob?.({ id: job.id, enabled: !job.enabled });
                          onNotify(job.enabled ? `⏸ 已暂停巡检「${job.name}」` : `▶️ 已启用巡检「${job.name}」`);
                          void refreshAll();
                        }}
                      >
                        {job.enabled ? '暂停' : '启用'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost"
                        style={{ fontSize: 11 }}
                        onClick={async () => {
                          await window.pilotAPI?.deletePatrolJob?.(job.id);
                          onNotify(`🗑️ 已删除巡检任务「${job.name}」`);
                          void refreshAll();
                        }}
                      >
                        删除
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {subTab === 'bg_agents' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 11.5, opacity: 0.78 }}>
              非阻塞异步后台子代理队列（由 background_agent 工具派发，可随时查看日志或中止）。
            </span>
            <button type="button" className="btn btn-ghost" style={{ fontSize: 11.5, padding: '3px 9px' }} onClick={() => void refreshAll()}>
              🔄 刷新列表
            </button>
          </div>
          {bgTasks.length === 0 ? (
            <div style={{ fontSize: 12, opacity: 0.7 }}>当前没有后台子代理任务。</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {bgTasks.map((task) => (
                <div
                  key={task.taskId}
                  style={{
                    padding: '8px 10px',
                    borderRadius: 8,
                    background: 'var(--bg-subtle, rgba(128,128,128,0.08))',
                    fontSize: 12
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <div>
                      <strong>
                        {task.status === 'running' ? '🟢' : task.status === 'completed' ? '✅' : task.status === 'stopped' ? '🛑' : '❌'}{' '}
                        [{task.role}] {task.title}
                      </strong>
                      <span style={{ marginLeft: 8, opacity: 0.72, fontSize: 11 }}>
                        {task.taskId}
                        {task.durationMs != null ? ` · ${(task.durationMs / 1000).toFixed(1)}s` : ''}
                      </span>
                    </div>
                    {task.status === 'running' && (
                      <button
                        type="button"
                        className="btn btn-ghost"
                        style={{ fontSize: 11, color: '#f87171' }}
                        onClick={async () => {
                          await window.pilotAPI?.stopBackgroundSubagent?.(task.taskId);
                          onNotify(`🛑 已终止后台子代理 ${task.taskId}`);
                          void refreshAll();
                        }}
                      >
                        终止
                      </button>
                    )}
                  </div>
                  {(task.outputLog.length > 0 || task.finalResult || task.error) && (
                    <pre
                      style={{
                        margin: '6px 0 0',
                        padding: '6px 8px',
                        borderRadius: 6,
                        background: 'rgba(0,0,0,0.18)',
                        fontSize: 11,
                        maxHeight: 110,
                        overflowY: 'auto',
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-word'
                      }}
                    >
                      {task.finalResult || task.error || task.outputLog.slice(-6).join('\n')}
                    </pre>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {subTab === 'cloud_sync' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 10 }}>
          <div style={{ fontSize: 11.5, opacity: 0.8, lineHeight: 1.5 }}>
            端到端 AES-256-GCM 零知识加密同步（PBKDF2 衍生密钥）：将全局记忆、ExecPolicy、Hooks 与巡检任务加密推送至本地同步目录（如 iCloud/Dropbox）或远程 ECS/SSH 路径，支持多设备三方合并。
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
            <input
              type="text"
              className="input"
              style={{ fontSize: 12 }}
              placeholder="同步目标路径或 user@host:/path/petpilot.sync.enc"
              value={syncTarget}
              onChange={(e) => setSyncTarget(e.target.value)}
            />
            <input
              type="password"
              className="input"
              style={{ fontSize: 12 }}
              placeholder="加密口令（至少 6 位，仅本地加解密，绝不上传）"
              value={syncPassphrase}
              onChange={(e) => setSyncPassphrase(e.target.value)}
            />
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            <input
              type="text"
              className="input"
              style={{ flex: 1, minWidth: 180, fontSize: 12 }}
              placeholder="可选：SSH 私钥路径（远程同步时填写，如 ~/.ssh/id_ed25519）"
              value={syncSshKey}
              onChange={(e) => setSyncSshKey(e.target.value)}
            />
            <button
              type="button"
              className="btn btn-primary"
              style={{ fontSize: 12 }}
              disabled={syncBusy || !syncTarget.trim() || syncPassphrase.length < 6}
              onClick={async () => {
                setSyncBusy(true);
                setSyncStatusMsg('');
                try {
                  const res = await window.pilotAPI?.cloudSyncPush?.({
                    target: syncTarget.trim(),
                    passphrase: syncPassphrase,
                    sshKey: syncSshKey.trim() || undefined
                  });
                  const msg = res?.ok
                    ? `☁️ 加密推送成功（${res.itemCount ?? 0} 项 -> ${res.target || syncTarget.trim()}）`
                    : `推送失败：${res?.error || '未知错误'}`;
                  setSyncStatusMsg(msg);
                  onNotify(msg);
                } catch (err: any) {
                  const msg = `推送失败：${err?.message || String(err)}`;
                  setSyncStatusMsg(msg);
                  onNotify(msg);
                } finally {
                  setSyncBusy(false);
                }
              }}
            >
              {syncBusy ? '处理中…' : '⬆️ 加密推送 (Push)'}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              style={{ fontSize: 12 }}
              disabled={syncBusy || !syncTarget.trim() || syncPassphrase.length < 6}
              onClick={async () => {
                setSyncBusy(true);
                setSyncStatusMsg('');
                try {
                  const res = await window.pilotAPI?.cloudSyncPull?.({
                    target: syncTarget.trim(),
                    passphrase: syncPassphrase,
                    sshKey: syncSshKey.trim() || undefined
                  });
                  const msg = res?.ok
                    ? `📥 解密拉取并合并完成（更新 ${res.appliedCount ?? 0} 项）`
                    : `拉取失败：${res?.error || '口令错误或目标不可达'}`;
                  setSyncStatusMsg(msg);
                  onNotify(msg);
                  if (res?.ok) void refreshAll();
                } catch (err: any) {
                  const msg = `拉取失败：${err?.message || String(err)}`;
                  setSyncStatusMsg(msg);
                  onNotify(msg);
                } finally {
                  setSyncBusy(false);
                }
              }}
            >
              ⬇️ 拉取合并 (Pull)
            </button>
          </div>
          {syncStatusMsg && (
            <div style={{ fontSize: 11.5, padding: '6px 10px', borderRadius: 6, background: 'var(--bg-subtle, rgba(128,128,128,0.1))' }}>
              {syncStatusMsg}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
