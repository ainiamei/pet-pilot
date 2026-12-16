import { useCallback, useEffect, useState } from 'react';

interface OfflineModelCatalogItemView {
  id: string;
  name: string;
  filename: string;
  role: string;
  approxSizeLabel: string;
  defaultUrl: string;
  description: string;
  installed?: boolean;
  installedBytes?: number;
  partialBytes?: number;
  progress?: {
    id?: string;
    downloadedBytes: number;
    totalBytes: number;
    percent: number;
    status: string;
    speedBytesPerSec?: number;
    error?: string;
  };
}

function fmtBytes(n: number): string {
  if (!n || n <= 0) return '0 B';
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

export function OfflineModelDownloaderCard({ onNotify }: { onNotify: (msg: string) => void }) {
  const [items, setItems] = useState<OfflineModelCatalogItemView[]>([]);
  const [customUrlById, setCustomUrlById] = useState<Record<string, string>>({});
  const [progressById, setProgressById] = useState<Record<string, OfflineModelCatalogItemView['progress']>>({});

  const refresh = useCallback(async () => {
    try {
      const list = await window.pilotAPI?.listOfflineModelCatalog?.();
      if (Array.isArray(list)) setItems(list);
    } catch {}
  }, []);

  useEffect(() => {
    void refresh();
    const unsub = window.pilotAPI?.onOfflineModelProgress?.((info: any) => {
      if (!info?.id) return;
      setProgressById((prev) => ({ ...prev, [info.id]: info }));
      if (info.status === 'completed' || info.status === 'cancelled' || info.status === 'error') {
        void refresh();
      }
    });
    return () => {
      try {
        unsub?.();
      } catch {}
    };
  }, [refresh]);

  if (items.length === 0) return null;

  return (
    <section className="panel-card" id="settings-offline-downloader">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <h2>📦 精简版按需下载离线模型（断点续传）</h2>
        <button type="button" className="btn btn-ghost" style={{ fontSize: 12 }} onClick={() => void refresh()}>
          🔄 刷新状态
        </button>
      </div>
      <p style={{ fontSize: 12.5, opacity: 0.78, marginTop: 4, marginBottom: 12 }}>
        轻量版（Lite）用户可按需拉取离线 GGUF 权重至本地，支持 HTTP Range 断点续传、暂停续下与 SHA-256 完整性校验；也支持粘贴自建 ECS/内网镜像直链。
      </p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {items.map((item) => {
          const prog = progressById[item.id] || item.progress;
          const active = prog?.status === 'downloading' || prog?.status === 'verifying';
          return (
            <div
              key={item.id}
              style={{
                padding: '10px 12px',
                borderRadius: 10,
                background: 'var(--bg-subtle, rgba(148,163,184,0.09))',
                display: 'flex',
                flexDirection: 'column',
                gap: 6
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <div>
                  <strong style={{ fontSize: 13 }}>{item.name}</strong>
                  <span style={{ fontSize: 11.5, opacity: 0.72, marginLeft: 8 }}>
                    {item.filename} · {item.approxSizeLabel}
                  </span>
                </div>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  {item.installed ? (
                    <span className="phase-badge" style={{ fontSize: 11 }}>
                      ✅ 已就绪 ({fmtBytes(item.installedBytes || 0)})
                    </span>
                  ) : item.partialBytes && item.partialBytes > 0 ? (
                    <span className="phase-badge" style={{ fontSize: 11 }}>
                      ⏸ 已缓存 {fmtBytes(item.partialBytes)}（可续传）
                    </span>
                  ) : null}
                  {active ? (
                    <button
                      type="button"
                      className="btn btn-ghost"
                      style={{ fontSize: 11.5, padding: '3px 10px' }}
                      onClick={async () => {
                        await window.pilotAPI?.cancelOfflineModelDownload?.(item.id);
                        onNotify(`⏸ 已暂停下载 ${item.name}（断点已保留）`);
                      }}
                    >
                      ⏸ 暂停
                    </button>
                  ) : (
                    <button
                      type="button"
                      className={item.installed ? 'btn btn-ghost' : 'btn btn-primary'}
                      style={{ fontSize: 11.5, padding: '3px 10px' }}
                      onClick={async () => {
                        onNotify(`⬇️ 开始拉取 ${item.name}…`);
                        const res = await window.pilotAPI?.downloadOfflineModel?.({
                          id: item.id,
                          customUrl: customUrlById[item.id] || undefined
                        });
                        if (res?.ok) {
                          onNotify(`✅ ${item.name} 下载并校验完成！`);
                        } else if (!res?.cancelled) {
                          onNotify(`❌ ${item.name} 下载失败：${res?.error || '未知错误'}`);
                        }
                        void refresh();
                      }}
                    >
                      {item.installed ? '重新下载' : item.partialBytes ? '▶ 继续续传' : '⬇ 下载模型'}
                    </button>
                  )}
                </div>
              </div>
              <div style={{ fontSize: 11.5, opacity: 0.75 }}>{item.description}</div>
              {!item.installed && (
                <input
                  type="text"
                  className="input"
                  style={{ fontSize: 11.5 }}
                  placeholder={`可选镜像直链（留空使用默认源：${item.defaultUrl}）`}
                  value={customUrlById[item.id] || ''}
                  onChange={(e) => setCustomUrlById((prev) => ({ ...prev, [item.id]: e.target.value }))}
                />
              )}
              {prog && (active || prog.status === 'error') && (
                <div style={{ fontSize: 11.5 }}>
                  {prog.status === 'error' ? (
                    <span style={{ color: '#f87171' }}>错误：{prog.error}</span>
                  ) : (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <div style={{ flex: 1, height: 6, borderRadius: 999, background: 'rgba(128,128,128,0.22)', overflow: 'hidden' }}>
                        <div style={{ width: `${prog.percent || 0}%`, height: '100%', background: '#3b82f6' }} />
                      </div>
                      <span>
                        {prog.status === 'verifying'
                          ? '校验 SHA-256…'
                          : `${prog.percent}% (${fmtBytes(prog.downloadedBytes)}${prog.totalBytes ? ` / ${fmtBytes(prog.totalBytes)}` : ''})`}
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
