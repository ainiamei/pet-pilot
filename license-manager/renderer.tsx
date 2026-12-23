import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  parseMachines,
  status,
  statuses,
  tiers,
  type Grant,
  type Command,
  type Issue,
  type Term,
  type Snapshot
} from './shared';

const paths = {
  add: 'M12 5v14M5 12h14',
  search: 'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0Zm-2 4.5 5 5',
  refresh: 'M20 10a8 8 0 1 0-1 6M20 4v6h-6',
  copy: 'M9 9h11v12H9zM15 6V3H4v12h2',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  close: 'M6 6l12 12M6 18 18 6',
  check: 'M4 12l5 5L20 6',
  next: 'm9 6 6 6-6 6',
  back: 'm15 6-6 6 6 6',
  key: 'M16 4a5 5 0 1 1-2 9L8 19H4v-4l7-7a5 5 0 0 1 5-4Zm1 4h.01',
  laptop: 'M5 5h14v11H5zM2 19h20',
  list: 'M8 6h13M8 12h13M8 18h13M3 6h.1M3 12h.1M3 18h.1',
  shield: 'M12 3 4 6v6c0 4 4 7 8 9 4-2 8-5 8-9V6zM9 12l2 2 4-5',
  empty: 'M3 11 6 4h12l3 7v9H3zM3 12h6l1 2h4l1-2h6'
};
function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      aria-hidden="true"
      width="17"
      height="17"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
