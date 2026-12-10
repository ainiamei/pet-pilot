import type { AgentSession, ChatQuickAction, PetPresenceState } from '../../shared/types';
import { WavVoiceRecorder } from '../shared/wavRecorder';

declare global {
  interface Window {
    pilotAPI: any;
  }
}

interface SpotlightWorkflowItem {
  command: string;
  title: string;
  description: string;
  icon: string;
}

interface SpotlightOpenPayload {
  sessionId?: string;
  modelLabel: string;
  isLocalModel: boolean;
  slashWorkflows?: SpotlightWorkflowItem[];
  ambient?: {
    selectedFiles?: string[];
    latestDownload?: { filePath: string; fileName: string };
    activeBrowser?: { browser: string; title: string; url: string };
    recentClips?: Array<{ preview: string; kind: string }>;
  };
}

const shellEl = document.getElementById('shell')!;
const inputEl = document.getElementById('cmd-input') as HTMLInputElement;
const modelPillEl = document.getElementById('model-pill')!;
const micBtn = document.getElementById('mic-btn') as HTMLButtonElement;
const runBtn = document.getElementById('run-btn') as HTMLButtonElement;
const ambientStripEl = document.getElementById('ambient-strip')!;
const starterStripEl = document.getElementById('starter-strip')!;
const resultCardEl = document.getElementById('result-card')!;
const statusBadgeEl = document.getElementById('status-badge')!;
const resultBodyEl = document.getElementById('result-body')!;
const quickActionsEl = document.getElementById('quick-actions')!;
const stopBtn = document.getElementById('stop-btn') as HTMLButtonElement;
const expandBtn = document.getElementById('expand-btn') as HTMLButtonElement;
const autoHideNoteEl = document.getElementById('auto-hide-note')!;

let activeSessionId: string | undefined;
let running = false;
let hoverLock = false;
let autoHideTimer: ReturnType<typeof setTimeout> | null = null;
let slashWorkflows: SpotlightWorkflowItem[] = [];
const voiceRecorder = new WavVoiceRecorder();
let voiceTranscribing = false;
const defaultStarterHtml = starterStripEl.innerHTML;

function bindStarterChipHandlers(): void {
  starterStripEl.querySelectorAll<HTMLButtonElement>('.chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const fill = chip.dataset.fill;
      const send = chip.dataset.send;
      if (send) {
        inputEl.value = send;
        void submitPrompt(send);
      } else if (fill) {
        inputEl.value = fill;
        inputEl.focus();
      }
    });
  });
}

function renderSlashSuggestions(rawValue: string): void {
  if (running) return;
  const trimmed = rawValue.trimStart();
  if (!trimmed.startsWith('/')) {
    starterStripEl.innerHTML = defaultStarterHtml;
    bindStarterChipHandlers();
    starterStripEl.classList.remove('hidden');
    syncHeight();
    return;
  }
  const query = trimmed.slice(1).split(/\s+/)[0].toLowerCase();
  const matched = slashWorkflows.filter(
    (wf) =>
      !query ||
      wf.command.toLowerCase().includes(query) ||
      wf.title.toLowerCase().includes(query)
  );
  if (matched.length === 0) {
    starterStripEl.classList.add('hidden');
    syncHeight();
    return;
  }
  const buttons = matched.slice(0, 8).map((wf) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip context-chip';
    btn.title = wf.description;
    btn.textContent = `${wf.icon || '⚡'} /${wf.command} · ${wf.title}`;
    btn.addEventListener('click', () => {
      inputEl.value = `/${wf.command} `;
      inputEl.focus();
    });
    return btn;
  });
  starterStripEl.replaceChildren(...buttons);
  starterStripEl.classList.remove('hidden');
  syncHeight();
}

function syncHeight(): void {
  requestAnimationFrame(() => {
    const h = Math.min(480, Math.max(128, Math.ceil(shellEl.getBoundingClientRect().height) + 12));
    window.pilotAPI?.resizeSpotlight?.(h);
  });
}

function clearAutoHide(): void {
  if (autoHideTimer) {
    clearTimeout(autoHideTimer);
    autoHideTimer = null;
  }
  autoHideNoteEl.textContent = '';
}

