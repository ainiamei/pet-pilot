import React, { useState } from 'react';
import type {
  AppSettings,
  AppSkillDefinition,
  DemoRecorderState,
  SystemPermissions
} from '../../../shared/types';

const SkillsRecorderTab: React.FC<{
  settings: AppSettings;
  setSettings: (s: AppSettings) => void;
  builtinSkills: AppSkillDefinition[];
  demoState: DemoRecorderState;
  setDemoState: (st: DemoRecorderState) => void;
  permissions: SystemPermissions;
  flashBanner: (msg: string) => void;
}> = ({
  settings,
  setSettings,
  builtinSkills,
  demoState,
  setDemoState,
  permissions,
  flashBanner
}) => {
  const [demoHint, setDemoHint] = useState('');
  const [demoNoteInput, setDemoNoteInput] = useState('');
  const [replayingSkillId, setReplayingSkillId] = useState('');
  const [newSkillDraft, setNewSkillDraft] = useState({
    appName: '',
    keywords: '',
    icon: '🚀',
    playbook: ''
  });

  return (
    <div className="page-scroll">
      <div
        className="panel-card"
        style={{
          border: demoState.recording
            ? '1.5px solid #ef4444'
            : '1px solid rgba(56, 189, 248, 0.35)'
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <div>
            <h3 style={{ margin: 0 }}>
              🎬「看一遍就会」人类操作示范录制器 (Teach-by-Demonstration · Option+R)
            </h3>
            <div style={{ color: '#94a3b8', fontSize: 12, marginTop: 4 }}>
              点击「开始录制示范」后去目标软件亲手操作一遍，录制器会自动捕获窗口切换、点击的 <code>@u</code> 控件与剪贴板，结束时自动提炼为永久技能卡并附带<strong>零 Token 确定性宏重放</strong>！
            </div>
          </div>
          <div>
            {!demoState.recording ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={demoState.synthesizing}
                style={{ background: 'linear-gradient(135deg, #ef4444, #dc2626)' }}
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
            <label>本次示范的目标用途说明（可选）</label>
            <input
              type="text"
              placeholder="例如：打开企业内部 OA 系统查询今日考勤报表"
              value={demoHint}
              onChange={(e) => setDemoHint(e.target.value)}
            />
          </div>
          {demoState.recording && (
            <div className="form-field">
              <label>录制中补充步骤备注</label>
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
            <div style={{ fontSize: 12, color: '#fca5a5', fontWeight: 700, marginBottom: 4 }}>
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
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {[...builtinSkills, ...(settings.customSkills || [])].map((sk) => (
            <div
              key={sk.id}
              style={{
                background: '#0b1120',
                border: '1px solid rgba(148,163,184,0.2)',
                borderRadius: 10,
                padding: '10px 12px'
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                  <strong style={{ fontSize: 13.5 }}>
                    {sk.icon} {sk.appName}
                  </strong>
                  <span style={{ marginLeft: 8, fontSize: 11, color: '#38bdf8' }}>
                    触发词: {sk.keywords.join(' / ')}
                  </span>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  {sk.macroSteps && sk.macroSteps.length > 0 && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      style={{ padding: '3px 10px', fontSize: 11.5 }}
                      disabled={replayingSkillId === sk.id}
                      onClick={async () => {
                        setReplayingSkillId(sk.id);
                        const res = await window.pilotAPI.replaySkillMacro(sk.macroSteps);
                        setReplayingSkillId('');
                        flashBanner(
                          `▶️ 零 Token 宏重放完毕（共执行 ${res?.log?.length || 0} 步）`
                        );
                      }}
                    >
                      {replayingSkillId === sk.id ? '⏳ 重放中…' : '▶️ 零 Token 极速重放'}
                    </button>
                  )}
                  {!sk.builtin && (
                    <button
                      type="button"
                      className="link-btn"
                      style={{ color: '#fda4af' }}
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
              </div>
              <div style={{ fontSize: 12, color: '#94a3b8', marginTop: 3 }}>{sk.summary}</div>
              <pre className="semantic-pre" style={{ marginTop: 6 }}>
                {permissions.platform === 'win32' ? sk.winPlaybook : sk.macPlaybook}
              </pre>
            </div>
          ))}
        </div>
      </div>

      <div className="panel-card">
        <h3>➕ 新增自定义软件快捷键技能</h3>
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
};

export default SkillsRecorderTab;
