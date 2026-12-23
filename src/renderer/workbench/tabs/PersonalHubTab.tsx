import React, { useEffect, useState } from 'react';
import type { AppSettings, ClipboardHistoryItem, CustomSlashWorkflow, ProfileCard } from '../../../shared/types';
import { listAllSlashWorkflows, normalizeSlashCommand } from '../../../shared/universalWorkflows';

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
  const [cardDraft, setCardDraft] = useState<{
    label: string;
    category: ProfileCard['category'];
    value: string;
    sensitive: boolean;
  }>({ label: '', category: 'invoice', value: '', sensitive: false });
  const [wfDraft, setWfDraft] = useState({
    command: '',
    title: '',
    description: '',
    promptTemplate: ''
  });
  const [entityGraph, setEntityGraph] = useState<{
    nodes: Array<{ id: string; kind: string; name: string; aliases: string[]; metadata: Record<string, string> }>;
    edges: Array<{ fromId: string; toId: string; relation: string; note?: string }>;
  }>({ nodes: [], edges: [] });
  const [aliasInputs, setAliasInputs] = useState<Record<string, string>>({});
  const allWorkflows = listAllSlashWorkflows(settings.slashWorkflows);

  useEffect(() => {
    let active = true;
    window.pilotAPI?.getEntityGraph?.()
      .then((g: any) => { if (active && g?.nodes) setEntityGraph(g); })
      .catch(() => {});
    return () => { active = false; };
  }, []);
  const visibleMemories = (settings.memories ?? []).filter((memory) => Boolean(memory.supersededBy) === memoryHistory &&
    memory.content.toLowerCase().includes(memoryQuery.trim().toLowerCase()));

  return (
    <div className="page-scroll">
      {children}
      <div className="panel-card">
        <h3>📋 个人智能待办清单与到点闹钟提醒 (Smart Todos)</h3>
        <p style={{ color: 'var(--muted)', fontSize: 12, marginBottom: 10 }}>
          直接在此添加，或在对话中对 Intovo 说“提醒我 20 分钟后开会 / 把写周报加入待办”；到点时桌面宠物会在右下角翻跟头并弹窗提醒你！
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
                    ↗ 交由 Intovo 处理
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
      <div className="panel-card">
        <h3>🪪 个人常用资料卡（填表 / 开票 / 写邮件自动调用）</h3>
        <p style={{ color: 'var(--muted)', fontSize: 12, marginBottom: 10 }}>
          保存你的常用抬头、税号、收件地址、联系方式或自我介绍。当你在对话里让 Intovo“帮我填报销单 / 发开票信息 / 写自我介绍邮件”时会自动带入；勾选敏感的字段在提交或外发前会先请你确认。
        </p>
        <div className="grid-3" style={{ gap: 8, marginBottom: 8 }}>
          <select
            value={cardDraft.category}
            onChange={(e) => setCardDraft({ ...cardDraft, category: e.target.value as ProfileCard['category'] })}
          >
            <option value="invoice">🧾 开票/公司信息</option>
            <option value="address">📦 收件/常用地址</option>
            <option value="contact">📞 联系方式</option>
            <option value="identity">👤 身份/自我介绍</option>
            <option value="template">💬 常用话术/落款</option>
          </select>
          <input
            type="text"
            placeholder="字段名，如：公司开票抬头 / 收货地址"
            value={cardDraft.label}
            onChange={(e) => setCardDraft({ ...cardDraft, label: e.target.value })}
          />
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
            <input
              type="checkbox"
              checked={cardDraft.sensitive}
              onChange={(e) => setCardDraft({ ...cardDraft, sensitive: e.target.checked })}
            />
            敏感字段（外发/提交前须确认）
          </label>
        </div>
        <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
          <input
            type="text"
            style={{ flex: 1 }}
            placeholder="具体内容，如：XX科技有限公司 税号 91310000XXXXXX"
            value={cardDraft.value}
            onChange={(e) => setCardDraft({ ...cardDraft, value: e.target.value })}
          />
          <button
            type="button"
            className="btn btn-primary"
            disabled={!cardDraft.label.trim() || !cardDraft.value.trim()}
            onClick={async () => {
              const item: ProfileCard = {
                id: `card_${Date.now().toString(36)}`,
                label: cardDraft.label.trim(),
                category: cardDraft.category,
                value: cardDraft.value.trim(),
                sensitive: cardDraft.sensitive,
                updatedAt: Date.now()
              };
              const next = await window.pilotAPI.updateSettings({
                profileCards: [...(settings.profileCards || []), item]
              });
              setSettings(next);
              setCardDraft({ label: '', category: cardDraft.category, value: '', sensitive: false });
              flashBanner(`✅ 已保存资料卡「${item.label}」`);
            }}
          >
            ＋ 保存资料卡
          </button>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {(settings.profileCards || []).length === 0 ? (
            <div style={{ color: '#64748b', fontSize: 12 }}>
              暂未添加资料卡。建议先存一条常用开票抬头或收件地址，以后填表和发邮件一句话就能自动带入。
            </div>
          ) : (
            (settings.profileCards || []).map((card) => (
              <div
                key={card.id}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 10,
                  background: '#0b1120',
                  padding: '8px 12px',
                  borderRadius: 8,
                  border: '1px solid rgba(148,163,184,0.16)'
                }}
              >
                <div style={{ fontSize: 12.5 }}>
                  <span className="tier-tag" style={{ marginRight: 8 }}>{card.category}</span>
                  <strong>{card.label}</strong>
                  {card.sensitive && (
                    <span style={{ marginLeft: 6, fontSize: 11, color: '#fbbf24' }}>🔒 敏感</span>
                  )}
                  <div style={{ color: '#cbd5e1', fontSize: 12, marginTop: 2 }}>{card.value}</div>
                </div>
                <button
                  type="button"
                  className="link-btn"
                  style={{ color: '#fda4af', flexShrink: 0 }}
                  onClick={async () => {
                    const next = await window.pilotAPI.updateSettings({
                      profileCards: (settings.profileCards || []).filter((c) => c.id !== card.id)
                    });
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
        <h3>⚡ 通用 `/` 斜杠工作流模板（支持 Option+Space 悬浮条与对话输入）</h3>
        <p style={{ color: 'var(--muted)', fontSize: 12, marginBottom: 10 }}>
          在对话输入框或 <code>Option+Space</code> 悬浮条里输入 <code>/指令名</code> 即可一键触发整套 SOP；可在模板里使用 <code>{'{{args}}'}</code> 占位符接收追加参数（例如 <code>/发票汇总 ~/Desktop/报销</code>）。
        </p>
        <div className="grid-2" style={{ gap: 8, marginBottom: 8 }}>
          <input
            type="text"
            placeholder="斜杠命令名，如：周报 或 客户回访（无需写 /）"
            value={wfDraft.command}
            onChange={(e) => setWfDraft({ ...wfDraft, command: e.target.value })}
          />
          <input
            type="text"
            placeholder="工作流标题，如：周五一键生成部门周报并发送"
            value={wfDraft.title}
            onChange={(e) => setWfDraft({ ...wfDraft, title: e.target.value })}
          />
        </div>
        <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
          <textarea
            rows={2}
            style={{ flex: 1 }}
            placeholder="指令模板（可用 {{args}} 代表用户跟在 /命令 后面的参数）"
            value={wfDraft.promptTemplate}
            onChange={(e) => setWfDraft({ ...wfDraft, promptTemplate: e.target.value })}
          />
          <button
            type="button"
            className="btn btn-primary"
            disabled={!normalizeSlashCommand(wfDraft.command) || !wfDraft.promptTemplate.trim()}
            onClick={async () => {
              const cmd = normalizeSlashCommand(wfDraft.command);
              const created: CustomSlashWorkflow = {
                id: `wf_custom_${Date.now().toString(36)}`,
                command: cmd,
                title: wfDraft.title.trim() || `/${cmd} 工作流`,
                description: wfDraft.description.trim() || wfDraft.promptTemplate.trim().slice(0, 60),
                promptTemplate: wfDraft.promptTemplate.trim(),
                icon: '⚡',
                builtin: false
              };
              const filtered = (settings.slashWorkflows || []).filter(
                (w) => normalizeSlashCommand(w.command).toLowerCase() !== cmd.toLowerCase()
              );
              const next = await window.pilotAPI.updateSettings({
                slashWorkflows: [...filtered, created]
              });
              setSettings(next);
              setWfDraft({ command: '', title: '', description: '', promptTemplate: '' });
              flashBanner(`✅ 已保存快捷工作流 /${cmd}`);
            }}
          >
            ＋ 保存 /工作流
          </button>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {allWorkflows.map((wf) => (
            <div
              key={wf.id}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 10,
                background: '#0b1120',
                padding: '8px 12px',
                borderRadius: 8,
                border: '1px solid rgba(148,163,184,0.16)'
              }}
            >
              <div>
                <code>/{wf.command}</code>
                <strong style={{ marginLeft: 8, fontSize: 13 }}>
                  {wf.icon || '⚡'} {wf.title}
                </strong>
                {wf.builtin && <span className="tier-tag" style={{ marginLeft: 8 }}>内置通用</span>}
                <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>{wf.description}</div>
              </div>
              <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => onJumpAsk(`/${wf.command}`)}
                >
                  ▶ 立即运行
                </button>
                {!wf.builtin && (
                  <button
                    type="button"
                    className="link-btn"
                    style={{ color: '#fda4af' }}
                    onClick={async () => {
                      const next = await window.pilotAPI.updateSettings({
                        slashWorkflows: (settings.slashWorkflows || []).filter((w) => w.id !== wf.id)
                      });
                      setSettings(next);
                    }}
                  >
                    删除
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="panel-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
          <div>
            <h3 style={{ margin: 0 }}>🕸️ 个人情境实体记忆图谱（人 ↔ 渠道 ↔ 交付文件）</h3>
            <div style={{ color: 'var(--muted)', fontSize: 12, marginTop: 3 }}>
              助手在完成发送消息、交付文件任务时自动沉淀的关系网。你可以在这里补充称呼别名（如把“张明远”加上别名“张总”），或删除过时的关联。
            </div>
          </div>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={async () => {
              const g = await window.pilotAPI?.getEntityGraph?.();
              if (g?.nodes) setEntityGraph(g);
            }}
          >
            🔄 刷新图谱
          </button>
        </div>
        {entityGraph.nodes.length === 0 ? (
          <div style={{ color: '#64748b', fontSize: 12 }}>
            暂未积累实体图谱。用 Intovo 给联系人发消息、发文件或生成报告后，会自动在此呈现关系网。
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 280, overflowY: 'auto' }}>
            {entityGraph.nodes.slice(0, 20).map((node) => {
              const relatedEdges = entityGraph.edges.filter((e) => e.fromId === node.id || e.toId === node.id);
              return (
                <div
                  key={node.id}
                  style={{
                    background: '#0b1120',
                    padding: '9px 12px',
                    borderRadius: 8,
                    border: '1px solid rgba(148,163,184,0.16)'
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <div style={{ fontSize: 12.5 }}>
                      <span>{node.kind === 'person' ? '👤' : '📄'} <strong>{node.name}</strong></span>
                      {node.metadata?.channel && (
                        <span className="tier-tag" style={{ marginLeft: 8 }}>{node.metadata.channel}</span>
                      )}
                      {node.aliases.length > 0 && (
                        <span style={{ marginLeft: 8, fontSize: 11.5, color: '#38bdf8' }}>
                          别名：{node.aliases.join(' / ')}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="link-btn"
                      style={{ color: '#fda4af' }}
                      onClick={async () => {
                        const next = await window.pilotAPI?.deleteEntityGraphNode?.(node.id);
                        if (next?.nodes) setEntityGraph(next);
                      }}
                    >
                      删除节点
                    </button>
                  </div>
                  {node.metadata?.path && (
                    <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 3 }}>路径：{node.metadata.path}</div>
                  )}
                  {relatedEdges.length > 0 && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                      {relatedEdges.slice(0, 5).map((edge, idx) => {
                        const otherId = edge.fromId === node.id ? edge.toId : edge.fromId;
                        const other = entityGraph.nodes.find((n) => n.id === otherId);
                        return (
                          <span key={idx} className="attach-pill" style={{ fontSize: 11 }}>
                            {edge.relation === 'sent_file' ? '📤 曾发送' : '📎 关联'} {other?.name || otherId}
                            <button
                              type="button"
                              className="link-btn"
                              style={{ marginLeft: 6, color: '#fda4af', fontSize: 11 }}
                              onClick={async () => {
                                const next = await window.pilotAPI?.deleteEntityGraphEdge?.(edge);
                                if (next?.nodes) setEntityGraph(next);
                              }}
                            >
                              ×
                            </button>
                          </span>
                        );
                      })}
                    </div>
                  )}
                  {node.kind === 'person' && (
                    <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                      <input
                        type="text"
                        style={{ fontSize: 11.5, padding: '3px 8px', maxWidth: 180 }}
                        placeholder="添加称呼别名，如 张总"
                        value={aliasInputs[node.id] || ''}
                        onChange={(e) => setAliasInputs({ ...aliasInputs, [node.id]: e.target.value })}
                      />
                      <button
                        type="button"
                        className="btn btn-ghost"
                        style={{ fontSize: 11.5, padding: '3px 10px' }}
                        onClick={async () => {
                          const val = (aliasInputs[node.id] || '').trim();
                          if (!val) return;
                          const next = await window.pilotAPI?.addEntityGraphAlias?.({ nodeId: node.id, alias: val });
                          if (next?.nodes) setEntityGraph(next);
                          setAliasInputs({ ...aliasInputs, [node.id]: '' });
                          flashBanner(`✅ 已为「${node.name}」添加别名「${val}」`);
                        }}
                      >
                        ＋ 别名
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};

export default PersonalHubTab;