function scheduleAutoHide(delayMs = 2600): void {
  clearAutoHide();
  if (hoverLock) return;
  autoHideNoteEl.textContent = '完成后自动收起…';
  autoHideTimer = setTimeout(() => {
    if (!hoverLock && !running) {
      window.pilotAPI?.hideSpotlight?.();
    }
  }, delayMs);
}

shellEl.addEventListener('mouseenter', () => {
  hoverLock = true;
  clearAutoHide();
});
shellEl.addEventListener('mouseleave', () => {
  hoverLock = false;
});

function renderAmbient(ambient?: SpotlightOpenPayload['ambient']): void {
  const chips: HTMLButtonElement[] = [];
  if (ambient?.selectedFiles?.length) {
    const first = ambient.selectedFiles[0].split(/[\\/]/).pop() || '选中文件';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip context-chip';
    btn.textContent = `📎 选中: ${first}${ambient.selectedFiles.length > 1 ? ` 等${ambient.selectedFiles.length}项` : ''}`;
    btn.addEventListener('click', () => {
      inputEl.value = `把当前选中的文件发给微信上的`;
      inputEl.focus();
    });
    chips.push(btn);
  }
  if (ambient?.latestDownload) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip context-chip';
    btn.textContent = `📥 刚下载: ${ambient.latestDownload.fileName}`;
    btn.addEventListener('click', () => {
      inputEl.value = `把刚才下载的文件发给微信上的`;
      inputEl.focus();
    });
    chips.push(btn);
  }
  if (ambient?.activeBrowser?.url) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip context-chip';
    btn.textContent = `🌐 ${ambient.activeBrowser.title || ambient.activeBrowser.url}`;
    btn.addEventListener('click', () => {
      inputEl.value = `把我当前看的这篇网页总结一下`;
      inputEl.focus();
    });
    chips.push(btn);
  }
  if (ambient?.recentClips?.length) {
    const clip = ambient.recentClips[0];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip context-chip';
    btn.title = clip.preview;
    btn.textContent = `📋 刚复制: ${clip.preview.slice(0, 26)}${clip.preview.length > 26 ? '…' : ''}`;
    btn.addEventListener('click', () => {
      inputEl.value = `查一下我刚才复制的内容，帮我`;
      inputEl.focus();
    });
    chips.push(btn);
  }

  ambientStripEl.replaceChildren(...chips);
  ambientStripEl.classList.toggle('hidden', chips.length === 0);
  syncHeight();
}

function renderQuickActions(actions?: ChatQuickAction[]): void {
  if (!actions?.length || !activeSessionId) {
    quickActionsEl.replaceChildren();
    quickActionsEl.classList.add('hidden');
    return;
  }
  const buttons = actions.map((action) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pill-action';
    btn.textContent = action.label;
    btn.addEventListener('click', async () => {
      clearAutoHide();
      if (action.kind === 'contact_disambiguate' && action.contactChoice && activeSessionId) {
        setStatus('正在记住联系人并发送…', '');
        const res = await window.pilotAPI.resolveContactChoice(activeSessionId, action.contactChoice);
        if (res?.ok) {
          setStatus('✅ 已发送并记住称呼', 'ok');
          resultBodyEl.textContent = res.text || '发送成功';
          quickActionsEl.classList.add('hidden');
          scheduleAutoHide(2400);
        } else {
          setStatus('⚠️ 需要确认', 'warn');
          resultBodyEl.textContent = res?.text || res?.error || '未能完成发送';
        }
        syncHeight();
      } else if (action.kind === 'save_workflow' && action.workflowDraft) {
        const res = await window.pilotAPI.saveDistilledWorkflow?.(action.workflowDraft);
        if (res?.ok) {
          setStatus(`✨ 已固化 /${action.workflowDraft.command}`, 'ok');
          quickActionsEl.classList.add('hidden');
        } else {
          setStatus('⚠️ 保存失败', 'warn');
        }
        syncHeight();
      } else if (action.kind === 'undo_transaction' && action.undoTxId) {
        const res = await window.pilotAPI.rollbackUndoTransaction?.(action.undoTxId);
        setStatus(res?.ok ? '↩️ 已撤销变更' : '⚠️ 无法撤销', res?.ok ? 'ok' : 'warn');
        if (res?.summary) resultBodyEl.textContent = res.summary;
        quickActionsEl.classList.add('hidden');
        syncHeight();
      } else if (action.prompt) {
        void submitPrompt(action.prompt);
      }
    });
    return btn;
  });
  quickActionsEl.replaceChildren(...buttons);
  quickActionsEl.classList.remove('hidden');
  syncHeight();
}

