import type {
  AgentSession,
  BackgroundTask,
  ChatMessage,
  ChatQuickAction,
  PetPresenceState
} from '../../shared/types';
import { copyText } from '../shared/copyText';
import type { TaskStopTarget } from '../../shared/turnQueue';
import { WavVoiceRecorder } from '../shared/wavRecorder';

interface SpotlightBridge {
  sendAgentPrompt(
    params: { sessionId?: string; prompt: string; mode: 'auto' },
    draftId: string
  ): Promise<unknown>;
  resolveContactChoice(id: string, choice: NonNullable<ChatQuickAction['contactChoice']>): Promise<unknown>;
  cancelBackgroundTask(id: string, target: TaskStopTarget): Promise<boolean>;
  backgroundTasks(): Promise<BackgroundTask[]>;
  onBackgroundTasks(callback: (tasks: BackgroundTask[]) => void): void;
  onSessionUpdate(callback: (session: AgentSession) => void): void;
  onPresenceUpdate(callback: (state: PetPresenceState) => void): void;
  onSpotlightOpen(callback: (payload: SpotlightOpenPayload) => void): void;
  openWorkbenchFromSpotlight(sessionId?: string): Promise<boolean>;
  resizeSpotlight(height: number): Promise<boolean>;
  hideSpotlight(): Promise<boolean>;
  transcribeAudio(data: string): Promise<{ ok: boolean; text?: string; error?: string }>;
  saveDistilledWorkflow(workflow: NonNullable<ChatQuickAction['workflowDraft']>): Promise<{ ok: boolean }>;
  rollbackUndoTransaction(id: string): Promise<{ ok: boolean; summary?: string }>;
}

const api: SpotlightBridge = window.pilotAPI;

interface Turn {
  executionId?: string;
  sessionId?: string;
  stopRequested?: boolean;
  recovered?: boolean;
  job?: Pick<BackgroundTask, 'status' | 'detail' | 'queueHeld' | 'queueVersion'>;
  reply?: ChatMessage;
  approval?: boolean;
  progress?: string;
  earlySessions: Map<string, AgentSession>;
  earlyJobs?: BackgroundTask[];
  earlyPresence?: PetPresenceState;
  settleTimer?: ReturnType<typeof setTimeout>;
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
const copyResultBtn = document.querySelector<HTMLButtonElement>('#copy-result-btn')!;
const resultBodyEl = document.getElementById('result-body')!;
const quickActionsEl = document.getElementById('quick-actions')!;
const stopBtn = document.getElementById('stop-btn') as HTMLButtonElement;
const expandBtn = document.getElementById('expand-btn') as HTMLButtonElement;
const autoHideNoteEl = document.getElementById('auto-hide-note')!;

let activeSessionId: string | undefined;
let inputRevision = 0;
let running: Turn | undefined;
let hoverLock = false;
let autoHideTimer: ReturnType<typeof setTimeout> | null = null;
let latestResult = '';
let slashWorkflows: SpotlightWorkflowItem[] = [];
const voiceRecorder = new WavVoiceRecorder();
let voiceTranscribing = false;
const defaultStarterHtml = starterStripEl.innerHTML;

function fillInput(text: string): void {
  clearAutoHide();
  inputRevision++;
  inputEl.value = inputEl.value.trim() ? `${inputEl.value.trimEnd()} ${text}` : text;
  inputEl.focus();
}

function bindStarterChipHandlers(): void {
  starterStripEl.querySelectorAll<HTMLButtonElement>('.chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const fill = chip.dataset.fill;
      const send = chip.dataset.send;
      if (send) {
        if (inputEl.value.trim()) void submitPrompt(send);
        else {
          fillInput(send);
          void submitPrompt(undefined, false, 'spotlight-action');
        }
      } else if (fill) {
        fillInput(fill);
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
    (wf) => !query || wf.command.toLowerCase().includes(query) || wf.title.toLowerCase().includes(query)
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
      inputRevision++;
      inputEl.value = inputEl.value.trimStart().replace(/^\/\S*\s*/, () => `/${wf.command} `);
      inputEl.focus();
    });
    return btn;
  });
  starterStripEl.replaceChildren(...buttons);
  starterStripEl.classList.remove('hidden');
  syncHeight();
}

