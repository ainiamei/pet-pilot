import { actionFrame, parsePetActions, type PetActionId } from '../../shared/petActions';
import { parsePetMotion } from '../../shared/petMotion';
import { PetMotionPlayer } from '../shared/petMotionPlayer';
import type { PetPresenceState } from '../../shared/types';
import { clipboardImageFiles, PastedImage, storePastedImage } from '../shared/pastedImages';
import { WavVoiceRecorder } from '../shared/wavRecorder';
import { bindCopy, createApprovalCard, updateText } from './approvalCard';

declare global {
  interface Window {
    pilotAPI: any;
    PetCatalog: any;
  }
}

const LOGICAL_W = 280;
const LOGICAL_H = 330;
const CENTER_X = 140;
const GROUND_Y = 308;

const hudTopEl = document.getElementById('hud-top')!;
const canvas = document.getElementById('pet-canvas') as HTMLCanvasElement;
const ctx = canvas.getContext('2d')!;

const recBadgeEl = document.getElementById('rec-badge')!;
const pomoBadgeEl = document.getElementById('pomo-badge')!;
const pomoTimeEl = document.getElementById('pomo-time')!;
const cpmBadgeEl = document.getElementById('cpm-badge')!;
const cpmIconEl = document.getElementById('cpm-icon')!;
const cpmTextEl = document.getElementById('cpm-text')!;

const swarmBarEl = document.getElementById('swarm-bar')!;
const swarmTitleEl = document.getElementById('swarm-title')!;
const swarmFillEl = document.getElementById('swarm-fill')!;
const swarmWorkersEl = document.getElementById('swarm-workers')!;

const proactivePillEl = document.getElementById('proactive-pill')!;
const proactiveRunBtn = document.getElementById('proactive-run-btn')!;
const proactiveCloseBtn = document.getElementById('proactive-close-btn')!;
let pendingProactivePrompt = '';
let proactiveHideTimer: ReturnType<typeof setTimeout> | null = null;

const agentNavBarEl = document.getElementById('agent-nav-bar')!;
const agentPhaseIconEl = document.getElementById('agent-phase-icon')!;
const agentStatusTextEl = document.getElementById('agent-status-text')!;
bindCopy(document.querySelector<HTMLButtonElement>('#agent-copy-btn')!, () => agentStatusTextEl.textContent ?? '');
const agentOpenWbBtn = document.getElementById('agent-open-wb-btn')!;
const agentStopBtn = document.getElementById('agent-stop-btn')!;

const showApproval = createApprovalCard(document.getElementById('approval-card')!);

const dropFeedCardEl = document.getElementById('drop-feed-card')!;
const dropSummaryEl = document.getElementById('drop-summary')!;
const dropCancelBtn = document.getElementById('drop-cancel-btn')!;

const bubbleEl = document.getElementById('speech-bubble')!;
const speechAiTagEl = document.getElementById('speech-ai-tag')!;
const speechTextEl = document.getElementById('speech-text')!;
const speechFooterEl = document.getElementById('speech-footer')!;
const bubbleOpenWbBtn = document.getElementById('bubble-open-wb')!;
let bubbleSessionId: string | undefined;
const bubbleTakeoverOpen = document.getElementById('bubble-takeover-open')!;
const bubbleTakeoverResume = document.getElementById('bubble-takeover-resume')!;
let takeover: { sessionId: string; messageId: string } | undefined;

const chatImagePreviews = document.getElementById('chat-image-previews')!;
const petImages: PastedImage[] = [];
let petPasting = false;
let petSubmitting = false;
let awaitingPetReceipt = false;
let petInputRevision = 0;
let chatSessionId: string | undefined;

function renderPetImagePreviews(): void {
  chatImagePreviews.replaceChildren(...petImages.map((image, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.title = '移除剪贴板截图';
    button.setAttribute('aria-label', button.title);
    const thumbnail = document.createElement('img');
    thumbnail.src = image.preview;
    thumbnail.alt = '';
    button.append(thumbnail, '×');
    button.addEventListener('click', () => {
      petImages.splice(index, 1);
      renderPetImagePreviews();
      chatInputEl.focus();
    });
    return button;
  }));
  chatImagePreviews.classList.toggle('hidden', !state.chatOpen || petImages.length === 0);
}

const chatBarEl = document.getElementById('chat-bar')!;
const ambientCapsuleEl = document.getElementById('ambient-capsule')!;
const ambientCapsuleTextEl = document.getElementById('ambient-capsule-text')!;
const ambientCapsuleCloseBtn = document.getElementById('ambient-capsule-close')!;
const dropQuickBtnsEl = document.getElementById('drop-quick-btns')!;
let ambientSelectedFiles: string[] = [];
let ambientBrowserInfo: { browser: string; title: string; url: string } | null = null;
const chatMicBtn = document.getElementById('chat-mic-btn')!;
const chatInputEl = document.getElementById('chat-input') as HTMLInputElement;
const chatSendBtn = document.querySelector<HTMLButtonElement>('#chat-send-btn')!;
const chatWbBtn = document.getElementById('chat-wb-btn')!;
const chatCloseBtn = document.getElementById('chat-close-btn')!;
const petVoiceRecorder = new WavVoiceRecorder();

let viewScale = 1;
function setupCanvas(): void {
  const viewW = window.innerWidth || LOGICAL_W;
  const viewH = window.innerHeight || LOGICAL_H;
  viewScale = viewW / LOGICAL_W;
  const dpr = Math.max(2, window.devicePixelRatio || 2);
  canvas.width = Math.round(viewW * dpr);
  canvas.height = Math.round(viewH * dpr);
  ctx.setTransform(dpr * viewScale, 0, 0, dpr * viewScale, 0, 0);
  hudTopEl.style.transform = `scale(${viewScale})`;
}
setupCanvas();
window.addEventListener('resize', setupCanvas);

const characters: Record<string, any> = { ...window.PetCatalog.BUILTIN_CHARACTERS };
Object.values(characters).forEach((c) => {
  if (c.type === 'sprite') window.PetCatalog.getSpriteImage(c);
});

