export interface BackgroundSubagentView {
  taskId: string;
  title: string;
  role: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  outputLog: string[];
  finalResult?: string;
  error?: string;
}

export function GovernanceBgAgentsTab({
  bgTasks,
  onRefresh,
  onStop
}: {
  bgTasks: BackgroundSubagentView[];
  onRefresh: () => void;
  onStop: (taskId: string) => Promise<void>;
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <span style={{ fontSize: 11.5, opacity: 0.78 }}>
          非阻塞异步后台子代理队列（由 background_agent 工具派发，可随时查看日志或中止）。
        </span>
        <button type="button" className="btn btn-ghost" style={{ fontSize: 11.5, padding: '3px 9px' }} onClick={onRefresh}>
          🔄 刷新列表
        </button>
      </div>
      {bgTasks.length === 0 ? (
        <div style={{ fontSize: 12, opacity: 0.7 }}>当前没有后台子代理任务。</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {bgTasks.map((task) => (
            <div
              key={task.taskId}
              style={{
                padding: '8px 10px',
                borderRadius: 8,
                background: 'var(--bg-subtle, rgba(128,128,128,0.08))',
                fontSize: 12
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <div>
                  <strong>
                    {task.status === 'running' ? '🟢' : task.status === 'completed' ? '✅' : task.status === 'stopped' ? '🛑' : '❌'}{' '}
                    [{task.role}] {task.title}
                  </strong>
                  <span style={{ marginLeft: 8, opacity: 0.72, fontSize: 11 }}>
                    {task.taskId}
                    {task.durationMs != null ? ` · ${(task.durationMs / 1000).toFixed(1)}s` : ''}
                  </span>
                </div>
                {task.status === 'running' && (
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ fontSize: 11, color: '#f87171' }}
                    onClick={() => void onStop(task.taskId)}
                  >
                    终止
                  </button>
                )}
              </div>
              {(task.outputLog.length > 0 || task.finalResult || task.error) && (
                <pre
                  style={{
                    margin: '6px 0 0',
                    padding: '6px 8px',
                    borderRadius: 6,
                    background: 'rgba(0,0,0,0.18)',
                    fontSize: 11,
                    maxHeight: 110,
                    overflowY: 'auto',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word'
                  }}
                >
                  {task.finalResult || task.error || task.outputLog.slice(-6).join('\n')}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
