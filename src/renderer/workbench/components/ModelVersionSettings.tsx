import { useEffect, useState } from 'react';
import type { ManagedModelKind, ManagedModelStatus } from '../../../main/models/modelVersionStore';

const labels = { text: '推理模型', image: '绘图模型' };
const stages = { transfer: '正在传输', verify: '正在校验 SHA-256', probe: '正在试运行新模型' };
const manifestExample = JSON.stringify({
  schemaVersion: 1, kind: 'text', version: 'Qwen3.5-4B 本地版本',
  bytes: 3032091584, sha256: '填入发布者提供的 64 位小写 SHA-256',
  source: { file: 'qwen3.5-4b.gguf' }
}, null, 2);

export function ModelVersionSettings({ onVersionChanged }: { onVersionChanged: () => void }) {
  const [status, setStatus] = useState<ManagedModelStatus>();
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    let active = true;
    const refresh = async () => {
      try {
        const next = await window.pilotAPI?.modelVersionStatus();
        if (active && next) setStatus(next);
      } catch {}
    };
    void refresh();
    const interval = setInterval(() => {
      if (working || status?.progress) void refresh();
    }, 750);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [working, Boolean(status?.progress)]);

  async function apply(operation: () => Promise<{ ok: boolean; installed?: boolean; error?: string }>, success: string) {
    setWorking(true);
    setMessage('');
    try {
      const result = await operation();
      if (!result.ok) throw new Error(result.error);
      if (result.installed !== false) {
        onVersionChanged();
        setMessage(success);
      }
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setWorking(false);
    }
  }

  const progress = status?.progress;
  const busy = working || Boolean(progress);
  const change = (kind: ManagedModelKind, action: 'rollback' | 'bundled') => apply(
    () => window.pilotAPI.changeModelVersion(kind, action),
    action === 'rollback' ? '已切回上一版本。' : '已停用管理版本。'
  );
  return (
    <details>
      <summary>本地模型版本</summary>
      <p className="settings-hint">已安装的管理版本优先使用。停用后恢复自选权重，未自选时使用安装包内置模型。</p>
      <div className="grid-2">
        {(['text', 'image'] as const).map((kind) => {
          const track = status?.[kind];
          return (
            <div className="form-field" key={kind}>
              <span>{labels[kind]} · {track?.active?.version ?? '默认权重'}</span>
              <span className="settings-hint">上一版本 {track?.previous?.version ?? (track?.previous === null ? '默认权重' : '无')}</span>
              <div className="theme-choices">
                {track?.previous !== undefined && <button type="button" className="btn btn-ghost" disabled={busy}
                  onClick={() => void change(kind, 'rollback')}>回滚</button>}
                {track?.active && <button type="button" className="btn btn-ghost" disabled={busy}
                  onClick={() => void change(kind, 'bundled')}>停用管理版本</button>}
              </div>
            </div>
          );
        })}
      </div>
      <div className="theme-choices">
        <button type="button" className="btn btn-ghost" disabled={busy}
          onClick={() => void apply(() => window.pilotAPI.installModelVersion(), '校验和试运行通过，已启用新版本。')}>
          从清单安装或续传
        </button>
        {progress && <button type="button" className="btn btn-ghost"
          onClick={() => void window.pilotAPI.cancelModelVersion()}>取消</button>}
      </div>
      {progress && <div role="status">
        {labels[progress.kind]} · {progress.version} · {stages[progress.stage]}
        {progress.stage === 'transfer' && <progress aria-label="权重文件传输" value={progress.bytes} max={progress.total} />}
      </div>}
      {message && <p role="status">{message}</p>}
      <details>
        <summary>版本清单格式</summary>
        <p className="settings-hint">使用可信发布者提供的校验值和实际文件大小。清单和本地文件放在同一目录，也可将 source 改为包含 url 的对象，从 Hugging Face 或 GitHub 模型发行页下载。绘图权重使用 kind 为 image，并指定完整的 safetensors 权重。</p>
        <pre>{manifestExample}</pre>
      </details>
    </details>
  );
}
