import { ArtifactSandboxPane } from './InspectorWidgets';
import { TurnChanges } from './TurnChanges';
import { SourceNavigation } from './SourceNavigation';
import { GitDiffReviewerPane } from './GitDiffReviewerPane';
import { WorkbenchIcon } from '../WorkbenchIcon';
import type { WorkbenchState } from '../useWorkbenchState';

export default function SessionInspector({ model }: { model: WorkbenchState }) {
  const {
    activeArtifact,
    currentSession,
    currentSessionId,
    flashBanner,
    inspectorTab,
    setInspectorTab,
    setShowInspector,
    tierLabelMap
  } = model;

  return (
    <aside className="wb-inspector" id="workbench-inspector" aria-label="任务检视器">
      <div className="inspector-heading">
        <strong>检视器</strong>
        <button
          className="icon-button"
          type="button"
          aria-label="关闭检视器"
          onClick={() => setShowInspector(false)}
        >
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
          文件改动 ({currentSession?.fileDiffs.length || 0})
        </button>
        <button
          type="button"
          className={`insp-tab ${inspectorTab === 'git' ? 'active' : ''}`}
          onClick={() => setInspectorTab('git')}
        >
          Git 审查
        </button>
        <button
          type="button"
          className={`insp-tab ${inspectorTab === 'artifacts' ? 'active' : ''}`}
          onClick={() => setInspectorTab('artifacts')}
        >
          预览
        </button>
      </div>

      <div className="insp-body">
        {inspectorTab === 'git' && <GitDiffReviewerPane model={model} />}

        {inspectorTab === 'artifacts' && (
          <ArtifactSandboxPane
            artifact={
              activeArtifact && activeArtifact.sessionId === currentSessionId ? activeArtifact.item : null
            }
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
                  {act.semanticDump && <pre className="semantic-pre">{act.semanticDump}</pre>}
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
            currentSession.terminalLogs.map((log) => {
              const message = currentSession.messages.find((item) => item.id === log.messageId);
              return (
                <div key={log.id} className="shot-card" style={{ padding: 10 }}>
                  <div style={{ fontSize: 11, color: 'var(--accent)', fontFamily: 'monospace' }}>
                    $ {log.command}
                  </div>
                  <div style={{ fontSize: 10.5, color: 'var(--muted)', marginTop: 2 }}>
                    cwd: {log.cwd} · exit {log.exitCode} · {log.durationMs}ms
                    {log.sandboxed ? ' · 🛡️沙箱保护' : ''}
                  </div>
                  <pre className="semantic-pre">{log.output}</pre>
                  {message && (
                    <SourceNavigation
                      sessionId={currentSession.id}
                      message={message}
                      logId={log.id}
                      model={model}
                    />
                  )}
                </div>
              );
            })
          ))}

        {inspectorTab === 'diffs' &&
          (currentSession?.fileDiffs?.length ? (
            <TurnChanges model={model} session={currentSession} />
          ) : (
            <p className="change-empty">还没有文件改动。助手写入、编辑或应用补丁后，可以在这里审阅差异。</p>
          ))}
      </div>
    </aside>
  );
}