const state = {
  character: 'cat',
  mode: 'roam',
  motion: 'idle',
  agentPhase: 'idle' as PetPresenceState['phase'],
  activeSessionId: '' as string,
  pendingApprovalId: undefined as string | undefined,
  droppedFiles: [] as string[],

  facing: 1,
  speed: 0,
  vx: 0,
  vy: 0,
  targetLookX: 0,
  targetLookY: 0,
  lookX: 0,
  lookY: 0,
  ghost: false,
  bubblesEnabled: true,
  keySyncEnabled: true,
  voiceSpeakEnabled: false,

  time: 0,
  walkPhase: 0,
  squashX: 1,
  squashY: 1,
  squashVelX: 0,
  squashVelY: 0,
  jumpY: 0,
  jumpVy: 0,
  spinAngle: 0,
  spinTarget: 0,
  dangleAngle: 0,

  blinkTimer: 2.5,
  blinkDuration: 0,
  happyTimer: 0,
  dizzyTimer: 0,
  eatTimer: 0,
  speakingTimer: 0,
  idleChatterTimer: 28,

  tapTimestamps: [] as number[],
  cpm: 0,
  comboCount: 0,
  comboResetTimer: 0,
  activeTypingTimer: 0,
  leftPawTap: 0,
  rightPawTap: 0,
  tapSequence: 0,

  chatOpen: false,
  snack: null as null | { kind: string; x: number; y: number; vy: number },
  pomoRemaining: 25 * 60,
  pomoActive: false,
  particles: [] as any[]
};

function activeChar(): any {
  return characters[state.character] || characters.cat;
}

let bubbleTimeout: ReturnType<typeof setTimeout> | null = null;

function cleanBubbleMarkdown(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, '[代码片段]')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .trim();
}

function speakAloudIfEnabled(text: string): void {
  if (!state.voiceSpeakEnabled || !('speechSynthesis' in window)) return;
  try {
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(
      text.replace(/[^\u4e00-\u9fa5a-zA-Z0-9，。！？、,.!? ]/g, '').slice(0, 90)
    );
    utter.lang = 'zh-CN';
    utter.pitch = 1.25;
    utter.rate = 1.08;
    window.speechSynthesis.speak(utter);
  } catch {}
}

function say(
  text: string,
  duration = 4000,
  opts: { force?: boolean; isAI?: boolean; showWbLink?: boolean; sessionId?: string } = {}
): void {
  if (!state.bubblesEnabled && !opts.force && !opts.isAI) return;
  const cleaned = cleanBubbleMarkdown(text);
  bubbleEl.classList.toggle('ai-mode', Boolean(opts.isAI));
  speechAiTagEl.classList.toggle('hidden', !opts.isAI);
  speechFooterEl.classList.toggle('hidden', !opts.showWbLink);
  bubbleSessionId = opts.sessionId;
  if (opts.isAI) {
    speechAiTagEl.textContent = `✨ ${activeChar().name} · 灵爪助手`;
    speakAloudIfEnabled(cleaned);
  }
  updateText(speechTextEl, cleaned);
  bubbleEl.classList.remove('hidden');

  if (bubbleTimeout) clearTimeout(bubbleTimeout);
  if (duration > 0) {
    bubbleTimeout = setTimeout(() => {
      bubbleEl.classList.add('hidden');
    }, duration);
  }
}

function impulseSquash(sx: number, sy: number): void {
  state.squashX = sx;
  state.squashY = sy;
}

function spawnParticle(type: string, x: number, y: number, opts: any = {}): void {
  if (state.particles.length > 48) state.particles.shift();
  state.particles.push({
    type,
    x,
    y,
    vx: opts.vx ?? (Math.random() - 0.5) * 45,
    vy: opts.vy ?? (-35 - Math.random() * 40),
    size: opts.size ?? (10 + Math.random() * 6),
    life: 0,
    maxLife: opts.maxLife ?? (0.9 + Math.random() * 0.5),
    color: opts.color ?? '#FF6B81',
    text: opts.text ?? '',
    rot: (Math.random() - 0.5) * 0.5,
    vrot: (Math.random() - 0.5) * 2.5
  });
}

function burstHearts(count = 5): void {
  const colors = ['#FF6B81', '#FF8FA3', '#FF4757', '#FFA502'];
  for (let i = 0; i < count; i++) {
    spawnParticle(
      'heart',
      CENTER_X + (Math.random() - 0.5) * 54,
      GROUND_Y - 76 + (Math.random() - 0.5) * 24,
      { color: colors[i % colors.length], vy: -42 - Math.random() * 45 }
    );
  }
}

function burstSparkles(count = 10): void {
  const colors = ['#FFD32A', '#00E5FF', '#FF6B81', '#7BED9F'];
  for (let i = 0; i < count; i++) {
    const angle = (Math.PI * 2 * i) / count + Math.random() * 0.35;
    const spd = 48 + Math.random() * 52;
    spawnParticle('star', CENTER_X, GROUND_Y - 58 - state.jumpY, {
      color: colors[i % colors.length],
      vx: Math.cos(angle) * spd,
      vy: Math.sin(angle) * spd - 20
    });
  }
}

function doBackflipTrick(announce = true): void {
  if (state.jumpY === 0) {
    state.jumpVy = 360;
    state.spinAngle = 0;
    state.spinTarget = state.facing * Math.PI * 2;
    state.happyTimer = 2.0;
    impulseSquash(0.78, 1.28);
    burstSparkles(12);
    if (announce) say('看招！无敌旋风 360° 后空翻！🌟', 2800);
  }
}

// --- Dynamic Cross-Platform Click-Through Hit Testing ---
let lastHitTestable = false;
let selectingText = false;
hudTopEl.addEventListener('mousedown', (event) => {
  if (!(event.target instanceof Element) || !event.target.closest('.hud-text')) return;
  if (event.button === 0) selectingText = true;
  if (event.button === 0 || event.button === 2) window.pilotAPI?.setPetFocusNeeded(true);
});
window.addEventListener('mouseup', () => { selectingText = false; });
window.addEventListener('blur', () => { selectingText = false; });
function isPointInPetBody(clientX: number, clientY: number): boolean {
  const lx = clientX / viewScale;
  const ly = clientY / viewScale;
  return lx >= 78 && lx <= 202 && ly >= 190 && ly <= 318;
}

