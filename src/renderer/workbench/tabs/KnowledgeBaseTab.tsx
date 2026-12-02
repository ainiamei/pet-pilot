import React, { useState } from 'react';
import type { AppSettings, KnowledgeBaseStatus, KnowledgeChunkHit } from '../../../shared/types';

const KnowledgeBaseTab: React.FC<{
  settings: AppSettings;
  currentCwd?: string;
  kbStatus: KnowledgeBaseStatus;
  setKbStatus: (st: KnowledgeBaseStatus) => void;
  flashBanner: (msg: string) => void;
  onJumpAsk: (prompt: string) => void;
}> = ({ settings, currentCwd, kbStatus, setKbStatus, flashBanner, onJumpAsk }) => {
  const [kbQuery, setKbQuery] = useState('');
  const [kbHits, setKbHits] = useState<KnowledgeChunkHit[]>([]);

  return (
    <div className="page-scroll">
      <div className="panel-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <div>
            <h3 style={{ margin: 0 }}>📚 本地个人知识库混合检索引擎 (Local RAG · fs.watch 自动热同步)</h3>
            <div style={{ color: '#94a3b8', fontSize: 12, marginTop: 4 }}>
              支持挂载整个文件夹（如 <code>~/Documents</code>）或单篇 <strong>PDF / Word (.docx/.doc/.rtf) / Markdown / TXT / CSV / 代码文件</strong>；保存修改任意文件后后台自动增量更新切片。
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="btn btn-primary"
              disabled={kbStatus.indexing}
              onClick={async () => {
                const st = await window.pilotAPI.kbPickSource('folder');
                if (st) setKbStatus(st);
              }}
            >
              📂 挂载文件夹
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={kbStatus.indexing}
              onClick={async () => {
                const st = await window.pilotAPI.kbPickSource('file');
                if (st) setKbStatus(st);
              }}
            >
              📄 添加 PDF / Word / 文档
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={kbStatus.indexing}
              onClick={async () => {
                const target = currentCwd || settings.workspaceDir;
                const st = await window.pilotAPI.kbAddPath(target);
                if (st) setKbStatus(st);
                flashBanner('✅ 已完成当前工作区知识索引');
              }}
            >
              ⚡ 索引当前工作区
            </button>
          </div>
        </div>

        {(kbStatus.indexing || kbStatus.progressText) && (
          <div
            style={{
              marginTop: 12,
              padding: '10px 12px',
              borderRadius: 9,
              background: 'rgba(56, 189, 248, 0.14)',
              border: '1px solid rgba(56, 189, 248, 0.4)',
              color: '#bae6fd',
              fontSize: 12.5
            }}
          >
            {kbStatus.progressText || '⏳ 正在构建本地混合检索索引…'}
          </div>
        )}

        <div style={{ display: 'flex', gap: 12, marginTop: 12, flexWrap: 'wrap' }}>
          <span className="phase-badge">已挂载数据源：{kbStatus.sources.length} 个</span>
          <span className="phase-badge">已解析文档：{kbStatus.totalDocs} 份</span>
          <span className="phase-badge">知识切片总数：{kbStatus.totalChunks} 段</span>
          <span className="phase-badge">稠密向量切片：{kbStatus.vectorCount} 段</span>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 12 }}>
          {kbStatus.sources.length === 0 ? (
            <div style={{ color: '#64748b', fontSize: 12, padding: '8px 0' }}>
              尚未挂载本地知识库目录，点击上方「📂 挂载文件夹」或「📄 添加 PDF / Word / 文档」即可建立索引。
            </div>
          ) : (
            kbStatus.sources.map((src) => (
              <div
                key={src.id}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  background: '#0b1120',
                  padding: '10px 12px',
                  borderRadius: 10,
                  border: '1px solid rgba(148,163,184,0.2)'
                }}
              >
                <div>
                  <strong>
                    {src.kind === 'folder' ? '📂' : '📄'} {src.name}
                  </strong>
                  <span className="tier-tag" style={{ marginLeft: 8 }}>
                    {src.docCount} 份文档 · {src.chunkCount} 个切片
                  </span>
                  <span style={{ marginLeft: 8, fontSize: 11.5, color: '#6ee7b7' }}>
                    {src.hasVectors ? '🧬 向量+BM25混合索引' : '⚡ BM25全文索引'} · 自动增量监听中
                  </span>
                  <div style={{ fontSize: 11.5, color: '#64748b', marginTop: 3 }}>{src.path}</div>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={kbStatus.indexing}
                    onClick={async () => {
                      const st = await window.pilotAPI.kbAddPath(src.path);
                      if (st) setKbStatus(st);
                    }}
                  >
                    🔄 重建索引
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger"
                    onClick={async () => {
                      const st = await window.pilotAPI.kbRemoveSource(src.id);
                      if (st) setKbStatus(st);
                    }}
                  >
                    移除
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>

      <div className="panel-card">
        <h3>🔍 知识库毫秒级混合召回实测（带文件章节溯源）</h3>
        <div style={{ display: 'flex', gap: 8 }}>
          <input
            type="text"
            placeholder="输入任意问题或关键词测试本地文档召回效果…"
            value={kbQuery}
            onChange={(e) => setKbQuery(e.target.value)}
            onKeyDown={async (e) => {
              if (e.key === 'Enter' && kbQuery.trim()) {
                const res = await window.pilotAPI.kbSearch(kbQuery.trim());
                setKbHits(res || []);
              }
            }}
          />
          <button
            type="button"
            className="btn btn-primary"
            onClick={async () => {
              if (!kbQuery.trim()) return;
              const res = await window.pilotAPI.kbSearch(kbQuery.trim());
              setKbHits(res || []);
            }}
          >
            🔍 检索片段
          </button>
          {kbQuery.trim() && (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() =>
                onJumpAsk(
                  `请调用 knowledge_base_search 检索我的本地知识库并回答（务必注明引用的来源文件名）：${kbQuery.trim()}`
                )
              }
            >
              ↗ 去主对话基于知识库问答
            </button>
          )}
        </div>

        {kbHits.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 12 }}>
            {kbHits.map((h) => (
              <div
                key={h.chunkId}
                style={{
                  background: '#0b1120',
                  border: '1px solid rgba(56, 189, 248, 0.25)',
                  borderRadius: 10,
                  padding: '10px 12px'
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                  <strong style={{ color: '#93c5fd' }}>
                    📄 {h.fileName} · {h.heading}
                  </strong>
                  <span className="tier-tag">
                    相关性 {h.score} ({h.matchMode})
                  </span>
                </div>
                <pre className="semantic-pre" style={{ marginTop: 6 }}>
                  {h.snippet}
                </pre>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

export default KnowledgeBaseTab;
