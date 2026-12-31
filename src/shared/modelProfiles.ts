import type { AIModelConfig, AppSettings, ModelProfile } from './types';

type Identity = Pick<ModelProfile, 'provider' | 'mainModel' | 'baseUrl' | 'workspaceId'>;
function sameEndpoint(a: Identity, b: Identity) {
  const endpoint = (url: string) => (url ?? '').trim().replace(/\/+$/, '');
  return (
    a.provider === b.provider &&
    endpoint(a.baseUrl) === endpoint(b.baseUrl) &&
    a.mainModel?.trim() === b.mainModel?.trim() &&
    (a.workspaceId?.trim() || '') === (b.workspaceId?.trim() || '')
  );
}

export function profileSwitchConfig(ai: AIModelConfig, profile: ModelProfile): AIModelConfig {
  return {
    ...ai,
    provider: profile.provider,
    baseUrl: profile.baseUrl,
    apiKey: profile.apiKey,
    workspaceId: profile.workspaceId,
    mainModel: profile.mainModel,
    coderModel: profile.coderModel || profile.mainModel,
    visionModel: profile.visionModel || profile.mainModel,
    reasoningEffort: profile.reasoningEffort ?? ai.reasoningEffort,
    modelMode: ai.modelMode === 'bundled' ? 'configured' : ai.modelMode
  };
}

export function activeProfile(settings: AppSettings) {
  return settings.modelProfiles?.find(
    (p) => p.id === settings.activeModelProfileId && sameEndpoint(p, settings.ai)
  );
}

export function modelSettingsPatch(settings: AppSettings) {
  return {
    ai: settings.ai,
    modelProfiles: settings.modelProfiles ?? [],
    activeModelProfileId: activeProfile(settings)?.id
  };
}

export function profileSwitch(settings: AppSettings, id: string) {
  const next = applyModelProfileToSettings(settings, id);
  if (next === settings) throw Error('该模型档案已不存在。');
  return modelSettingsPatch(next);
}

export function upsertModelProfile(
  settings: AppSettings,
  input: Omit<ModelProfile, 'id' | 'updatedAt'> & { id?: string }
): { settings: AppSettings; profile: ModelProfile } {
  const existing = settings.modelProfiles || [];
  const previous = existing.find((p) => (input.id ? p.id === input.id : sameEndpoint(input, p)));
  const profile: ModelProfile = {
    workspaceId: input.workspaceId?.trim() || undefined,
    failoverPriority: input.failoverPriority ?? previous?.failoverPriority,
    id:
      input.id?.trim() ||
      previous?.id ||
      `mp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
    name: input.name.trim() || `${input.provider}:${input.mainModel}`,
    provider: input.provider,
    baseUrl: input.baseUrl.trim(),
    apiKey: input.apiKey,
    mainModel: input.mainModel.trim(),
    coderModel: input.coderModel?.trim() || undefined,
    visionModel: input.visionModel?.trim() || undefined,
    reasoningEffort: input.reasoningEffort,
    updatedAt: Date.now()
  };
  const nextList = [...existing.filter((p) => p.id !== profile.id), profile];
  return {
    profile,
    settings: {
      ...settings,
      modelProfiles: nextList,
      activeModelProfileId: profile.id
    }
  };
}

export function applyModelProfileToSettings(settings: AppSettings, profileId: string): AppSettings {
  const profile = (settings.modelProfiles || []).find((p) => p.id === profileId);
  if (!profile) return settings;
  return {
    ...settings,
    activeModelProfileId: profile.id,
    ai: profileSwitchConfig(settings.ai, profile)
  };
}

export function deleteModelProfile(settings: AppSettings, profileId: string): AppSettings {
  const nextList = (settings.modelProfiles || []).filter((p) => p.id !== profileId);
  return {
    ...settings,
    modelProfiles: nextList,
    ai: {
      ...settings.ai,
      failoverProfileIds: settings.ai?.failoverProfileIds?.filter((id) => id !== profileId)
    },
    activeModelProfileId:
      settings.activeModelProfileId === profileId ? undefined : settings.activeModelProfileId
  };
}