window.addEventListener('mousemove', (e) => {
  if (state.ghost) return;
  const target = e.target as HTMLElement | null;
  const onHud = Boolean(target && target.closest('.interactive-hud'));
  const onPet = isPointInPetBody(e.clientX, e.clientY);
  const shouldHit = state.chatOpen || selectingText || isPointerDragging || onHud || onPet;
  if (shouldHit !== lastHitTestable) {
    lastHitTestable = shouldHit;
    window.pilotAPI?.setPetHitTestable(shouldHit);
  }
});

// --- Pet Dragging, Click & Context Menu ---
let isPointerDragging = false;
let hasMovedDuringDrag = false;
let dragDownScreen = { x: 0, y: 0 };

canvas.addEventListener('mousedown', (e) => {
  if (e.button === 2) {
    window.pilotAPI?.openPetContextMenu();
    return;
  }
  if (e.button !== 0 || !isPointInPetBody(e.clientX, e.clientY)) return;
  isPointerDragging = true;
  hasMovedDuringDrag = false;
  dragDownScreen = { x: e.screenX, y: e.screenY };
  window.pilotAPI?.petDragStart(e.screenX, e.screenY);
});

window.addEventListener('mousemove', (e) => {
  if (!isPointerDragging) return;
  const dist = Math.hypot(e.screenX - dragDownScreen.x, e.screenY - dragDownScreen.y);
  if (!hasMovedDuringDrag && dist > 4) {
    hasMovedDuringDrag = true;
    impulseSquash(0.82, 1.25);
    say('哇啊啊被拎起来啦！>△<', 2000);
  }
  if (hasMovedDuringDrag) {
    window.pilotAPI?.petDragMove(e.screenX, e.screenY);
  }
});

window.addEventListener('mouseup', (e) => {
  if (!isPointerDragging) return;
  isPointerDragging = false;
  window.pilotAPI?.petDragEnd(e.screenX, e.screenY);

  if (!hasMovedDuringDrag) {
    if (e.altKey) {
      openChatBar();
    } else if (e.detail >= 2) {
      if (!performPetAction()) doBackflipTrick(true);
    } else {
      state.happyTimer = 1.6;
      if (state.jumpY === 0) state.jumpVy = 210;
      impulseSquash(1.2, 0.82);
      burstHearts(5);
      say('按住 Option 或 Alt 单击我就能下达任务，也可以直接拖入文件。', 3200);
    }
  }
});

canvas.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  window.pilotAPI?.openPetContextMenu();
});

// --- Drag & Feed Files Directly Into Pet's Mouth! ---
window.addEventListener('dragover', (e) => {
  e.preventDefault();
  document.body.classList.add('drag-file-hover');
  state.eatTimer = 0.85; // Open mouth wide anticipating food/file!
});

window.addEventListener('dragleave', () => {
  document.body.classList.remove('drag-file-hover');
});

window.addEventListener('drop', (e) => {
  e.preventDefault();
  document.body.classList.remove('drag-file-hover');
  const files = Array.from(e.dataTransfer?.files || []);
  const paths = files
    .map((f) => window.pilotAPI?.getFilePath(f) || '')
    .filter(Boolean);

  if (paths.length === 0) return;

  state.droppedFiles = paths;
  state.eatTimer = 0.65;
  state.happyTimer = 1.8;
  impulseSquash(1.22, 0.82);
  burstHearts(6);

  const firstBase = paths[0].split(/[\\/]/).pop() || '文件';
  dropSummaryEl.textContent =
    paths.length === 1
      ? `🍽️ 啊呜吃下「${firstBase.slice(0, 14)}」！`
      : `🍽️ 啊呜吃下 ${paths.length} 个文件！`;

  const exts = paths.map((p) => (p.split('.').pop() || '').toLowerCase());
  const allImages = exts.every((ex) => ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'].includes(ex));
  const allAudio = exts.every((ex) => ['mp3', 'wav', 'm4a', 'aac', 'ogg'].includes(ex));

  type DropAction = { label: string; prompt?: string; prefillInput?: string };
  let actions: DropAction[];
  if (paths.length > 1) {
    actions = [
      { label: '📦 打包ZIP', prompt: '请调用 system_quick_tools 的 zip_files 把这些文件打包成一个 ZIP 压缩包' },
      { label: '📊 汇总对比', prompt: '请阅读并对比总结这些文件的核心内容与差异' },
      { label: '💬 微信发给…', prefillInput: '请通过微信把这些文件发给：' }
    ];
  } else if (allImages) {
    actions = [
      { label: '🔍 提取文字', prompt: '请提取这张图片中的所有文字与关键数据' },
      { label: '🗜️ 压至200KB', prompt: '请调用 system_quick_tools 将这张图片压缩到 200KB 以内' },
      { label: '🖼️ 解读画面', prompt: '请详细解读这张图片的画面内容与重点' },
      { label: '💬 微信发给…', prefillInput: '请通过微信把这张图片文件发给：' }
    ];
  } else if (allAudio) {
    actions = [
      { label: '🎙️ 语音转写', prompt: '请转写这段音频文件的内容并整理成结构化纪要' },
      { label: '💬 微信发给…', prefillInput: '请通过微信把这个音频文件发给：' }
    ];
  } else {
    actions = [
      { label: '📖 核心总结', prompt: '请帮我阅读并提炼这份文件的核心要点与待办' },
      { label: '📊 转成PPT', prompt: '请根据这份文件的内容生成一份结构清晰的汇报 PPTX 演示文稿' },
      { label: '💬 微信发给…', prefillInput: '请通过微信把这个文件发给：' }
    ];
  }

  dropQuickBtnsEl.replaceChildren(
    ...actions.map((act) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = act.label;
      btn.addEventListener('click', async () => {
        if (petSubmitting || !state.droppedFiles.length || !btn.isConnected) return;
        if (act.prefillInput) {
          dropFeedCardEl.classList.add('hidden');
          openChatBar(act.prefillInput);
          chatInputEl.setSelectionRange(act.prefillInput.length, act.prefillInput.length);
          return;
        }
        const dropped = state.droppedFiles;
        const revision = petInputRevision;
        petSubmitting = true;
        syncPetSend();
        try {
          const target = await sendPetPrompt({ prompt: act.prompt || '请分析此文件', attachments: dropped }, 'pet-drop');
          if (!target || dropped !== state.droppedFiles) return;
          state.droppedFiles = [];
          dropFeedCardEl.classList.add('hidden');
          if (revision === petInputRevision && chatInputEl.value === '请处理我投喂的文件：') chatInputEl.value = '';
          if (!chatInputEl.value && !petImages.length && !petPasting) closeChatBar();
        } finally {
          petSubmitting = false;
          syncPetSend();
        }
      });
      return btn;
    })
  );

  dropFeedCardEl.classList.remove('hidden');
  openChatBar(`请处理我投喂的文件：`);
});

