import React from 'react';
import type { AppSettings } from '../../../shared/types';

export function ModelProfilesBar({
  settings,
  setSettings,
  flashBanner
}: {
  settings: AppSettings;
  setSettings: React.Dispatch<React.SetStateAction<AppSettings | null>>;
  flashBanner: (msg: string) => void;
}) {
  return (
    <div style={{ marginTop: 10, padding: '8px 10px', borderRadius: 8, background: 'var(--bg-subtle, rgba(128,128,128,0.08))' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 12, fontWeight: 600 }}>🗂️ 多模型配置档案（一键切换 · 容灾备选 · Keychain 加密）</span>
        <button
          type="button"
          className="btn btn-ghost"
          style={{ fontSize: 11.5, padding: '3px 9px' }}
          onClick={() => {
            const name = `${settings.ai.provider}:${settings.ai.mainModel || 'default'}`;
            const nextProfile = {
              id: `mp_${Date.now().toString(36)}`,
              name,
              provider: settings.ai.provider,
              baseUrl: settings.ai.baseUrl,
              apiKey: settings.ai.apiKey,
              mainModel: settings.ai.mainModel,
              coderModel: settings.ai.coderModel,
              visionModel: settings.ai.visionModel,
              reasoningEffort: settings.ai.reasoningEffort,
              updatedAt: Date.now()
            };
            const rest = (settings.modelProfiles || []).filter((p) => p.name !== name);
            setSettings({
              ...settings,
              modelProfiles: [...rest, nextProfile],
              activeModelProfileId: nextProfile.id
            });
            flashBanner(`已保存模型档案「${name}」（点击下方“保存设置”持久化）`);
          }}
        >
          + 保存当前为档案
        </button>
      </div>
      {Boolean(settings.modelProfiles?.length) && (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
          {settings.modelProfiles?.map((prof) => {
            const active = settings.activeModelProfileId === prof.id;
            const isFailover = (settings.ai.failoverProfileIds || []).includes(prof.id);
            return (
              <span
                key={prof.id}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: '2px 8px',
                  borderRadius: 999,
                  fontSize: 11.5,
                  border: active
                    ? '1px solid var(--accent)'
                    : '1px solid var(--border-subtle, rgba(128,128,128,0.28))'
                }}
              >
                <button
                  type="button"
                  className="link-btn"
                  style={{ fontSize: 11.5, fontWeight: active ? 700 : 500 }}
                  onClick={() => {
                    setSettings({
                      ...settings,
                      activeModelProfileId: prof.id,
                      ai: {
                        ...settings.ai,
                        provider: prof.provider,
                        baseUrl: prof.baseUrl,
                        apiKey: prof.apiKey,
                        mainModel: prof.mainModel,
                        coderModel: prof.coderModel ?? settings.ai.coderModel,
                        visionModel: prof.visionModel ?? settings.ai.visionModel,
                        reasoningEffort: prof.reasoningEffort ?? settings.ai.reasoningEffort
                      }
                    });
                    flashBanner(`已切换至档案「${prof.name}」`);
                  }}
                >
                  {active ? '✓ ' : ''}
                  {prof.name}
                </button>
                {!active && (
                  <button
                    type="button"
                    className="link-btn"
                    title="主模型 429/5xx 不可用时自动容灾切换到此档案"
                    style={{ fontSize: 10.5, opacity: isFailover ? 1 : 0.55 }}
                    onClick={() => {
                      const prev = settings.ai.failoverProfileIds || [];
                      const next = isFailover ? prev.filter((id) => id !== prof.id) : [...prev, prof.id];
                      setSettings({
                        ...settings,
                        ai: { ...settings.ai, failoverProfileIds: next }
                      });
                    }}
                  >
                    {isFailover ? '⚡备选✓' : '⚡备选'}
                  </button>
                )}
                <button
                  type="button"
                  className="link-btn"
                  aria-label={`删除档案 ${prof.name}`}
                  style={{ fontSize: 11, opacity: 0.65 }}
                  onClick={() => {
                    setSettings({
                      ...settings,
                      modelProfiles: (settings.modelProfiles || []).filter((p) => p.id !== prof.id),
                      activeModelProfileId:
                        settings.activeModelProfileId === prof.id ? undefined : settings.activeModelProfileId,
                      ai: {
                        ...settings.ai,
                        failoverProfileIds: (settings.ai.failoverProfileIds || []).filter((id) => id !== prof.id)
                      }
                    });
                  }}
                >
                  ×
                </button>
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}