let resizing = false;
let lastHeight = 0;
function syncHeight(): void {
  if (resizing) return;
  resizing = true;
  requestAnimationFrame(() => {
    resizing = false;
    const h = Math.min(480, Math.max(128, Math.ceil(shellEl.getBoundingClientRect().height) + 12));
    if (h === lastHeight) return;
    lastHeight = h;
    void api.resizeSpotlight(h);
  });
}

function clearAutoHide(): void {
  if (autoHideTimer) {
    clearTimeout(autoHideTimer);
    autoHideTimer = null;
  }
  if (latestResult === resultBodyEl.textContent) autoHideNoteEl.textContent = '';
}

function scheduleAutoHide(delayMs = 2600): void {
  if (selectingResult()) return;
  clearAutoHide();
  if (hoverLock || inputEl.value.trim()) return;
  autoHideNoteEl.textContent = '完成后自动收起…';
  autoHideTimer = setTimeout(() => {
    if (!hoverLock && !running && !selectingResult()) {
      void api.hideSpotlight();
    }
  }, delayMs);
}

function selectingResult() {
  const selection = document.getSelection();
  return Boolean(selection && !selection.isCollapsed && selection.containsNode(resultBodyEl, true));
}

function renderResult(event?: Event) {
  const selecting =
    selectingResult() || (resultBodyEl.matches(':active') && (!event || event.type === 'selectionchange'));
  if (selecting && autoHideTimer) clearAutoHide();
  const text = resultBodyEl.firstChild;
  const current = text?.textContent ?? '';
  if (event && current === latestResult) return;
  // Keep the same text node for streaming suffixes. A rewrite must wait for the
  // selection to clear, even if the turn has already failed or stopped.
  const append = text instanceof Text && latestResult.startsWith(current);
  if (selecting && !append) {
    autoHideNoteEl.textContent = '取消选中后显示最新结果';
    copyResultBtn.textContent = '复制最新结果';
    return;
  }
  autoHideNoteEl.textContent = '';
  copyResultBtn.textContent = '复制结果';
  if (current === latestResult) return;
  const follow =
    !selecting && resultBodyEl.scrollHeight - resultBodyEl.clientHeight - resultBodyEl.scrollTop < 16;
  if (append) text.appendData(latestResult.slice(current.length));
  else resultBodyEl.textContent = latestResult;
  if (follow) resultBodyEl.scrollTop = resultBodyEl.scrollHeight;
  syncHeight();
}

function updateResult(content: string) {
  if (latestResult === content) return;
  latestResult = content;
  copyResultBtn.disabled = !content;
  renderResult();
}

function resetResult() {
  if (selectingResult()) document.getSelection()?.removeAllRanges();
  latestResult = '';
  resultBodyEl.textContent = '';
  autoHideNoteEl.textContent = '';
  copyResultBtn.disabled = true;
  copyResultBtn.textContent = '复制结果';
}

document.addEventListener('selectionchange', renderResult);
document.addEventListener('pointerup', renderResult, true);
document.addEventListener('pointercancel', renderResult, true);
window.addEventListener('blur', renderResult);