dropCancelBtn.addEventListener('click', () => {
  state.droppedFiles = [];
  dropFeedCardEl.classList.add('hidden');
});

ambientCapsuleCloseBtn.addEventListener('click', () => {
  ambientSelectedFiles = [];
  ambientBrowserInfo = null;
  ambientCapsuleEl.classList.add('hidden');
});

// --- Quick Task / Chat Capsule ---
function openChatBar(prefill = ''): void {
  state.chatOpen = true;
  chatSessionId ??= state.activeSessionId;
  renderPetImagePreviews();
  chatInputEl.placeholder = `命令${activeChar().name}干活或聊天…`;
  if (prefill) {
    petInputRevision++;
    chatInputEl.value = prefill;
  }
  chatBarEl.classList.remove('hidden');
  window.pilotAPI?.setPetHitTestable(true);
  window.pilotAPI?.setPetFocusNeeded(true);
  setTimeout(() => chatInputEl.focus(), 40);

  if (ambientSelectedFiles.length || ambientBrowserInfo) {
    ambientCapsuleEl.classList.remove('hidden');
  } else if (!state.droppedFiles.length && !petImages.length && !chatInputEl.value && !petSubmitting) {
    void window.pilotAPI?.getAmbientContext?.().then((snap: any) => {
      if (!state.chatOpen || petSubmitting || state.droppedFiles.length || !snap) return;
      if (Array.isArray(snap.selectedFiles) && snap.selectedFiles.length > 0) {
        ambientSelectedFiles = snap.selectedFiles;
        ambientBrowserInfo = null;
        const firstName = snap.selectedFiles[0].split(/[\\/]/).pop() || '文件';
        ambientCapsuleTextEl.textContent =
          snap.selectedFiles.length === 1
            ? `📎 Finder 已选: ${firstName}`
            : `📎 Finder 已选 ${snap.selectedFiles.length} 个文件`;
        ambientCapsuleEl.classList.remove('hidden');
      } else if (snap.activeBrowser?.url) {
        ambientSelectedFiles = [];
        ambientBrowserInfo = snap.activeBrowser;
        ambientCapsuleTextEl.textContent = `🌐 ${snap.activeBrowser.browser}: ${(snap.activeBrowser.title || snap.activeBrowser.url).slice(0, 22)}`;
        ambientCapsuleEl.classList.remove('hidden');
      }
    }).catch(() => {});
  }
}

function closeChatBar(): void {
  if (!state.chatOpen) return;
  state.chatOpen = false;
  // A changed Finder selection or browser page would turn a retry into a new action.
  if (!awaitingPetReceipt) {
    ambientSelectedFiles = [];
    ambientBrowserInfo = null;
  }
  ambientCapsuleEl.classList.add('hidden');
  renderPetImagePreviews();
  chatInputEl.blur();
  chatBarEl.classList.add('hidden');
  window.pilotAPI?.setPetFocusNeeded(false);
}

function syncPetSend(): void {
  chatSendBtn.disabled = petSubmitting || petPasting;
  chatSendBtn.title = petSubmitting ? '正在提交…' : petPasting ? '正在添加截图…' : '发送执行';
  chatSendBtn.setAttribute('aria-label', chatSendBtn.title);
}

chatInputEl.addEventListener('input', () => petInputRevision++);

async function sendPetPrompt(
  input: { prompt: string; sessionId?: string; attachments?: string[] },
  draftId: 'pet-composer' | 'pet-drop' | 'pet-proactive'
): Promise<string | undefined> {
  if (draftId === 'pet-composer') awaitingPetReceipt = true;
  try {
    const result = await window.pilotAPI?.sendAgentPrompt({ ...input, mode: 'auto' }, draftId);
    if (result?.ok === false) {
      if (draftId === 'pet-composer' && result.uncertain !== true) awaitingPetReceipt = false;
      const reason = typeof result.error === 'string' && result.error.trim() ? result.error : '提交失败，请重试。';
      say(reason, 5000, { force: true, isAI: true });
      return;
    }
    if (result?.ok !== true || typeof result.sessionId !== 'string' || !result.sessionId.trim() ||
        typeof result.executionId !== 'string' || !result.executionId.trim() ||
        (input.sessionId && input.sessionId !== result.sessionId)) {
      say('未收到匹配的任务回执，请先到工作台核对，避免重复发送。', 5000, { force: true });
      return;
    }
    if (draftId === 'pet-composer') awaitingPetReceipt = false;
    if (result.recovered === true) {
      say('已找回原任务，可到工作台查看进度和结果。', 5000, {
        force: true, showWbLink: true, sessionId: result.sessionId
      });
    }
    return result.sessionId;
  } catch {
    say('提交中断，请先到工作台核对，避免重复发送。', 5000, { force: true });
    return;
  }
}