function setStatus(label: string, tone: '' | 'ok' | 'warn' | 'err'): void {
  statusBadgeEl.textContent = label;
  statusBadgeEl.className = `status-badge${tone ? ' ' + tone : ''}`;
}

async function submitPrompt(raw?: string, openWorkbenchAfter = false): Promise<void> {
  const prompt = (raw ?? inputEl.value).trim();
  if (!prompt || running) return;
  clearAutoHide();
  running = true;
  runBtn.disabled = true;
  stopBtn.classList.remove('hidden');
  starterStripEl.classList.add('hidden');
  resultCardEl.classList.remove('hidden');
  quickActionsEl.classList.add('hidden');
  setStatus('⚡ 正在执行…', '');
  resultBodyEl.textContent = '';
  syncHeight();

  try {
    if (!activeSessionId) {
      const created = await window.pilotAPI.createSession(prompt.slice(0, 24));
      activeSessionId = created?.id;
    }
    if (openWorkbenchAfter && activeSessionId) {
      window.pilotAPI.openWorkbenchFromSpotlight(activeSessionId);
    }
    const session: AgentSession = await window.pilotAPI.sendMessage({
      sessionId: activeSessionId,
      prompt,
      mode: 'auto'
    });
    if (session?.id) activeSessionId = session.id;
    const latest = [...(session?.messages || [])].reverse().find((m) => m.role === 'assistant');
    if (latest) {
      resultBodyEl.textContent = latest.content || '已完成。';
      renderQuickActions(latest.quickActions);
      if (latest.failed || latest.runStatus === 'failed') {
        setStatus('⚠️ 执行中断', 'err');
      } else if (latest.runStatus === 'needs_verification' || latest.runStatus === 'awaiting_user') {
        setStatus('🟡 待你确认', 'warn');
      } else {
        setStatus('✅ 已完成', 'ok');
        if (!latest.quickActions?.length && (latest.content || '').length < 220) {
          scheduleAutoHide(2600);
        }
      }
    }
  } catch (err: any) {
    setStatus('⚠️ 执行失败', 'err');
    resultBodyEl.textContent = err?.message || String(err);
  } finally {
    running = false;
    runBtn.disabled = false;
    stopBtn.classList.add('hidden');
    syncHeight();
  }
}

async function toggleVoiceCommand(autoSubmit = true): Promise<void> {
  if (running || voiceTranscribing) return;
  clearAutoHide();

  if (!voiceRecorder.isRecording()) {
    try {
      await voiceRecorder.start();
      micBtn.classList.add('recording');
      micBtn.textContent = '⏹';
      resultCardEl.classList.remove('hidden');
      setStatus('🎙️ 正在聆听语音指令… 说完点 ⏹ 或按 Enter 自动执行', '');
      resultBodyEl.textContent = '';
      syncHeight();
    } catch (err: any) {
      resultCardEl.classList.remove('hidden');
      setStatus('⚠️ 无法开启麦克风', 'err');
      resultBodyEl.textContent = err?.message || '请检查系统麦克风权限。';
      syncHeight();
    }
    return;
  }

  micBtn.classList.remove('recording');
  micBtn.textContent = '🎙️';
  voiceTranscribing = true;
  micBtn.disabled = true;
  setStatus('🎧 正在离线识别语音…', '');
  syncHeight();

  try {
    const wavBase64 = await voiceRecorder.stopAndEncodeWavBase64();
    if (!wavBase64) {
      setStatus('⚠️ 未录到有效语音', 'warn');
      return;
    }
    const res = await window.pilotAPI.transcribeAudio(wavBase64);
    const recognized = (res?.text || '').trim();
    if (!res?.ok || !recognized) {
      setStatus('⚠️ 语音识别未检测到有效内容', 'warn');
      resultBodyEl.textContent = res?.error || '请靠近麦克风重试。';
      return;
    }
    inputEl.value = recognized;
    if (autoSubmit) {
      await submitPrompt(recognized);
    } else {
      setStatus('✅ 语音已转写，按 Enter 执行', 'ok');
      inputEl.focus();
    }
  } catch (err: any) {
    setStatus('⚠️ 语音识别失败', 'err');
    resultBodyEl.textContent = err?.message || String(err);
  } finally {
    voiceTranscribing = false;
    micBtn.disabled = false;
    syncHeight();
  }
}

