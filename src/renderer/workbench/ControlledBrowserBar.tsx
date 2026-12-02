import { useEffect, useState } from 'react';
import { BROWSER_PROFILES, type ControlledBrowserCommand, type ControlledBrowserState } from '../../shared/types';
import { WorkbenchIcon } from './WorkbenchIcon';
import type { WorkbenchIconName } from './WorkbenchIcon';

const profileNames = { personal: '个人', work: '工作', test: '测试' };

interface Props {
  state: ControlledBrowserState;
  onCommand: (command: ControlledBrowserCommand) => Promise<{ ok: boolean; error?: string }>;
}

export function ControlledBrowserBar({ state, onCommand }: Props) {
  const [address, setAddress] = useState(state.url);
  const [error, setError] = useState('');
  useEffect(() => setAddress(state.url === 'about:blank' ? '' : state.url), [state.url, state.activeTabId]);

  const perform = async (command: ControlledBrowserCommand) => {
    setError('');
    try {
      const result = await onCommand(command);
      if (!result.ok) setError(result.error || '浏览器操作未完成。');
    } catch (error) {
      setError((error as Error).message);
    }
  };

  const iconButton = (icon: WorkbenchIconName, label: string, command: ControlledBrowserCommand, disabled = false) => (
    <button type="button" className="icon-button browser-action" aria-label={label} title={label}
      disabled={disabled} onClick={() => void perform(command)}>
      <WorkbenchIcon name={icon} />
    </button>
  );

  return (
    <section className="controlled-browser" aria-label="受控浏览器控制栏">
      <form className="controlled-browser-form" onSubmit={(event) => {
        event.preventDefault();
        void perform({ action: 'navigate', url: address });
      }}>
        <div className="browser-history" role="group" aria-label="网页导航">
          {iconButton('back', '后退', { action: 'back' }, !state.canGoBack)}
          {iconButton('forward', '前进', { action: 'forward' }, !state.canGoForward)}
          {iconButton('refresh', '重新加载网页', { action: 'reload' })}
        </div>
        <label className="browser-address">
          <WorkbenchIcon name="globe" />
          <input value={address} onChange={(event) => setAddress(event.target.value)}
            type="text" inputMode="url" aria-label="网页地址" placeholder="输入网页地址" spellCheck={false} />
        </label>
        <button type="submit" className="btn btn-ghost browser-go" disabled={!address.trim()}>前往</button>
        <div className="browser-window-actions" role="group" aria-label="浏览器窗口">
          <span className="browser-layout">{state.layout === 'side' ? '并排' : '浮窗'}</span>
          {state.layout === 'side'
            ? iconButton('popup', '拆为独立浮窗', { action: 'layout', layout: 'popup' })
            : iconButton('panel', '尝试并排显示', { action: 'layout', layout: 'side' })}
          {iconButton('close', '关闭浏览器窗口', { action: 'close' })}
        </div>
      </form>
      <div className="browser-profiles" role="group" aria-label="浏览器身份">
        {BROWSER_PROFILES.map((profile) => (
          <button key={profile} type="button" className="btn btn-ghost" aria-pressed={(state.profile ?? 'personal') === profile}
            onClick={() => void perform({ action: 'switch_profile', profile })}>{profileNames[profile]}</button>
        ))}
      </div>
      <div className="browser-tabs" role="group" aria-label="浏览器标签页">
        {state.tabs?.filter((tab) => (tab.profile ?? 'personal') === (state.profile ?? 'personal')).map((tab) => (
          <div className={`browser-tab ${tab.id === state.activeTabId ? 'selected' : ''}`} key={tab.id}>
            <button type="button" className="link-btn" title={tab.url || '空白页'}
              aria-current={tab.id === state.activeTabId ? 'page' : undefined}
              onClick={() => void perform({ action: 'switch_tab', tabId: tab.id })}>
              {tab.title || (tab.loading ? '正在加载…' : tab.url === 'about:blank' ? '新标签页' : tab.url) || '新标签页'}
            </button>
            {iconButton('close', `关闭 ${tab.title || '标签页'}`, { action: 'close_tab', tabId: tab.id })}
          </div>
        ))}
        {iconButton('compose', '新建浏览器标签页', { action: 'new_tab' })}
      </div>
      {Boolean(state.downloads?.length) && (
        <details className="browser-downloads">
          <summary>下载 ({state.downloads?.length})</summary>
          {state.downloads?.map((item) => (
            <div className="browser-download" key={item.id}>
              <span title={item.filePath || item.fileName}>{item.fileName}</span>
              {item.state === 'completed'
                ? <button type="button" className="link-btn" onClick={() => void perform({ action: 'reveal_download', downloadId: item.id })}>在文件夹中显示</button>
                : <span>{item.state === 'progressing'
                  ? item.totalBytes > 0 ? `${Math.floor(100 * item.receivedBytes / item.totalBytes)}%` : '下载中…'
                  : item.state === 'cancelled' ? '已取消' : '已中断'}</span>}
            </div>
          ))}
        </details>
      )}
      {(error || state.error) && <p className="browser-error" role="alert">{error || state.error}</p>}
      {state.loading && !error && !state.error && <p className="browser-loading" role="status">网页正在加载…</p>}
    </section>
  );
}
