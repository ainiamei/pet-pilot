import React, { useState } from 'react';
import type { AppSettings, ClipboardHistoryItem } from '../../../shared/types';

const PersonalHubTab: React.FC<{
  settings: AppSettings;
  setSettings: (s: AppSettings) => void;
  clipboardHistory: ClipboardHistoryItem[];
  setClipboardHistory: (items: ClipboardHistoryItem[]) => void;
  flashBanner: (msg: string) => void;
  onJumpAsk: (prompt: string) => void;
  onOpenSession: (id: string) => void;
  children?: React.ReactNode;
}> = ({
  settings,
  setSettings,
  clipboardHistory,
  setClipboardHistory,
  flashBanner,
  onJumpAsk, onOpenSession, children
}) => {
  const [todoDraft, setTodoDraft] = useState({
    title: '',
    dueInMinutes: '',
    priority: 'normal' as 'high' | 'normal' | 'low'
  });
  const [memDraft, setMemDraft] = useState({ category: 'preference', content: '' });
  const [editedMemory, setEditedMemory] = useState<{ id: string; text: string }>();
  const [memoryQuery, setMemoryQuery] = useState('');
  const [memoryHistory, setMemoryHistory] = useState(false);
  const [cronDraft, setCronDraft] = useState({ name: '', prompt: '', intervalMinutes: 30 });
  const visibleMemories = (settings.memories ?? []).filter((memory) => Boolean(memory.supersededBy) === memoryHistory &&
    memory.content.toLowerCase().includes(memoryQuery.trim().toLowerCase()));

  return (
    <div className="page-scroll">
      {children}
      <div className="panel-card">
        <h3>📋 个人智能待办清单与到点闹钟提醒 (Smart Todos)</h3>
        <p style={{ color: 'var(--muted)', fontSize: 12, marginBottom: 10 }}>
          直接在此添加，或在对话中对灵爪说“提醒我 20 分钟后开会 / 把写周报加入待办”；到点时桌面宠物会在右下角翻跟头并弹窗提醒你！
        </p>
        <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
          <select
            style={{ width: 110 }}
            value={todoDraft.priority}
            onChange={(e) => setTodoDraft({ ...todoDraft, priority: e.target.value as any })}
          >
            <option value="high">🔥 高优</option>
            <option value="normal">📌 普通</option>
            <option value="low">🌱 低优</option>
          </select>
          <input
            type="text"
            placeholder="输入待办事项，如：下午给客户发送正式报价单"
            value={todoDraft.title}
            onChange={(e) => setTodoDraft({ ...todoDraft, title: e.target.value })}
          />
          <input
            type="number"
            min={1}
            style={{ width: 155 }}
            placeholder="几分钟后提醒(可选)"
            value={todoDraft.dueInMinutes}
            onChange={(e) => setTodoDraft({ ...todoDraft, dueInMinutes: e.target.value })}
          />
          <button
            type="button"
            className="btn btn-primary"
            onClick={async () => {
              if (!todoDraft.title.trim()) return;
              const next = await window.pilotAPI.todoAdd({
                title: todoDraft.title.trim(),
                dueInMinutes: Number(todoDraft.dueInMinutes) || undefined,
                priority: todoDraft.priority
              });
              setSettings(next);
              setTodoDraft({ title: '', dueInMinutes: '', priority: 'normal' });
            }}
          >
            ＋ 添加待办
          </button>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {(settings.todos || []).length === 0 ? (
            <div style={{ color: '#64748b', fontSize: 12 }}>暂无待办事项，保持轻松高效的一天 ✨</div>
          ) : (
            (settings.todos || []).map((td) => (
              <div
                key={td.id}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  background: '#0b1120',
                  padding: '8px 12px',
                  borderRadius: 8,
                  border: '1px solid rgba(148,163,184,0.16)',
                  opacity: td.done ? 0.55 : 1
                }}
              >
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={td.done}
                    onChange={async () => {
                      const next = await window.pilotAPI.todoToggle(td.id);
                      setSettings(next);
                    }}
                  />
                  <span className="tier-tag">{td.priority}</span>
                  <span style={{ textDecoration: td.done ? 'line-through' : 'none' }}>{td.title}</span>
                  {td.dueAt && (
                    <span style={{ fontSize: 11, color: '#fbbf24' }}>
                      ⏰ {new Date(td.dueAt).toLocaleTimeString()}
                    </span>
                  )}
                </label>
                <button
                  type="button"
                  className="link-btn"
                  style={{ color: '#fda4af' }}
                  onClick={async () => {
                    const next = await window.pilotAPI.todoDelete(td.id);
                    setSettings(next);
                  }}
                >
                  移除
                </button>
              </div>
            ))
          )}
        </div>
      </div>

      <div className="panel-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
          <div>
            <h3 style={{ margin: 0 }}>📎 剪贴板历史百宝箱 (Clipboard History Vault)</h3>
            <div style={{ color: 'var(--muted)', fontSize: 12, marginTop: 3 }}>
              自动静默收纳最近复制过的 25 条文本/代码片段（复制报错或 JSON 时桌面宠物头顶会自动亮起 💡 灵光灯泡提示）。
            </div>
          </div>
          {clipboardHistory.length > 0 && (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={async () => {
                const empty = await window.pilotAPI.clipboardClear();
                setClipboardHistory(empty || []);
              }}
            >
              清空历史
            </button>
          )}
        </div>
        {clipboardHistory.length === 0 ? (
          <div style={{ color: '#64748b', fontSize: 12 }}>复制任意文字后将自动出现在此处</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 220, overflowY: 'auto' }}>
            {clipboardHistory.map((item) => (
              <div
                key={item.id}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 10,
                  background: '#0b1120',
                  padding: '7px 10px',
                  borderRadius: 8,
                  border: '1px solid rgba(148,163,184,0.16)'
                }}
              >
                <div
                  style={{
                    fontSize: 12,
                    color: '#cbd5e1',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    flex: 1
                  }}
                  title={item.text}
                >
                  {item.text}
                </div>
                <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => {
                      navigator.clipboard?.writeText(item.text);
                      flashBanner('📋 已写回系统剪贴板');
                    }}
                  >
                    复制
                  </button>
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() =>
                      onJumpAsk(`请帮我分析处理以下剪贴板内容：\n\n\`\`\`\n${item.text}\n\`\`\``)
                    }
                  >
                    ↗ 交由灵爪处理
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="panel-card">
        <h3>跨会话记忆</h3>
        <div className="memory-controls">
          <label><input type="checkbox" checked={settings.ai.autoMemoryEnabled !== false} onChange={async (event) => {
            try {
              setSettings(await window.pilotAPI.updateSettings({ ai: { autoMemoryEnabled: event.target.checked } }));
            } catch (error) { flashBanner((error as Error).message); }
          }} /> 自动学习长期偏好</label>
          <input type="search" value={memoryQuery} aria-label="搜索记忆" placeholder="搜索记忆" onChange={(event) => setMemoryQuery(event.target.value)} />
          <button type="button" className="btn btn-ghost" aria-pressed={memoryHistory}
            onClick={() => setMemoryHistory((current) => !current)}>{memoryHistory ? '当前记忆' : '变更历史'}</button>
        </div>
        <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
          <select
            style={{ width: 130 }}
            value={memDraft.category}
            onChange={(e) => setMemDraft({ ...memDraft, category: e.target.value })}
          >
            <option value="preference">个人偏好</option>
            <option value="path">常用路径</option>
            <option value="contact">联系人/群组</option>
            <option value="workflow">工作流习惯</option>
            <option value="fact">背景事实</option>
          </select>
          <input
            type="text"
            placeholder="例如：周报默认保存在 ~/Documents/WeeklyReports 目录"
            value={memDraft.content}
            onChange={(e) => setMemDraft({ ...memDraft, content: e.target.value })}
          />
          <button
            type="button"
            className="btn btn-primary"
            onClick={async () => {
              if (!memDraft.content.trim()) return;
              try {
                setSettings(await window.pilotAPI.addMemory(memDraft.category, memDraft.content.trim()));
                setMemDraft({ ...memDraft, content: '' });
              } catch (error) { flashBanner((error as Error).message); }
            }}
          >
            ＋ 添加记忆
          </button>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {visibleMemories.length === 0 ? (
            <div className="settings-hint">{memoryQuery ? '没有匹配的记忆。' : memoryHistory ? '暂无变更历史。' : '暂无长期记忆。'}</div>
          ) : (
            visibleMemories.map((m) => (
              <div
                key={m.id}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  background: 'var(--surface)',
                  padding: '8px 12px',
                  borderRadius: 8,
                  border: '1px solid rgba(148,163,184,0.16)'
                }}
              >
                <div>
                  <span className="tier-tag" style={{ marginRight: 8 }}>
                    {m.category}
                  </span>
                  {editedMemory?.id === m.id ? <input aria-label="编辑记忆" value={editedMemory.text}
                    onChange={(event) => setEditedMemory({ id: m.id, text: event.target.value })} /> : <span>{m.content}</span>}
                  {m.source && <small className="settings-hint"> {m.source}</small>}
                  {m.sourceSessionId && <button type="button" className="link-btn" onClick={() => onOpenSession(m.sourceSessionId!)}>查看来源会话</button>}
                </div>
                {m.supersededBy ? <button type="button" className="link-btn" onClick={async () => {
                  setSettings(await window.pilotAPI.restoreMemory(m.id));
                  flashBanner('已恢复该记忆。');
                }}>恢复旧记忆</button> : <button type="button" className="link-btn" onClick={async () => {
                  if (editedMemory?.id !== m.id) { setEditedMemory({ id: m.id, text: m.content }); return; }
                  if (!editedMemory.text.trim()) return;
                  try {
                    setSettings(await window.pilotAPI.editMemory(m.id, editedMemory.text));
                    setEditedMemory(undefined);
                  } catch (error) { flashBanner((error as Error).message); }
                }}>{editedMemory?.id === m.id ? '保存' : '编辑'}</button>}
                <button
                  type="button"
                  className="link-btn"
                  style={{ color: '#fda4af' }}
                  onClick={async () => {
                    const next = await window.pilotAPI.deleteMemory(m.id);
                    setSettings(next);
                  }}
                >
                  删除
                </button>
              </div>
            ))
          )}
        </div>
      </div>

      <div className="panel-card">
        <h3>⏰ 后台定时自动值守巡检 (Cron Daemon)</h3>
        <div className="grid-3">
          <div className="form-field">
            <label>任务名称</label>
            <input
              type="text"
              placeholder="如 磁盘与内存健康巡检"
              value={cronDraft.name}
              onChange={(e) => setCronDraft({ ...cronDraft, name: e.target.value })}
            />
          </div>
          <div className="form-field">
            <label>执行间隔（分钟）</label>
            <input
              type="number"
              min={1}
              value={cronDraft.intervalMinutes}
              onChange={(e) =>
                setCronDraft({ ...cronDraft, intervalMinutes: Number(e.target.value) || 30 })
              }
            />
          </div>
          <div className="form-field">
            <label>自动执行的指令内容</label>
            <input
              type="text"
              placeholder="如 检查系统负载与新闻热榜并一句话汇报"
              value={cronDraft.prompt}
              onChange={(e) => setCronDraft({ ...cronDraft, prompt: e.target.value })}
            />
          </div>
        </div>
        <div style={{ marginTop: 10 }}>
          <button
            type="button"
            className="btn btn-primary"
            onClick={async () => {
              if (!cronDraft.name.trim() || !cronDraft.prompt.trim()) return;
              const next = await window.pilotAPI.upsertAutomation({
                id: `auto_${Date.now()}`,
                name: cronDraft.name.trim(),
                prompt: cronDraft.prompt.trim(),
                intervalMinutes: Math.max(1, cronDraft.intervalMinutes),
                enabled: true
              });
              setSettings(next);
              setCronDraft({ name: '', prompt: '', intervalMinutes: 30 });
            }}
          >
            ⏰ 创建并启用定时值守
          </button>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 12 }}>
          {(settings.automations || []).map((auto) => (
            <div
              key={auto.id}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                background: '#0b1120',
                padding: '10px 12px',
                borderRadius: 9,
                border: '1px solid rgba(148,163,184,0.18)'
              }}
            >
              <div>
                <strong>
                  {auto.enabled ? '🟢' : '⚪'} {auto.name}
                </strong>
                <span style={{ marginLeft: 8, fontSize: 11.5, color: '#38bdf8' }}>
                  每 {auto.intervalMinutes} 分钟
                </span>
                <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>指令：{auto.prompt}</div>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={async () => {
                    const next = await window.pilotAPI.upsertAutomation({
                      ...auto,
                      enabled: !auto.enabled
                    });
                    setSettings(next);
                  }}
                >
                  {auto.enabled ? '暂停' : '启用'}
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={async () => {
                    const next = await window.pilotAPI.deleteAutomation(auto.id);
                    setSettings(next);
                  }}
                >
                  删除
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};

export default PersonalHubTab;
