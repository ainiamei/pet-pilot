import { useState } from 'react';
import type { AIModelConfig } from '../../../shared/types';

export function GrounderSettings({ config, onChange }: {
  config: AIModelConfig;
  onChange: (patch: Partial<AIModelConfig>) => void;
}) {
  const [testing, setTesting] = useState(false);
  const [status, setStatus] = useState('');
  const provider = config.grounderProvider ?? 'inherit';

  async function testConnection() {
    setTesting(true);
    setStatus('');
    try {
      const result = await window.pilotAPI.testGrounder({
        grounderProvider: provider, grounderBaseUrl: config.grounderBaseUrl,
        grounderApiKey: config.grounderApiKey, grounderModel: config.grounderModel
      });
      setStatus(result.ok ? '视觉接口已返回测试结果。' : result.error);
    } catch (error) {
      setStatus((error as Error).message);
    } finally {
      setTesting(false);
    }
  }

  return (
    <details className="settings-grounder">
      <summary>视觉定位专职模型</summary>
      <p className="settings-hint">用于定位桌面控件和核对操作后的画面。连接测试使用生成的图像。</p>
      <div className="grid-2">
        <label className="form-field">
          <span>视觉定位接口</span>
          <select value={provider} onChange={(event) => {
            setStatus('');
            onChange({ grounderProvider: event.target.value as AIModelConfig['grounderProvider'] });
          }}>
            <option value="inherit">使用现有视觉模型</option>
            <option value="openai">独立 OpenAI 兼容接口</option>
            <option value="ollama">独立 Ollama 接口</option>
          </select>
        </label>
        {provider !== 'inherit' && <>
          <label className="form-field">
            <span>模型名称</span>
            <input value={config.grounderModel ?? ''} onChange={(event) => onChange({ grounderModel: event.target.value })} />
          </label>
          <label className="form-field">
            <span>接口地址</span>
            <input type="url" placeholder={provider === 'ollama' ? 'http://127.0.0.1:11434' : 'https://example.com/v1'}
              value={config.grounderBaseUrl ?? ''} onChange={(event) => onChange({ grounderBaseUrl: event.target.value })} />
          </label>
          <label className="form-field">
            <span>独立 API Key</span>
            <input type="password" autoComplete="off" value={config.grounderApiKey ?? ''}
              onChange={(event) => onChange({ grounderApiKey: event.target.value })} />
          </label>
          <div className="form-field">
            <button type="button" className="btn btn-ghost" disabled={testing || !config.grounderModel?.trim()}
              onClick={testConnection}>{testing ? '测试中…' : '测试视觉连接'}</button>
            {status && <p role="status" className="settings-hint">{status}</p>}
          </div>
        </>}
      </div>
    </details>
  );
}
