import { activeProfile, profileSwitch } from '../../../shared/modelProfiles';
import { useId, useRef, useState } from 'react';
import type { AIModelConfig } from '../../../shared/types';
import type { WorkbenchState } from '../useWorkbenchState';
import { WorkbenchIcon } from '../WorkbenchIcon';
import './conversationOptions.css';

const modes = [
  { id: 'auto', title: '自动', hint: '优先使用已配置的服务，必要时尝试内置模型。' },
  { id: 'bundled', title: '内置', hint: '仅使用本机内置模型推理。' },
  { id: 'configured', title: '已配置', hint: '仅使用设置中指定的模型服务。' }
] as const;

export function ConversationOptions({ model }: { model: WorkbenchState }) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const { settings, currentSession, flashBanner, turnRunning, isBusy } = model;
  if (!settings || !model.desktopAvailable) return null;
  const ai = settings.ai;
  const mode = modes.find((item) => item.id === ai.modelMode) ?? modes[0];
  const tree = currentSession?.worktree;
  const branch = tree?.branch.replace(/^petpilot\//, '');
  const path = tree?.worktreePath ?? settings.workspaceDir;
  const disabled = busy || isBusy || turnRunning;
  const apply = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await action();
    } catch (error) {
      flashBanner(error instanceof Error ? error.message : '操作失败，请重试。');
    } finally {
      setBusy(false);
    }
  };

  const update = (patch: Pick<AIModelConfig, 'modelMode' | 'localFastMode'>) =>
    apply(async () => {
      const next = await window.pilotAPI.updateSettings({ ai: patch });
      if (
        !next?.ai ||
        next.ai.modelMode !== (patch.modelMode ?? ai.modelMode) ||
        next.ai.localFastMode !== (patch.localFastMode ?? ai.localFastMode)
      ) {
        throw new Error('模型设置未保存，请重试。');
      }
      model.setSettings(next);
    });

  const workspace = (action: 'create' | 'merge' | 'remove') =>
    apply(async () => {
      if (action !== 'create' && (!currentSession?.worktree || disabled)) return;
      if (
        action === 'remove' &&
        !window.confirm('移除隔离工作区和分支「' + branch + '」？未合入的改动可能丢失。')
      )
        return;
      menu.current?.hidePopover();
      const api = window.pilotAPI;
      const result =
        action === 'create'
          ? await api.createWorktreeSession({})
          : action === 'merge'
            ? await api.mergeSessionWorktree({ sessionId: model.currentSessionId, cleanupAfterMerge: true })
            : await api.removeSessionWorktree({ sessionId: model.currentSessionId, deleteBranch: true });
      if (!result?.ok || !result.session?.id || !Array.isArray(result.session.messages)) {
        throw new Error(result?.summary || result?.error || '工作区操作未完成。');
      }
      // Late worktree updates are already broadcast. Never switch back over a newer chat.
      if (menu.current) {
        model.useSession(result.session);
        flashBanner(result.summary || '已创建隔离工作区');
      }
    });

  return (
    <>
      <button
        type="button"
        className="conversation-options-trigger"
        aria-label="模型与工作区"
        title={'模型与工作区 · ' + mode.title + (branch ? ' · ' + branch : '')}
        popoverTarget={id}
      >
        <WorkbenchIcon name="adjust" />
        <span>
          {mode.title}
          {mode.id !== 'configured' && ai.localFastMode ? ' · 极速' : ''}
        </span>
        {branch && <span className="conversation-branch">{branch}</span>}
        <WorkbenchIcon name="down" />
      </button>
      <div
        popover="auto"
        className="conversation-options"
        ref={menu}
        id={id}
        role="group"
        aria-label="模型与工作区选项"
      >
        <fieldset disabled={busy}>
          <legend>
            模型来源 <span>适用于所有会话</span>
          </legend>
          <div className="conversation-modes">
            {modes.map((item) => (
              <button
                type="button"
                key={item.id}
                aria-pressed={item.id === mode.id}
                title={item.hint}
                onClick={() => {
                  if (item.id !== mode.id) void update({ modelMode: item.id });
                }}
              >
                {item.title}
              </button>
            ))}
          </div>
          <p role="status">{mode.hint}</p>
          {mode.id !== 'bundled' && !!settings.modelProfiles?.length && (
            <label>
              模型档案
              <select
                value={activeProfile(settings)?.id ?? ''}
                onChange={(event) => {
                  const profileId = event.target.value;
                  void apply(async () => {
                    const next = await window.pilotAPI.updateSettings(profileSwitch(settings, profileId));
                    if (activeProfile(next)?.id !== profileId) throw new Error('模型档案未切换，请重试。');
                    model.setSettings(next);
                  });
                }}
              >
                {!activeProfile(settings) && (
                  <option value="" disabled>
                    当前自定义配置
                  </option>
                )}
                {settings.modelProfiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>
                    {profile.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {mode.id !== 'configured' && (
            <label>
              <input
                type="checkbox"
                checked={Boolean(ai.localFastMode)}
                onChange={(event) => void update({ localFastMode: event.currentTarget.checked })}
              />
              内置模型极速回复
            </label>
          )}
        </fieldset>
        <section aria-label="Git 工作区">
          <strong>{branch ? '隔离工作区 · ' + branch : 'Git 工作区'}</strong>
          {path && <p title={path}>{path}</p>}
          {tree ? (
            <div>
              <button
                type="button"
                className="btn"
                disabled={disabled}
                onClick={() => void workspace('merge')}
              >
                合入主工作区
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={disabled}
                onClick={() => void workspace('remove')}
              >
                移除隔离
              </button>
            </div>
          ) : (
            <button type="button" className="btn" disabled={busy} onClick={() => void workspace('create')}>
              <WorkbenchIcon name="parallel_board" /> 新建隔离会话
            </button>
          )}
        </section>
      </div>
    </>
  );
}