const format = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
const day = (val?: string) => (val ? format.format(new Date(val)) : '永久');
function TermPicker({ value, change }: { value: Term; change: (term: Term) => void }) {
  return (
    <fieldset>
      <legend>有效期</legend>
      <div className="segment">
        {([30, 'permanent'] as const).map((term) => (
          <label key={term}>
            <input type="radio" name="duration" checked={term === value} onChange={() => change(term)} />
            {term === 30 ? '30 天' : '永久'}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
function Modal({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = ref.current;
    node?.showModal();
    return () => node?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      aria-labelledby="modal-heading"
    >
      <div className="line">
        <h2 id="modal-heading">{title}</h2>
        <button className="icon" aria-label="关闭" onClick={close}>
          <Icon name="close" />
        </button>
      </div>
      {children}
    </dialog>
  );
}
type Panel =
  | { row: Grant; mode: 'detail' | 'revoke' | 'renew' }
  | { mode: 'issue'; input: Issue }
  | { mode: 'export'; ids: string[] };
const filters = { all: '全部', soon: '即将到期', expired: '已过期', revoked: '已撤销', renewed: '已续期' };
function customer(form: FormData) {
  const get = (name: string) => String(form.get(name) ?? '').trim();
  return { contact: get('contact'), order: get('order'), note: get('note') };
}
function CustomerFields({ row }: { row?: Grant }) {
  return (
    <div className="group">
      <label>
        联系方式
        <input name="contact" defaultValue={row?.contact} maxLength={120} placeholder="邮箱或电话" />
      </label>
      <label>
        订单号
        <input name="order" defaultValue={row?.order} maxLength={80} placeholder="可选" />
      </label>
      <label>
        备注
        <input name="note" defaultValue={row?.note} maxLength={300} placeholder="仅管理员可见" />
      </label>
    </div>
  );
}
function Badge({ row, now }: { row: Grant; now: number }) {
  const state = status(row, now);
  return <span className={'badge ' + state}>{statuses[state]}</span>;
}
function Actions({ children }: { children: ReactNode }) {
  return <div className="actions">{children}</div>;
}
function App() {
  const [data, setData] = useState<Snapshot>();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [panel, setPanel] = useState<Panel>();
  const [term, setTerm] = useState<Term>(30);
  const [renewal, setRenewal] = useState<Term>(30);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<keyof typeof filters>('all');
  const [page, setPage] = useState(0);
  const [bulk, setBulk] = useState(false);
  const [devices, setDevices] = useState('');
  const [created, setCreated] = useState<string[]>([]);
  const [now, setNow] = useState(Date.now);
  const [withCodes, setWithCodes] = useState(false);
  const [mobile, setMobile] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const rows = data?.rows ?? [];
  const keyReady = !!data?.keyReady;
  const counts = rows.filter((row) => status(row, now) === 'soon').length;
  const list = rows.filter(
    (row) =>
      (filter === 'all' || status(row, now) === filter) &&
      [
        row.id,
        row.holder,
        row.contact,
        row.order,
        row.batch,
        row.machineId,
        row.machineId?.replaceAll('-', ''),
        row.note,
        tiers[row.tier]
      ]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase())
  );
  const perPage = 20;
  const current = Math.min(page, Math.max(0, Math.ceil(list.length / perPage) - 1));
  const message = error ? (
    <p className="error" role="alert">
      {error}
    </p>
  ) : notice ? (
    <p className="notice" role="status">
      {notice}
    </p>
  ) : null;
  const changePanel = (next?: Panel) => {
    if (busyRef.current) return;
    setPanel(next);
    setError('');
    setNotice('');
    setWithCodes(false);
    setRenewal(30);
  };
  function resetList() {
    setFilter('all');
    setQuery('');
    setPage(0);
  }
  async function run(command: Command) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const reply = await window.manager.request({ ...command, revision: data?.revision });
      if (!reply.ok) {
        setError(reply.message);
        return;
      }
      setData(reply.snapshot);
      setNow(Date.now());
      if (reply.cancelled) return;
      setNotice(reply.message ?? '');
      if (command.action !== 'copy') setPanel(undefined);
      if (reply.created) {
        setCreated(reply.created);
        resetList();
        setMobile(false);
        if (command.action === 'issue') {
          formRef.current?.reset();
          setTerm(30);
          setBulk(false);
          setDevices('');
        }
      } else if (command.action === 'revoke' || command.action === 'list') setCreated([]);
    } catch {
      setError('操作结果未返回，请先刷新台账核对记录。');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }
  useEffect(() => {
    void run({ action: 'list' });
    const timer = setInterval(() => setNow(Date.now()), 60000);
    const focus = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'f' && !document.querySelector('dialog[open]')) {
        e.preventDefault();
        search.current?.focus();
      }
    };
    window.addEventListener('keydown', focus);
    return () => {
      clearInterval(timer);
      window.removeEventListener('keydown', focus);
    };
  }, []);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(''), 5500);
    return () => clearTimeout(t);
  }, [notice]);
  function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const tier = form.get('tier');
    if (tier !== 'personal' && tier !== 'pro' && tier !== 'team') return;
    try {
      const machines = parseMachines(devices);
      if (!bulk && machines.length !== 1) throw new Error('单台签发只能填写一个设备码。');
      changePanel({
        mode: 'issue',
        input: {
          ...customer(form),
          machines,
          tier,
          term,
          holder: String(form.get('holder') ?? '').trim(),
          batch: String(form.get('batch') ?? '').trim()
        }
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : '请检查设备码。');
    }
  }
  function exportPanel(ids: string[]) {
    changePanel({ mode: 'export', ids });
  }
  const row = panel && 'row' in panel ? panel.row : undefined;
  const ready = !!row && !row.revokedAt && !row.successor;
  const canCopy = (item: Grant) => ['active', 'soon', 'permanent'].includes(status(item, now));
  const copies = created.length > 0 && (
    <div className="result" role="status">
      <Icon name="check" />
      <span>已签发 {created.length} 份授权</span>
      {created.length === 1 ? (
        <button className="link" onClick={() => run({ action: 'copy', id: created[0] })}>
          复制激活码
        </button>
      ) : (
        <button className="link" onClick={() => exportPanel(created)}>
          导出本批次
        </button>
      )}
      <button className="icon" aria-label="收起签发结果" onClick={() => setCreated([])}>
        <Icon name="close" />
      </button>
    </div>
  );
  return (
    <>
      <header>
        <img alt="" src="./mark.png" width="34" height="34" />
        <strong>Intovo</strong>
        <span>License Manager</span>
        <div className="flex" />
        <button
          title="选择本次使用的签发密钥"
          onClick={() => run({ action: 'key' })}
          className={'key ' + (keyReady ? 'ok' : 'warn')}
          disabled={busy}
        >
          <Icon name={keyReady ? 'shield' : 'key'} />
          {!data ? '检查签发密钥' : keyReady ? '签发密钥就绪' : '选择签发密钥'}
        </button>
        <button className="compact primary" onClick={() => setMobile(!mobile)}>
          {mobile ? '查看台账' : '签发授权'}
        </button>
      </header>
      <main className={mobile ? 'mobile' : ''}>
        <section className="ledger">
          <div className="line">
            <h1>授权台账</h1>
            <div className="controls">
              <button
                className="icon"
                aria-label="刷新台账"
                title="刷新台账"
                disabled={busy}
                onClick={() => run({ action: 'list' })}
              >
                <Icon name="refresh" />
              </button>
              <button disabled={!list.length || busy} onClick={() => exportPanel(list.map((r) => r.id))}>
                <Icon name="download" />
                导出 Excel
              </button>
            </div>
          </div>
          <div className="stats">
            共 <b>{rows.length}</b> 份授权
            <span />{' '}
            <button
              className="link"
              onClick={() => {
                resetList();
                setFilter('soon');
              }}
            >
              7 天内到期 {counts} 份
            </button>
          </div>
          {data?.skipped ? (
            <p className="error" role="alert">
              旧台账有 {data.skipped} 条记录未通过核验，已跳过。
            </p>
          ) : null}
          <div className="find">
            <Icon name="search" />
            <input
              type="search"
              aria-label="搜索授权"
              placeholder="搜索客户、设备码、授权编号或订单"
              value={query}
              ref={search}
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(0);
              }}
            />
          </div>
          <nav aria-label="按授权状态筛选">
            {(Object.keys(filters) as (keyof typeof filters)[]).map((k) => (
              <button
                aria-pressed={filter === k}
                key={k}
                onClick={() => {
                  setFilter(k);
                  setPage(0);
                }}
              >
                {filters[k]}
              </button>
            ))}
          </nav>
          {copies}
          <div className="records">
            {list.length ? (
              <table>
                <thead>
                  <tr>
                    <th>客户 / 授权编号</th>
                    <th>设备码</th>
                    <th>版本</th>
                    <th>状态 / 到期日</th>
                    <th aria-label="操作" />
                  </tr>
                </thead>
                <tbody>
                  {list.slice(current * perPage, (current + 1) * perPage).map((item) => (
                    <tr key={item.id} onClick={() => changePanel({ mode: 'detail', row: item })}>
                      <td>
                        <button className="row" title="查看授权详情">
                          <strong>{item.holder || '未填写客户'}</strong>
                          <code>{item.id}</code>
                        </button>
                      </td>
                      <td>
                        <code>{item.machineId || '通用授权'}</code>
                      </td>
                      <td>{tiers[item.tier]}</td>
                      <td>
                        <Badge row={item} now={now} />
                        {item.expiresAt && <small>{day(item.expiresAt)}</small>}
                      </td>
                      <td>
                        <div className="controls">
                          {canCopy(item) && (
                            <button
                              disabled={busy}
                              title="复制激活码"
                              aria-label={'复制激活码 ' + item.id}
                              className="icon"
                              onClick={(e) => {
                                e.stopPropagation();
                                void run({ action: 'copy', id: item.id });
                              }}
                            >
                              <Icon name="copy" />
                            </button>
                          )}
                          <Icon name="next" />
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <div className="empty">
                <Icon name="empty" />
                <strong>{!data ? '正在读取台账' : rows.length ? '没有匹配的授权' : '还没有签发记录'}</strong>
                {rows.length ? (
                  <button className="link" onClick={resetList}>
                    清除筛选条件
                  </button>
                ) : (
                  <span>签发后可在这里查询、续期或撤销授权。</span>
                )}
              </div>
            )}
          </div>
          <footer>
            <button
              className="link"
              disabled={busy || !rows.some((item) => item.revokedAt)}
              onClick={() => run({ action: 'exportRevocations' })}
            >
              <Icon name="download" />
              导出撤销名单
            </button>
            <div className="flex" />
            <span>{list.length} 条记录</span>
            {list.length > perPage && (
              <>
                <button
                  aria-label="上一页"
                  className="icon"
                  disabled={current === 0}
                  onClick={() => setPage(current - 1)}
                >
                  <Icon name="back" />
                </button>
                {current + 1} / {Math.ceil(list.length / perPage)}
                <button
                  aria-label="下一页"
                  className="icon"
                  disabled={(current + 1) * perPage >= list.length}
                  onClick={() => setPage(current + 1)}
                >
                  <Icon name="next" />
                </button>
              </>
            )}
          </footer>
        </section>
        <aside>
          <div className="line">
            <h2>签发授权</h2>
            <button
              className="link"
              aria-pressed={bulk}
              onClick={() => {
                setBulk(!bulk);
                setDevices('');
                setError('');
              }}
            >
              <Icon name={bulk ? 'laptop' : 'list'} />
              {bulk ? '单台签发' : '批量签发'}
            </button>
          </div>
          <form onSubmit={review} ref={formRef}>
            <div className="label-row">
              <label htmlFor="devices">{bulk ? '设备码列表' : '设备码'}</label>
              {!bulk && (
                <button
                  type="button"
                  disabled={!data}
                  className="link"
                  onClick={() => {
                    setDevices(data?.machine ?? '');
                    setError('');
                  }}
                >
                  填入本机
                </button>
              )}
            </div>
            {bulk ? (
              <textarea
                id="devices"
                required
                rows={4}
                placeholder="每行一个设备码，最多 500 台"
                value={devices}
                onChange={(e) => setDevices(e.target.value)}
              />
            ) : (
              <input
                id="devices"
                autoComplete="off"
                required
                maxLength={32}
                placeholder="XXXX-XXXX-XXXX-XXXX"
                value={devices}
                onChange={(e) => setDevices(e.target.value)}
              />
            )}
            <small>{bulk ? '每台设备单独生成一份授权。' : '在 Intovo 激活窗口中复制设备码。'}</small>
            <TermPicker value={term} change={setTerm} />
            <label>
              授权版本
              <select defaultValue="pro" name="tier">
                <option value="personal">个人版</option>
                <option value="pro">专业版</option>
                <option value="team">团队版</option>
              </select>
            </label>
            <label>
              客户名称
              <input
                name="holder"
                autoComplete="off"
                maxLength={80}
                placeholder="可选，将显示在客户的授权信息中"
              />
            </label>
            {bulk && (
              <label>
                批次名称
                <input name="batch" maxLength={80} placeholder="可选，方便日后搜索" />
              </label>
            )}
            <details>
              <summary>订单与联系资料</summary>
              <CustomerFields />
            </details>
            {!keyReady && data && <p className="error">签发前，请在窗口右上方选择管理员私钥。</p>}
            <button className="primary wide" type="submit" disabled={busy || !keyReady}>
              <Icon name="key" />
              {bulk ? '批量签发' : '签发激活码'}
            </button>
          </form>
          <div className="local">
            <Icon name="shield" />
            台账仅保存在这台电脑上
          </div>
        </aside>
      </main>
      {!panel && message && (
        <div className="toast">
          {message}
          <button
            aria-label="关闭提示"
            className="icon"
            onClick={() => {
              setNotice('');
              setError('');
            }}
          >
            <Icon name="close" />
          </button>
        </div>
      )}
      {panel && (
        <Modal
          close={() => changePanel()}
          title={
            {
              issue: '确认签发',
              renew: '续期授权',
              detail: '授权详情',
              export: '导出 Excel',
              revoke: '撤销授权'
            }[panel.mode]
          }
        >
          {row && (
            <dl>
              <dt>客户</dt>
              <dd>
                {row.holder || '未填写'} · {tiers[row.tier]}
              </dd>
              <dt>授权编号</dt>
              <dd>
                <code>{row.id}</code>
              </dd>
              <dt>设备码</dt>
              <dd>
                <code>{row.machineId ?? '通用授权'}</code>
              </dd>
              <dt>签发时间</dt>
              <dd>{new Date(row.issuedAt).toLocaleString()}</dd>
              <dt>有效期至</dt>
              <dd>
                {row.expiresAt ? new Date(row.expiresAt).toLocaleString() : '永久'}{' '}
                <Badge row={row} now={now} />
              </dd>
              {row.batch && (
                <>
                  <dt>批次</dt>
                  <dd>{row.batch}</dd>
                </>
              )}
              {row.revokedAt && (
                <>
                  <dt>撤销时间</dt>
                  <dd>{new Date(row.revokedAt).toLocaleString()}</dd>
                </>
              )}
              {row.previous && (
                <>
                  <dt>原授权</dt>
                  <dd>{row.previous}</dd>
                </>
              )}
              {row.successor && (
                <>
                  <dt>续期授权</dt>
                  <dd>{row.successor}</dd>
                </>
              )}
            </dl>
          )}
          {panel.mode === 'issue' && (
            <>
              <p>
                为{panel.input.holder ? '「' + panel.input.holder + '」' : ''}以下{' '}
                {panel.input.machines.length} 台设备签发{tiers[panel.input.tier]}授权，有效期为
                {panel.input.term === 30 ? ' 30 天' : '永久'}。
              </p>
              <div className="devices">
                {panel.input.machines.map((id) => (
                  <code key={id}>{id}</code>
                ))}
              </div>
              {panel.input.machines.some((id) => rows.some((r) => r.machineId === id && canCopy(r))) && (
                <p className="warning">已有设备持有有效授权。继续会生成独立的新码，原码仍有效。</p>
              )}
              <Actions>
                <button onClick={() => changePanel()}>返回修改</button>
                <button
                  disabled={busy}
                  className="primary"
                  onClick={() => run({ action: 'issue', input: panel.input })}
                >
                  确认签发
                </button>
              </Actions>
            </>
          )}
          {panel.mode === 'export' && (
            <>
              <p>导出当前选中的 {panel.ids.length} 条记录，包括联系方式、订单和备注。请妥善保管。</p>
              <label className="inline">
                <input type="checkbox" checked={withCodes} onChange={(e) => setWithCodes(e.target.checked)} />
                包含有效激活码
              </label>
              <Actions>
                <button
                  disabled={busy}
                  className="primary"
                  onClick={() => run({ action: 'export', ids: panel.ids, withCodes })}
                >
                  选择保存位置
                </button>
              </Actions>
            </>
          )}
          {row && panel.mode === 'detail' && (
            <>
              <div className="controls">
                {canCopy(row) && (
                  <button onClick={() => run({ action: 'copy', id: row.id })}>
                    <Icon name="copy" />
                    复制激活码
                  </button>
                )}
                {ready && row.machineId && row.expiresAt && (
                  <button disabled={!keyReady} onClick={() => changePanel({ mode: 'renew', row })}>
                    续期
                  </button>
                )}
                {!row.revokedAt && (
                  <button
                    disabled={!keyReady}
                    className="danger-text"
                    onClick={() => changePanel({ mode: 'revoke', row })}
                  >
                    撤销
                  </button>
                )}
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void run({
                    action: 'update',
                    id: row.id,
                    customer: customer(new FormData(e.currentTarget))
                  });
                }}
              >
                <CustomerFields row={row} />
                <Actions>
                  <button className="primary" disabled={busy}>
                    保存客户资料
                  </button>
                </Actions>
              </form>
            </>
          )}
          {row && panel.mode === 'renew' && (
            <>
              <TermPicker value={renewal} change={setRenewal} />
              <p>
                续期后有效期至{' '}
                {renewal === 30
                  ? new Date(Math.max(now, Date.parse(row.expiresAt ?? '')) + 30 * 86400000).toLocaleString()
                  : '永久'}
                。请将新码交给客户重新激活。旧码在原到期日前仍可使用。
              </p>
              <Actions>
                <button
                  disabled={busy}
                  className="primary"
                  onClick={() => run({ action: 'renew', id: row.id, term: renewal })}
                >
                  确认续期
                </button>
              </Actions>
            </>
          )}
          {row && panel.mode === 'revoke' && (
            <>
              <p className="warning">
                此操作无法撤回。仅撤销上方编号，其他授权不受影响。请在撤销后导出签名名单，客户机导入后才会停用该码。
              </p>
              <Actions>
                <button onClick={() => changePanel()}>取消</button>
                <button
                  className="danger"
                  disabled={busy}
                  onClick={() => run({ action: 'revoke', id: row.id })}
                >
                  确认撤销
                </button>
              </Actions>
            </>
          )}
          {message}
        </Modal>
      )}
    </>
  );
}
const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