async function submitTaskFromPet(): Promise<void> {
  if (petSubmitting || petPasting) return;
  const target = chatSessionId || undefined;
  const revision = petInputRevision;
  const text = chatInputEl.value;
  const images = [...petImages];
  const dropped = state.droppedFiles;
  const selected = ambientSelectedFiles;
  const browser = ambientBrowserInfo;
  const attachments = [
    ...dropped,
    ...selected,
    ...images.map((image) => image.path)
  ];
  let prompt = text.trim() || (attachments.length ? '请分析这些附件。' : '');
  if (!prompt) return;
  if (
    ambientBrowserInfo?.url &&
    /(?:当前|这个|这篇|该)(?:网页|页面|文章|网站|链接)|总结|翻译/.test(prompt) &&
    !prompt.includes('http')
  ) {
    prompt = `[当前浏览页面：${ambientBrowserInfo.title} (${ambientBrowserInfo.url})]\n${prompt}`;
  }
  petSubmitting = true;
  syncPetSend();
  try {
    const sessionId = await sendPetPrompt({ sessionId: target, prompt, attachments }, 'pet-composer');
    if (!sessionId) return;
    chatSessionId = sessionId;
    if (revision === petInputRevision && text === chatInputEl.value) chatInputEl.value = '';
    // Newly pasted images are separate uploads even when they have the same path.
    for (const image of images) {
      const index = petImages.indexOf(image);
      if (index !== -1) petImages.splice(index, 1);
    }
    renderPetImagePreviews();
    if (state.droppedFiles === dropped) {
      state.droppedFiles = [];
      dropFeedCardEl.classList.add('hidden');
    }
    if (selected === ambientSelectedFiles && browser === ambientBrowserInfo) {
      ambientSelectedFiles = [];
      ambientBrowserInfo = null;
      ambientCapsuleEl.classList.add('hidden');
    }
    if (!chatInputEl.value && !petImages.length && !petPasting && !state.droppedFiles.length &&
        !ambientSelectedFiles.length && !ambientBrowserInfo && !petVoiceRecorder.isRecording()) closeChatBar();
    impulseSquash(1.14, 0.88);
  } finally {
    petSubmitting = false;
    syncPetSend();
  }
}

chatInputEl.addEventListener('paste', async (event) => {
  const files = clipboardImageFiles(event.clipboardData);
  if (!files.length) return;
  event.preventDefault();
  if (petPasting) return;
  petPasting = true;
  syncPetSend();
  try {
    for (const file of files) {
      if (petImages.length >= 4) {
        say('每次最多添加 4 张截图。', 3000, { force: true, isAI: true });
        break;
      }
      petImages.push(await storePastedImage(file));
      renderPetImagePreviews();
    }
  } catch (error) {
    say((error as Error).message, 3000, { force: true, isAI: true });
  } finally {
    petPasting = false;
    syncPetSend();
  }
});

chatInputEl.addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    if (!e.repeat) void submitTaskFromPet();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeChatBar();
  }
});

async function togglePetVoiceDictation(): Promise<void> {
  if (!state.chatOpen) {
    openChatBar();
  }
  if (petVoiceRecorder.isRecording()) {
    chatMicBtn.classList.remove('recording');
    chatMicBtn.textContent = '⏳';
    const wavB64 = await petVoiceRecorder.stopAndEncodeWavBase64();
    chatMicBtn.textContent = '🎙️';
    if (!wavB64) return;
    say('正在端侧离线转写你的语音… 🎧', 3000, { force: true });
    const res = await window.pilotAPI?.transcribeAudio(wavB64);
    if (res?.ok && res.text) {
      petInputRevision++;
      chatInputEl.value = (chatInputEl.value ? chatInputEl.value + ' ' : '') + res.text;
      chatInputEl.focus();
      say(`听清啦：「${res.text.slice(0, 38)}」✨`, 2800, { force: true });
    } else {
      say(`语音未识别：${res?.error || '未检测到清晰人声'}`, 3200, { force: true });
    }
  } else {
    try {
      await petVoiceRecorder.start();
      chatMicBtn.classList.add('recording');
      say('🎙️ 正在聆听，说完再点麦克风或按 Option+V 结束…', 8000, { force: true });
    } catch {
      say('⚠️ 请在系统隐私设置中允许麦克风权限哦', 3500, { force: true });
    }
  }
}

chatMicBtn.addEventListener('click', () => {
  togglePetVoiceDictation();
});
chatSendBtn.addEventListener('click', () => submitTaskFromPet());
chatWbBtn.addEventListener('click', () => {
  closeChatBar();
  window.pilotAPI?.openWorkbench('tasks', chatSessionId ?? state.activeSessionId);
});
chatCloseBtn.addEventListener('click', () => closeChatBar());

// --- Agent Presence & Approval Controls ---
agentOpenWbBtn.addEventListener('click', () => {
  window.pilotAPI?.openWorkbench('tasks', state.activeSessionId);
});
bubbleOpenWbBtn.addEventListener('click', () => {
  window.pilotAPI?.openWorkbench('tasks', bubbleSessionId ?? state.activeSessionId);
});
bubbleTakeoverOpen.addEventListener('click', async () => {
  if (!takeover) return;
  const result = await window.pilotAPI?.reopenCheckpointPage(takeover.sessionId, takeover.messageId);
  if (result && !result.ok) say(result.error, 7000, { force: true, showWbLink: true });
});
bubbleTakeoverResume.addEventListener('click', async () => {
  if (!takeover) return;
  const result = await window.pilotAPI?.resumeTask(takeover.sessionId, takeover.messageId);
  if (result && !result.ok) say(result.error, 7000, { force: true, showWbLink: true });
});
agentStopBtn.addEventListener('click', () => {
  window.pilotAPI?.stopAgentRun();
});

proactiveRunBtn.addEventListener('click', () => {
  const prompt = pendingProactivePrompt;
  pendingProactivePrompt = '';
  proactivePillEl.classList.add('hidden');
  if (!prompt) return;
  impulseSquash(1.16, 0.86);
  say('💡 正在核对任务…', 2800, { force: true });
  window.pilotAPI?.openWorkbench('tasks');
  void sendPetPrompt({ prompt }, 'pet-proactive');
});

proactiveCloseBtn.addEventListener('click', () => {
  pendingProactivePrompt = '';
  proactivePillEl.classList.add('hidden');
});