async function cancelVoiceIfRecording(): Promise<boolean> {
  if (!voiceRecorder.isRecording()) return false;
  try {
    await voiceRecorder.stopAndEncodeWavBase64();
  } catch {}
  micBtn.classList.remove('recording');
  micBtn.textContent = '🎙️';
  setStatus('已取消语音录入', 'warn');
  syncHeight();
  return true;
}

micBtn.addEventListener('click', () => void toggleVoiceCommand(true));

runBtn.addEventListener('click', () => {
  if (voiceRecorder.isRecording()) {
    void toggleVoiceCommand(true);
  } else {
    void submitPrompt();
  }
});

stopBtn.addEventListener('click', () => {
  if (activeSessionId) void window.pilotAPI.stopTurn?.(activeSessionId);
  running = false;
  runBtn.disabled = false;
  stopBtn.classList.add('hidden');
  setStatus('已停止', 'warn');
});

expandBtn.addEventListener('click', () => {
  window.pilotAPI?.openWorkbenchFromSpotlight?.(activeSessionId);
});

inputEl.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    if (voiceRecorder.isRecording()) {
      void cancelVoiceIfRecording();
      return;
    }
    window.pilotAPI?.hideSpotlight?.();
    return;
  }
  if (e.key === 'Enter' && !e.isComposing) {
    e.preventDefault();
    if (voiceRecorder.isRecording()) {
      void toggleVoiceCommand(true);
      return;
    }
    void submitPrompt(undefined, e.metaKey || e.ctrlKey);
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    if (voiceRecorder.isRecording()) {
      void cancelVoiceIfRecording();
      return;
    }
    window.pilotAPI?.hideSpotlight?.();
  }
});

bindStarterChipHandlers();

inputEl.addEventListener('input', () => {
  renderSlashSuggestions(inputEl.value);
});

window.pilotAPI?.onSpotlightOpen?.((payload: SpotlightOpenPayload) => {
  clearAutoHide();
  if (payload.sessionId) activeSessionId = payload.sessionId;
  slashWorkflows = Array.isArray(payload.slashWorkflows) ? payload.slashWorkflows : [];
  modelPillEl.textContent = payload.isLocalModel ? `🟢 ${payload.modelLabel}` : `☁️ ${payload.modelLabel}`;
  modelPillEl.classList.toggle('local', Boolean(payload.isLocalModel));
  renderAmbient(payload.ambient);
  if (!running) {
    resultCardEl.classList.add('hidden');
    starterStripEl.innerHTML = defaultStarterHtml;
    bindStarterChipHandlers();
    starterStripEl.classList.remove('hidden');
    inputEl.value = '';
  }
  syncHeight();
  setTimeout(() => inputEl.focus(), 20);
});

window.pilotAPI?.onSessionUpdated?.((session: AgentSession) => {
  if (!running || !activeSessionId || session?.id !== activeSessionId) return;
  const latest = [...(session.messages || [])].reverse().find((m) => m.role === 'assistant');
  if (!latest) return;
  if (latest.content) {
    resultBodyEl.textContent = latest.content;
    resultBodyEl.scrollTop = resultBodyEl.scrollHeight;
  }
  if (latest.quickActions?.length) renderQuickActions(latest.quickActions);
  syncHeight();
});

window.pilotAPI?.onPresenceUpdate?.((state: PetPresenceState) => {
  if (!running || (state.sessionId && activeSessionId && state.sessionId !== activeSessionId)) return;
  if (state.statusText) setStatus(`⚡ ${state.statusText}`, '');
});

syncHeight();
