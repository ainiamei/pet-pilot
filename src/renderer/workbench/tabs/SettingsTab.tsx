import { useEffect, useState } from 'react';
import type {
AppSettings
} from '../../../shared/types';
import { PersonalConnectionSettings } from '../components/PersonalConnectionSettings';
import { SystemPermissionsPanel } from '../components/SystemPermissionsPanel';
import {ImportRevocations} from '../components/ImportRevocations';
import { EngineeringGovernancePanel } from '../components/EngineeringGovernancePanel';
import { OfflineModelDownloaderCard } from '../components/OfflineModelDownloaderCard';
import { ModelProfilesBar } from '../components/ModelProfilesBar';
import { HarnessSettings } from '../components/HarnessSettings';
import { GrounderSettings } from '../components/GrounderSettings';
import { ModelVersionSettings } from '../components/ModelVersionSettings';
import { WorkbenchIcon } from '../WorkbenchIcon';
import type { WorkbenchState } from '../useWorkbenchState';

export default function SettingsTab({ model }: { model: WorkbenchState }) {
  const {
    checkingModel, connectionError, detectedModels, flashBanner, permissions, setCheckingModel,
    setConnectionError, setDetectedModels, setPermissions, setSettings, settings, setUpdateFeedInput,
    setUpdaterState, updateFeedInput, updaterState, useSession,
  } = model;
  const [offline, setOffline] = useState<{
    textReady: boolean; imageReady: boolean; visionReady: boolean;
    industrialAdapter?: string;
    textModel: string; imageModel: string; visionModel: string;
  }>();
  const [savingNotifications, setSavingNotifications] = useState(false);
  const [offlineRevision, setOfflineRevision] = useState(0);
  const [visionDownloading, setVisionDownloading] = useState(false);
  const [visionProgress, setVisionProgress] = useState('');
  const [telemetry, setTelemetry] = useState<any>(null);
  const [hwProfile, setHwProfile] = useState<any>(null);
  const [nlAutoInput, setNlAutoInput] = useState('');
  const [nlAutoBusy, setNlAutoBusy] = useState(false);
  const [backupPassphrase, setBackupPassphrase] = useState('');
  const [backupBusy, setBackupBusy] = useState(false);
  const [licenseStatus, setLicenseStatus] = useState<any>(null);
  const localTextModelPath = settings?.ai.localTextModelPath;
  const localImageModelPath = settings?.ai.localImageModelPath;
  const enableSpeculativeDecoding = settings?.ai.enableSpeculativeDecoding;
  useEffect(() => {
    let active = true;
    window.pilotAPI?.getLicenseStatus?.().then((st: any) => { if (active) setLicenseStatus(st); }).catch(() => {});
    const unsub = window.pilotAPI?.onLicenseUpdate?.((st: any) => { if (active) setLicenseStatus(st); });
    return () => { active = false; unsub?.(); };
  }, []);
  useEffect(() => {
    let active = true;
    window.pilotAPI?.getTelemetrySummary?.().then((s: any) => { if (active) setTelemetry(s); }).catch(() => {});
    return () => { active = false; };
  }, []);
  useEffect(() => {
    let active = true;
    window.pilotAPI?.getHardwareBrainProfile?.().then((p: any) => { if (active) setHwProfile(p); }).catch(() => {});
    return () => { active = false; };
  }, [localTextModelPath, enableSpeculativeDecoding, offlineRevision]);
  useEffect(() => {
    const unsub = window.pilotAPI?.onOfflineVisionProgress?.((p: { percent: number; receivedMb: number; totalMb: number; status: string }) => {
      setVisionProgress(p.totalMb > 0 ? `${p.status} ${p.percent}% (${p.receivedMb}/${p.totalMb} MB)` : p.status);
    });
    return () => { unsub?.(); };
  }, []);
  useEffect(() => {
    let active = true;
    window.pilotAPI?.offlineModelStatus({ localTextModelPath, localImageModelPath }).then((status: typeof offline) => {
      if (active) setOffline(status);
    }).catch(() => {});
    return () => { active = false; };
  }, [localTextModelPath, localImageModelPath, offlineRevision]);
  if (!settings) return null;

  return (
    <div className="page-scroll settings-page">
      <nav className="settings-sections" aria-label="设置分组">
        {[['settings-appearance', '外观'], ['settings-model', '模型服务'], ['settings-access', '权限与安全'], ['settings-connections', '远程与日程'], ['settings-telemetry', '效能诊断'], ['settings-app', '应用与更新']].map(([id, label]) => (
          <button key={id} className="btn btn-ghost" type="button"
            onClick={() => document.getElementById(id)?.scrollIntoView({ block: 'start' })}>{label}</button>
        ))}
      </nav>
      <section id="settings-appearance" className="panel-card settings-appearance">
        <div>
          <h2 id="theme-title">外观</h2>
          <p className="settings-hint">选择工作台的颜色主题。</p>
        </div>
        <div className="theme-choices" role="group" aria-labelledby="theme-title">
          {(['light', 'dark'] as const).map((theme) => (
            <button key={theme} type="button" className="btn theme-choice"
              aria-pressed={(settings.workbenchTheme ?? 'light') === theme}
              onClick={async () => {
                if ((settings.workbenchTheme ?? 'light') === theme) return;
                const saved = await window.pilotAPI.updateSettings({ workbenchTheme: theme });
                setSettings((current) => current ? { ...current, workbenchTheme: saved.workbenchTheme } : saved);
              }}>
              <WorkbenchIcon name={theme === 'light' ? 'sun' : 'moon'} />
              {theme === 'light' ? '浅色' : '深色'}
            </button>
          ))}
        </div>
      </section>
      <section className="panel-card settings-appearance" aria-labelledby="task-notification-label">
        <div>
          <h2 id="task-notification-label">后台任务通知</h2>
          <p className="settings-hint" id="task-notification-hint">
            离开工作台后，任务结束、需要接管或等待审批时发送静音系统通知。只显示状态，点击查看任务动态。
          </p>
        </div>
        <input className="task-notification-toggle" type="checkbox" aria-labelledby="task-notification-label" aria-describedby="task-notification-hint"
          checked={settings.taskNotifications === true} aria-disabled={savingNotifications}
          onChange={async (event) => {
            if (savingNotifications) return;
            const enabled = event.currentTarget.checked;
            setSavingNotifications(true);
            try {
              const saved = await window.pilotAPI.updateSettings({ taskNotifications: enabled });
              setSettings((current) => current ? { ...current, taskNotifications: saved.taskNotifications } : saved);
            } catch {
              flashBanner('通知设置未保存，请重试。');
            } finally {
              setSavingNotifications(false);
            }
          }} />
      </section>
      <section id="settings-model" className="panel-card">
        <h2>模型服务</h2>
        <p className="settings-hint">选择本机推理或已配置的模型服务。文生图可在会话里用 /image。</p>
        <div className="grid-2">
          <div className="form-field">
            <label htmlFor="model-mode">推理模式</label>
            <select id="model-mode" value={settings.ai.modelMode || 'auto'} onChange={(event) => {
              const modelMode = event.target.value as AppSettings['ai']['modelMode'];
              setSettings({ ...settings, ai: { ...settings.ai, modelMode } });
              setDetectedModels([]);
              setConnectionError('');
            }}>
              <option value="auto">自动 · API 优先，内置模型兜底</option>
              <option value="bundled">仅用内置推理模型</option>
              <option value="configured">仅用已配置的服务</option>
            </select>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={settings.ai.autoEscalateToCloud !== false}
                disabled={settings.ai.modelMode === 'bundled'}
                onChange={(event) =>
                  setSettings({
                    ...settings,
                    ai: { ...settings.ai, autoEscalateToCloud: event.target.checked }
                  })
                }
              />
              智能混合脑自动接力（本地 4B 遇复杂多步/连续失败时自动升档云端模型）
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, fontSize: 12 }}>
              <span>Windows 本地推理加速后端：</span>
              <select
                value={settings.ai.localComputeBackend || 'auto'}
                onChange={(event) =>
                  setSettings({
                    ...settings,
                    ai: {
                      ...settings.ai,
                      localComputeBackend: event.target.value as 'auto' | 'vulkan' | 'cuda' | 'directml' | 'cpu'
                    }
                  })
                }
              >
                <option value="auto">自动优选 GPU（CUDA / Vulkan / DirectML → CPU 兜底）</option>
                <option value="cuda">NVIDIA CUDA 加速</option>
                <option value="vulkan">Vulkan 通用 GPU 加速（AMD / Intel / NVIDIA）</option>
                <option value="directml">DirectML 加速（Windows 核显/独显）</option>
                <option value="cpu">纯 CPU 多线程兼容模式</option>
              </select>
            </label>
          </div>
          {offline && <div className="settings-hint" role="status">
            <div>本地推理：{offline.textReady ? offline.textModel + ' 已就绪' : '需要离线版'}</div>
            {offline.industrialAdapter && (
              <label>
                <input
                  type="checkbox"
                  checked={settings.ai.enableIndustrialAdapter !== false}
                  onChange={(event) => setSettings({
                    ...settings, ai: { ...settings.ai, enableIndustrialAdapter: event.target.checked }
                  })}
                />
                工业文本适配器 {offline.industrialAdapter} · 关闭并保存后恢复原模型
              </label>
            )}
            <div>本地绘图：{offline.imageReady ? offline.imageModel + ' 已就绪' : '需要离线版'}</div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 2 }}>
              <span>本地视觉：{offline.visionReady ? offline.visionModel + ' 已就绪' : '未安装视觉投影权重 (mmproj)'}</span>
              {!offline.visionReady && offline.textReady && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ fontSize: 11, padding: '2px 8px' }}
                  disabled={visionDownloading}
                  onClick={async () => {
                    setVisionDownloading(true);
                    setVisionProgress('正在连接视觉权重镜像…');
                    try {
                      const res = await window.pilotAPI.installOfflineVision();
                      if (res.ok) {
                        setOfflineRevision((n) => n + 1);
                        flashBanner('Qwen3.5-4B 原生多模态视觉看屏能力已补齐！');
                      } else {
                        flashBanner(res.error || '视觉权重下载失败');
                      }
                    } finally {
                      setVisionDownloading(false);
                    }
                  }}
                >
                  {visionDownloading ? '下载中…' : '👁️ 一键补齐 Qwen3.5-4B 视觉看屏'}
                </button>
              )}
            </div>
            {visionProgress && <div style={{ fontSize: 11, opacity: 0.85, marginTop: 2 }}>{visionProgress}</div>}
          </div>}
        </div>
        <div className="grid-2">
          {(['text', 'image'] as const).map((kind) => {
            const field = kind === 'text' ? 'localTextModelPath' : 'localImageModelPath';
            const selected = settings.ai[field];
            return (
              <div className="form-field" key={kind}>
                <label>{kind === 'text' ? '本地推理权重' : '本地绘图权重'}</label>
                <small className="settings-hint" title={selected}>{selected?.split(/[\\/]/).pop() || '使用内置模型'}</small>
                <div className="theme-choices">
                  <button type="button" className="btn btn-ghost" onClick={async () => {
                    try {
                      const result = await window.pilotAPI.chooseOfflineModel(kind);
                      if (!result.ok) throw new Error(result.error);
                      if (!result.file) return;
                      setSettings((current) => current ? { ...current, ai: { ...current.ai, [field]: result.file } } : current);
                    } catch (error) {
                      flashBanner((error as Error).message);
                    }
                  }}>{kind === 'text' ? '选择 GGUF' : '选择 SafeTensors'}</button>
                  {selected && <button type="button" className="btn btn-ghost" onClick={() =>
                    setSettings((current) => current ? { ...current, ai: { ...current.ai, [field]: undefined } } : current)
                  }>恢复内置</button>}
                </div>
              </div>
            );
          })}
        </div>
        <ModelVersionSettings onVersionChanged={() => {
          setOfflineRevision((value) => value + 1);
          setDetectedModels([]);
        }} />
        {hwProfile && (
          <div
            style={{
              marginTop: 10,
              padding: '10px 12px',
              borderRadius: 10,
              border: '1px solid var(--line)',
              background: 'var(--canvas)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
              <strong style={{ fontSize: 12.5 }}>🧠 本机算力画像与端侧大脑升舱</strong>
              <span className="tier-tag">
                {hwProfile.chipLabel} · {hwProfile.totalMemGb}GB 内存 · {hwProfile.tierLabel}
              </span>
            </div>
            <div className="settings-hint" style={{ margin: 0 }}>{hwProfile.headline}</div>
            {hwProfile.speculativeSupported && (
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={settings.ai.enableSpeculativeDecoding !== false}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      ai: { ...settings.ai, enableSpeculativeDecoding: e.target.checked }
                    })
                  }
                />
                🚀 启用推测解码加速（当选择 9B / 14B 外部 GGUF 主脑时，自动复用内置 4B 作为草稿模型提速 1.5–2×）
                {hwProfile.speculativeActive && (
                  <span className="tier-tag" style={{ color: '#10b981' }}>已激活</span>
                )}
              </label>
            )}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 8 }}>
              {(hwProfile.catalog || []).map((item: any) => (
                <div
                  key={item.id}
                  style={{
                    padding: '8px 10px',
                    borderRadius: 8,
                    border: `1px solid ${item.recommended ? 'var(--accent-border)' : 'var(--line)'}`,
                    background: item.recommended ? 'var(--accent-bg)' : 'var(--raised)',
                    fontSize: 11.5,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 4 }}>
                    <strong>{item.name}</strong>
                    {item.recommended && <span className="tier-tag">✨ 本机推荐</span>}
                  </div>
                  <div style={{ color: 'var(--muted)' }}>
                    {item.sizeLabel} · 需 ≥{item.minRamGb}GB · {item.expectedSpeed}
                  </div>
                  <div style={{ lineHeight: 1.45 }}>{item.summary}</div>
                  {!item.builtIn && (
                    <div style={{ marginTop: 2 }}>
                      <a
                        href={item.downloadUrl}
                        target="_blank"
                        rel="noreferrer"
                        style={{ color: 'var(--accent-text)', textDecoration: 'underline' }}
                      >
                        前往镜像下载 GGUF →
                      </a>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
        <div className="grid-2" style={{ marginTop: 8 }}>
          <div className="form-field">
            <label>接口协议</label>
            <select
              value={settings.ai.provider}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  ai: {
                    ...settings.ai,
                    provider: e.target.value as AppSettings['ai']['provider'],
                    baseUrl:
                      e.target.value === 'ollama'
                        ? 'http://127.0.0.1:11434'
                        : e.target.value === 'anthropic'
                          ? 'https://api.anthropic.com'
                          : e.target.value === 'gemini'
                            ? 'https://generativelanguage.googleapis.com'
                            : e.target.value === 'openai_responses'
                              ? 'https://api.openai.com/v1'
                              : 'https://dashscope.aliyuncs.com/compatible-mode/v1'
                  }
                })
              }
            >
              <option value="openai">OpenAI 兼容接口 (/chat/completions)</option>
              <option value="openai_responses">OpenAI Responses 原生 (/v1/responses · Codex)</option>
              <option value="anthropic">Anthropic 原生 (Claude /v1/messages)</option>
              <option value="gemini">Google Gemini 原生 (streamGenerateContent)</option>
              <option value="ollama">本地 Ollama</option>
            </select>
          </div>
          <div className="form-field">
            <label>Base URL</label>
            <input
              type="text"
              value={settings.ai.baseUrl}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  ai: { ...settings.ai, baseUrl: e.target.value }
                })
              }
            />
          </div>
        </div>

        <ModelProfilesBar settings={settings} setSettings={setSettings} flashBanner={flashBanner} />

        <div className="grid-2" style={{ marginTop: 10 }}>
          <div className="form-field">
            <label>API Key</label>
            <input
              type="password"
              value={settings.ai.apiKey}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  ai: { ...settings.ai, apiKey: e.target.value }
                })
              }
            />
          </div>
          <div className="form-field">
            <label>百炼工作空间 ID（选填）</label>
            <input
              type="text"
              value={settings.ai.workspaceId || ''}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  ai: { ...settings.ai, workspaceId: e.target.value }
                })
              }
            />
          </div>
        </div>

        <div className="grid-2" style={{ marginTop: 10 }}>
          <div className="form-field">
            <label>主模型</label>
            <div style={{ display: 'flex', gap: 6 }}>
              <input
                type="text"
                value={settings.ai.mainModel}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    ai: { ...settings.ai, mainModel: e.target.value }
                  })
                }
              />
              <button
                type="button"
                className="btn btn-ghost"
                disabled={checkingModel}
                onClick={async () => {
                  setCheckingModel(true);
                  setConnectionError('');
                  setDetectedModels([]);
                  try {
                    const result = await window.pilotAPI.detectModels(settings.ai);
                    if (!result.ok) setConnectionError(result.error);
                    else if (result.models.length) {
                      if (!result.bundled) setDetectedModels(result.models);
                      flashBanner(result.bundled ? `内置模型 ${result.models[0]} 已就绪` : `已检测到 ${result.models.length} 个模型`);
                    } else {
                      setConnectionError('服务已连接，模型列表为空。可手动填写可用模型名称。');
                    }
                  } catch (error) {
                    setConnectionError((error as Error).message);
                  } finally {
                    setCheckingModel(false);
                  }
                }}
              >
                {checkingModel ? '检测中…' : '检测连接'}
              </button>
            </div>
            {connectionError && <p className="composer-feedback" role="alert">{connectionError}</p>}
            {detectedModels.length > 0 && (
              <select
                style={{ marginTop: 6 }}
                value={settings.ai.mainModel}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    ai: { ...settings.ai, mainModel: e.target.value }
                  })
                }
              >
                {detectedModels.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            )}
          </div>

          <div className="form-field">
            <label>视觉模型</label>
            <input
              type="text"
              value={settings.ai.visionModel}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  ai: { ...settings.ai, visionModel: e.target.value }
                })
              }
            />
          </div>
        </div>

        <HarnessSettings
          enabled={settings.ai.harnessLearningEnabled !== false}
          learnFailures={settings.ai.harnessFailureLearningEnabled !== false}
          onChange={(harnessLearningEnabled, harnessFailureLearningEnabled) => setSettings({
            ...settings, ai: { ...settings.ai, harnessLearningEnabled, harnessFailureLearningEnabled }
          })}
        />
        <GrounderSettings config={settings.ai} onChange={(patch) => setSettings({ ...settings, ai: { ...settings.ai, ...patch } })} />

        <div className="grid-2" style={{ marginTop: 10 }}>
          <div className="form-field">
            <label>语音识别引擎</label>
            <select
              value={settings.ai.asrEngine || 'native'}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  ai: { ...settings.ai, asrEngine: e.target.value as any }
                })
              }
            >
              <option value="native">
                Apple Silicon / Windows 原生端侧语音引擎（免下载离线即用）
              </option>
              <option value="whisper_cli">
                本地 Whisper CLI / mlx_whisper（自动探测本机命令，离线高精度）
              </option>
              <option value="openai_whisper">
                Whisper / SenseVoice 兼容接口 (/audio/transcriptions)
              </option>
            </select>
          </div>

          <div className="form-field">
            <label>知识库向量模型</label>
            <input
              type="text"
              placeholder="text-embedding-v3"
              value={settings.ai.embeddingModel || ''}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  ai: { ...settings.ai, embeddingModel: e.target.value }
                })
              }
            />
          </div>

          <div className="form-field">
            <label>单会话成本预算上限（USD，0 为不限）</label>
            <input
              type="number"
              min="0"
              step="0.5"
              placeholder="例如 2.00（超预算自动暂停）"
              value={settings.ai.sessionBudgetUsd ?? ''}
              onChange={(e) => {
                const raw = e.target.value.trim();
                const val = raw === '' ? undefined : Math.max(0, Number(raw) || 0);
                setSettings({
                  ...settings,
                  ai: { ...settings.ai, sessionBudgetUsd: val }
                });
              }}
            />
          </div>
        </div>

      </section>
      <section id="settings-access" className="panel-card">
        <h2>权限与安全</h2>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 12 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontSize: 12, opacity: 0.8 }}>内核沙箱档位（Codex Sandbox Mode）</span>
              <select
                className="input"
                value={settings.ai.sandboxMode || (settings.ai.enableOsSandbox ? 'workspace-write' : 'danger-full-access')}
                onChange={(e) => {
                  const mode = e.target.value as 'read-only' | 'workspace-write' | 'danger-full-access';
                  setSettings({
                    ...settings,
                    ai: { ...settings.ai, sandboxMode: mode, enableOsSandbox: mode !== 'danger-full-access' }
                  });
                }}
              >
                <option value="read-only">只读沙箱（read-only · 禁止写盘）</option>
                <option value="workspace-write">工作区写隔离（workspace-write · 推荐）</option>
                <option value="danger-full-access">完全放行（danger-full-access）</option>
              </select>
            </label>

            <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontSize: 12, opacity: 0.8 }}>命令审批策略（Approval Policy）</span>
              <select
                className="input"
                value={settings.ai.approvalPolicy || (settings.ai.requireApprovalForSensitive ? 'on-request' : 'never')}
                onChange={(e) => {
                  const policy = e.target.value as 'untrusted' | 'on-request' | 'never';
                  setSettings({
                    ...settings,
                    ai: { ...settings.ai, approvalPolicy: policy, requireApprovalForSensitive: policy !== 'never' }
                  });
                }}
              >
                <option value="untrusted">严格模式（untrusted · 非白名单变更均确认）</option>
                <option value="on-request">按需确认（on-request · 推荐）</option>
                <option value="never">自动执行（never · 仅拦截 ExecPolicy 禁止项）</option>
              </select>
            </label>

            <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontSize: 12, opacity: 0.8 }}>推理强度档位（Reasoning Effort）</span>
              <select
                className="input"
                value={settings.ai.reasoningEffort || 'medium'}
                onChange={(e) => {
                  const effort = e.target.value as 'low' | 'medium' | 'high';
                  setSettings({
                    ...settings,
                    ai: { ...settings.ai, reasoningEffort: effort }
                  });
                }}
              >
                <option value="low">快速（low · 适合日常小修与极速响应）</option>
                <option value="medium">均衡（medium · 默认推荐）</option>
                <option value="high">深度推理（high · 适合架构重构与疑难排障）</option>
              </select>
            </label>
          </div>

          <label style={{ display: 'flex', gap: 8, alignItems: 'center', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={settings.ai.sandboxAllowNetwork !== false}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  ai: { ...settings.ai, sandboxAllowNetwork: e.target.checked }
                })
              }
            />
            <span>沙箱内允许终端外网访问（关闭后 macOS Seatbelt 将拦截外发网络连接）</span>
          </label>

          <label style={{ display: 'flex', gap: 8, alignItems: 'center', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={Boolean(settings.ai.enableOsSandbox)}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  ai: {
                    ...settings.ai,
                    enableOsSandbox: e.target.checked,
                    sandboxMode: e.target.checked ? 'workspace-write' : 'danger-full-access'
                  }
                })
              }
            />
            <span>
              限制终端命令的写入范围（macOS 工作目录与临时目录）
            </span>
          </label>

          <label style={{ display: 'flex', gap: 8, alignItems: 'center', cursor: 'pointer' }}>
            <input type="checkbox" checked={settings.ai.backgroundExecutionPreferred !== false}
              onChange={(event) => setSettings({ ...settings, ai: { ...settings.ai,
                backgroundExecutionPreferred: event.target.checked } })} />
            <span>优先在后台进行 Computer Use 操作</span>
          </label>

          <label style={{ display: 'flex', gap: 8, alignItems: 'center', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={settings.ai.requireApprovalForSensitive}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  ai: { ...settings.ai, requireApprovalForSensitive: e.target.checked }
                })
              }
            />
            <span>敏感操作需要手动确认</span>
          </label>

          {permissions.platform === 'darwin' && <label style={{ display: 'flex', gap: 8, alignItems: 'center', cursor: 'pointer' }}>
            <input type="checkbox" checked={settings.ai.confirmVerifiedDesktopMessages === true}
              onChange={(event) => setSettings({ ...settings, ai: { ...settings.ai,
                confirmVerifiedDesktopMessages: event.target.checked } })} />
            <span>微信、企微、飞书和钉钉发送前逐条确认（完全访问时也生效）</span>
          </label>}

          <label style={{ display: 'flex', gap: 8, alignItems: 'center', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={settings.ai.shakeToTakeover}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  ai: { ...settings.ai, shakeToTakeover: e.target.checked }
                })
              }
            />
            <span>晃动鼠标时停止桌面操作</span>
          </label>
        </div>

        <SystemPermissionsPanel backToDraft={model.backToDraft} permissions={permissions} setPermissions={setPermissions} workspaceDir={settings.workspaceDir} />
        <EngineeringGovernancePanel workspaceDir={settings.workspaceDir} onNotify={flashBanner} />
      </section>

      <PersonalConnectionSettings macOS={permissions.platform === 'darwin'} windows={permissions.platform === 'win32'} morning={settings.morningBrief}
        openSession={useSession} />

      <section className="panel-card" id="settings-automation-studio">
        <h2 style={{ margin: 0 }}>🤖 自然语言自动化工坊（目录监听 & 定时编排）</h2>
        <p className="settings-hint" style={{ marginTop: 4 }}>
          用一句话创建 24 小时个人自动化管家：支持文件夹新文件触发（自动按后缀/关键词过滤）、网页变化监控与每日/间隔定时巡检。
        </p>
        <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
          <input
            type="text"
            value={nlAutoInput}
            onChange={(e) => setNlAutoInput(e.target.value)}
            placeholder="例如：当下载目录出现新发票 PDF 时，自动抽取金额汇总成报销表"
            style={{ flex: 1 }}
            onKeyDown={async (e) => {
              if (e.key === 'Enter' && nlAutoInput.trim() && !nlAutoBusy) {
                setNlAutoBusy(true);
                try {
                  const res = await window.pilotAPI?.createNaturalAutomation?.(nlAutoInput.trim());
                  if (res?.ok) {
                    if (res.settings) setSettings(res.settings);
                    setNlAutoInput('');
                    flashBanner(res.summary || '✨ 已创建自动化规则');
                  } else {
                    flashBanner(res?.error || '创建自动化规则失败');
                  }
                } finally {
                  setNlAutoBusy(false);
                }
              }
            }}
          />
          <button
            type="button"
            className="btn btn-primary"
            disabled={nlAutoBusy || !nlAutoInput.trim()}
            onClick={async () => {
              setNlAutoBusy(true);
              try {
                const res = await window.pilotAPI?.createNaturalAutomation?.(nlAutoInput.trim());
                if (res?.ok) {
                  if (res.settings) setSettings(res.settings);
                  setNlAutoInput('');
                  flashBanner(res.summary || '✨ 已创建自动化规则');
                } else {
                  flashBanner(res?.error || '创建自动化规则失败');
                }
              } finally {
                setNlAutoBusy(false);
              }
            }}
          >
            {nlAutoBusy ? '生成中…' : '✨ 一句话创建规则'}
          </button>
        </div>

        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
          {[
            '当下载目录出现新发票 PDF 时，自动抽取金额汇总成报销 CSV',
            '每天晚上 9 点汇总今天新增的下载文件和已完成待办，生成晚报',
            '每隔 60 分钟检查一次本地磁盘与内存健康状态'
          ].map((preset) => (
            <button
              key={preset}
              type="button"
              className="btn btn-ghost"
              style={{ fontSize: 11.5, padding: '3px 8px' }}
              onClick={() => setNlAutoInput(preset)}
            >
              💡 {preset}
            </button>
          ))}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 12 }}>
          {(settings.eventRules || []).map((rule) => (
            <div
              key={rule.id}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
                padding: '7px 10px',
                borderRadius: 8,
                border: '1px solid var(--line)',
                background: 'var(--canvas)',
                fontSize: 12
              }}
            >
              <div>
                <strong>
                  {rule.source === 'folder' ? '📁' : rule.source === 'webpage' ? '🌐' : rule.source === 'calendar' ? '📅' : '📧'}{' '}
                  {rule.name}
                </strong>
                <div style={{ color: 'var(--muted)', fontSize: 11 }}>{rule.target} · {rule.prompt.slice(0, 60)}</div>
              </div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ fontSize: 11, padding: '2px 8px' }}
                  onClick={() =>
                    setSettings({
                      ...settings,
                      eventRules: (settings.eventRules || []).map((r) =>
                        r.id === rule.id ? { ...r, enabled: !r.enabled } : r
                      )
                    })
                  }
                >
                  {rule.enabled ? '✅ 已启用' : '⏸ 已暂停'}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ fontSize: 11, padding: '2px 8px' }}
                  onClick={() =>
                    setSettings({
                      ...settings,
                      eventRules: (settings.eventRules || []).filter((r) => r.id !== rule.id)
                    })
                  }
                >
                  删除
                </button>
              </div>
            </div>
          ))}
          {(settings.automations || []).map((auto) => (
            <div
              key={auto.id}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
                padding: '7px 10px',
                borderRadius: 8,
                border: '1px solid var(--line)',
                background: 'var(--canvas)',
                fontSize: 12
              }}
            >
              <div>
                <strong>⏰ {auto.name}</strong>
                <div style={{ color: 'var(--muted)', fontSize: 11 }}>
                  每 {auto.intervalMinutes} 分钟 · {auto.prompt.slice(0, 60)}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ fontSize: 11, padding: '2px 8px' }}
                  onClick={() =>
                    setSettings({
                      ...settings,
                      automations: (settings.automations || []).map((a) =>
                        a.id === auto.id ? { ...a, enabled: !a.enabled } : a
                      )
                    })
                  }
                >
                  {auto.enabled ? '✅ 已启用' : '⏸ 已暂停'}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ fontSize: 11, padding: '2px 8px' }}
                  onClick={() =>
                    setSettings({
                      ...settings,
                      automations: (settings.automations || []).filter((a) => a.id !== auto.id)
                    })
                  }
                >
                  删除
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>
      <section className="panel-card" id="settings-telemetry">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
          <div>
            <h2 style={{ margin: 0 }}>📊 运行效能与诊断看板（纯本机零上传）</h2>
            <p className="settings-hint" style={{ marginTop: 4 }}>
              本地记录最近 500 轮任务的路由分布、首字耗时、工具成功率与失败热点，帮助精准调优模型与技能。
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={async () => {
                const s = await window.pilotAPI?.getTelemetrySummary?.();
                if (s) setTelemetry(s);
              }}
            >
              🔄 刷新
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={async () => {
                const s = await window.pilotAPI?.clearTelemetry?.();
                if (s) setTelemetry(s);
                flashBanner('已清空本机效能统计记录。');
              }}
            >
              清空统计
            </button>
          </div>
        </div>
        {!telemetry || telemetry.totalTurns === 0 ? (
          <p className="settings-hint">暂无已记录任务数据，完成任意对话或自动化任务后会自动统计。</p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 8 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              <span className="tier-tag">总轮次：{telemetry.totalTurns}</span>
              <span className="tier-tag">成功率：{telemetry.successRate}%</span>
              <span className="tier-tag">平均耗时：{(telemetry.avgDurationMs / 1000).toFixed(1)}s（P95 {(telemetry.p95DurationMs / 1000).toFixed(1)}s）</span>
              {telemetry.avgFirstTokenMs > 0 && (
                <span className="tier-tag">平均首字：{(telemetry.avgFirstTokenMs / 1000).toFixed(2)}s</span>
              )}
              <span className="tier-tag">累计 Token：{telemetry.totalTokens.toLocaleString()}</span>
            </div>
            <div style={{ fontSize: 12, color: 'var(--muted)' }}>
              路由分布：⚡ 快车道 {telemetry.routeBreakdown.fast_lane} · 🟢 本地 4B {telemetry.routeBreakdown.local_4b} · 🔁 混合接力 {telemetry.routeBreakdown.hybrid_escalated} · ☁️ 云端 {telemetry.routeBreakdown.cloud}
            </div>
            {telemetry.topTools?.length > 0 && (
              <div style={{ fontSize: 12 }}>
                <strong>高频工具耗时与成功率：</strong>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
                  {telemetry.topTools.map((t: any) => (
                    <span key={t.name} className="attach-pill">
                      <code>{t.name}</code> · {t.calls}次 · {t.successRate}% · {t.avgMs}ms
                    </span>
                  ))}
                </div>
              </div>
            )}
            {telemetry.failureHotspots?.length > 0 && (
              <div style={{ fontSize: 12, color: '#fbbf24' }}>
                <strong>⚠️ 失败热点归因：</strong>
                {telemetry.failureHotspots.map((t: any) => `${t.name} (${t.errors}次失败)`).join(' · ')}
              </div>
            )}
          </div>
        )}
      </section>
      <section className="panel-card" id="settings-backup">
        <h2>📦 个人资产加密备份与跨机迁移</h2>
        <p className="settings-hint">
          一键打包你的常用资料卡、自定义 <code>/工作流</code>、实体记忆图谱、长期偏好与录屏技能（自动剔除 API Key 等敏感凭证；填入口令即可启用 AES-256-GCM 端到端加密），换机或双机 30 秒同步全部“手艺与记忆”。
        </p>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <input
            type="password"
            style={{ maxWidth: 260 }}
            placeholder="可选：加密/解密口令（留空则明文导出）"
            value={backupPassphrase}
            onChange={(e) => setBackupPassphrase(e.target.value)}
          />
          <button
            type="button"
            className="btn btn-primary"
            disabled={backupBusy}
            onClick={async () => {
              setBackupBusy(true);
              try {
                const res = await window.pilotAPI?.exportPersonalBackup?.(backupPassphrase);
                if (res?.ok) {
                  flashBanner(`✅ 已${res.encrypted ? '加密' : ''}导出个人资产备份包至 ${res.filePath}`);
                } else if (!res?.canceled) {
                  flashBanner(`⚠️ 导出失败：${res?.error || '未知错误'}`);
                }
              } finally {
                setBackupBusy(false);
              }
            }}
          >
            📤 一键导出备份包
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={backupBusy}
            onClick={async () => {
              setBackupBusy(true);
              try {
                const res = await window.pilotAPI?.importPersonalBackup?.(backupPassphrase);
                if (res?.ok) {
                  if (res.settings) setSettings(res.settings);
                  const s = res.summary || {};
                  flashBanner(
                    `✅ 已智能合并备份：资料卡 +${s.profileCards || 0}、/工作流 +${s.slashWorkflows || 0}、记忆 +${s.memories || 0}、技能 +${s.customSkills || 0}、图谱节点 +${s.entityNodes || 0}`
                  );
                } else if (!res?.canceled) {
                  flashBanner(`⚠️ 导入失败：${res?.error || '口令错误或文件损坏'}`);
                }
              } finally {
                setBackupBusy(false);
              }
            }}
          >
            📥 导入并智能合并
          </button>
        </div>
      </section>
      <OfflineModelDownloaderCard onNotify={flashBanner} />
      <section className="panel-card" id="settings-app">
        <h2>应用与更新</h2>
        {licenseStatus && (
          <div
            style={{
              marginBottom: 14,
              padding: '10px 12px',
              borderRadius: 10,
              background: 'var(--bg-subtle, rgba(148,163,184,0.1))',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 10,
              flexWrap: 'wrap',
              fontSize: 12.5
            }}
          >
            <div>
              <strong>🪪 离线授权状态：</strong>
              {licenseStatus.activated ? (
                <span>
                  ✅ 已激活 · <code>{licenseStatus.license?.id}</code>（{String(licenseStatus.license?.tier || 'pro').toUpperCase()}
                  {licenseStatus.license?.holder ? ` · ${licenseStatus.license.holder}` : ''} ·{' '}
                  {licenseStatus.license?.expiresAt ? `有效期至 ${String(licenseStatus.license.expiresAt).slice(0, 10)}` : '永久有效'}）
                </span>
              ) : (
                <span>⚠️ 未激活</span>
              )}
              <div style={{ fontSize: 11.5, opacity: 0.72, marginTop: 2 }}>
                设备码：<code>{licenseStatus.machineId}</code>
              </div>
            </div>
            <ImportRevocations/>
            {licenseStatus.activated && (
              <button
                type="button"
                className="btn btn-ghost"
                style={{ fontSize: 11.5, padding: '4px 10px' }}
                onClick={async () => {
                  const res = await window.pilotAPI?.deactivateLicense?.();
                  if (res?.status) setLicenseStatus(res.status);
                  flashBanner('已清除本地激活状态，请重新输入离线激活码。');
                }}
              >
                更换 / 重置激活码
              </button>
            )}
          </div>
        )}
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 }}>
          <span className="phase-badge">
            当前版本：v{updaterState.currentVersion} ({updaterState.platformArch})
          </span>
          <span style={{ fontSize: 12, color: 'var(--accent-text)' }}>
            {updaterState.statusMessage}
          </span>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <input
            type="text"
            placeholder="留空默认使用官方 ECS 更新源 (release.json / latest-mac.yml)"
            value={updateFeedInput}
            onChange={(e) => setUpdateFeedInput(e.target.value)}
          />
          <button
            type="button"
            className="btn btn-primary"
            disabled={updaterState.checking}
            onClick={async () => {
              const st = await window.pilotAPI.checkForUpdates(updateFeedInput);
              if (st) setUpdaterState(st);
            }}
          >
            {updaterState.checking ? '检查中…' : '🔄 检查更新'}
          </button>
          {updaterState.updateAvailable && updaterState.downloadUrl && !updaterState.downloadedFilePath && (
            updaterState.downloading ? (
              <button
                type="button"
                className="btn btn-ghost"
                onClick={async () => {
                  await window.pilotAPI?.cancelUpdateDownload?.();
                  flashBanner('⏸ 已暂停下载更新包（断点已保留）');
                }}
              >
                ⏸ 暂停下载 ({updaterState.downloadPercent ?? 0}%)
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                onClick={async () => {
                  const unsub = window.pilotAPI?.onUpdaterUpdated?.((st: any) => {
                    if (st) setUpdaterState(st);
                  });
                  try {
                    const st = await window.pilotAPI?.downloadUpdate?.();
                    if (st) setUpdaterState(st);
                  } finally {
                    unsub?.();
                  }
                }}
              >
                ⬇ 应用内断点下载 v{updaterState.latestVersion}
              </button>
            )
          )}
          {updaterState.downloadedFilePath && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={async () => {
                const res = await window.pilotAPI?.installDownloadedUpdate?.();
                if (res?.ok) flashBanner('🚀 正在挂载新版安装包，请拖入「应用程序」完成升级。');
              }}
            >
              🚀 一键挂载安装 v{updaterState.latestVersion}
            </button>
          )}
          {updaterState.updateAvailable && updaterState.downloadUrl && (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => window.open(updaterState.downloadUrl, '_blank')}
            >
              🌐 浏览器下载
            </button>
          )}
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => window.pilotAPI.openDistFolder()}
          >
            📂 打开安装包目录 (release/)
          </button>
        </div>
        {updaterState.downloading && (
          <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 10 }}>
            <div style={{ flex: 1, height: 6, borderRadius: 999, background: 'rgba(128,128,128,0.22)', overflow: 'hidden' }}>
              <div style={{ width: `${updaterState.downloadPercent ?? 0}%`, height: '100%', background: '#3b82f6' }} />
            </div>
            <span style={{ fontSize: 12 }}>{updaterState.downloadPercent ?? 0}%</span>
          </div>
        )}
        {updaterState.updateAvailable && updaterState.releaseNotes && (
          <div style={{ marginTop: 8, fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
            {updaterState.releaseNotes}
          </div>
        )}
      </section>
    </div>
  );
}
