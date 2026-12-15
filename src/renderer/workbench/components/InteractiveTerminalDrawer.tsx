import { useEffect, useRef, useState } from 'react';

export interface InteractiveTerminalDrawerProps {
  cwd: string;
  title?: string;
  initialCommand?: string;
}

/**
 * Codex App-style Embedded Live Interactive PTY Terminal Drawer.
 * Backed by `InteractiveTerminalManager` via `pilot:pty-interactive-*` IPC channels.
 */
export function InteractiveTerminalDrawer({
  cwd,
  title = '交互式 PTY 终端',
  initialCommand
}: InteractiveTerminalDrawerProps) {
  const [sessionId, setSessionId] = useState<string>('');
  const [running, setRunning] = useState(false);
  const [output, setOutput] = useState('');
  const [stdinText, setStdinText] = useState('');
  const [shellCmd, setShellCmd] = useState(initialCommand || '/bin/zsh');
  const [error, setError] = useState('');
  const outRef = useRef<HTMLPreElement>(null);

  const startSession = async () => {
    setError('');
    try {
      const parts = shellCmd.trim().split(/\s+/).filter(Boolean);
      const command = parts[0] || '/bin/zsh';
      const args = parts.slice(1);
      const snap = await window.pilotAPI?.startInteractivePty?.({ command, args, cwd });
      if (!snap?.sessionId) {
        setError('启动交互式终端失败');
        return;
      }
      setSessionId(snap.sessionId);
      setRunning(true);
      setOutput(snap.output || '');
    } catch (err: any) {
      setError(err?.message || String(err));
    }
  };

  useEffect(() => {
    if (!sessionId || !running) return;
    let active = true;
    const poll = async () => {
      try {
        const snap = await window.pilotAPI?.readInteractivePty?.({ sessionId, maxLines: 250 });
        if (!active || !snap) return;
        setOutput(snap.output || '');
        if (snap.running === false) setRunning(false);
      } catch {
        // ignore transient poll errors
      }
    };
    const timer = setInterval(() => void poll(), 450);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [sessionId, running]);

  useEffect(() => {
    if (outRef.current) {
      outRef.current.scrollTop = outRef.current.scrollHeight;
    }
  }, [output]);

  useEffect(() => {
    return () => {
      if (sessionId) {
        void window.pilotAPI?.signalInteractivePty?.({ sessionId, signal: 'SIGTERM' }).catch(() => {});
      }
    };
  }, [sessionId]);

  const sendInputLine = async () => {
    if (!sessionId || !running) return;
    const line = stdinText;
    setStdinText('');
    try {
      await window.pilotAPI?.writeInteractivePty?.({ sessionId, input: line, appendNewline: true });
      const snap = await window.pilotAPI?.readInteractivePty?.({ sessionId, maxLines: 250 });
      if (snap) setOutput(snap.output || '');
    } catch (err: any) {
      setError(err?.message || String(err));
    }
  };

  const sendSignal = async (signal: 'SIGINT' | 'SIGTERM') => {
    if (!sessionId) return;
    await window.pilotAPI?.signalInteractivePty?.({ sessionId, signal }).catch(() => {});
    if (signal === 'SIGTERM') setRunning(false);
  };

  return (
    <div
      className="interactive-pty-drawer"
      style={{
        borderRadius: 10,
        border: '1px solid var(--line, rgba(148,163,184,0.25))',
        background: 'var(--canvas, #0d1117)',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        gap: 0
      }}
    >
      <div
        style={{
          padding: '8px 12px',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 8,
          flexWrap: 'wrap',
          borderBottom: '1px solid var(--line, rgba(148,163,184,0.2))',
          background: 'rgba(128,128,128,0.08)'
        }}
      >
        <div style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 8 }}>
          <strong>🖥️ {title}</strong>
          <span style={{ opacity: 0.72, fontSize: 11 }}>{cwd}</span>
          {sessionId && (
            <span style={{ fontSize: 11, color: running ? '#4ade80' : 'var(--muted)' }}>
              {running ? '🟢 运行中' : '⚪ 已退出'} ({sessionId})
            </span>
          )}
        </div>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          {!running ? (
            <>
              <input
                className="input"
                style={{ fontSize: 11.5, width: 150, padding: '3px 7px' }}
                value={shellCmd}
                onChange={(e) => setShellCmd(e.target.value)}
                placeholder="/bin/zsh"
              />
              <button type="button" className="btn btn-primary" style={{ fontSize: 11.5, padding: '3px 10px' }} onClick={() => void startSession()}>
                ▶ 启动终端
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn btn-ghost" style={{ fontSize: 11, padding: '3px 8px' }} onClick={() => void sendSignal('SIGINT')}>
                Ctrl+C
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                style={{ fontSize: 11, padding: '3px 8px', color: '#f87171' }}
                onClick={() => void sendSignal('SIGTERM')}
              >
                ⏹ 结束
              </button>
            </>
          )}
        </div>
      </div>

      {error && (
        <div style={{ padding: '6px 12px', fontSize: 12, color: '#f87171', background: 'rgba(239,68,68,0.12)' }}>
          ⚠️ {error}
        </div>
      )}

      <pre
        ref={outRef}
        style={{
          margin: 0,
          padding: '10px 12px',
          minHeight: 160,
          maxHeight: 280,
          overflowY: 'auto',
          fontSize: 11.5,
          lineHeight: 1.48,
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          color: '#e6edf3',
          background: '#0b0f17'
        }}
      >
        {output || (running ? '终端已启动，输入命令回车执行…' : '点击右上角「▶ 启动终端」在当前 Worktree 目录打开持久交互式终端。')}
      </pre>

      <div
        style={{
          display: 'flex',
          gap: 6,
          padding: '8px 10px',
          borderTop: '1px solid var(--line, rgba(148,163,184,0.2))'
        }}
      >
        <input
          className="input"
          style={{ flex: 1, fontSize: 12, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}
          placeholder={running ? '输入命令或交互应答并按回车发送至 stdin…' : '请先启动交互式终端'}
          disabled={!running}
          value={stdinText}
          onChange={(e) => setStdinText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void sendInputLine();
            }
          }}
        />
        <button
          type="button"
          className="btn btn-primary"
          style={{ fontSize: 11.5, padding: '4px 12px' }}
          disabled={!running}
          onClick={() => void sendInputLine()}
        >
          发送
        </button>
      </div>
    </div>
  );
}
