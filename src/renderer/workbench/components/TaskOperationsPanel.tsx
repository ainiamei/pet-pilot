import React, { useEffect, useState } from 'react';
import type { BackgroundTask, PersonalEventRule, PersonalEventSource } from '../../../shared/types';

const blankRule: PersonalEventRule = { id: '', name: '', source: 'folder', target: '', prompt: '', enabled: true, includeDetails: false };
const statuses = { queued: '排队中', running: '执行中', waiting: '待继续', completed: '完成', failed: '失败', cancelled: '已停止' };
const sources = { folder: '文件更新', calendar: '日历变化', mail: '新邮件', webpage: '网页/API 异动盯盘' };

export function TaskOperationsPanel({ rules, macOS, openSession, notify }: {
  rules: PersonalEventRule[];
  macOS: boolean;
  openSession: (id: string) => void;
  notify: (message: string) => void;
}) {
  const [jobs, setJobs] = useState<BackgroundTask[]>([]);
  const [sourceStatus, setSourceStatus] = useState<{ mail: PersonalEventSource[]; errors: Record<string, string> }>({ mail: [], errors: {} });
  const [rule, setRule] = useState<PersonalEventRule>(blankRule);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!window.pilotAPI) return;
    let active = true;
    async function refresh() {
      try {
        const status = await window.pilotAPI.personalEventStatus();
        if (active) setSourceStatus(status);
      } catch {}
    }
    let updated = false;
    const unsubscribe = window.pilotAPI.onBackgroundTasks((tasks: BackgroundTask[]) => {
      updated = true;
      if (active) setJobs(tasks);
    });
    void window.pilotAPI.backgroundTasks().then((initial: BackgroundTask[]) => {
      if (active && !updated) setJobs(initial);
    }).catch(() => {});
    void refresh();
    const timer = setInterval(refresh, 1800);
    return () => { active = false; clearInterval(timer); unsubscribe(); };
  }, []);

  async function save() {
    setSaving(true);
    try {
      const result = await window.pilotAPI.saveEventRule(rule);
      if (!result.ok) throw new Error(result.error);
      setRule(blankRule);
      notify('已保存事件规则。');
    } catch (error) { notify((error as Error).message); }
    finally { setSaving(false); }
  }

  return <>
    <section className="panel-card">
      <h3>任务队列</h3>
      <p className="settings-hint">通过手机或事件创建的任务也会出现在这里。中断后待核验的任务可打开会话继续。</p>
      {jobs.length === 0 && <p className="settings-hint">暂无任务。</p>}
      {jobs.slice(0, 15).map((job) => <div className="connection-actions" key={job.id}>
        <button type="button" className="link-btn" onClick={() => openSession(job.sessionId)}>{job.label}</button>
        <span className="tier-tag">{job.lane === 'chat' ? '问答 · ' : job.lane === 'research' ? '研究 · ' : job.lane === 'background' ? '后台 · ' : ''}
          {job.queueHeld && job.status === 'queued' ? '已暂停' : statuses[job.status]}</span>
        {job.detail && <span className="settings-hint">{job.detail}</span>}
        {job.source === 'chat' && job.status === 'queued'
          ? <button type="button" className="btn btn-ghost" onClick={() => openSession(job.sessionId)}>管理排队消息</button>
          : ['queued', 'waiting', 'running'].includes(job.status) && <button type="button" className="btn btn-ghost"
          onClick={async () => {
            try {
              const target = { sessionId: job.sessionId, queueVersion: job.queueVersion };
              if (!job.queueVersion || (await window.pilotAPI.cancelBackgroundTask(job.id, target)) !== true) {
                notify('任务状态已变化，请核对后再停止。');
              }
            } catch { notify('停止请求未确认，请核对任务状态。'); }
          }}>停止</button>}
      </div>)}
      <button type="button" className="btn btn-ghost" onClick={async () => {
        try {
          const result = await window.pilotAPI.exportRegressions();
          if (result.ok) notify(`已导出 ${result.count} 个匿名用例。`);
          else if (result.error) notify(result.error);
        } catch (error) { notify((error as Error).message); }
      }}>导出匿名回归用例</button>
    </section>
    <section className="panel-card settings-connections">
      <h3>个人事件规则（IF-THIS-THEN-AGENT 主动触发器）</h3>
      <p className="settings-hint">支持监测本地目录新文件、macOS 日历变化、只读邮件及网页/API 价格或状态异动；一旦触发自动创建独立任务并通知你。</p>
      <div className="connection-actions" style={{ marginBottom: 8 }}>
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() =>
            setRule({
              id: '',
              name: '🌐 网页/API 异动盯盘',
              source: 'webpage',
              target: 'https://',
              argumentsJson: '{"keyword":""}',
              prompt: '监测到目标网页/接口内容发生变化，请对比变化要点并立即通过通知和简报汇报给我。',
              enabled: true,
              includeDetails: true
            })
          }
        >
          ⚡ 模板：网页/API 异动盯盘
        </button>
        {macOS && (
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() =>
              setRule({
                id: '',
                name: '📅 日程变更自动准备资料',
                source: 'calendar',
                target: '',
                prompt: '检测到日程更新，请结合我的本地知识库和近期文件，为新日程整理会前资料速览卡。',
                enabled: true,
                includeDetails: true
              })
            }
          >
            ⚡ 模板：会前资料自动准备
          </button>
        )}
      </div>
      {rules.map((item) => <div className="connection-actions" key={item.id}>
        <button type="button" className="link-btn" onClick={() => setRule(item)}>{item.name}</button>
        <span className="tier-tag">{sources[item.source]} · {item.enabled ? '已启用' : '已停用'}</span>
        {sourceStatus.errors[item.id] && <span className="connection-error">{sourceStatus.errors[item.id]}</span>}
        <button type="button" className="btn btn-ghost" onClick={async () => {
          await window.pilotAPI.deleteEventRule(item.id);
          if (rule.id === item.id) setRule(blankRule);
        }}>移除</button>
      </div>)}
      <form className="morning-settings" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <div className="connection-actions">
          <label className="form-field">规则名称<input value={rule.name} onChange={(event) => setRule({ ...rule, name: event.target.value })} required /></label>
          <label className="form-field">来源<select value={rule.source}
            onChange={(event) => setRule({ ...rule, source: event.target.value as PersonalEventRule['source'], target: '', argumentsJson: undefined })}>
            <option value="folder">文件更新</option>
            {macOS && <option value="calendar">macOS 今日日历</option>}
            <option value="mail">只读邮件 MCP</option>
            <option value="webpage">🌐 网页 / HTTP API 异动盯盘</option>
          </select></label>
        </div>
        {rule.source === 'webpage' && <>
          <label className="form-field">监测网页或接口 URL<input type="url" placeholder="https://example.com/status 或 API 链接"
            value={rule.target} onChange={(event) => setRule({ ...rule, target: event.target.value })} required /></label>
          <label className="form-field">可选过滤条件 JSON（留空监测整页变动，或填 {`{"keyword":"现货"}`} / {`{"regex":"价格[:：]\\s*([0-9.]+)"}`}）<input
            value={rule.argumentsJson ?? ''} placeholder='{"keyword":"现货"}'
            onChange={(event) => setRule({ ...rule, argumentsJson: event.target.value })} spellCheck={false} /></label>
        </>}
        {rule.source === 'folder' && <div className="connection-actions">
          <button type="button" className="btn btn-ghost" onClick={async () => {
            const target = await window.pilotAPI.pickEventFolder();
            if (target) setRule({ ...rule, target });
          }}>选择目录</button>
          <span className="settings-hint">{rule.target || '请选择要监测的目录'}</span>
        </div>}
        {rule.source === 'mail' && <>
          <label className="form-field">只读邮件列表工具<select value={rule.target} onChange={(event) => setRule({ ...rule, target: event.target.value })}>
            <option value="">选择已连接的工具</option>
            {rule.target && !sourceStatus.mail.some((source) => source.id === rule.target) && <option value={rule.target}>工具未连接</option>}
            {sourceStatus.mail.map((source) => <option key={source.id} value={source.id}>{source.label}</option>)}
          </select></label>
          <label className="form-field">查询参数 JSON<input value={rule.argumentsJson ?? '{}'}
            onChange={(event) => setRule({ ...rule, argumentsJson: event.target.value })} spellCheck={false} /></label>
        </>}
        <label className="form-field">事件发生后要做什么<textarea rows={3} required value={rule.prompt}
          onChange={(event) => setRule({ ...rule, prompt: event.target.value })} /></label>
        <div className="connection-actions">
          <label><input type="checkbox" checked={rule.enabled} onChange={(event) => setRule({ ...rule, enabled: event.target.checked })} /> 启用</label>
          <label><input type="checkbox" checked={rule.includeDetails} onChange={(event) => setRule({ ...rule, includeDetails: event.target.checked })} /> 传入事件详情</label>
          <button className="btn btn-primary" type="submit" disabled={saving}>{rule.id ? '保存更改' : '创建规则'}</button>
          {rule.id && <button className="btn btn-ghost" type="button" onClick={() => setRule(blankRule)}>取消编辑</button>}
        </div>
      </form>
    </section>
  </>;
}