function applySettingsToPet(settings: any): void {
  if (!settings?.pet) return;
  const petCfg = settings.pet;

  Object.keys(characters).forEach((k) => {
    if (!window.PetCatalog.BUILTIN_CHARACTERS[k]) delete characters[k];
  });
  if (Array.isArray(petCfg.customCharacters)) {
    petCfg.customCharacters.forEach((c: any) => {
      if (c?.id) {
        characters[c.id] = c;
        if (c.type === 'sprite') window.PetCatalog.getSpriteImage(c);
      }
    });
  }

  if (petCfg.currentCharacter && characters[petCfg.currentCharacter]) {
    state.character = petCfg.currentCharacter;
  }
  const wasGhost = state.ghost;
  state.mode = petCfg.behaviorMode || 'roam';
  state.ghost = Boolean(petCfg.ghostMode);
  state.bubblesEnabled = petCfg.bubblesEnabled !== false;
  state.keySyncEnabled = petCfg.keySyncEnabled !== false;
  state.voiceSpeakEnabled = Boolean(petCfg.voiceSpeakEnabled);
  document.body.classList.toggle('ghost-mode', state.ghost);

  if (wasGhost && !state.ghost) {
    lastHitTestable = false;
    say('👻 已退出幽灵穿透模式，重新恢复互动啦！✨', 3200, { force: true });
  } else if (!wasGhost && state.ghost) {
    say('👻 已开启幽灵穿透（可在主工作台顶部或按 Option+G 随时恢复）', 3800, { force: true });
  }

  if (state.mode === 'coding') {
    state.pomoActive = true;
    pomoBadgeEl.classList.remove('hidden');
  } else {
    state.pomoActive = false;
    pomoBadgeEl.classList.add('hidden');
  }
}

// Subscribe to Main Process IPC
// Startup tips always yield to an active conversation, approval or error.
let receivedPetSettings = false;
let receivedPresence = false;
window.pilotAPI?.getInitState().then((init: unknown) => {
  if (!receivedPresence && init && typeof init === 'object' && 'presence' in init) {
    state.pendingApprovalId = showApproval(init.presence);
  }
  if (receivedPetSettings || !init || typeof init !== 'object' || !('settings' in init)) return;
  applySettingsToPet(init.settings);
  if (state.chatOpen || petSubmitting || state.pendingApprovalId || state.agentPhase !== 'idle' ||
      !bubbleEl.classList.contains('hidden')) return;
  say(`你好呀！我是灵爪超级助手「${activeChar().name}」，按住 Option 或 Alt 单击我就能下达任务，也可以直接拖入文件。`, 5200);
}).catch(() => {
  // A subsequent settings event can still initialize the pet.
  console.warn('暂时无法加载桌宠设置。');
});

window.pilotAPI?.onSettingsUpdate((settings: any) => {
  if (settings?.pet) receivedPetSettings = true;
  applySettingsToPet(settings);
});

window.pilotAPI?.onPresenceUpdate((presence: PetPresenceState) => {
  receivedPresence = true;
  state.agentPhase = presence.phase;
  if (presence.sessionId) {
    state.activeSessionId = presence.sessionId;
    // A parallel task may broadcast its status while the user is still drafting.
    if (!state.chatOpen && !petSubmitting && !petPasting && !chatInputEl.value &&
        !petImages.length && !state.droppedFiles.length && !ambientSelectedFiles.length && !ambientBrowserInfo) {
      chatSessionId = presence.sessionId;
    }
  }
  const previousApproval = state.pendingApprovalId;
  state.pendingApprovalId = showApproval(presence);
  if (state.pendingApprovalId && state.pendingApprovalId !== previousApproval && state.jumpY === 0) {
    state.jumpVy = 220;
  }
  takeover = presence.phase === 'awaiting_user' && presence.sessionId && presence.takeoverMessageId
    ? { sessionId: presence.sessionId, messageId: presence.takeoverMessageId } : undefined;
  bubbleTakeoverOpen.classList.toggle('hidden', !takeover || !presence.takeoverTargetAvailable);
  bubbleTakeoverResume.classList.toggle('hidden', !takeover);
  if (takeover) say('请协助完成目标窗口中的登录或验证。', 0, { force: true, showWbLink: true });

  const activePhases = ['planning', 'coding', 'browsing', 'computer_use'];
  const hasRealtime = Boolean(presence.realtimeVoicePhase && presence.realtimeVoicePhase !== 'idle');
  const parallelCnt = presence.parallelRunningCount || 0;
  const showNav = activePhases.includes(presence.phase) || hasRealtime || parallelCnt > 0;
  agentNavBarEl.classList.toggle('hidden', !showNav);
  agentNavBarEl.classList.toggle('computer-use', presence.phase === 'computer_use');

  if (activePhases.includes(presence.phase)) {
    const icons: Record<string, string> = {
      planning: '🧠',
      coding: '💻',
      browsing: '🌐',
      computer_use: '🧭'
    };
    agentPhaseIconEl.textContent = icons[presence.phase] || '⚡';
    updateText(agentStatusTextEl, presence.statusText || '正在执行任务…');
  } else if (hasRealtime) {
    const rtIcons: Record<string, string> = {
      listening: '🎙️',
      transcribing: '🎧',
      thinking: '👁️',
      speaking: '🔊'
    };
    const rtLabels: Record<string, string> = {
      listening: '全双工伴读倾听中…',
      transcribing: '正在识别与伴读屏幕…',
      thinking: '结合屏幕思考中…',
      speaking: '正在语音解答 (开口可打断)'
    };
    const rp = presence.realtimeVoicePhase || 'listening';
    agentPhaseIconEl.textContent = rtIcons[rp] || '🎙️';
    updateText(agentStatusTextEl, rtLabels[rp] || '实时屏幕伴读中…');
  } else if (parallelCnt > 0) {
    agentPhaseIconEl.textContent = '🐝';
    updateText(agentStatusTextEl, `${parallelCnt} 个 Worktree 并行研发中…`);
  }

  recBadgeEl.classList.toggle('hidden', !presence.isRecordingDemo);

  const workers = presence.swarmWorkers || [];
  if (workers.length > 0) {
    const doneCnt = workers.filter((w) => w.status === 'done' || w.status === 'error').length;
    const pct = Math.round((doneCnt / workers.length) * 100);
    updateText(swarmTitleEl, `🐝 多智能体并行协同 (${doneCnt}/${workers.length})`);
    swarmFillEl.style.width = `${pct}%`;
    workers.forEach((worker, index) => {
      const icon = worker.status === 'done' ? '✓' : worker.status === 'error' ? '✕' : '⏳';
      const chip = swarmWorkersEl.children[index] ?? document.createElement('span');
      if (!chip.parentNode) {
        chip.className = 'swarm-chip hud-text';
        swarmWorkersEl.append(chip);
      }
      updateText(chip, `${icon} ${worker.title}`);
    });
    while (swarmWorkersEl.childElementCount > workers.length) swarmWorkersEl.lastElementChild?.remove();
    swarmBarEl.classList.remove('hidden');
  } else {
    swarmBarEl.classList.add('hidden');
  }
});