copyResultBtn.addEventListener('focus', clearAutoHide);
copyResultBtn.addEventListener('click', async () => {
  clearAutoHide();
  const content = latestResult;
  if (!content) return;
  try {
    await copyText(content);
    if (content === latestResult) copyResultBtn.textContent = '已复制';
  } catch {
    if (content === latestResult) copyResultBtn.textContent = '复制失败';
  }
});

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
    btn.addEventListener('click', () => fillInput('把当前选中的文件发给微信上的'));
    chips.push(btn);
  }
  if (ambient?.latestDownload) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip context-chip';
    btn.textContent = `📥 刚下载: ${ambient.latestDownload.fileName}`;
    btn.addEventListener('click', () => fillInput('把刚才下载的文件发给微信上的'));
    chips.push(btn);
  }
  if (ambient?.activeBrowser?.url) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip context-chip';
    btn.textContent = `🌐 ${ambient.activeBrowser.title || ambient.activeBrowser.url}`;
    btn.addEventListener('click', () => fillInput('把我当前看的这篇网页总结一下'));
    chips.push(btn);
  }
  if (ambient?.recentClips?.length) {
    const clip = ambient.recentClips[0];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip context-chip';
    btn.title = clip.preview;
    btn.textContent = `📋 刚复制: ${clip.preview.slice(0, 26)}${clip.preview.length > 26 ? '…' : ''}`;
    btn.addEventListener('click', () => fillInput('查一下我刚才复制的内容，帮我'));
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
      if (running || !btn.isConnected) return;
      clearAutoHide();
      if (action.kind === 'contact_disambiguate' && action.contactChoice && activeSessionId) {
        const id = activeSessionId;
        const choice = action.contactChoice;
        await dispatch(() => api.resolveContactChoice(id, choice));
      } else if (action.kind === 'save_workflow' && action.workflowDraft) {
        const res = await api.saveDistilledWorkflow(action.workflowDraft).catch(() => undefined);
        if (running || !btn.isConnected) return;
        if (res?.ok) {
          setStatus(`✨ 已固化 /${action.workflowDraft.command}`, 'ok');
          quickActionsEl.classList.add('hidden');
        } else {
          setStatus('⚠️ 保存失败', 'warn');
        }
        syncHeight();
      } else if (action.kind === 'undo_transaction' && action.undoTxId) {
        const res = await api.rollbackUndoTransaction(action.undoTxId).catch(() => undefined);
        if (running || !btn.isConnected) return;
        setStatus(res?.ok ? '↩️ 已撤销变更' : '⚠️ 无法撤销', res?.ok ? 'ok' : 'warn');
        if (res?.summary) updateResult(res.summary);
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
  statusBadgeEl.textContent = running?.recovered ? `已找回原任务 · ${label}` : label;
  statusBadgeEl.className = `status-badge${tone ? ' ' + tone : ''}`;
}

function finish(turn: Turn, status: string, tone: 'ok' | 'warn' | 'err', detail?: string) {
  if (turn !== running) return;
  clearTimeout(turn.settleTimer);
  setStatus(status, tone);
  running = undefined;
  runBtn.disabled = false;
  micBtn.disabled = voiceTranscribing;
  stopBtn.classList.add('hidden');
  if (detail) updateResult(detail);
  renderQuickActions(turn.reply?.quickActions);
  if (tone === 'ok' && !turn.reply?.quickActions?.length && (turn.reply?.content.length ?? 0) < 220)
    scheduleAutoHide();
  syncHeight();
}

function refresh(turn: Turn) {
  if (turn !== running || !turn.executionId) return;
  const { job, reply } = turn;
  if (reply) updateResult(reply.content);
  if (job?.status === 'cancelled' || reply?.runStatus === 'stopped') {
    finish(turn, '已停止', 'warn', reply?.content || job?.detail);
    return;
  }
  if (reply?.runStatus === 'partially_completed') {
    finish(turn, '部分完成 · 展开工作台查看待办项', 'warn');
    return;
  }
  if (reply?.runStatus === 'awaiting_user' || reply?.runStatus === 'needs_verification') {
    finish(
      turn,
      reply.runStatus === 'awaiting_user' ? '等待接管 · 请展开工作台继续' : '待核实 · 请展开工作台查看',
      'warn'
    );
    return;
  }
  const retrying = reply?.retryable && (job?.status === 'running' || job?.status === 'queued' || !job);
  if (job?.status === 'failed' || (!retrying && (reply?.failed || reply?.runStatus === 'failed'))) {
    finish(turn, '执行中断', 'err', reply?.content || job?.detail);
    return;
  }
  if (reply && !reply.failed && (reply.runStatus === 'answered' || reply.runStatus === 'completed')) {
    finish(turn, reply.runStatus === 'answered' ? '已回答' : '已完成', 'ok');
    return;
  }
  if (job?.status === 'completed' || job?.status === 'waiting') {
    // A terminal queue update can precede the final answer. Never manufacture a successful response.
    stopBtn.classList.add('hidden');
    setStatus('正在核对任务结果…', '');
    if (!turn.settleTimer) {
      turn.settleTimer = setTimeout(() => {
        if (running !== turn) return;
        finish(
          turn,
          turn.job?.status === 'waiting' ? '待你确认 · 请展开工作台继续' : '缺少结果 · 请展开工作台核对',
          'warn',
          turn.job?.detail
        );
      }, 1200);
    }
    return;
  }
  clearTimeout(turn.settleTimer);
  turn.settleTimer = undefined;
  if (turn.stopRequested) setStatus('正在请求停止…', 'warn');
  else if (job?.status === 'queued' && job.queueHeld) setStatus('已暂停 · 请展开工作台管理队列', 'warn');
  else if (retrying) setStatus('连接中断，等待重试…', 'warn');
  else if (turn.approval || reply?.toolCalls?.some((call) => call.status === 'awaiting_approval')) {
    setStatus('等待审批 · 请展开工作台确认', 'warn');
  } else if (reply?.runStatus === 'running' || job?.status === 'running') {
    setStatus(turn.progress || '正在执行…', '');
  } else setStatus('已排队，等待执行…', '');
}

function matchSession(turn: Turn, session: unknown) {
  if (
    !session ||
    typeof session !== 'object' ||
    !('id' in session) ||
    session.id !== turn.sessionId ||
    !('messages' in session) ||
    !Array.isArray(session.messages)
  )
    return;
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const message = session.messages[i];
    if (
      message?.role !== 'assistant' ||
      message.executionId !== turn.executionId ||
      typeof message.content !== 'string'
    )
      continue;
    turn.reply = message;
    return;
  }
}

