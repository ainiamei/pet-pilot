import React, { useState } from 'react';
import type { DisplayInfo, RealtimeCompanionState } from '../../../shared/types';
import { RichMarkdownView } from '../components/RichMarkdownView';

interface VoiceCompanionTabProps {
  realtimeState: RealtimeCompanionState;
  micLevel: number;
  isUserVoicing: boolean;
  displays: DisplayInfo[];
  onToggleSession: () => void;
  onToggleMute: () => void;
  onInterrupt: () => void;
  onFlushNow: () => void;
  onSendText: (text: string) => Promise<void>;
  onSendToParallelBoard: (prompt: string) => void;
  flashBanner: (msg: string) => void;
}

const PHASE_VISUAL: Record<
  RealtimeCompanionState['phase'],
  { label: string; ringColor: string; glow: string }
> = {
  idle: {
    label: '待命 · 点击开启全双工伴读',
    ringColor: '#64748b',
    glow: 'rgba(100, 116, 139, 0.22)'
  },
  listening: {
    label: '🎙️ 全双工倾听中 · 直接开口即可对话',
    ringColor: '#38bdf8',
    glow: 'rgba(56, 189, 248, 0.38)'
  },
  transcribing: {
    label: '🎧 正在识别语音 & 捕捉屏幕画面…',
    ringColor: '#a78bfa',
    glow: 'rgba(167, 139, 250, 0.42)'
  },
  thinking: {
    label: '🧠 正在结合屏幕上下文思考…',
    ringColor: '#f59e0b',
    glow: 'rgba(245, 158, 11, 0.4)'
  },
  speaking: {
    label: '🔊 正在实时语音回应 · 随时开口即可插话打断',
    ringColor: '#34d399',
    glow: 'rgba(52, 211, 153, 0.42)'
  }
};

