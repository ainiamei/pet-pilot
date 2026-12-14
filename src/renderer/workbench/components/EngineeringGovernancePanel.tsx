import { useCallback, useEffect, useState } from 'react';
import type { ExecPolicyEffect, ExecPolicyRule } from '../../../shared/types';

interface HookRuleItem {
  id: string;
  event: 'PreToolUse' | 'PostToolUse' | 'Stop';
  matcher?: string;
  command: string;
  blocking?: boolean;
  scope?: 'user' | 'project';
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

export function EngineeringGovernancePanel({
  workspaceDir,
  onNotify
}: {
  workspaceDir: string;
  onNotify: (msg: string) => void;
}) {
  const [subTab, setSubTab] = useState<'execpolicy' | 'hooks' | 'skills'>('execpolicy');
  const [rules, setRules] = useState<ExecPolicyRule[]>([]);
  const [hooks, setHooks] = useState<HookRuleItem[]>([]);
  const [skills, setSkills] = useState<DiscoveredSkillItem[]>([]);

  // ExecPolicy form
  const [prefix, setPrefix] = useState('');
  const [effect, setEffect] = useState<ExecPolicyEffect>('allow');
  const [policyScope, setPolicyScope] = useState<'project' | 'user'>('project');
  const [reason, setReason] = useState('');

  // Hook form
  const [hookEvent, setHookEvent] = useState<'PreToolUse' | 'PostToolUse' | 'Stop'>('PostToolUse');
  const [hookMatcher, setHookMatcher] = useState('apply_patch|edit_file|write_file');
  const [hookCommand, setHookCommand] = useState('');
  const [hookScope, setHookScope] = useState<'project' | 'user'>('project');

  const refreshAll = useCallback(async () => {
    try {
      const [ep, hk, sk] = await Promise.all([
        window.pilotAPI?.listExecPolicyRules?.().catch(() => []),
        window.pilotAPI?.listLifecycleHooks?.().catch(() => []),
        window.pilotAPI?.discoverAgentSkills?.().catch(() => [])
      ]);
      if (Array.isArray(ep)) setRules(ep);
      if (Array.isArray(hk)) setHooks(hk);
      if (Array.isArray(sk)) setSkills(sk);
    } catch {
      // ignore
    }
  }, [workspaceDir]);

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
      matcher: hookEvent === 'Stop' ? undefined : hookMatcher.trim() || undefined,
      command: hookCommand.trim(),
      blocking: hookEvent === 'PreToolUse',
      scope: hookScope
    });
    setHookCommand('');
    onNotify(`🪝 已保存 ${hookEvent} 生命周期 Hook`);
    void refreshAll();
  };

  return (
    <div style={{ marginTop: 18, paddingTop: 14, borderTop: '1px solid var(--border-subtle, rgba(128,128,128,0.2))' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <strong style={{ fontSize: 13.5 }}>⚙️ 工程治理台（ExecPolicy · Hooks · SKILL.md）</strong>
        <div style={{ display: 'flex', gap: 6 }}>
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
            <select className="input" style={{ fontSize: 12 }} value={hookEvent} onChange={(e) => setHookEvent(e.target.value as any)}>
              <option value="PreToolUse">PreToolUse</option>
              <option value="PostToolUse">PostToolUse</option>
              <option value="Stop">Stop</option>
            </select>
            {hookEvent !== 'Stop' && (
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
    </div>
  );
}