function matchJob(turn: Turn, tasks: BackgroundTask[]) {
  const job = tasks.find((task) => task?.id === turn.executionId && task.sessionId === turn.sessionId);
  if (job) turn.job = job;
}

async function requestStop(turn: Turn) {
  if (turn !== running || (turn.job && turn.job.status !== 'queued' && turn.job.status !== 'running')) return;
  turn.stopRequested = true;
  stopBtn.disabled = true;
  setStatus('正在请求停止…', 'warn');
  if (!turn.executionId || !turn.sessionId) return;
  try {
    const sessionId = turn.sessionId;
    let target: TaskStopTarget | undefined;
    if (turn.job?.queueVersion) {
      target = { sessionId, queueVersion: turn.job.queueVersion };
    } else if (turn.reply?.runStatus === 'running' && turn.reply.id) {
      target = { sessionId, assistantMessageId: turn.reply.id };
    } else {
      // A receipt can arrive before the first queue update. Do not cancel a later attempt by ID alone.
      const tasks = await api.backgroundTasks();
      if (running !== turn) return;
      const job = tasks.find((task) => task.id === turn.executionId && task.sessionId === sessionId);
      if (job?.queueVersion && (job.status === 'running' || job.status === 'queued')) {
        target = { sessionId, queueVersion: job.queueVersion };
      }
    }
    if (!target || (await api.cancelBackgroundTask(turn.executionId, target)) !== true) {
      if (running !== turn) return;
      turn.stopRequested = false;
      stopBtn.disabled = false;
      setStatus('任务状态已变化，请核对后再停止', 'warn');
    }
  } catch {
    if (running !== turn) return;
    turn.stopRequested = false;
    stopBtn.disabled = false;
    setStatus('停止请求未确认，请重试或展开工作台', 'warn');
  }
}

