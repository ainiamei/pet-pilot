import { useEffect, useState } from 'react';
import type { WorkbenchState } from '../useWorkbenchState';

export default function KnowledgeBaseTab({ model }: { model: WorkbenchState }) {
  const {
    currentSession, flashBanner, handleSend, kbHits, kbQuery, kbStatus, setActiveNav, setKbHits,
    setKbQuery, setKbStatus, settings,
  } = model;
  const [presetFolders, setPresetFolders] = useState<Array<{ label: string; path: string; icon: string }>>([]);
  useEffect(() => {
    window.pilotAPI?.kbPresetFolders?.().then((items: Array<{ label: string; path: string; icon: string }>) => {
      if (Array.isArray(items)) setPresetFolders(items);
    }).catch(() => {});
  }, []);
  if (!settings) return null;

  return (
    <div className="page-scroll">
      <div className="panel-card">
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 8
          }}
        >
          <div>
            <h3
              style={{
                margin: 0
              }}
            >
              {'📚 本地个人知识库混合检索引擎 (Local RAG · BM25 + Vector)'}
            </h3>
            <div
              style={{
                color: 'var(--muted)',
                fontSize: 12,
                marginTop: 4
              }}
            >
              {'支持直接挂载整个文件夹（如 '}
              <code>{'~/Documents'}</code>
              {'）或单篇 '}
              <strong>{'PDF / Word (.docx/.doc) / Excel (.xlsx) / PPT (.pptx) / Markdown / TXT / CSV / 代码文件'}</strong>
              {'；已挂载目录开启实时文件变更监听，新增/修改文档静默增量更新向量索引。'}
            </div>
          </div>
          <div
            style={{
              display: 'flex',
              gap: 8
            }}
          >
            <button
              type="button"
              className="btn btn-primary"
              disabled={kbStatus.indexing}
              onClick={async () => {
                const st2 = await window.pilotAPI.kbPickSource('folder');
                if (st2) setKbStatus(st2);
              }}
            >
              {'📂 挂载文件夹'}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={kbStatus.indexing}
              onClick={async () => {
                const st2 = await window.pilotAPI.kbPickSource('file');
                if (st2) setKbStatus(st2);
              }}
            >
              {'📄 添加 PDF / Word / 文档'}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={kbStatus.indexing}
              onClick={async () => {
                const target = currentSession?.currentCwd || settings.workspaceDir;
                const st2 = await window.pilotAPI.kbAddPath(target);
                if (st2) setKbStatus(st2);
                flashBanner(`✅ 已完成当前工作区知识索引`);
              }}
            >
              {'⚡ 索引当前工作区'}
            </button>
          </div>
        </div>
        {kbStatus.indexing && (
          <div
            style={{
              marginTop: 12,
              padding: '10px 12px',
              borderRadius: 9,
              background: 'rgba(56, 189, 248, 0.14)',
              border: '1px solid rgba(56, 189, 248, 0.4)',
              color: 'var(--accent-text)',
              fontSize: 12.5
            }}
          >
            {'⏳ '}
            {kbStatus.progressText || '正在构建本地混合检索索引…'}
          </div>
        )}
        <div
          style={{
            display: 'flex',
            gap: 12,
            marginTop: 12,
            flexWrap: 'wrap'
          }}
        >
          <span className="phase-badge">
            {'已挂载数据源：'}
            {kbStatus.sources.length}
            {' 个'}
          </span>
          <span className="phase-badge">
            {'已解析文档：'}
            {kbStatus.totalDocs}
            {' 份'}
          </span>
          <span className="phase-badge">
            {'知识切片总数：'}
            {kbStatus.totalChunks}
            {' 段'}
          </span>
          <span className="phase-badge">
            {'稠密向量切片：'}
            {kbStatus.vectorCount}
            {' 段'}
          </span>
        </div>
        {presetFolders.length > 0 && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 12, padding: '8px 10px', borderRadius: 10, background: 'var(--canvas)', border: '1px solid var(--line)' }}>
            <span style={{ fontSize: 12, color: 'var(--muted)' }}>⚡ 一键静默监听个人目录：</span>
            {presetFolders.map((folder) => {
              const mounted = kbStatus.sources.find((s) => s.path === folder.path);
              return (
                <button
                  key={folder.path}
                  type="button"
                  className={mounted ? 'btn btn-primary' : 'btn btn-ghost'}
                  style={{ fontSize: 12, padding: '4px 10px', borderRadius: 999 }}
                  disabled={kbStatus.indexing}
                  onClick={async () => {
                    if (mounted) {
                      const st2 = await window.pilotAPI.kbRemoveSource(mounted.id);
                      if (st2) setKbStatus(st2);
                      flashBanner(`已停止监听 ${folder.label}`);
                    } else {
                      flashBanner(`正在静默索引并开启实时监听：${folder.label}…`);
                      const st2 = await window.pilotAPI.kbAddPath(folder.path);
                      if (st2) setKbStatus(st2);
                      flashBanner(`✅ 已开启实时静默监听：${folder.label}`);
                    }
                  }}
                >
                  {folder.icon} {folder.label} {mounted ? '✓ 监听中' : '+ 开启'}
                </button>
              );
            })}
          </div>
        )}
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            marginTop: 12
          }}
        >
          {kbStatus.sources.length === 0 ? (
            <div
              style={{
                color: 'var(--muted)',
                fontSize: 12,
                padding: '8px 0'
              }}
            >
              {
                '尚未挂载本地知识库目录，点击上方「📂 挂载文件夹」或「📄 添加 PDF / Word / 文档」即可建立索引。'
              }
            </div>
          ) : (
            kbStatus.sources.map((src) => (
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  background: 'var(--canvas)',
                  padding: '10px 12px',
                  borderRadius: 10,
                  border: '1px solid var(--line)'
                }}
                key={src.id}
              >
                <div>
                  <strong>
                    {src.kind === 'folder' ? '📂' : '📄'} {src.name}
                  </strong>
                  <span
                    className="tier-tag"
                    style={{
                      marginLeft: 8
                    }}
                  >
                    {src.docCount}
                    {' 份文档 · '}
                    {src.chunkCount}
                    {' 个切片'}
                  </span>
                  <span
                    style={{
                      marginLeft: 8,
                      fontSize: 11.5,
                      color: 'var(--success-text)'
                    }}
                  >
                    {src.hasVectors ? '🧬 向量+BM25混合索引' : '⚡ BM25全文索引'}
                  </span>
                  <div
                    style={{
                      fontSize: 11.5,
                      color: 'var(--muted)',
                      marginTop: 3
                    }}
                  >
                    {src.path}
                  </div>
                </div>
                <div
                  style={{
                    display: 'flex',
                    gap: 8
                  }}
                >
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={kbStatus.indexing}
                    onClick={async () => {
                      const st2 = await window.pilotAPI.kbAddPath(src.path);
                      if (st2) setKbStatus(st2);
                    }}
                  >
                    {'🔄 重建索引'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger"
                    onClick={async () => {
                      const st2 = await window.pilotAPI.kbRemoveSource(src.id);
                      if (st2) setKbStatus(st2);
                    }}
                  >
                    {'移除'}
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
      <div className="panel-card">
        <h3>{'🔍 知识库毫秒级混合召回实测（带文件章节溯源）'}</h3>
        <div
          style={{
            display: 'flex',
            gap: 8
          }}
        >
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
            {'🔍 检索片段'}
          </button>
          {kbQuery.trim() && (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                setActiveNav('tasks');
                handleSend(
                  `请调用 knowledge_base_search 检索我的本地知识库并回答（务必注明引用的来源文件名）：${kbQuery.trim()}`
                );
              }}
            >
              {'↗ 去主对话基于知识库问答'}
            </button>
          )}
        </div>
        {kbHits.length > 0 && (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              marginTop: 12
            }}
          >
            {kbHits.map((h2) => (
              <div
                style={{
                  background: 'var(--canvas)',
                  border: '1px solid rgba(56, 189, 248, 0.25)',
                  borderRadius: 10,
                  padding: '10px 12px'
                }}
                key={h2.chunkId}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    fontSize: 12
                  }}
                >
                  <strong
                    style={{
                      color: 'var(--accent-text)'
                    }}
                  >
                    {'📄 '}
                    {h2.fileName}
                    {' · '}
                    {h2.heading}
                  </strong>
                  <span className="tier-tag">
                    {'相关性 '}
                    {h2.score}
                    {' ('}
                    {h2.matchMode}
                    {')'}
                  </span>
                </div>
                <pre
                  className="semantic-pre"
                  style={{
                    marginTop: 6
                  }}
                >
                  {h2.snippet}
                </pre>
                <button type="button" className="link-btn" onClick={async () => {
                  try {
                    const error = await window.pilotAPI.kbOpenSource(h2.chunkId);
                    if (error) flashBanner(error);
                  } catch (error) { flashBanner((error as Error).message); }
                }}>打开原文</button>
                <button type="button" className="link-btn" onClick={async () => {
                  try {
                    await window.pilotAPI.changeCanvas({ type: 'pin', card: { kind: 'knowledge', title: h2.heading || h2.fileName,
                      source: h2.fileName, text: h2.snippet } });
                    flashBanner('已钉入灵感画布。');
                  } catch (error) { flashBanner((error as Error).message); }
                }}>钉入灵感画布</button>
                <button type="button" className="link-btn" onClick={() => {
                  setActiveNav('tasks');
                  void handleSend(`请把知识库命中文件「${h2.sourcePath}」里的核心内容简要整理一下，准备发给微信联系人`);
                }}>💬 引用并转发</button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
