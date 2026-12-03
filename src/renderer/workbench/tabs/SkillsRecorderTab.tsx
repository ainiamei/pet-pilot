import type {
AppSkillDefinition
} from '../../../shared/types';
import type { WorkbenchState } from '../useWorkbenchState';

export default function SkillsRecorderTab({ model }: { model: WorkbenchState }) {
  const {
    builtinSkills, demoHint, demoNoteInput, demoState, flashBanner, isBusy, macroFeedback,
    macroParameters, newSkillDraft, permissions, replayingSkill, replaySkill, setDemoHint,
    setDemoNoteInput, setDemoState, setMacroParameters, setNewSkillDraft, setSettings, settings,
  } = model;
  if (!settings) return null;

  return (
    <div className="page-scroll">
      <div
        className="panel-card"
        style={{
          border: demoState.recording
            ? '1.5px solid var(--danger-text)'
            : '1px solid rgba(56, 189, 248, 0.35)'
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <div>
            <h3 style={{ margin: 0 }}>
              🎬「看一遍就会」人类操作示范录制器 (Teach-by-Demonstration · Option+R)
            </h3>
            <div style={{ color: 'var(--muted)', fontSize: 12, marginTop: 4 }}>
              面对冷门自研客户端，无需手写 SOP！点击「开始录制示范」后直接去目标软件亲手操作一遍，录制器会自动追踪你切换的窗口、点击的底层无障碍控件 <code>@u</code> 与剪贴板动作，结束后由大模型一键提炼为永久可复用的应用技能卡！
            </div>
          </div>
          <div>
            {!demoState.recording ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={demoState.synthesizing}
                style={{ background: 'linear-gradient(135deg, var(--danger-text), var(--danger-text))' }}
                onClick={async () => {
                  const st = await window.pilotAPI.demoStart();
                  if (st) setDemoState(st);
                }}
              >
                {demoState.synthesizing
                  ? '🧠 大模型正在提炼技能卡…'
                  : '🔴 开始录制人类操作示范 (Option+R)'}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-danger"
                onClick={async () => {
                  const res = await window.pilotAPI.demoStop(demoHint);
                  if (res?.state) setDemoState(res.state);
                  if (res?.ok && res.skill) {
                    flashBanner(`🎉 已成功提炼并保存技能卡：${res.skill.appName}`);
                    setDemoHint('');
                  } else if (res?.error) {
                    flashBanner(`⚠️ ${res.error}`);
                  }
                }}
              >
                ⏹ 结束录制并提炼技能卡 ({demoState.events.length} 步轨迹)
              </button>
            )}
          </div>
        </div>

        <div className="grid-2" style={{ marginTop: 10 }}>
          <div className="form-field">
            <label>本次示范的目标用途说明（可选，帮助大模型更精准命名与提炼）</label>
            <input
              type="text"
              placeholder="例如：打开企业内部 OA 系统查询今日考勤报表"
              value={demoHint}
              onChange={(e) => setDemoHint(e.target.value)}
            />
          </div>
          {demoState.macroStatus && <p className="macro-status">{demoState.macroStatus}</p>}
          {demoState.recording && (
            <div className="form-field">
              <label>录制中补充步骤备注（回车插入时间轴）</label>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  type="text"
                  placeholder="例如：这里按了 Cmd+F 调出搜索框"
                  value={demoNoteInput}
                  onChange={(e) => setDemoNoteInput(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={async () => {
                    if (!demoNoteInput.trim()) return;
                    const st = await window.pilotAPI.demoAddNote(demoNoteInput.trim());
                    if (st) setDemoState(st);
                    setDemoNoteInput('');
                  }}
                >
                  ＋ 记一笔
                </button>
              </div>
            </div>
          )}
        </div>

        {demoState.events.length > 0 && (
          <div style={{ marginTop: 10 }}>
            <div style={{ fontSize: 12, color: 'var(--danger-text)', fontWeight: 700, marginBottom: 4 }}>
              {demoState.recording ? '🔴 实时捕获的人类操作轨迹：' : '📋 最近一次捕获的操作轨迹：'}
            </div>
            <pre className="semantic-pre" style={{ maxHeight: 160, overflowY: 'auto' }}>
              {demoState.events
                .map(
                  (ev, idx) =>
                    `${idx + 1}. [${new Date(ev.timestamp).toLocaleTimeString()}] [${ev.app}] ${ev.detail}`
                )
                .join('\n')}
            </pre>
          </div>
        )}
      </div>

      <div className="panel-card">
        <h3>⚡ 高频国民软件「专属快捷键技能包 (App Skills)」</h3>
        <p style={{ color: 'var(--muted)', fontSize: 12, marginBottom: 12 }}>
          当指令提及对应软件名或触发词时，自动注入高手快捷键连招 SOP 并调用 <code>execute_gui_macro</code> 极速完成！
        </p>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {[...builtinSkills, ...(settings.customSkills || [])].map((sk) => (
            <div
              key={sk.id}
              style={{
                background: 'var(--canvas)',
                border: '1px solid var(--line)',
                borderRadius: 10,
                padding: '10px 12px'
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                  <strong style={{ fontSize: 13.5 }}>
                    {sk.icon} {sk.appName}
                  </strong>
                  <span style={{ marginLeft: 8, fontSize: 11, color: 'var(--accent)' }}>
                    触发词: {sk.keywords.join(' / ')}
                  </span>
                </div>
                {!sk.builtin && (
                  <button
                    type="button"
                    className="link-btn"
                    style={{ color: 'var(--danger-text)' }}
                    onClick={async () => {
                      const filtered = (settings.customSkills || []).filter((x) => x.id !== sk.id);
                      const next = await window.pilotAPI.updateSettings({ customSkills: filtered });
                      setSettings(next);
                    }}
                  >
                    删除
                  </button>
                )}
              </div>
              <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3 }}>{sk.summary}</div>
              {sk.macroSteps?.length ? (
                <div className="macro-actions">
                  <button type="button" className="btn btn-primary"
                    disabled={isBusy || demoState.recording || demoState.synthesizing || Boolean(replayingSkill) || sk.macroPlatform !== permissions.platform}
                    onClick={() => {
                      if (!sk.parameters?.length) { void replaySkill(sk); return; }
                      setMacroParameters({ id: sk.id, values: Object.fromEntries(sk.parameters.map(({ key, defaultValue }) => [key, defaultValue ?? ''])) });
                    }}>
                    {replayingSkill === sk.id ? '正在回放…' : '▶ 零 Token 极速重放'}
                  </button>
                  {replayingSkill === sk.id && (
                    <button type="button" className="btn btn-ghost" onClick={() => window.pilotAPI.stopAgentRun()}>停止</button>
                  )}
                  <span>{sk.macroSteps.length} 个动作 · {sk.macroPlatform === 'darwin' ? 'macOS' : 'Windows'}</span>
                  {macroFeedback?.id === sk.id && <span role="status">{macroFeedback.text}</span>}
                </div>
              ) : null}
              {macroParameters?.id === sk.id && <form className="macro-parameter-form" onSubmit={(event) => {
                event.preventDefault();
                void replaySkill(sk, macroParameters.values);
              }}>
                {sk.parameters?.map((parameter) => <label key={parameter.key} className="form-field">{parameter.label}
                  <input required={parameter.required} maxLength={4000} value={macroParameters.values[parameter.key] ?? ''}
                    onChange={(event) => setMacroParameters({ ...macroParameters,
                      values: { ...macroParameters.values, [parameter.key]: event.target.value } })} />
                </label>)}
                <button type="button" className="btn btn-ghost" onClick={() => setMacroParameters(undefined)}>取消</button>
                <button type="submit" className="btn btn-primary" disabled={Boolean(replayingSkill) || isBusy}>开始回放</button>
              </form>}
              <pre className="semantic-pre" style={{ marginTop: 6 }}>
                {permissions.platform === 'win32' ? sk.winPlaybook : sk.macPlaybook}
              </pre>
            </div>
          ))}
        </div>
      </div>

      <div className="panel-card">
        <h3>➕ 新增自定义软件快捷键技能（如公司内部 ERP / IM / IDE）</h3>
        <div className="grid-2">
          <div className="form-field">
            <label>软件名称</label>
            <input
              type="text"
              placeholder="如 企业微信 / Notion / Cursor"
              value={newSkillDraft.appName}
              onChange={(e) => setNewSkillDraft({ ...newSkillDraft, appName: e.target.value })}
            />
          </div>
          <div className="form-field">
            <label>自动触发关键词（逗号分隔）</label>
            <input
              type="text"
              placeholder="如 企微, wecom, 内部群"
              value={newSkillDraft.keywords}
              onChange={(e) => setNewSkillDraft({ ...newSkillDraft, keywords: e.target.value })}
            />
          </div>
        </div>
        <div className="form-field" style={{ marginTop: 8 }}>
          <label>快捷键操作 SOP 指引</label>
          <textarea
            rows={3}
            placeholder="例如：调起窗口 focus_app '企业微信' -> hotkey 'cmd+f' -> paste_text 搜索联系人 -> hotkey 'enter'"
            value={newSkillDraft.playbook}
            onChange={(e) => setNewSkillDraft({ ...newSkillDraft, playbook: e.target.value })}
          />
        </div>
        <div style={{ marginTop: 10 }}>
          <button
            type="button"
            className="btn btn-primary"
            onClick={async () => {
              if (!newSkillDraft.appName.trim() || !newSkillDraft.playbook.trim()) return;
              const created: AppSkillDefinition = {
                id: `custom_sk_${Date.now()}`,
                appName: newSkillDraft.appName.trim(),
                keywords: newSkillDraft.keywords
                  .split(/[,，]/)
                  .map((s) => s.trim())
                  .filter(Boolean),
                icon: newSkillDraft.icon || '🚀',
                summary: '用户自定义快捷键 SOP 技能包',
                macPlaybook: newSkillDraft.playbook.trim(),
                winPlaybook: newSkillDraft.playbook.trim()
              };
              const next = await window.pilotAPI.updateSettings({
                customSkills: [...(settings.customSkills || []), created]
              });
              setSettings(next);
              setNewSkillDraft({ appName: '', keywords: '', icon: '🚀', playbook: '' });
            }}
          >
            💾 保存至应用技能库
          </button>
        </div>
      </div>
    </div>
  );
}
