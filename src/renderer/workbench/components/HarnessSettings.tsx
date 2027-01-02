import { useEffect, useState } from 'react';
import type { HarnessFeedback } from '../../../main/agent/harness2Feedback';
import type { Harness2Learning } from '../../../main/agent/harness2Learning';

const states = {
  ready: '本机引擎就绪',
  running: '正在本机评测',
  error: '上次评测未完成，保留内置修正',
  missing: '本机引擎未安装，仅使用内置修正'
};
const names = new Map([
  ['read_file', '文件读取'],
  ['knowledge_base_search', '知识库检索'],
  ['grep_search', '内容搜索'],
  ['personal_mail', '未读邮件'],
  ['personal_agenda', '日程查询'],
  ['code_symbols', '代码符号']
]);

const surfaces = { browser: '网页', desktop: '桌面', file: '文件' };
const reviews = {
  pending: '后台评测中',
  passed: '可用于后续提示',
  rejected: '未推广',
  local: '仅通过参数核验'
};
const feedbackStates = { pending: '评测中', passed: '通过', rejected: '未通过' };
type Status = ReturnType<Harness2Learning['status']> & {
  state: keyof typeof states;
  feedback: ReturnType<HarnessFeedback['status']>;
};

function validStatus(data: unknown): data is Status {
  if (!data || typeof data !== 'object') return false;
  const s: Record<string, unknown> = { ...data };
  return (
    typeof s.state === 'string' &&
    Object.hasOwn(states, s.state) &&
    typeof s.writable === 'boolean' &&
    [s.version, s.active, s.suspended, s.reuses, s.promoted, s.pending].every(
      (n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
    ) &&
    Array.isArray(s.feedback) &&
    s.feedback.length <= 3 &&
    s.feedback.every(
      (item) =>
        item &&
        typeof item.surface === 'string' &&
        Object.hasOwn(surfaces, item.surface) &&
        typeof item.state === 'string' &&
        Object.hasOwn(feedbackStates, item.state)
    ) &&
    Array.isArray(s.recent) &&
    s.recent.every(
      (rule) =>
        rule &&
        typeof rule.id === 'string' &&
        /^[a-f0-9]{64}$/u.test(rule.id) &&
        names.has(rule.tool) &&
        typeof rule.edits === 'string' &&
        typeof rule.review === 'string' &&
        Object.hasOwn(reviews, rule.review) &&
        typeof rule.suspended === 'boolean' &&
        Number.isSafeInteger(rule.revision) &&
        Number.isInteger(rule.uses) &&
        Number.isInteger(rule.checks)
    )
  );
}

export function HarnessSettings({
  enabled,
  learnFailures,
  onChange
}: {
  enabled: boolean;
  learnFailures: boolean;
  onChange: (enabled: boolean, learnFailures: boolean) => void;
}) {
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      try {
        const data: unknown = await window.pilotAPI.harnessStatus();
        if (!current) return;
        if (!validStatus(data)) throw Error();
        setStatus(data);
        if (
          data.state === 'running' ||
          data.pending > 0 ||
          data.feedback.some((item) => item.state === 'pending')
        )
          timer = setTimeout(read, 1500);
      } catch {
        if (current) setError('无法读取本机评测记录。');
      }
    }
    void read();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [revision]);
  async function update(id?: string) {
    setBusy(true);
    setError('');
    try {
      const ok: unknown = id
        ? await window.pilotAPI.suspendHarnessPolicy(id)
        : await window.pilotAPI.clearHarnessPolicies();
      if (ok !== true) throw Error();
      setRevision((n) => n + 1);
    } catch {
      setError('没有保存更改，请检查本机存储后重试。');
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  }
  return (
    <section className="harness-settings" aria-labelledby="harness-heading">
      <h3 id="harness-heading">Google Harness² 与本机经验</h3>
      <label>
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => onChange(event.target.checked, learnFailures)}
        />
        复用核验结果和误操作反馈
      </label>
      <label>
        <input
          type="checkbox"
          disabled={!enabled}
          checked={learnFailures}
          onChange={(event) => onChange(enabled, event.target.checked)}
        />
        自动修正只读参数，在后台评测改进
      </label>
      <p className="settings-hint">
        任务先执行核验过的修正。后台仅用数字结果和隔离样例比较策略，评测不会读取对话、重放真实操作或调用远程模型。
      </p>
      {status && (
        <details>
          <summary>
            {states[status.state]} · {enabled && learnFailures ? '已启用' : '已停用'} {status.active}{' '}
            条参数修正 · 已复用 {status.reuses} 次
          </summary>
          {!status.writable && <p role="alert">本机记录不可写，已暂停参数修正。</p>}
          <p className="settings-hint">
            已通过后台评测 {status.promoted} 条 · 累计学习 {status.version} 条 · 已暂停 {status.suspended}{' '}
            条。显示本机最近 8 条，暂停后恢复原有参数检查。
          </p>
          {status.feedback.length > 0 && (
            <p className="settings-hint">
              本次启动的隔离复测 ·{' '}
              {status.feedback
                .map((item) => surfaces[item.surface] + ' ' + feedbackStates[item.state])
                .join(' · ')}
            </p>
          )}
          {status.recent.length > 0 && (
            <>
              <ul>
                {status.recent.map((rule) => (
                  <li key={rule.id}>
                    <div>
                      <strong>{names.get(rule.tool)}</strong> · {rule.edits}
                      <div className="settings-hint">
                        v{rule.revision} · {rule.checks} 项检查 · 使用 {rule.uses} 次{' '}
                        {!rule.suspended && ' · ' + reviews[rule.review]}
                      </div>
                    </div>
                    {rule.suspended ? (
                      <span>已暂停</span>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={busy}
                        aria-label={
                          '暂停 v' + rule.revision + ' ' + names.get(rule.tool) + '的' + rule.edits + '修正'
                        }
                        onClick={() => void update(rule.id)}
                      >
                        暂停
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              {confirm ? (
                <div className="harness-confirm">
                  清除所有工作区的参数修正和暂停记录？开启学习后会重新评测。
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={busy}
                    onClick={() => setConfirm(false)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={busy}
                    onClick={() => void update()}
                  >
                    确认清除
                  </button>
                </div>
              ) : (
                <button type="button" className="link-btn" disabled={busy} onClick={() => setConfirm(true)}>
                  清除参数修正
                </button>
              )}
            </>
          )}
        </details>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