window.pilotAPI?.onPetHostTick((data: any) => {
  if (!data) return;
  if (data.motion) state.motion = data.motion;
  if (data.facing) state.facing = data.facing;
  if (typeof data.speed === 'number') state.speed = data.speed;
  if (typeof data.vx === 'number') state.vx = data.vx;
  if (typeof data.lookX === 'number') state.targetLookX = data.lookX;
  if (typeof data.lookY === 'number') state.targetLookY = data.lookY;
});

window.pilotAPI?.onPetCommand((cmd: any) => {
  if (!cmd) return;
  if (cmd.type === 'speak') {
    if (cmd.celebrate) doBackflipTrick(false);
    if (cmd.isError) state.dizzyTimer = 2.0;
    say(cmd.text, 8500, { force: true, isAI: true, showWbLink: true });
  } else if (cmd.type === 'feed') {
    state.eatTimer = 1.3;
    state.snack = { kind: cmd.kind || 'fish', x: CENTER_X, y: 60, vy: 30 };
    say('啊呜——好吃！能量加满 ✨', 2800, { force: true });
  } else if (cmd.type === 'trick') {
    if (!performPetAction()) doBackflipTrick(true);
  } else if (cmd.type === 'petAction') {
    performPetAction(cmd.action);
  } else if (cmd.type === 'openChat') {
    openChatBar();
  } else if (cmd.type === 'toggleVoiceChat') {
    togglePetVoiceDictation();
  } else if (cmd.type === 'blurChat') {
    closeChatBar();
  } else if (cmd.type === 'keyTap') {
    if (!state.keySyncEnabled || state.mode === 'sleep') return;
    state.tapTimestamps.push(state.time);
    state.comboCount += 1;
    state.comboResetTimer = 3.5;
    state.activeTypingTimer = 2.0;
    state.tapSequence += 1;
    if (cmd.hand === 'left') state.leftPawTap = 1.0;
    else state.rightPawTap = 1.0;
    impulseSquash(1.04, 0.96);
  } else if (cmd.type === 'proactiveHint') {
    pendingProactivePrompt = cmd.prompt || '';
    proactiveRunBtn.textContent = `${cmd.icon || '💡'} ${cmd.label || '点我智能处理'}`;
    proactivePillEl.classList.remove('hidden');
    if (proactiveHideTimer) clearTimeout(proactiveHideTimer);
    proactiveHideTimer = setTimeout(() => {
      proactivePillEl.classList.add('hidden');
    }, 12000);
  } else if (cmd.type === 'land') {
    impulseSquash(1.25, 0.78);
  }
});

// --- 60fps Render Loop ---
let lastTs = performance.now();

function drawParticles(): void {
  for (const p of state.particles) {
    const progress = p.life / p.maxLife;
    const alpha = progress < 0.2 ? progress / 0.2 : 1 - (progress - 0.2) / 0.8;
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
    ctx.translate(p.x, p.y);
    ctx.rotate(p.rot);
    if (p.type === 'heart') {
      ctx.fillStyle = p.color;
      const s = p.size * 0.5;
      ctx.beginPath();
      ctx.moveTo(0, s * 0.6);
      ctx.bezierCurveTo(-s * 1.2, -s * 0.4, -s * 0.6, -s * 1.3, 0, -s * 0.5);
      ctx.bezierCurveTo(s * 0.6, -s * 1.3, s * 1.2, -s * 0.4, 0, s * 0.6);
      ctx.fill();
    } else if (p.type === 'star') {
      ctx.fillStyle = p.color;
      const r = p.size * 0.55;
      ctx.beginPath();
      for (let i = 0; i < 8; i++) {
        const rad = i % 2 === 0 ? r : r * 0.4;
        const ang = (i * Math.PI) / 4;
        if (i === 0) ctx.moveTo(Math.cos(ang) * rad, Math.sin(ang) * rad);
        else ctx.lineTo(Math.cos(ang) * rad, Math.sin(ang) * rad);
      }
      ctx.closePath();
      ctx.fill();
    } else if (p.type === 'text') {
      ctx.font = `700 ${Math.round(p.size)}px -apple-system, monospace`;
      ctx.fillStyle = p.color;
      ctx.textAlign = 'center';
      ctx.fillText(p.text, 0, 0);
    }
    ctx.restore();
  }
}

let performing: { id: string; action: PetActionId; start: number } | undefined;
function performPetAction(requested?: PetActionId) {
  const character = activeChar();
  const available = parsePetActions(character.actions);
  const action = requested ?? available[0];
  if (!action || !available.includes(action)) return false;
  performing = { id: character.id, action, start: state.time };
  return true;
}

const reducedPetMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
let currentPetRig: { key: string; player?: PetMotionPlayer } | undefined;

function animateCustomPet(character: any, action?: ReturnType<typeof actionFrame>) {
  if (!character?.motion?.length || typeof character.spriteUrl !== 'string' ||
      !character.spriteUrl.startsWith('petpilot-pet://')) {
    currentPetRig = undefined;
    return;
  }
  const key = character.spriteUrl + JSON.stringify(character.motion);
  if (currentPetRig?.key !== key) {
    const pending = currentPetRig = { key, player: undefined as PetMotionPlayer | undefined };
    const parts = parsePetMotion(character.motion);
    if (parts.length) {
      void (async () => {
        const source: string = await window.pilotAPI.petMotionImage(character.id);
        const image = new Image();
        image.src = source;
        await image.decode();
        if (currentPetRig === pending) pending.player = new PetMotionPlayer(image, parts);
      })().catch((error) => console.warn('Custom pet animation:', error.message));
    }
  }
  return currentPetRig.player?.render({ ...state, partPose: action?.parts,
    blinkDuration: action?.blink || state.blinkDuration, reducedMotion: reducedPetMotion.matches });
}

