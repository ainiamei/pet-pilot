import { useEffect, useState } from 'react';
import type { ControlledBrowserCommand, ControlledBrowserState } from '../../shared/types';
import { WorkbenchIcon } from './WorkbenchIcon';
import type { WorkbenchIconName } from './WorkbenchIcon';

interface Props {
  state: ControlledBrowserState;
  onCommand: (command: ControlledBrowserCommand) => Promise<{ ok: boolean; error?: string }>;
}

export function ControlledBrowserBar({ state, onCommand }: Props) {
  const [address, setAddress] = useState(state.url);
  const [error, setError] = useState('');
  useEffect(() => setAddress(state.url), [state.url]);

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
      {(error || state.error) && <p className="browser-error" role="alert">{error || state.error}</p>}
      {state.loading && !error && !state.error && <p className="browser-loading" role="status">网页正在加载…</p>}
    </section>
  );
}
