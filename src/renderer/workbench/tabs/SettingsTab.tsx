import type {
AppSettings
} from '../../../shared/types';
import { PersonalConnectionSettings } from '../components/PersonalConnectionSettings';
import { GrounderSettings } from '../components/GrounderSettings';
import { WorkbenchIcon } from '../WorkbenchIcon';
import type { WorkbenchState } from '../useWorkbenchState';

export default function SettingsTab({ model }: { model: WorkbenchState }) {
  const {
    checkingModel, connectionError, detectedModels, flashBanner, permissions, setCheckingModel,
    setConnectionError, setDetectedModels, setPermissions, setSettings, settings, setUpdateFeedInput,
    setUpdaterState, updateFeedInput, updaterState, useSession,
  } = model;
  if (!settings) return null;

  return (
    <div className="page-scroll settings-page">
      <nav className="settings-sections" aria-label="设置分组">
        {[['settings-appearance', '外观'], ['settings-model', '模型服务'], ['settings-access', '权限与安全'], ['settings-connections', '远程与日程'], ['settings-app', '应用与更新']].map(([id, label]) => (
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
      <section id="settings-model" className="panel-card">
        <h2>模型服务</h2>
        <p className="settings-hint">配置聊天、视觉和知识库使用的模型。</p>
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
                    baseUrl: e.target.value === 'ollama' ? 'http://127.0.0.1:11434' : 'https://dashscope.aliyuncs.com/compatible-mode/v1'
                  }
                })
              }
            >
              <option value="openai">OpenAI 兼容接口</option>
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
                      setDetectedModels(result.models);
                      flashBanner(`已检测到 ${result.models.length} 个模型`);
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
        </div>

      </section>
      <section id="settings-access" className="panel-card">
        <h2>权限与安全</h2>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 12 }}>
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={Boolean(settings.ai.enableOsSandbox)}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  ai: { ...settings.ai, enableOsSandbox: e.target.checked }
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

        <h3 className="settings-subhead">系统授权</h3>
        <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
          <span className="phase-badge">
            辅助功能 (AXPress 语义直控): {permissions.accessibility ? '✅ 已授权' : '⚠️ 待开启'}
          </span>
          <span className="phase-badge">
            录屏权限 (SoM 视觉兜底): {permissions.screenRecording ? '✅ 已授权' : '可选'}
          </span>
          {permissions.platform === 'darwin' && (
            <span className="phase-badge">输入监控（宏录制） · {permissions.inputMonitoring ? '已授权' : '待开启'}</span>
          )}
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => window.pilotAPI.requestPermissions()}
          >
            🔓 打开系统辅助功能授权
          </button>
          {permissions.platform === 'darwin' && (
            <button type="button" className="btn btn-ghost"
              onClick={() => window.pilotAPI.openInputMonitoringSettings()}>打开输入监控</button>
          )}
          <button
            type="button"
            className="btn btn-ghost"
            onClick={async () => {
              const p = await window.pilotAPI.checkPermissions();
              if (p) setPermissions(p);
            }}
          >
            🔄 刷新状态
          </button>
        </div>
      </section>

      <PersonalConnectionSettings macOS={permissions.platform === 'darwin'} windows={permissions.platform === 'win32'} morning={settings.morningBrief}
        openSession={useSession} />
      <section className="panel-card" id="settings-app">
        <h2>应用与更新</h2>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 }}>
          <span className="phase-badge">
            当前版本：v{updaterState.currentVersion} ({updaterState.platformArch})
          </span>
          <span style={{ fontSize: 12, color: 'var(--accent-text)' }}>
            {updaterState.statusMessage}
          </span>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <input
            type="text"
            placeholder="更新清单 JSON 地址"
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
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => window.pilotAPI.openDistFolder()}
          >
            📂 打开安装包目录 (release/)
          </button>
        </div>
      </section>
    </div>
  );
}
