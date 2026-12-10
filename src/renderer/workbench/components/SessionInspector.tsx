import { ArtifactSandboxPane, UnifiedDiffBlock } from './InspectorWidgets';
import { GitDiffReviewerPane } from './GitDiffReviewerPane';
import { WorkbenchIcon } from '../WorkbenchIcon';
import type { WorkbenchState } from '../useWorkbenchState';

export default function SessionInspector({ model }: { model: WorkbenchState }) {
  const {
    activeArtifact, currentSession, currentSessionId, flashBanner, inspectorTab, setInspectorTab,
    setShowInspector, tierLabelMap,
  } = model;

  return (
    <aside className="wb-inspector" id="workbench-inspector" aria-label="任务检视器">
    <div className="inspector-heading">
      <strong>检视器</strong>
      <button className="icon-button" type="button" aria-label="关闭检视器" onClick={() => setShowInspector(false)}>
        <WorkbenchIcon name="close" />
      </button>
    </div>
    <div className="insp-tabs">
      <button
        type="button"
        className={`insp-tab ${inspectorTab === 'semantic' ? 'active' : ''}`}
        onClick={() => setInspectorTab('semantic')}
      >
        🧭 语义/浏览器 ({currentSession?.screenActions.length || 0})
      </button>
      <button
        type="button"
        className={`insp-tab ${inspectorTab === 'terminal' ? 'active' : ''}`}
        onClick={() => setInspectorTab('terminal')}
      >
        💻 终端 ({currentSession?.terminalLogs?.length || 0})
      </button>
      <button
        type="button"
        className={`insp-tab ${inspectorTab === 'diffs' ? 'active' : ''}`}
        onClick={() => setInspectorTab('diffs')}
      >
        ⏪ 时光机 ({currentSession?.fileDiffs.length || 0})
      </button>
      <button
        type="button"
        className={`insp-tab ${inspectorTab === 'git' ? 'active' : ''}`}
        onClick={() => setInspectorTab('git')}
      >
        🔍 变更审查
      </button>
      <button type="button" className={`insp-tab ${inspectorTab === 'artifacts' ? 'active' : ''}`}
        onClick={() => setInspectorTab('artifacts')}>
        预览
      </button>
    </div>

    <div className="insp-body">
      {inspectorTab === 'git' && <GitDiffReviewerPane model={model} />}

      {inspectorTab === 'artifacts' && (
        <ArtifactSandboxPane
          artifact={activeArtifact && activeArtifact.sessionId === currentSessionId ? activeArtifact.item : null}
          onNotify={flashBanner}
        />
      )}

      {inspectorTab === 'semantic' &&
        (!currentSession || currentSession.screenActions.length === 0 ? (
          <div style={{ color: 'var(--muted)', textAlign: 'center', marginTop: 40, fontSize: 12 }}>
            实时展示系统脚本、浏览器 `@b` DOM 树、桌面 `@u` 无障碍树及 SoM 标尺轨迹 🧭
          </div>
        ) : (
          currentSession.screenActions.map((act) => (
            <div key={act.id} className="shot-card">
              {act.screenshotDataUrl && (
                <div className="shot-img-wrap">
                  <img src={act.screenshotDataUrl} alt={act.description} />
                </div>
              )}
              <div className="shot-caption">
                <div className="tier-tag">{tierLabelMap[act.tier] || act.tier}</div>
                <div style={{ fontWeight: 600 }}>{act.description}</div>
                {act.semanticDump && (
                  <pre className="semantic-pre">{act.semanticDump}</pre>
                )}
              </div>
            </div>
          ))
        ))}

      {inspectorTab === 'terminal' &&
        (!currentSession?.terminalLogs || currentSession.terminalLogs.length === 0 ? (
          <div style={{ color: 'var(--muted)', textAlign: 'center', marginTop: 40, fontSize: 12 }}>
            有状态终端执行的每条命令与输出将实时记录在此 💻
          </div>
        ) : (
          currentSession.terminalLogs.map((log) => (
            <div key={log.id} className="shot-card" style={{ padding: 10 }}>
              <div style={{ fontSize: 11, color: 'var(--accent)', fontFamily: 'monospace' }}>
                $ {log.command}
              </div>
              <div style={{ fontSize: 10.5, color: 'var(--muted)', marginTop: 2 }}>
                cwd: {log.cwd} · exit {log.exitCode} · {log.durationMs}ms
                {log.sandboxed ? ' · 🛡️沙箱保护' : ''}
              </div>
              <pre className="semantic-pre">{log.output}</pre>
            </div>
          ))
        ))}

      {inspectorTab === 'diffs' &&
        (!currentSession || currentSession.fileDiffs.length === 0 ? (
          <div style={{ color: 'var(--muted)', textAlign: 'center', marginTop: 40, fontSize: 12 }}>
            AI 写入或修改的任何文件都会自动备份快照，支持在此处一键时光机无损还原 ⏪
          </div>
        ) : (
          currentSession.fileDiffs.map((d) => (
            <div key={d.id} className="shot-card" style={{ padding: 10 }}>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 6
                }}
              >
                <div
                  style={{
                    fontWeight: 700,
                    fontSize: 11.5,
                    color: 'var(--accent-text)',
                    wordBreak: 'break-all'
                  }}
                >
                  📄 {d.filePath.split(/[\\/]/).pop()}
                </div>
                {d.reverted ? (
                  <span style={{ fontSize: 11, color: 'var(--danger-text)' }}>已回滚 ✓</span>
                ) : (
                  d.snapshotId && (
                    <button
                      type="button"
                      className="btn btn-ghost"
                      style={{ padding: '2px 8px', fontSize: 11 }}
                      onClick={async () => {
                        const res = await window.pilotAPI.revertFileSnapshot(
                          currentSession.id,
                          d.id
                        );
                        flashBanner(res?.message || '已执行回滚');
                      }}
                    >
                      ⏪ 一键回滚
                    </button>
                  )
                )}
              </div>
              <div style={{ fontSize: 10.5, color: 'var(--muted)', marginTop: 2 }}>
                {d.filePath}
              </div>
              <UnifiedDiffBlock before={d.beforeSnippet} after={d.afterSnippet} />
            </div>
          ))
        ))}
    </div>
  </aside>
  );
}