const VoiceCompanionTab: React.FC<VoiceCompanionTabProps> = ({
  realtimeState,
  micLevel,
  isUserVoicing,
  displays,
  onToggleSession,
  onToggleMute,
  onInterrupt,
  onFlushNow,
  onSendText,
  onSendToParallelBoard,
  flashBanner
}) => {
  const [textDraft, setTextDraft] = useState('');
  const [sendingText, setSendingText] = useState(false);
  const [showOcrDetail, setShowOcrDetail] = useState(false);

  const visual = PHASE_VISUAL[realtimeState.phase];
  const dynamicScale = realtimeState.active
    ? 1 + Math.min(0.28, (micLevel / 100) * 0.28)
    : 1;

  const handleQuickAsk = async (prompt?: string) => {
    const q = (prompt ?? textDraft).trim();
    if (!q) return;
    if (!prompt) setTextDraft('');
    setSendingText(true);
    try {
      await onSendText(q);
    } finally {
      setSendingText(false);
    }
  };

  return (
    <div className="page-scroll" style={{ maxWidth: 1180 }}>
      {/* Top Studio Hero: Full-Duplex Voice Orb + Screen Co-Reading Live Card */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'minmax(320px, 1fr) minmax(320px, 420px)',
          gap: 14,
          marginBottom: 14
        }}
      >
        {/* Left: Full-Duplex Aurora Voice Orb & Controls */}
        <div
          className="panel-card"
          style={{
            margin: 0,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '24px 20px',
            textAlign: 'center'
          }}
        >
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 14 }}>
            <span className="tier-tag">Muse Live 全双工模式</span>
            <span className="tier-tag">快捷键 Option+L</span>
            {realtimeState.bargeInCount > 0 && (
              <span className="tier-tag" style={{ color: 'var(--accent-text)' }}>
                ⚡ 已响应插话打断 {realtimeState.bargeInCount} 次
              </span>
            )}
          </div>

          {/* Animated Orb */}
          <div
            onClick={onToggleSession}
            title={realtimeState.active ? '点击关闭全双工伴读' : '点击开启全双工语音屏幕伴读'}
            style={{
              width: 118,
              height: 118,
              borderRadius: '50%',
              display: 'grid',
              placeItems: 'center',
              cursor: 'pointer',
              background: `radial-gradient(circle at 35% 30%, ${visual.ringColor}, var(--accent-bg) 72%)`,
              boxShadow: `0 0 ${realtimeState.active ? 36 + micLevel * 0.45 : 18}px ${visual.glow}`,
              border: `2px solid ${isUserVoicing ? '#ffffff' : visual.ringColor}`,
              transform: `scale(${dynamicScale.toFixed(3)})`,
              transition: 'transform 0.08s ease-out, box-shadow 0.15s ease, border-color 0.15s ease',
              marginBottom: 14,
              userSelect: 'none'
            }}
          >
            <span style={{ fontSize: 36 }}>
              {!realtimeState.active
                ? '🎙️'
                : realtimeState.muted
                  ? '🔇'
                  : realtimeState.phase === 'speaking'
                    ? '🔊'
                    : realtimeState.phase === 'thinking'
                      ? '🧠'
                      : isUserVoicing
                        ? '🗣️'
                        : '🎧'}
            </span>
          </div>

          <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 4 }}>{visual.label}</div>
          <div style={{ fontSize: 12, color: 'var(--muted)', maxWidth: 460, marginBottom: 14 }}>
            {realtimeState.statusText}
          </div>

          {/* Live Microphone Energy Bar */}
          {realtimeState.active && (
            <div
              style={{
                width: '100%',
                maxWidth: 320,
                height: 6,
                borderRadius: 999,
                background: 'var(--raised)',
                overflow: 'hidden',
                marginBottom: 16
              }}
            >
              <div
                style={{
                  width: `${realtimeState.muted ? 0 : Math.max(4, micLevel)}%`,
                  height: '100%',
                  background: isUserVoicing ? '#38bdf8' : visual.ringColor,
                  transition: 'width 0.06s linear'
                }}
              />
            </div>
          )}

          {/* Action Buttons */}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
            <button
              type="button"
              className={`btn ${realtimeState.active ? 'btn-danger' : 'btn-primary'}`}
              onClick={onToggleSession}
            >
              {realtimeState.active ? '⏹ 结束全双工伴读' : '🎙️ 开启全双工屏幕伴读'}
            </button>

            {realtimeState.active && (
              <>
                <button type="button" className="btn btn-ghost" onClick={onToggleMute}>
                  {realtimeState.muted ? '🔊 取消静音' : '🔇 麦克风静音'}
                </button>
                {isUserVoicing && (
                  <button type="button" className="btn btn-ghost" onClick={onFlushNow}>
                    📤 立即发送此句
                  </button>
                )}
                {(realtimeState.phase === 'speaking' || realtimeState.phase === 'thinking') && (
                  <button type="button" className="btn btn-ghost" onClick={onInterrupt}>
                    ✋ 立即打断播报
                  </button>
                )}
              </>
            )}
          </div>

          {/* One-Click Co-Reading Prompts */}
          <div
            style={{
              display: 'flex',
              gap: 6,
              flexWrap: 'wrap',
              justifyContent: 'center',
              marginTop: 14
            }}
          >
            {[
              '帮我总结当前屏幕窗口的核心内容',
              '看看我屏幕上这段报错或代码有什么问题？',
              '针对当前页面给出 3 条改进建议',
              '把当前屏幕上的数据做成交互看板',
              '帮我把桌面和下载目录整理归类'
            ].map((q) => (
              <button
                key={q}
                type="button"
                className="btn btn-ghost"
                style={{ fontSize: 11.5, padding: '3px 9px' }}
                disabled={sendingText}
                onClick={() => void handleQuickAsk(q)}
              >
                ✨ {q}
              </button>
            ))}
          </div>
        </div>

        {/* Right: Live Screen Co-Reading Context & Settings Card */}
        <div className="panel-card" style={{ margin: 0 }}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: 10
            }}
          >
            <h3 style={{ margin: 0 }}>👁️ 实时屏幕伴读视野</h3>
            <button
              type="button"
              className="btn btn-ghost"
              style={{ padding: '3px 9px', fontSize: 11.5 }}
              onClick={async () => {
                await window.pilotAPI.realtimeRefreshScreen();
                flashBanner('已刷新当前伴读屏幕画面与 OCR');
              }}
            >
              🔄 刷新画面
            </button>
          </div>

          {/* Toggles */}
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              fontSize: 12,
              marginBottom: 12
            }}
          >
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={realtimeState.coReadScreen}
                onChange={(e) =>
                  window.pilotAPI.realtimeUpdateOptions({ coReadScreen: e.target.checked })
                }
              />
              同步感知当前屏幕画面、前台窗口与选中文本（自动穿透 Intovo 自身窗口）
            </label>

            <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={realtimeState.allowActionDispatch !== false}
                onChange={(e) =>
                  window.pilotAPI.realtimeUpdateOptions({ allowActionDispatch: e.target.checked })
                }
              />
              ⚡ 语音直控动手模式（识别到发消息、点按钮、算表、开关系统或 /工作流 时自动执行并播报结果）
            </label>

            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={realtimeState.ttsEnabled}
                  onChange={(e) =>
                    window.pilotAPI.realtimeUpdateOptions({ ttsEnabled: e.target.checked })
                  }
                />
                🔊 流式语音朗读回应
              </label>

              <span style={{ color: 'var(--muted)' }}>语速 {realtimeState.ttsRate.toFixed(2)}x</span>
              <input
                type="range"
                min={0.75}
                max={1.5}
                step={0.05}
                value={realtimeState.ttsRate}
                onChange={(e) =>
                  window.pilotAPI.realtimeUpdateOptions({ ttsRate: Number(e.target.value) })
                }
                style={{ width: 90 }}
              />

              {displays.length > 1 && (
                <select
                  value={realtimeState.displayIndex}
                  onChange={(e) =>
                    window.pilotAPI.realtimeUpdateOptions({
                      displayIndex: Number(e.target.value)
                    })
                  }
                  style={{ fontSize: 11.5 }}
                >
                  {displays.map((d) => (
                    <option key={d.id} value={d.index}>
                      {d.label} ({d.bounds.width}×{d.bounds.height})
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>

          {/* Live Screen Preview */}
          {realtimeState.latestScreen ? (
            <div
              style={{
                background: 'var(--canvas)',
                border: '1px solid var(--line)',
                borderRadius: 10,
                padding: 10
              }}
            >
              {realtimeState.latestScreen.thumbnailDataUrl && (
                <img
                  src={realtimeState.latestScreen.thumbnailDataUrl}
                  alt="伴读屏幕预览"
                  style={{
                    width: '100%',
                    maxHeight: 165,
                    objectFit: 'cover',
                    borderRadius: 6,
                    border: '1px solid var(--line)',
                    marginBottom: 8
                  }}
                />
              )}
              <div style={{ fontSize: 12, fontWeight: 600 }}>
                🖥️ {realtimeState.latestScreen.appName || '桌面画面'}
                {realtimeState.latestScreen.windowTitle
                  ? ` · ${realtimeState.latestScreen.windowTitle}`
                  : ''}
              </div>
              {realtimeState.latestScreen.thumbnailDataUrl && <button type="button" className="link-btn" onClick={async () => {
                const screen = realtimeState.latestScreen;
                if (!screen) return;
                try {
                  await window.pilotAPI.changeCanvas({ type: 'pin', image: screen.thumbnailDataUrl,
                    card: { kind: 'screen', title: screen.windowTitle || screen.appName || '伴读截图', text: screen.ocrSummary || '', source: screen.appName } });
                  flashBanner('已钉入灵感画布。');
                } catch (error) { flashBanner((error as Error).message); }
              }}>钉入灵感画布</button>}
              {realtimeState.latestScreen.selectedText && (
                <div
                  style={{
                    marginTop: 6,
                    fontSize: 11.5,
                    color: 'var(--accent-text)',
                    background: 'var(--accent-bg)',
                    padding: '4px 8px',
                    borderRadius: 6
                  }}
                >
                  ✂️ 当前选中文本：{realtimeState.latestScreen.selectedText.slice(0, 120)}
                </div>
              )}
              {realtimeState.latestScreen.ocrSummary && (
                <div style={{ marginTop: 6 }}>
                  <button
                    type="button"
                    className="link-btn"
                    style={{ fontSize: 11.5 }}
                    onClick={() => setShowOcrDetail((v) => !v)}
                  >
                    {showOcrDetail ? '收起屏幕 OCR 摘要' : '查看屏幕 Apple Vision OCR 识别文本'}
                  </button>
                  {showOcrDetail && (
                    <div
                      style={{
                        marginTop: 4,
                        fontSize: 11,
                        color: 'var(--muted)',
                        maxHeight: 90,
                        overflowY: 'auto',
                        lineHeight: 1.45
                      }}
                    >
                      {realtimeState.latestScreen.ocrSummary}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div
              style={{
                background: 'var(--canvas)',
                border: '1px dashed var(--line)',
                borderRadius: 10,
                padding: '28px 14px',
                textAlign: 'center',
                color: 'var(--muted)',
                fontSize: 12
              }}
            >
              开启伴读或点击「🔄 刷新画面」后，此处将实时展示 Intovo 伴读看到的窗口与屏幕快照。
            </div>
          )}
        </div>
      </div>

      {/* Bottom: Live Co-Reading Transcript & Action Stream */}
      <div className="panel-card">
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: 10
          }}
        >
          <h3 style={{ margin: 0 }}>💬 实时伴读共创对话流</h3>
          {realtimeState.turns.length > 0 && (
            <button
              type="button"
              className="btn btn-ghost"
              style={{ fontSize: 11.5, padding: '3px 9px' }}
              onClick={() => window.pilotAPI.realtimeClearHistory()}
            >
              清空伴读记录
            </button>
          )}
        </div>

        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            maxHeight: 420,
            overflowY: 'auto',
            marginBottom: 12
          }}
        >
          {realtimeState.turns.length === 0 && !realtimeState.streamingReply && (
            <div style={{ color: 'var(--muted)', fontSize: 12.5, padding: '16px 4px' }}>
              你可以切到任意代码编辑器、浏览器文章、PDF 论文或报表窗口，直接开口问：“这页的核心结论是什么？”、“这个报错应该怎么改？”；如果 Intovo 正在朗读，你随时开口说话即可毫秒级打断它！
            </div>
          )}

          {realtimeState.turns.map((turn) => (
            <div
              key={turn.id}
              style={{
                alignSelf: turn.role === 'user' ? 'flex-end' : 'flex-start',
                maxWidth: '86%',
                background: turn.role === 'user' ? 'var(--accent-bg)' : 'var(--canvas)',
                border: `1px solid ${turn.role === 'user' ? 'var(--accent-border)' : 'var(--line)'}`,
                borderRadius: 12,
                padding: '10px 14px'
              }}
            >
              <div
                style={{
                  display: 'flex',
                  gap: 8,
                  alignItems: 'center',
                  fontSize: 11,
                  color: 'var(--muted)',
                  marginBottom: 4
                }}
              >
                <strong>{turn.role === 'user' ? '🗣️ 你' : 'Intovo 伴读'}</strong>
                <span>{new Date(turn.createdAt).toLocaleTimeString()}</span>
                {turn.screenApp && (
                  <span className="tier-tag">
                    📺 {turn.screenApp}
                    {turn.screenTitle ? ` · ${turn.screenTitle.slice(0, 26)}` : ''}
                  </span>
                )}
                {turn.actionExecuted && (
                  <span className="tier-tag" style={{ color: '#10b981' }}>
                    ⚡ 语音副驾驶已执行真实操作
                  </span>
                )}
                {turn.interrupted && (
                  <span className="tier-tag" style={{ color: 'var(--accent-text)' }}>
                    ⚡ 已被你插话打断
                  </span>
                )}
              </div>

              <div style={{ fontSize: 13 }}>
                <RichMarkdownView text={turn.text} />
              </div>
              {turn.role === 'assistant' && <button type="button" className="link-btn" onClick={async () => {
                try {
                  await window.pilotAPI.changeCanvas({ type: 'pin', card: { kind: 'answer', title: turn.screenTitle || '伴读回复',
                    source: '实时伴读', text: turn.text } });
                  flashBanner('已钉入灵感画布。');
                } catch (error) { flashBanner((error as Error).message); }
              }}>钉入灵感画布</button>}

              {turn.role === 'assistant' && (
                <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ fontSize: 11, padding: '2px 8px' }}
                    onClick={() => onSendToParallelBoard(turn.text)}
                  >
                    🐝 派发至并行任务看板执行
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ fontSize: 11, padding: '2px 8px' }}
                    onClick={async () => {
                      await window.pilotAPI.addMemory('fact', turn.text.slice(0, 400));
                      flashBanner('🧠 已将该条伴读洞察存入长期记忆');
                    }}
                  >
                    🧠 存入长期记忆
                  </button>
                </div>
              )}
            </div>
          ))}

          {realtimeState.streamingReply && (
            <div
              style={{
                alignSelf: 'flex-start',
                maxWidth: '86%',
                background: 'var(--canvas)',
                border: '1px solid var(--accent-border)',
                borderRadius: 12,
                padding: '10px 14px'
              }}
            >
              <div style={{ fontSize: 11, color: 'var(--accent-text)', marginBottom: 4 }}>
                🔊 Intovo 正在实时回应（开口即可随时插话打断）…
              </div>
              <RichMarkdownView text={realtimeState.streamingReply} />
            </div>
          )}
        </div>

        {/* Optional Keyboard Co-Reading Input */}
        <div style={{ display: 'flex', gap: 8 }}>
          <input
            type="text"
            placeholder="不方便说话时，也可在此直接输入问题结合当前屏幕画面提问（Enter 发送）…"
            value={textDraft}
            onChange={(e) => setTextDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleQuickAsk();
              }
            }}
          />
          <button
            type="button"
            className="btn btn-primary"
            disabled={sendingText || !textDraft.trim()}
            onClick={() => void handleQuickAsk()}
          >
            {sendingText ? '发送中…' : '结合屏幕提问'}
          </button>
        </div>
      </div>
    </div>
  );
};

export default VoiceCompanionTab;