async function dispatch(submit: () => Promise<unknown>, openWorkbench = false, prompt?: string) {
  if (running) return;
  const revision = inputRevision;
  const target = activeSessionId;
  clearAutoHide();
  const turn: Turn = { earlySessions: new Map() };
  running = turn;
  runBtn.disabled = true;
  micBtn.disabled = true;
  stopBtn.disabled = false;
  stopBtn.classList.remove('hidden');
  starterStripEl.classList.add('hidden');
  resultCardEl.classList.remove('hidden');
  renderQuickActions();
  setStatus('正在提交…', '');
  resetResult();
  syncHeight();
  try {
    const receipt = await submit();
    if (!receipt || typeof receipt !== 'object' || !('ok' in receipt) || receipt.ok !== true) {
      const reason =
        receipt && typeof receipt === 'object' && 'error' in receipt && typeof receipt.error === 'string'
          ? receipt.error
          : '无法提交任务。';
      const uncertain =
        receipt && typeof receipt === 'object' && 'uncertain' in receipt && receipt.uncertain === true;
      finish(turn, uncertain ? '未收到匹配回执 · 请核对' : '提交失败', uncertain ? 'warn' : 'err', reason);
      return;
    }
    if (
      !('executionId' in receipt) ||
      typeof receipt.executionId !== 'string' ||
      !receipt.executionId.trim() ||
      !('sessionId' in receipt) ||
      typeof receipt.sessionId !== 'string' ||
      !receipt.sessionId.trim()
    ) {
      finish(turn, '未收到任务编号', 'warn', '请展开工作台核对提交结果，避免重复执行。');
      return;
    }
    if (target && receipt.sessionId !== target) {
      finish(turn, '会话不匹配', 'warn', '请展开工作台核对提交结果，避免重复执行。');
      return;
    }
    turn.executionId = receipt.executionId;
    turn.sessionId = activeSessionId = receipt.sessionId;
    if (prompt && inputRevision === revision && inputEl.value.trim() === prompt) inputEl.value = '';
    // The main process broadcasts queue and session events before the invoke reply.
    const session = turn.earlySessions.get(receipt.sessionId);
    if (session) matchSession(turn, session);
    if (turn.earlyJobs) matchJob(turn, turn.earlyJobs);
    if ('recovered' in receipt && receipt.recovered === true) {
      turn.recovered = true;
      // A recovered task may already have finished before this window subscribed.
      // Keep terminal updates that arrived while the receipt lookup was in flight.
      const status = 'status' in receipt ? receipt.status : undefined;
      if (!turn.job || turn.job.status === 'queued' || turn.job.status === 'running') {
        if (
          status === 'completed' ||
          status === 'cancelled' ||
          status === 'failed' ||
          status === 'waiting' ||
          (status === 'running' && turn.job?.status !== 'running') ||
          (status === 'queued' && !turn.job)
        ) {
          turn.job = {
            status,
            detail: 'detail' in receipt && typeof receipt.detail === 'string' ? receipt.detail : undefined,
            queueHeld: 'queueHeld' in receipt && receipt.queueHeld === true
          };
        }
      }
      if (
        'session' in receipt &&
        (!turn.reply || turn.reply.runStatus === 'running' || turn.reply.retryable)
      ) {
        matchSession(turn, receipt.session);
      }
    }
    if (turn.earlyPresence) matchPresence(turn, turn.earlyPresence);
    turn.earlySessions.clear();
    turn.earlyJobs = undefined;
    turn.earlyPresence = undefined;
    if (turn.recovered && !turn.job && !turn.reply) {
      finish(turn, '缺少结果 · 请展开工作台核对', 'warn');
    } else refresh(turn);
    if (turn.stopRequested) void requestStop(turn);
    if (openWorkbench) void api.openWorkbenchFromSpotlight(receipt.sessionId);
  } catch (error) {
    finish(turn, '提交中断', 'err', error instanceof Error ? error.message : String(error));
  }
}

async function submitPrompt(
  raw?: string,
  openWorkbench = false,
  draftId = raw === undefined ? 'spotlight-composer' : 'spotlight-action'
) {
  const prompt = (raw ?? inputEl.value).trim();
  if (!prompt || running) {
    if (openWorkbench && activeSessionId) void api.openWorkbenchFromSpotlight(activeSessionId);
    return;
  }
  await dispatch(
    () => api.sendAgentPrompt({ sessionId: activeSessionId, prompt, mode: 'auto' }, draftId),
    openWorkbench,
    raw === undefined ? prompt : undefined
  );
}

