import React, { useState } from 'react';
import type { AppSettings, SystemPermissions, UpdaterState } from '../../../shared/types';

const SettingsTab: React.FC<{
  settings: AppSettings;
  setSettings: (s: AppSettings) => void;
  permissions: SystemPermissions;
  setPermissions: (p: SystemPermissions) => void;
  updaterState: UpdaterState;
  setUpdaterState: (u: UpdaterState) => void;
  keychainAvailable: boolean;
  saveBanner: string;
  flashBanner: (msg: string) => void;
}> = ({
  settings,
  setSettings,
  permissions,
  setPermissions,
  updaterState,
  setUpdaterState,
  keychainAvailable,
  saveBanner,
  flashBanner
}) => {
  const [detectedModels, setDetectedModels] = useState<string[]>([]);
  const [updateFeedInput, setUpdateFeedInput] = useState('');

  return (
    <div className="page-scroll">
      <div className="panel-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <h3>🧠 多模型智能路由与系统钥匙串安全配置</h3>
          <div style={{ display: 'flex', gap: 8 }}>
            {keychainAvailable && (
              <span className="phase-badge" style={{ color: '#6ee7b7' }}>
                🔐 系统级钥匙串硬件加密保护中 (safeStorage)
              </span>
            )}
            {saveBanner && <span className="phase-badge">{saveBanner}</span>}
          </div>
        </div>

        <div className="grid-2" style={{ marginTop: 8 }}>
          <div className="form-field">
            <label>接口协议</label>
            <select
              value={settings.ai.provider}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  ai: { ...settings.ai, provider: e.target.value as any }
                })
              }
            >
              <option value="openai">OpenAI 兼容接口（百炼 / DeepSeek / OpenAI / Claude网关）</option>
              <option value="ollama">本地 Ollama 服务 (http://127.0.0.1:11434)</option>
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
            <label>
              API Key {keychainAvailable ? '（磁盘落盘自动经由 macOS Keychain / Windows DPAPI 加密）' : ''}
            </label>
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
            <label>百炼业务空间 ID (X-DashScope-WorkSpace)</label>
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
            <label>主规划与工具执行模型 (推荐 qwen-plus / claude-sonnet)</label>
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
                onClick={async () => {
                  const list = await window.pilotAPI.detectModels(settings.ai);
                  if (Array.isArray(list) && list.length) {
                    setDetectedModels(list);
                    flashBanner(`✅ 探测到 ${list.length} 个可用模型`);
                  } else {
                    flashBanner('⚠️ 未拉取到模型列表');
                  }
                }}
              >
                🔍 检测
              </button>
            </div>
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
            <label>第4层 SoM 视觉与多模态看图模型 (推荐 gui-plus-2026-02-26 / qwen-vl-max)</label>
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

        <div className="grid-2" style={{ marginTop: 10 }}>
          <div className="form-field">
            <label>🎙️ 端侧离线语音识别引擎 (Option+V 随时唤醒)</label>
            <select
              value={settings.ai.asrEngine || 'native'}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  ai: { ...settings.ai, asrEngine: e.target.value as any }
                })
              }
            >
              <option value="native">Apple Silicon / Windows 原生端侧语音引擎（免下载离线即用）</option>
              <option value="whisper_cli">本地 Whisper CLI / mlx_whisper</option>
              <option value="openai_whisper">Whisper / SenseVoice 兼容接口 (/audio/transcriptions)</option>
            </select>
          </div>

          <div className="form-field">
            <label>🧬 本地知识库向量 Embedding 模型</label>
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
            <span>🛡️ 开启终端内核级目录写隔离沙箱（macOS <code>sandbox-exec</code>）</span>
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
            <span>⚠️ 敏感操作强制人工举牌审批</span>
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
            <span>🤚 物理晃动鼠标立即中断接管（Shake-to-Takeover）</span>
          </label>
        </div>

        <div style={{ marginTop: 14 }}>
          <button
            type="button"
            className="btn btn-primary"
            onClick={async () => {
              const saved = await window.pilotAPI.updateSettings({ ai: settings.ai });
              setSettings(saved);
              flashBanner('✅ 配置已加密保存');
            }}
          >
            💾 保存设置
          </button>
        </div>
      </div>

      <div className="panel-card">
        <h3>🛡️ 操作系统无障碍权限状态 ({permissions.platform})</h3>
        <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
          <span className="phase-badge">
            辅助功能 (AXPress 语义直控): {permissions.accessibility ? '✅ 已授权' : '⚠️ 待开启'}
          </span>
          <span className="phase-badge">
            录屏权限 (SoM 视觉兜底): {permissions.screenRecording ? '✅ 已授权' : '可选'}
          </span>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => window.pilotAPI.requestPermissions()}
          >
            🔓 打开系统辅助功能授权
          </button>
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
      </div>

      <div className="panel-card">
        <h3>📦 双端正式安装包签名公证与增量自动更新 (electron-builder)</h3>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 }}>
          <span className="phase-badge">
            当前版本：v{updaterState.currentVersion} ({updaterState.platformArch})
          </span>
          <span style={{ fontSize: 12, color: '#93c5fd' }}>{updaterState.statusMessage}</span>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <input
            type="text"
            placeholder="可选：私有/GitHub Releases 更新源 JSON URL"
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
      </div>
    </div>
  );
};

export default SettingsTab;
