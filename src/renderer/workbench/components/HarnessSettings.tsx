import { useEffect, useState } from 'react';
import type { Harness2Learning } from '../../../main/agent/harness2Learning';

const states = {
  ready: '离线组件已就绪',
  running: '正在本机评测',
  error: '上次评测未通过',
  missing: '离线组件未安装'
};
const names = new Map([
  ['read_file', '文件读取'],
  ['knowledge_base_search', '知识库检索'],
  ['grep_search', '内容搜索'],
  ['personal_mail', '未读邮件'],
  ['personal_agenda', '日程查询'],
  ['code_symbols', '代码符号']
]);

type Status = ReturnType<Harness2Learning['status']> & { state: keyof typeof states };

function validStatus(data: unknown): data is Status {
  if (!data || typeof data !== 'object') return false;
  const s: Record<string, unknown> = { ...data };
  return (
    typeof s.state === 'string' &&
    Object.hasOwn(states, s.state) &&
    typeof s.writable === 'boolean' &&
    [s.version, s.active, s.suspended, s.reuses].every(
      (n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
    ) &&
    Array.isArray(s.recent) &&
    s.recent.every(
      (rule) =>
        rule &&
        typeof rule.id === 'string' &&
        /^[a-f0-9]{64}$/u.test(rule.id) &&
        names.has(rule.tool) &&
        typeof rule.edits === 'string' &&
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
        if (data.state === 'running') timer = setTimeout(read, 1500);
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
      <h3 id="harness-heading">Harness² 本机学习</h3>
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
        从失败的只读工具调用学习
      </label>
      <p className="settings-hint">
        在本机试验参数修正，验证通过后按工作区复用。关掉学习会停用已有规则。评测不重放发送、提交或写入。
      </p>
      {status && (
        <details>
          <summary>
            {states[status.state]} · {enabled && learnFailures ? '已启用' : '已停用'} {status.active}{' '}
            条参数修正 · 已复用 {status.reuses} 次
          </summary>
          {!status.writable && <p role="alert">本机记录不可写，已暂停参数修正。</p>}
          <p className="settings-hint">
            累计学习 {status.version} 条 · 已暂停 {status.suspended} 条。显示本机最近 8
            条，暂停后恢复原有参数检查。
          </p>
          {status.recent.length > 0 && (
            <>
              <ul>
                {status.recent.map((rule) => (
                  <li key={rule.id}>
                    <div>
                      <strong>{names.get(rule.tool)}</strong> · {rule.edits}
                      <div className="settings-hint">
                        v{rule.revision} · {rule.checks} 项独立检查通过 · 使用 {rule.uses} 次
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