function tick(now: number): void {
  const dt = Math.min(0.05, (now - lastTs) / 1000);
  lastTs = now;
  state.time += dt;

  state.lookX += (state.targetLookX - state.lookX) * Math.min(1, dt * 12);
  state.lookY += (state.targetLookY - state.lookY) * Math.min(1, dt * 12);

  state.blinkTimer -= dt;
  if (state.blinkTimer <= 0) {
    state.blinkDuration = 0.14;
    state.blinkTimer = 2.5 + Math.random() * 4.0;
  }
  if (state.blinkDuration > 0) state.blinkDuration -= dt;
  if (state.happyTimer > 0) state.happyTimer -= dt;
  if (state.dizzyTimer > 0) state.dizzyTimer -= dt;
  if (state.eatTimer > 0) state.eatTimer -= dt;

  if (state.leftPawTap > 0) state.leftPawTap = Math.max(0, state.leftPawTap - dt * 7.5);
  if (state.rightPawTap > 0) state.rightPawTap = Math.max(0, state.rightPawTap - dt * 7.5);
  if (state.activeTypingTimer > 0) state.activeTypingTimer = Math.max(0, state.activeTypingTimer - dt);
  if (state.comboResetTimer > 0) {
    state.comboResetTimer -= dt;
    if (state.comboResetTimer <= 0) state.comboCount = 0;
  }

  // Rolling CPM
  while (state.tapTimestamps.length > 0 && state.tapTimestamps[0] < state.time - 10) {
    state.tapTimestamps.shift();
  }
  state.cpm =
    state.tapTimestamps.length === 0
      ? 0
      : Math.round(
          (state.tapTimestamps.length / Math.max(2.0, state.time - state.tapTimestamps[0] + 0.35)) * 60
        );

  const showCpm = state.keySyncEnabled && state.activeTypingTimer > 0;
  cpmBadgeEl.classList.toggle('hidden', !showCpm);
  if (showCpm) {
    const over = state.cpm >= 220;
    cpmBadgeEl.classList.toggle('overdrive', over);
    cpmIconEl.textContent = over ? '🔥' : '⌨️';
    cpmTextEl.textContent = `${state.cpm} CPM${state.comboCount >= 10 ? ` · x${state.comboCount}` : ''}`;
  }

  if (state.motion === 'walk') {
    state.walkPhase += dt * Math.max(8, Math.min(18, state.speed * 0.13));
  } else {
    state.walkPhase = 0;
  }

  const targetDangle =
    state.motion === 'drag' ? Math.max(-0.45, Math.min(0.45, -state.vx * 0.0009)) : 0;
  state.dangleAngle += (targetDangle - state.dangleAngle) * Math.min(1, dt * 14);

  state.squashVelX += ((1 - state.squashX) * 190 - state.squashVelX * 14) * dt;
  state.squashVelY += ((1 - state.squashY) * 190 - state.squashVelY * 14) * dt;
  state.squashX += state.squashVelX * dt;
  state.squashY += state.squashVelY * dt;

  if (state.jumpY > 0 || state.jumpVy !== 0) {
    state.jumpVy -= 980 * dt;
    state.jumpY += state.jumpVy * dt;
    if (state.jumpY <= 0) {
      state.jumpY = 0;
      state.jumpVy = 0;
      state.spinAngle = 0;
      state.spinTarget = 0;
      impulseSquash(1.22, 0.8);
    }
  }
  if (state.spinTarget !== 0) {
    state.spinAngle += (state.spinTarget - state.spinAngle) * Math.min(1, dt * 10);
  }

  if (state.snack) {
    state.snack.vy += 420 * dt;
    state.snack.y += state.snack.vy * dt;
    if (state.snack.y >= GROUND_Y - 52) {
      state.snack = null;
      state.eatTimer = 0.62;
      state.happyTimer = 1.6;
      impulseSquash(1.18, 0.85);
      burstHearts(6);
    }
  }

  if (state.mode === 'coding' && state.pomoActive) {
    state.pomoRemaining = Math.max(0, state.pomoRemaining - dt);
    const m = Math.floor(state.pomoRemaining / 60);
    const s = Math.floor(state.pomoRemaining % 60);
    pomoTimeEl.textContent = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  for (let i = state.particles.length - 1; i >= 0; i--) {
    const p = state.particles[i];
    p.life += dt;
    if (p.life >= p.maxLife) {
      state.particles.splice(i, 1);
      continue;
    }
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.rot += p.vrot * dt;
  }

  ctx.clearRect(0, 0, LOGICAL_W, LOGICAL_H);

  // Agent Phase Embodied Mapping:
  // If Agent is actively coding or doing computer_use, show desk & focus glasses automatically!
  const agentWorkingCoding =
    state.agentPhase === 'coding' || state.agentPhase === 'computer_use';
  const showDesk =
    agentWorkingCoding ||
    state.mode === 'coding' ||
    (state.keySyncEnabled && state.activeTypingTimer > 0 && state.mode !== 'sleep');
  const showGlasses =
    state.agentPhase === 'planning' || agentWorkingCoding || state.mode === 'coding';

  const character = activeChar();
  let scene: ReturnType<typeof actionFrame> | undefined;
  if (performing && performing.id === character.id && state.motion !== 'drag') {
    const elapsed = state.time - performing.start;
    const frame = actionFrame(performing.action, elapsed);
    if (elapsed < frame.duration && !reducedPetMotion.matches) scene = frame;
    if (elapsed >= frame.duration) performing = undefined;
  } else {
    performing = undefined;
  }
  window.PetCatalog.drawCharacter(ctx, character, CENTER_X, GROUND_Y, {
    ...state,
    animationFrame: animateCustomPet(character, scene),
    petActionGlow: scene?.glow,
    jumpY: state.jumpY + (scene?.lift ?? 0),
    spinAngle: state.spinAngle + (scene?.angle ?? 0),
    squashY: state.squashY * (scene?.scaleY ?? 1),
    showDesk,
    showCodingGlasses: showGlasses,
    realTimeTapMode: state.keySyncEnabled && !agentWorkingCoding
  });

  if (state.snack) {
    ctx.save();
    ctx.font = "24px 'Apple Color Emoji', 'Segoe UI Emoji', sans-serif";
    ctx.textAlign = 'center';
    const icons: Record<string, string> = { fish: '🐟', cake: '🍰', boba: '🧋', bone: '🍖' };
    ctx.fillText(icons[state.snack.kind] || '🍓', state.snack.x, state.snack.y);
    ctx.restore();
  }

  drawParticles();
  requestAnimationFrame(tick);
}

requestAnimationFrame(tick);