async function toggleVoiceCommand(autoSubmit = true): Promise<void> {
  if (running || voiceTranscribing) return;
  clearAutoHide();

  if (!voiceRecorder.isRecording()) {
    resetResult();
    try {
      await voiceRecorder.start();
      micBtn.classList.add('recording');
      micBtn.textContent = '⏹';
      resultCardEl.classList.remove('hidden');
      setStatus('🎙️ 正在聆听语音指令… 说完点 ⏹ 或按 Enter 自动执行', '');
      syncHeight();
    } catch (err) {
      resultCardEl.classList.remove('hidden');
      setStatus('⚠️ 无法开启麦克风', 'err');
      updateResult(err instanceof Error ? err.message : '请检查系统麦克风权限。');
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
    const res = await api.transcribeAudio(wavBase64);
    const recognized = (res?.text || '').trim();
    if (!res?.ok || !recognized) {
      setStatus('⚠️ 语音识别未检测到有效内容', 'warn');
      updateResult(res?.error || '请靠近麦克风重试。');
      return;
    }
    const hasDraft = Boolean(inputEl.value.trim());
    fillInput(recognized);
    if (autoSubmit && !hasDraft) {
      await submitPrompt();
    } else {
      setStatus('✅ 语音已转写，按 Enter 执行', 'ok');
      inputEl.focus();
    }
  } catch (err) {
    setStatus('⚠️ 语音识别失败', 'err');
    updateResult(err instanceof Error ? err.message : String(err));
  } finally {
    voiceTranscribing = false;
    micBtn.disabled = Boolean(running);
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
  if (running && !running.stopRequested) void requestStop(running);
});

expandBtn.addEventListener('click', () => {
  void api.openWorkbenchFromSpotlight(activeSessionId);
});

inputEl.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    if (voiceRecorder.isRecording()) {
      void cancelVoiceIfRecording();
      return;
    }
    void api.hideSpotlight();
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
    void api.hideSpotlight();
  }
});

bindStarterChipHandlers();

inputEl.addEventListener('input', () => {
  inputRevision++;
  clearAutoHide();
  renderSlashSuggestions(inputEl.value);
});

api.onSpotlightOpen((payload) => {
  clearAutoHide();
  // Returning from activation or another app must not retarget an unfinished
  // request to whichever conversation most recently received an update.
  const keepDraft = Boolean(inputEl.value || voiceTranscribing || voiceRecorder.isRecording());
  if (!running && !keepDraft) activeSessionId = payload.sessionId;
  slashWorkflows = Array.isArray(payload.slashWorkflows) ? payload.slashWorkflows : [];
  modelPillEl.textContent = payload.isLocalModel ? `🟢 ${payload.modelLabel}` : `☁️ ${payload.modelLabel}`;
  modelPillEl.classList.toggle('local', Boolean(payload.isLocalModel));
  renderAmbient(
    (keepDraft || running) && payload.sessionId !== activeSessionId ? undefined : payload.ambient
  );
  if (!running && !keepDraft) {
    resetResult();
    renderQuickActions();
    resultCardEl.classList.add('hidden');
    starterStripEl.innerHTML = defaultStarterHtml;
    bindStarterChipHandlers();
    starterStripEl.classList.remove('hidden');
  } else if (!running && !voiceTranscribing && !voiceRecorder.isRecording()) {
    renderSlashSuggestions(inputEl.value);
    autoHideNoteEl.textContent = activeSessionId ? '已保留原会话草稿' : '已保留新聊天草稿';
  }
  syncHeight();
  setTimeout(() => inputEl.focus(), 20);
});

api.onSessionUpdate((session) => {
  if (!running || !session?.id) return;
  if (!running.executionId) {
    running.earlySessions.set(session.id, session);
  } else if (session.id === running.sessionId) {
    matchSession(running, session);
    refresh(running);
  }
});

api.onBackgroundTasks((tasks) => {
  if (!running || !Array.isArray(tasks)) return;
  if (!running.executionId) running.earlyJobs = tasks;
  else {
    matchJob(running, tasks);
    refresh(running);
  }
});

function matchPresence(turn: Turn, state: PetPresenceState) {
  if (
    state?.sessionId !== turn.sessionId ||
    (turn.job ? turn.job.status !== 'running' : turn.reply?.runStatus !== 'running')
  )
    return;
  turn.approval = state.phase === 'approval_needed' && state.pendingApproval?.sessionId === turn.sessionId;
  turn.progress = ['planning', 'coding', 'browsing', 'computer_use'].includes(state.phase)
    ? state.statusText
    : undefined;
}

api.onPresenceUpdate((state) => {
  if (!running || !state?.sessionId) return;
  if (!running.executionId) running.earlyPresence = state;
  else if (state.sessionId === running.sessionId) {
    matchPresence(running, state);
    refresh(running);
  }
});

syncHeight();
