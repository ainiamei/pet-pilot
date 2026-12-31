import {
  activeProfile,
  applyModelProfileToSettings,
  deleteModelProfile,
  upsertModelProfile
} from '../../../shared/modelProfiles';
import './modelProfiles.css';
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
  const profiles = settings.modelProfiles ?? [];
  const primary = activeProfile(settings);
  const backups = settings.ai.failoverProfileIds ?? [];
  const stage = (draft: AppSettings) => {
    setSettings(draft);
    flashBanner('模型档案已更改，请点击「保存设置」应用。');
  };
  return (
    <section className="model-profiles" aria-label="模型档案">
      <header>
        <strong>模型档案</strong>
        <button
          type="button"
          className="btn btn-ghost"
          disabled={!settings.ai.mainModel?.trim() || !settings.ai.baseUrl?.trim()}
          onClick={() => {
            const ai = settings.ai;
            const name = primary?.name ?? ai.provider + ':' + ai.mainModel.trim();
            const updated = upsertModelProfile(settings, { ...ai, name });
            stage(updated.settings);
          }}
        >
          保存当前为档案
        </button>
      </header>
      {profiles.length > 0 && (
        <>
          <p>按备选顺序重试。更改后请点击「保存设置」。</p>
          {profiles.map((profile) => {
            const selected = profile.id === primary?.id;
            const index = backups.filter((id) => id !== primary?.id).indexOf(profile.id);
            return (
              <div key={profile.id}>
                <button
                  type="button"
                  aria-pressed={selected}
                  title={profile.name}
                  onClick={() => stage(applyModelProfileToSettings(settings, profile.id))}
                >
                  {selected ? '当前 · ' : ''}
                  {profile.name}
                </button>
                {!selected && (
                  <button
                    type="button"
                    aria-pressed={index >= 0}
                    aria-label={'设为备选 ' + profile.name}
                    onClick={() =>
                      stage({
                        ...settings,
                        ai: {
                          ...settings.ai,
                          failoverProfileIds:
                            index >= 0 ? backups.filter((id) => id !== profile.id) : [...backups, profile.id]
                        }
                      })
                    }
                  >
                    {index >= 0 ? '备选 ' + (index + 1) : '设为备选'}
                  </button>
                )}
                <button
                  type="button"
                  aria-label={'删除档案 ' + profile.name}
                  onClick={() => stage(deleteModelProfile(settings, profile.id))}
                >
                  删除
                </button>
              </div>
            );
          })}
        </>
      )}
    </section>
  );
}
