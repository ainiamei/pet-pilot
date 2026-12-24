export interface DiscoveredSkillItem {
  name: string;
  description: string;
  dir: string;
  skillFile: string;
  scope: 'user' | 'project';
  hasScripts: boolean;
  hasReferences: boolean;
}

export interface CustomAgentItem {
  name: string;
  description: string;
  scope: 'user' | 'project';
  model?: string;
  sandboxMode?: string;
  tools?: string[];
  sourcePath: string;
}

export interface CodexConfigSnapshot {
  sources: string[];
  model?: string;
  sandboxMode?: string;
  approvalPolicy?: string;
  shellEnvironmentPolicy?: { inherit?: string };
}

export function GovernanceSkillsTab({ skills }: { skills: DiscoveredSkillItem[] }) {
  return (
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
  );
}

export function GovernanceAgentsTab({
  codexCfg,
  customAgents,
  onNotify,
  onRefresh
}: {
  codexCfg: CodexConfigSnapshot | null;
  customAgents: CustomAgentItem[];
  onNotify: (msg: string) => void;
  onRefresh: () => void;
}) {
  return (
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
            onRefresh();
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
  );
}
