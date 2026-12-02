import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  screen,
  shell,
  Tray
} from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  AgentSession,
  AppSettings,
  ClipboardHistoryItem,
  DeterministicMacroStep,
  MCPServerConfig,
  PetPresenceState
} from '../shared/types';
import { BUILTIN_APP_SKILLS } from './agent/appSkills';
import { ModelRouter } from './agent/modelRouter';
import { AgentOrchestrator } from './agent/orchestrator';
import { SelectionCompanionManager } from './companion/selectionToolbar';
import { SemanticBrowserEngine } from './drivers/browserEngine';
import { DemoRecorder, replayDeterministicMacro } from './drivers/demoRecorder';
import { OSDriver } from './drivers/osDriver';
import { SoMAnnotator } from './drivers/somAnnotator';
import { exportMarkdownDocument } from './export/documentExporter';
import { FEATURED_MCP_CATALOG, PluginManager } from './plugins/pluginManager';
import { LocalKnowledgeBase } from './rag/localKnowledgeBase';
import { AppStore } from './store/appStore';
import { AppUpdaterManager } from './updater/autoUpdater';
import { VoiceAsrEngine } from './voice/voiceEngine';

const PET_BASE_W = 280;
const PET_BASE_H = 330;

let store: AppStore;
let osDriver: OSDriver;
let somAnnotator: SoMAnnotator;
let browserEngine: SemanticBrowserEngine;
let pluginManager: PluginManager;
let knowledgeBase: LocalKnowledgeBase;
let demoRecorder: DemoRecorder;
let voiceEngine: VoiceAsrEngine;
let selectionCompanion: SelectionCompanionManager;
let appUpdater: AppUpdaterManager;
let sharedModelRouter: ModelRouter;
let orchestrator: AgentOrchestrator;

let petWindow: BrowserWindow | null = null;
let workbenchWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;

// Cross-platform pet desktop physics state (screen top-left coordinates!)
const phys = {
  x: 400,
  y: 400,
  vx: 0,
  vy: 0,
  facing: 1,
  isDragging: false,
  isAirborne: false,
  dragStartMouse: { x: 0, y: 0 },
  dragStartWin: { x: 0, y: 0 },
  lastDragMouse: { x: 0, y: 0 },
  lastDragTs: 0,
  roamWalking: false,
  roamTargetX: 500,
  roamTimer: 2.5
};

let currentPresence: PetPresenceState = { phase: 'idle', statusText: '' };
let clipboardHistory: ClipboardHistoryItem[] = [];
let lastTrackedClipText = '';
let lastSimCursor = { x: -1, y: -1 };

function broadcastToAll(channel: string, payload: unknown): void {
  if (petWindow && !petWindow.isDestroyed()) {
    petWindow.webContents.send(channel, payload);
  }
  if (workbenchWindow && !workbenchWindow.isDestroyed()) {
    workbenchWindow.webContents.send(channel, payload);
  }
}

function getPluginState() {
  return {
    mcpStatuses: pluginManager ? pluginManager.getMcpStatuses() : [],
    localPlugins: pluginManager ? pluginManager.getLocalPlugins() : [],
    featuredMcp: FEATURED_MCP_CATALOG,
    pluginsDir: pluginManager ? pluginManager.getPluginsDir() : ''
  };
}

function broadcastPluginState(): void {
  broadcastToAll('pilot:plugins-updated', getPluginState());
}

function syncPetGhostWindowFlag(ghostMode: boolean): void {
  if (!petWindow || petWindow.isDestroyed()) return;
  if (ghostMode) {
    petWindow.setIgnoreMouseEvents(true, { forward: true });
  } else {
    petWindow.setIgnoreMouseEvents(false);
    setTimeout(() => {
      if (petWindow && !petWindow.isDestroyed() && !store.getSettings().pet.ghostMode) {
        petWindow.setIgnoreMouseEvents(true, { forward: true });
      }
    }, 140);
  }
}

function toggleGhostMode(forceVal?: boolean): AppSettings {
  const cur = store.getSettings();
  const nextGhost = typeof forceVal === 'boolean' ? forceVal : !cur.pet.ghostMode;
  const updated = store.updateSettings({
    pet: { ...cur.pet, ghostMode: nextGhost }
  });
  syncPetGhostWindowFlag(nextGhost);
  broadcastToAll('pilot:settings-updated', updated);
  return updated;
}

function parseMcpServersJson(rawJson: string): MCPServerConfig[] {
  const parsed = JSON.parse(rawJson);
  if (Array.isArray(parsed)) {
    return parsed.map((item: any, idx: number) => ({
      id: item.id || `mcp_${Date.now()}_${idx}`,
      name: String(item.name || `MCP Server ${idx + 1}`),
      transport:
        item.transport === 'sse' || item.type === 'sse'
          ? 'sse'
          : item.transport === 'http' || item.type === 'http' || item.url
            ? item.url && String(item.url).endsWith('/sse')
              ? 'sse'
              : 'http'
            : 'stdio',
      command: item.command ? String(item.command) : undefined,
      args: Array.isArray(item.args) ? item.args.map(String) : undefined,
      env: item.env && typeof item.env === 'object' ? item.env : undefined,
      url: item.url ? String(item.url) : undefined,
      headers: item.headers && typeof item.headers === 'object' ? item.headers : undefined,
      enabled: item.enabled !== false
    }));
  }

  const dict =
    parsed && typeof parsed === 'object' && parsed.mcpServers && typeof parsed.mcpServers === 'object'
      ? parsed.mcpServers
      : parsed;

  if (!dict || typeof dict !== 'object') {
    throw new Error('JSON 格式无法识别，请粘贴包含 mcpServers 的配置对象');
  }

  const results: MCPServerConfig[] = [];
  for (const [key, val] of Object.entries(dict)) {
    if (!val || typeof val !== 'object') continue;
    const item = val as any;
    if (!item.command && !item.url) continue;
    const isUrl = Boolean(item.url);
    const transport: 'stdio' | 'sse' | 'http' =
      item.transport === 'sse' || item.type === 'sse' || (isUrl && String(item.url).includes('/sse'))
        ? 'sse'
        : isUrl || item.transport === 'http' || item.type === 'http'
          ? 'http'
          : 'stdio';
    results.push({
      id: `mcp_${key.replace(/[^a-zA-Z0-9_]/g, '_')}_${Date.now().toString(36)}`,
      name: item.name ? String(item.name) : key,
      transport,
      command: item.command ? String(item.command) : undefined,
      args: Array.isArray(item.args) ? item.args.map(String) : undefined,
      env: item.env && typeof item.env === 'object' ? item.env : undefined,
      url: item.url ? String(item.url) : undefined,
      headers: item.headers && typeof item.headers === 'object' ? item.headers : undefined,
      enabled: item.disabled === true ? false : item.enabled !== false
    });
  }

  if (results.length === 0) {
    throw new Error('未在 JSON 中找到包含 command 或 url 的有效 MCP 服务条目');
  }
  return results;
}

function loadRendererPage(win: BrowserWindow, entry: 'pet' | 'workbench'): void {
  const devUrl = process.env['ELECTRON_RENDERER_URL'];
  if (!app.isPackaged && devUrl) {
    win.loadURL(`${devUrl}/${entry}/index.html`);
  } else {
    win.loadFile(path.join(__dirname, `../renderer/${entry}/index.html`));
  }
}

function computeFloorY(scale: number): { minX: number; maxX: number; floorY: number } {
  const display = screen.getDisplayNearestPoint({ x: Math.round(phys.x), y: Math.round(phys.y) });
  const wa = display.workArea; // Automatically excludes macOS Dock & Windows Taskbar!
  const winW = Math.round(PET_BASE_W * scale);
  const winH = Math.round(PET_BASE_H * scale);
  return {
    minX: wa.x - Math.round(20 * scale),
    maxX: wa.x + wa.width - winW + Math.round(20 * scale),
    floorY: wa.y + wa.height - winH + Math.round(14 * scale)
  };
}

function createPetWindow(): void {
  const settings = store.getSettings();
  const scale = settings.pet.petScale || 1;
  const winW = Math.round(PET_BASE_W * scale);
  const winH = Math.round(PET_BASE_H * scale);

  const wa = screen.getPrimaryDisplay().workArea;
  phys.x = wa.x + wa.width - winW - 60;
  phys.y = wa.y + wa.height - winH + Math.round(14 * scale);

  petWindow = new BrowserWindow({
    x: Math.round(phys.x),
    y: Math.round(phys.y),
    width: winW,
    height: winH,
    frame: false,
    transparent: true,
    resizable: false,
    hasShadow: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true
    }
  });

  petWindow.setAlwaysOnTop(true, 'status');
  petWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  petWindow.setIgnoreMouseEvents(true, { forward: true });

  petWindow.on('blur', () => {
    if (petWindow && !petWindow.isDestroyed()) {
      petWindow.setFocusable(false);
      petWindow.webContents.send('pet:command', { type: 'blurChat' });
    }
  });

  loadRendererPage(petWindow, 'pet');
}

function createWorkbenchWindow(showImmediately = true): void {
  if (workbenchWindow && !workbenchWindow.isDestroyed()) {
    if (showImmediately) {
      workbenchWindow.show();
      workbenchWindow.focus();
    }
    return;
  }

  workbenchWindow = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 920,
    minHeight: 600,
    title: 'PetPilot · 灵爪超级个人助手',
    backgroundColor: '#0b1120',
    show: showImmediately,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true
    }
  });

  workbenchWindow.on('close', (e) => {
    if (!isQuitting) {
      // Keep running in background alongside Desktop Pet!
      e.preventDefault();
      workbenchWindow?.hide();
    }
  });

  loadRendererPage(workbenchWindow, 'workbench');
}

function buildSharedMenu(): Menu {
  const settings = store.getSettings();
  const isBusy = currentPresence.phase !== 'idle' && currentPresence.phase !== 'completed';

  return Menu.buildFromTemplate([
    { label: '🐾 PetPilot · 灵爪超级助手', enabled: false },
    { type: 'separator' },
    {
      label: '⚡ 在宠物头顶下达任务… (Alt+Space)',
      click: () => {
        if (petWindow && !petWindow.isDestroyed()) {
          petWindow.setIgnoreMouseEvents(false);
          petWindow.setFocusable(true);
          petWindow.focus();
          petWindow.webContents.send('pet:command', { type: 'openChat' });
        }
      }
    },
    {
      label: '🖥️ 打开全能主工作台 (Codex 模式)',
      click: () => createWorkbenchWindow(true)
    },
    ...(isBusy
      ? [
          {
            label: '⏹ 紧急停止当前任务',
            click: () => orchestrator.stopActiveRun()
          }
        ]
      : []),
    { type: 'separator' },
    {
      label: '🐟 投喂小鱼干',
      click: () => petWindow?.webContents.send('pet:command', { type: 'feed', kind: 'fish' })
    },
    {
      label: '🍰 投喂草莓蛋糕',
      click: () => petWindow?.webContents.send('pet:command', { type: 'feed', kind: 'cake' })
    },
    {
      label: '🧋 投喂珍珠奶茶',
      click: () => petWindow?.webContents.send('pet:command', { type: 'feed', kind: 'boba' })
    },
    {
      label: '🤸 表演 360° 后空翻',
      click: () => petWindow?.webContents.send('pet:command', { type: 'trick' })
    },
    { type: 'separator' },
    {
      label: '🎭 切换宠物角色 / 捏脸与像素图集…',
      click: () => {
        createWorkbenchWindow(true);
        workbenchWindow?.webContents.send('pet:command', {
          type: 'switchWorkbenchTab',
          tab: 'pet_studio'
        });
      }
    },
    {
      label: '🧭 行为模式',
      submenu: (
        [
          ['roam', '🚶 自由溜达'],
          ['chase', '🖱️ 跟随鼠标'],
          ['coding', '💻 专注番茄钟陪工'],
          ['sleep', '💤 安静趴睡'],
          ['pin', '📌 原地悬停驻留']
        ] as const
      ).map(([mode, label]) => ({
        label,
        type: 'radio',
        checked: settings.pet.behaviorMode === mode,
        click: () => {
          const next = store.updateSettings({
            pet: { ...settings.pet, behaviorMode: mode }
          });
          broadcastToAll('pilot:settings-updated', next);
        }
      }))
    },
    {
      label: '👻 鼠标穿透模式（幽灵防遮挡 · Option+G）',
      type: 'checkbox',
      checked: settings.pet.ghostMode,
      click: () => toggleGhostMode()
    },
    { type: 'separator' },
    {
      label: '🔌 插件与 MCP 市场…',
      click: () => {
        createWorkbenchWindow(true);
        workbenchWindow?.webContents.send('pet:command', {
          type: 'switchWorkbenchTab',
          tab: 'plugins'
        });
      }
    },
    {
      label: '⚙️ 模型路由与 Computer Use 权限设置…',
      click: () => {
        createWorkbenchWindow(true);
        workbenchWindow?.webContents.send('pet:command', {
          type: 'switchWorkbenchTab',
          tab: 'settings'
        });
      }
    },
    { type: 'separator' },
    {
      label: '🚪 完全退出 PetPilot',
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);
}

function setupTray(): void {
  // Create clean empty 16x16 template image + title on macOS, or small colored icon on Windows
  const icon = nativeImage.createEmpty();
  tray = new Tray(icon);
  tray.setTitle('🐾');
  tray.setToolTip('PetPilot · 灵爪超级助手');
  tray.on('click', () => {
    tray?.popUpContextMenu(buildSharedMenu());
  });
  tray.on('right-click', () => {
    tray?.popUpContextMenu(buildSharedMenu());
  });
}

// 60Hz cross-platform desktop pet physics & cursor gaze loop
function startPetSimulationLoop(): void {
  let lastTs = Date.now();
  let tickCount = 0;

  setInterval(() => {
    if (!petWindow || petWindow.isDestroyed()) return;
    const now = Date.now();
    const dt = Math.min(0.05, Math.max(0.005, (now - lastTs) / 1000));
    lastTs = now;
    tickCount += 1;

    const settings = store.getSettings();
    const scale = settings.pet.petScale || 1;
    const mode = settings.pet.behaviorMode;
    const { minX, maxX, floorY } = computeFloorY(scale);
    const cursor = screen.getCursorScreenPoint();
    const winW = Math.round(PET_BASE_W * scale);

    let motion = 'idle';
    let speed = 0;

    if (phys.isDragging) {
      motion = 'drag';
    } else if (phys.isAirborne && mode !== 'pin') {
      motion = 'fall';
      phys.vy += 1650 * dt; // Top-left origin: positive Y is downward!
      phys.vx *= Math.pow(0.985, dt * 60);
      phys.x += phys.vx * dt;
      phys.y += phys.vy * dt;

      if (phys.x < minX) {
        phys.x = minX;
        phys.vx = Math.abs(phys.vx) * 0.6;
        phys.facing = 1;
      } else if (phys.x > maxX) {
        phys.x = maxX;
        phys.vx = -Math.abs(phys.vx) * 0.6;
        phys.facing = -1;
      }

      if (phys.y >= floorY) {
        phys.y = floorY;
        phys.vx = 0;
        phys.vy = 0;
        phys.isAirborne = false;
        petWindow.webContents.send('pet:command', { type: 'land' });
      }
      petWindow.setPosition(Math.round(phys.x), Math.round(phys.y));
    } else {
      if (mode !== 'pin' && Math.abs(phys.y - floorY) > 2) {
        if (phys.y < floorY - 8) phys.isAirborne = true;
        else {
          phys.y = floorY;
          petWindow.setPosition(Math.round(phys.x), Math.round(phys.y));
        }
      }

      // Pause autonomous walking while Agent is actively working!
      const agentIdle = currentPresence.phase === 'idle';
      if (agentIdle) {
        if (mode === 'roam') {
          phys.roamTimer -= dt;
          if (phys.roamTimer <= 0) {
            if (phys.roamWalking || Math.random() < 0.48) {
              phys.roamWalking = false;
              phys.roamTimer = 3 + Math.random() * 4;
            } else {
              phys.roamWalking = true;
              const offset = (Math.random() - 0.5) * 420;
              phys.roamTargetX = Math.max(minX, Math.min(maxX, phys.x + offset));
              phys.roamTimer = 2.5 + Math.random() * 3.5;
            }
          }
          if (phys.roamWalking) {
            const diff = phys.roamTargetX - phys.x;
            if (Math.abs(diff) > 6) {
              speed = 68 * scale;
              phys.facing = diff > 0 ? 1 : -1;
              phys.x = Math.max(minX, Math.min(maxX, phys.x + phys.facing * speed * dt));
              motion = 'walk';
              petWindow.setPosition(Math.round(phys.x), Math.round(phys.y));
            } else {
              phys.roamWalking = false;
            }
          }
        } else if (mode === 'chase') {
          const targetX = Math.max(minX, Math.min(maxX, cursor.x - winW * 0.5));
          const diff = targetX - phys.x;
          if (Math.abs(diff) > 36 * scale) {
            speed = Math.min(185 * scale, Math.max(85 * scale, Math.abs(diff) * 1.4));
            phys.facing = diff > 0 ? 1 : -1;
            phys.x = Math.max(minX, Math.min(maxX, phys.x + phys.facing * speed * dt));
            motion = 'walk';
            petWindow.setPosition(Math.round(phys.x), Math.round(phys.y));
          }
        }
      }
    }

    const cursorMoved =
      Math.abs(cursor.x - lastSimCursor.x) > 1 || Math.abs(cursor.y - lastSimCursor.y) > 1;
    lastSimCursor = { x: cursor.x, y: cursor.y };
    // Adaptive idle power-saving: 30Hz when moving/gazing, 5Hz when resting still!
    const tickStride = motion !== 'idle' || phys.isAirborne || cursorMoved ? 2 : 12;

    if (tickCount % tickStride === 0) {
      const petCenterX = phys.x + winW * 0.5;
      const petHeadY = phys.y + 240 * scale;
      const lookX = Math.max(-1, Math.min(1, (cursor.x - petCenterX) / 220));
      const lookY = Math.max(-1, Math.min(1, (petHeadY - cursor.y) / 220));
      petWindow.webContents.send('pet:host-tick', {
        motion,
        facing: phys.facing,
        speed,
        vx: phys.vx,
        lookX,
        lookY
      });
    }
  }, 1000 / 60);
}

function registerIPC(): void {
  ipcMain.handle('pilot:get-init-state', async () => {
    const permissions = await osDriver.checkPermissions();
    return {
      settings: store.getSettings(),
      sessions: store.getSessions(),
      presence: currentPresence,
      permissions,
      builtinSkills: BUILTIN_APP_SKILLS,
      pluginState: getPluginState(),
      kbStatus: knowledgeBase.getStatus(),
      demoState: demoRecorder.getState(),
      updaterState: appUpdater.getState(),
      clipboardHistory,
      keychainAvailable: store.isKeychainAvailable()
    };
  });

  ipcMain.handle('pilot:update-settings', (_e, patch: Partial<AppSettings>) => {
    const prevScale = store.getSettings().pet.petScale;
    const prevGhost = store.getSettings().pet.ghostMode;
    const updated = store.updateSettings(patch);
    if (petWindow && !petWindow.isDestroyed() && updated.pet.petScale !== prevScale) {
      const s = updated.pet.petScale || 1;
      const { floorY } = computeFloorY(s);
      phys.y = floorY;
      petWindow.setBounds({
        x: Math.round(phys.x),
        y: Math.round(phys.y),
        width: Math.round(PET_BASE_W * s),
        height: Math.round(PET_BASE_H * s)
      });
    }
    if (updated.pet.ghostMode !== prevGhost) {
      syncPetGhostWindowFlag(updated.pet.ghostMode);
    }
    knowledgeBase.setAiConfig(updated.ai);
    broadcastToAll('pilot:settings-updated', updated);
    return updated;
  });

  ipcMain.handle('pilot:pick-workspace', async () => {
    const res = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
      title: '选择助手默认工作区目录'
    });
    if (res.canceled || !res.filePaths[0]) return null;
    const updated = store.updateSettings({ workspaceDir: res.filePaths[0] });
    broadcastToAll('pilot:settings-updated', updated);
    return updated;
  });

  ipcMain.handle('pilot:check-permissions', () => osDriver.checkPermissions());
  ipcMain.handle('pilot:request-permissions', () => osDriver.requestPermissions());
  ipcMain.handle('pilot:open-controlled-browser', () => {
    browserEngine.showInteractiveWindow();
    return true;
  });

  ipcMain.handle('pilot:detect-models', async (_e, aiCfg: any) => {
    try {
      if (aiCfg?.provider === 'ollama') {
        const base = (aiCfg.baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
        const r = await fetch(`${base}/api/tags`);
        const data = (await r.json()) as any;
        return (data.models || []).map((m: any) => m.name).filter(Boolean);
      }
      const base = (aiCfg?.baseUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(
        /\/+$/,
        ''
      );
      const headers: Record<string, string> = {};
      if (aiCfg?.apiKey) headers['Authorization'] = `Bearer ${aiCfg.apiKey}`;
      if (aiCfg?.workspaceId) headers['X-DashScope-WorkSpace'] = aiCfg.workspaceId;
      const r = await fetch(`${base}/models`, { headers });
      const data = (await r.json()) as any;
      return (data.data || []).map((m: any) => m.id).filter(Boolean);
    } catch {
      return [];
    }
  });

  ipcMain.handle('pilot:create-session', (_e, title?: string) => {
    return store.createSession(title);
  });

  ipcMain.handle('pilot:delete-session', (_e, id: string) => {
    store.deleteSession(id);
    return true;
  });

  ipcMain.handle('pilot:send-prompt', (_e, params: any) => {
    // Kick off asynchronously so UI stays responsive while streaming updates arrive
    orchestrator.sendMessage(params);
    return true;
  });

  ipcMain.handle('pilot:stop-run', () => {
    orchestrator.stopActiveRun();
    return true;
  });

  ipcMain.handle('pilot:resolve-approval', (_e, data: { id: string; approved: boolean }) => {
    orchestrator.resolveApproval(data.id, data.approved);
    return true;
  });

  ipcMain.handle('pilot:revert-snapshot', (_e, data: { sessionId: string; diffId: string }) => {
    const res = store.revertFileSnapshot(data.sessionId, data.diffId);
    if (res.session) {
      broadcastToAll('pilot:session-updated', res.session);
    }
    return res;
  });

  ipcMain.handle('pilot:add-memory', (_e, data: { category: any; content: string }) => {
    store.addMemory(data.category, data.content);
    const next = store.getSettings();
    broadcastToAll('pilot:settings-updated', next);
    return next;
  });

  ipcMain.handle('pilot:delete-memory', (_e, id: string) => {
    const next = store.deleteMemory(id);
    broadcastToAll('pilot:settings-updated', next);
    return next;
  });

  ipcMain.handle('pilot:upsert-automation', (_e, auto: any) => {
    const next = store.upsertAutomation(auto);
    broadcastToAll('pilot:settings-updated', next);
    return next;
  });

  ipcMain.handle('pilot:delete-automation', (_e, id: string) => {
    const next = store.deleteAutomation(id);
    broadcastToAll('pilot:settings-updated', next);
    return next;
  });

  // Plugin & MCP Marketplace IPC
  ipcMain.handle('pilot:save-mcp-servers', async (_e, servers: MCPServerConfig[]) => {
    const updated = store.updateSettings({ mcpServers: servers });
    broadcastToAll('pilot:settings-updated', updated);
    await pluginManager.syncMcpServers(updated.mcpServers || []);
    broadcastPluginState();
    return { settings: updated, pluginState: getPluginState() };
  });

  ipcMain.handle('pilot:import-mcp-json', async (_e, rawJson: string) => {
    try {
      const imported = parseMcpServersJson(rawJson);
      const existing = [...(store.getSettings().mcpServers || [])];
      for (const item of imported) {
        const idx = existing.findIndex((e) => e.name.toLowerCase() === item.name.toLowerCase());
        if (idx >= 0) {
          existing[idx] = { ...item, id: existing[idx].id };
        } else {
          existing.push(item);
        }
      }
      const updated = store.updateSettings({ mcpServers: existing });
      broadcastToAll('pilot:settings-updated', updated);
      await pluginManager.syncMcpServers(updated.mcpServers || []);
      broadcastPluginState();
      return {
        ok: true,
        importedCount: imported.length,
        settings: updated,
        pluginState: getPluginState()
      };
    } catch (err: any) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  ipcMain.handle('pilot:reload-local-plugins', () => {
    pluginManager.reloadLocalPlugins();
    broadcastPluginState();
    return getPluginState();
  });

  ipcMain.handle('pilot:toggle-local-plugin', (_e, data: { id: string; enabled: boolean }) => {
    pluginManager.toggleLocalPlugin(data.id, data.enabled);
    broadcastPluginState();
    return getPluginState();
  });

  ipcMain.handle('pilot:create-local-plugin', (_e, params: any) => {
    pluginManager.createLocalScriptPlugin(params);
    broadcastPluginState();
    return getPluginState();
  });

  ipcMain.handle('pilot:delete-local-plugin', (_e, id: string) => {
    pluginManager.deleteLocalPlugin(id);
    broadcastPluginState();
    return getPluginState();
  });

  ipcMain.handle('pilot:open-plugins-folder', () => {
    pluginManager.openPluginsFolder();
    return true;
  });

  // Local RAG Knowledge Base IPC
  ipcMain.handle('pilot:kb-pick-source', async (_e, kind: 'folder' | 'file') => {
    const res = await dialog.showOpenDialog({
      properties: kind === 'folder' ? ['openDirectory'] : ['openFile', 'multiSelections'],
      title: kind === 'folder' ? '选择挂载至本地知识库的文件夹' : '选择挂载至本地知识库的文档'
    });
    if (res.canceled || res.filePaths.length === 0) return knowledgeBase.getStatus();
    let st = knowledgeBase.getStatus();
    for (const p of res.filePaths) {
      st = await knowledgeBase.addAndIndexSource(p, store.getSettings().ai);
    }
    return st;
  });

  ipcMain.handle('pilot:kb-add-path', async (_e, targetPath: string) => {
    return await knowledgeBase.addAndIndexSource(targetPath, store.getSettings().ai);
  });

  ipcMain.handle('pilot:kb-remove-source', (_e, sourceId: string) => {
    return knowledgeBase.removeSource(sourceId);
  });

  ipcMain.handle('pilot:kb-search', async (_e, query: string) => {
    return await knowledgeBase.search(query, 6, store.getSettings().ai);
  });

  // Teach-by-Demonstration Recorder IPC
  ipcMain.handle('pilot:demo-start', () => {
    const st = demoRecorder.startRecording();
    currentPresence = { ...currentPresence, isRecordingDemo: true };
    broadcastToAll('pilot:presence', currentPresence);
    petWindow?.webContents.send('pet:command', {
      type: 'speak',
      text: '🎬 已开始录制你的操作示范！请直接切换到目标软件操作，完成后点击停止即可提炼技能卡 ✨'
    });
    return st;
  });

  ipcMain.handle('pilot:demo-note', (_e, note: string) => {
    return demoRecorder.addManualNote(note);
  });

  ipcMain.handle('pilot:demo-stop', async (_e, taskHint?: string) => {
    currentPresence = { ...currentPresence, isRecordingDemo: false };
    broadcastToAll('pilot:presence', currentPresence);
    const out = await demoRecorder.stopAndSynthesize(
      store.getSettings().ai,
      sharedModelRouter,
      taskHint || ''
    );
    if (out.ok && out.skill) {
      const cur = store.getSettings();
      const updated = store.updateSettings({
        customSkills: [out.skill, ...(cur.customSkills || [])]
      });
      broadcastToAll('pilot:settings-updated', updated);
      petWindow?.webContents.send('pet:command', {
        type: 'speak',
        text: `🎉 学会啦！已自动提炼并保存「${out.skill.appName}」专属技能卡！`,
        celebrate: true
      });
    }
    return out;
  });

  // Offline / Local Voice ASR IPC
  ipcMain.handle('pilot:transcribe-audio', async (_e, wavBase64: string) => {
    return await voiceEngine.transcribeWavBase64(wavBase64, store.getSettings().ai);
  });

  // Global Selection Companion IPC
  ipcMain.on('pilot:selection-action', (_e, kind: string) => {
    selectionCompanion.executeAction(kind, store.getSettings().ai);
  });
  ipcMain.on('pilot:selection-hide', () => {
    selectionCompanion.hide();
  });
  ipcMain.on('pilot:selection-to-workbench', () => {
    selectionCompanion.forwardToWorkbench();
  });

  // Updater & Packaging IPC
  ipcMain.handle('pilot:check-updates', async (_e, feedUrl?: string) => {
    return await appUpdater.checkForUpdates(feedUrl);
  });
  ipcMain.handle('pilot:open-dist-folder', () => {
    return appUpdater.openDistFolder();
  });

  // Clipboard Screenshot Paste -> Local Temp PNG for Multimodal Q&A
  ipcMain.handle('pilot:save-pasted-image', (_e, dataUrl: string) => {
    try {
      const m = String(dataUrl || '').match(/^data:image\/([a-zA-Z0-9+]+);base64,(.+)$/);
      if (!m) return { ok: false, error: 'invalid image dataUrl' };
      const ext = m[1] === 'jpeg' ? 'jpg' : m[1].replace(/[^a-z0-9]/gi, '') || 'png';
      const pasteDir = path.join(os.tmpdir(), 'petpilot-pasted');
      fs.mkdirSync(pasteDir, { recursive: true });
      const filePath = path.join(pasteDir, `screenshot_${Date.now()}.${ext}`);
      fs.writeFileSync(filePath, Buffer.from(m[2], 'base64'));
      return { ok: true, filePath };
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e) };
    }
  });

  // Manual Session Auto-Compact
  ipcMain.handle('pilot:compact-session', async (_e, sessionId: string) => {
    return await orchestrator.compactSessionHistory(sessionId);
  });

  // Zero-Token Deterministic Skill Macro Replay
  ipcMain.handle('pilot:replay-skill-macro', async (_e, steps: DeterministicMacroStep[]) => {
    petWindow?.webContents.send('pet:command', {
      type: 'speak',
      text: `▶️ 正在零 Token 极速重放宏动作（共 ${steps.length} 步）…`
    });
    const res = await replayDeterministicMacro(osDriver, steps || []);
    petWindow?.webContents.send('pet:command', {
      type: 'speak',
      text: `✅ 零 Token 宏重放完成！`,
      celebrate: true
    });
    return res;
  });

  // Personal Todos & Clipboard History Vault IPC
  ipcMain.handle('pilot:todo-add', (_e, params: { title: string; dueInMinutes?: number; priority?: any }) => {
    const mins = Number(params?.dueInMinutes);
    const dueAt = mins > 0 ? Date.now() + Math.round(mins * 60_000) : undefined;
    store.addTodo({ title: params.title, dueAt, priority: params.priority || 'normal' });
    const next = store.getSettings();
    broadcastToAll('pilot:settings-updated', next);
    return next;
  });

  ipcMain.handle('pilot:todo-toggle', (_e, id: string) => {
    const next = store.toggleTodo(id);
    broadcastToAll('pilot:settings-updated', next);
    return next;
  });

  ipcMain.handle('pilot:todo-delete', (_e, id: string) => {
    const next = store.deleteTodo(id);
    broadcastToAll('pilot:settings-updated', next);
    return next;
  });

  ipcMain.handle('pilot:clipboard-clear', () => {
    clipboardHistory = [];
    broadcastToAll('pilot:clipboard-updated', clipboardHistory);
    return clipboardHistory;
  });

  // Export Assistant Reply to Official Word (.docx), PDF (.pdf), or Excel (.csv)
  ipcMain.handle(
    'pilot:export-document',
    async (_e, params: { title: string; markdown: string; format: 'docx' | 'pdf' | 'csv' }) => {
      const fmt = params.format || 'docx';
      const safeTitle =
        (params.title || '灵爪助手报告').replace(/[\\/:*?"<>|]/g, '_').slice(0, 32) || '报告';
      const res = await dialog.showSaveDialog({
        title: `导出为 ${fmt.toUpperCase()} 正式文档`,
        defaultPath: path.join(app.getPath('documents'), `${safeTitle}.${fmt}`),
        filters: [{ name: fmt.toUpperCase(), extensions: [fmt] }]
      });
      if (res.canceled || !res.filePath) return { ok: false, canceled: true };
      const out = await exportMarkdownDocument({
        title: params.title || '灵爪助手报告',
        markdown: params.markdown || '',
        format: fmt,
        outputPath: res.filePath
      });
      if (out.ok) {
        shell.showItemInFolder(out.filePath);
      }
      return out;
    }
  );

  // Save Artifact HTML / SVG Preview to standalone local file
  ipcMain.handle(
    'pilot:save-artifact-file',
    async (_e, params: { title: string; content: string; ext: 'html' | 'svg' }) => {
      const ext = params.ext === 'svg' ? 'svg' : 'html';
      const safeTitle =
        (params.title || 'artifact').replace(/[\\/:*?"<>|]/g, '_').slice(0, 32) || 'artifact';
      const res = await dialog.showSaveDialog({
        title: '保存交互预览作品',
        defaultPath: path.join(app.getPath('downloads'), `${safeTitle}.${ext}`),
        filters: [{ name: ext.toUpperCase(), extensions: [ext] }]
      });
      if (res.canceled || !res.filePath) return { ok: false, canceled: true };
      fs.writeFileSync(res.filePath, params.content, 'utf-8');
      shell.showItemInFolder(res.filePath);
      return { ok: true, filePath: res.filePath };
    }
  );

  ipcMain.on('pilot:open-external', (_e, url: string) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
  });

  // Pet Window interactions
  ipcMain.on('pet:set-hit-testable', (_e, interactive: boolean) => {
    if (!petWindow || petWindow.isDestroyed()) return;
    if (store.getSettings().pet.ghostMode) {
      petWindow.setIgnoreMouseEvents(true, { forward: true });
      return;
    }
    if (interactive) {
      petWindow.setIgnoreMouseEvents(false);
    } else {
      petWindow.setIgnoreMouseEvents(true, { forward: true });
    }
  });

  ipcMain.on('pet:set-focusable', (_e, focusable: boolean) => {
    if (!petWindow || petWindow.isDestroyed()) return;
    petWindow.setFocusable(focusable);
    if (focusable) {
      petWindow.focus();
    }
  });

  ipcMain.on('pet:drag-start', (_e, pt: { screenX: number; screenY: number }) => {
    phys.isDragging = true;
    phys.isAirborne = false;
    phys.dragStartMouse = { x: pt.screenX, y: pt.screenY };
    phys.dragStartWin = { x: phys.x, y: phys.y };
    phys.lastDragMouse = { x: pt.screenX, y: pt.screenY };
    phys.lastDragTs = Date.now();
    phys.vx = 0;
    phys.vy = 0;
  });

  ipcMain.on('pet:drag-move', (_e, pt: { screenX: number; screenY: number }) => {
    if (!phys.isDragging || !petWindow || petWindow.isDestroyed()) return;
    const now = Date.now();
    const dt = Math.max(0.008, (now - phys.lastDragTs) / 1000);
    phys.vx = phys.vx * 0.45 + ((pt.screenX - phys.lastDragMouse.x) / dt) * 0.55;
    phys.vy = phys.vy * 0.45 + ((pt.screenY - phys.lastDragMouse.y) / dt) * 0.55;
    if (Math.abs(phys.vx) > 40) phys.facing = phys.vx > 0 ? 1 : -1;

    phys.lastDragMouse = { x: pt.screenX, y: pt.screenY };
    phys.lastDragTs = now;

    phys.x = phys.dragStartWin.x + (pt.screenX - phys.dragStartMouse.x);
    phys.y = phys.dragStartWin.y + (pt.screenY - phys.dragStartMouse.y);
    petWindow.setPosition(Math.round(phys.x), Math.round(phys.y));
  });

  ipcMain.on('pet:drag-end', () => {
    if (!phys.isDragging) return;
    phys.isDragging = false;
    phys.vx = Math.max(-900, Math.min(900, phys.vx));
    phys.vy = Math.max(-900, Math.min(900, phys.vy));
    if (store.getSettings().pet.behaviorMode !== 'pin') {
      phys.isAirborne = true;
    }
  });

  ipcMain.on('pet:context-menu', () => {
    if (petWindow && !petWindow.isDestroyed()) {
      buildSharedMenu().popup({ window: petWindow });
    }
  });

  ipcMain.on('pilot:open-workbench', (_e, opts?: { tab?: string; sessionId?: string }) => {
    createWorkbenchWindow(true);
    if (opts?.tab) {
      setTimeout(() => {
        workbenchWindow?.webContents.send('pet:command', {
          type: 'switchWorkbenchTab',
          tab: opts.tab,
          sessionId: opts.sessionId
        });
      }, 150);
    }
  });
}

function detectProactiveClipboardHint(
  txt: string
): { icon: string; label: string; prompt: string } | null {
  if (
    /(Traceback \(most recent call last\)|ReferenceError:|TypeError:|SyntaxError:|Exception in thread|panic:|npm ERR!|error TS\d+|UnhandledPromiseRejection)/i.test(
      txt
    )
  ) {
    return {
      icon: '💡',
      label: '发现报错栈 · 点我一键排错',
      prompt: `我刚刚复制了一段报错信息，请帮我精准分析根因并给出修复方案：\n\n\`\`\`\n${txt.slice(0, 1800)}\n\`\`\``
    };
  }

  if (
    txt.length >= 60 &&
    ((txt.startsWith('{') && txt.endsWith('}')) || (txt.startsWith('[') && txt.endsWith(']')))
  ) {
    try {
      JSON.parse(txt);
      return {
        icon: '🧬',
        label: '发现 JSON 数据 · 点我结构解读',
        prompt: `请帮我格式化解读这段 JSON 数据的关键结构与字段含义：\n\n\`\`\`json\n${txt.slice(0, 1800)}\n\`\`\``
      };
    } catch {}
  }

  if (/^(curl\s+|SELECT\s+[\s\S]+\s+FROM\s+)/i.test(txt)) {
    return {
      icon: '🛠️',
      label: '发现命令/SQL · 点我解析优化',
      prompt: `请帮我解释这段命令或 SQL 的执行逻辑，并给出优化或等价代码示例：\n\n\`\`\`\n${txt.slice(0, 1800)}\n\`\`\``
    };
  }

  const asciiLetters = (txt.match(/[a-zA-Z]/g) || []).length;
  const cjkChars = (txt.match(/[\u4e00-\u9fff]/g) || []).length;
  const spaces = (txt.match(/\s+/g) || []).length;
  if (txt.length >= 150 && cjkChars === 0 && asciiLetters / txt.length > 0.65 && spaces >= 16) {
    return {
      icon: '🌐',
      label: '发现英文长段 · 点我秒译中文',
      prompt: `请将以下英文内容精准流畅地翻译成中文，并列出核心要点：\n\n${txt.slice(0, 1800)}`
    };
  }

  return null;
}

function startAutomationDaemon(): void {
  // 1. Due-time Todo Reminder + Clipboard History + Proactive Lightbulb Detector (every 3s)
  setInterval(() => {
    try {
      const txt = (clipboard.readText() || '').trim();
      if (txt && txt.length >= 4 && txt.length <= 2500 && txt !== lastTrackedClipText) {
        const hadPrev = Boolean(lastTrackedClipText);
        lastTrackedClipText = txt;
        clipboardHistory = [
          { id: `clip_${Date.now()}`, text: txt, copiedAt: Date.now() },
          ...clipboardHistory.filter((c) => c.text !== txt)
        ].slice(0, 25);
        broadcastToAll('pilot:clipboard-updated', clipboardHistory);

        // Trigger non-intrusive Proactive Lightbulb on Desktop Pet when user copies a new actionable snippet!
        const curSettings = store.getSettings();
        if (
          hadPrev &&
          curSettings.pet.proactiveHintsEnabled !== false &&
          !orchestrator.isBusy() &&
          !curSettings.pet.ghostMode
        ) {
          const hint = detectProactiveClipboardHint(txt);
          if (hint) {
            petWindow?.webContents.send('pet:command', {
              type: 'proactiveHint',
              ...hint
            });
          }
        }
      }

      const now = Date.now();
      const todos = store.getSettings().todos || [];
      for (const todo of todos) {
        if (!todo.done && !todo.notified && todo.dueAt && now >= todo.dueAt) {
          const next = store.markTodoNotified(todo.id);
          broadcastToAll('pilot:settings-updated', next);
          petWindow?.webContents.send('pet:command', {
            type: 'speak',
            text: `⏰ 到点提醒：「${todo.title}」！别忘啦 ✨`,
            celebrate: true
          });
          if (Notification.isSupported()) {
            new Notification({
              title: '🐾 PetPilot 到点待办提醒',
              body: todo.title
            }).show();
          }
        }
      }
    } catch {}
  }, 3000);

  // 2. Scheduled Background Cron Daemon (every 20s)
  setInterval(() => {
    if (orchestrator.isBusy()) return;
    const settings = store.getSettings();
    const list = settings.automations || [];
    const now = Date.now();

    for (const auto of list) {
      if (!auto.enabled || !auto.prompt.trim()) continue;
      const intervalMs = Math.max(1, auto.intervalMinutes) * 60_000;
      if (!auto.lastRunAt || now - auto.lastRunAt >= intervalMs) {
        const updatedAuto = { ...auto, lastRunAt: now };
        const nextSettings = store.upsertAutomation(updatedAuto);
        broadcastToAll('pilot:settings-updated', nextSettings);

        const session = store.createSession(`⏰ 定时巡检: ${auto.name}`);
        orchestrator.sendMessage({
          sessionId: session.id,
          prompt: `[定时自动值守任务：${auto.name}] ${auto.prompt}`,
          mode: 'auto'
        });
        break;
      }
    }
  }, 20_000);
}

app.whenReady().then(() => {
  store = new AppStore();
  osDriver = new OSDriver();
  somAnnotator = new SoMAnnotator();
  browserEngine = new SemanticBrowserEngine();
  sharedModelRouter = new ModelRouter();
  pluginManager = new PluginManager(() => broadcastPluginState());
  knowledgeBase = new LocalKnowledgeBase((st) => {
    broadcastToAll('pilot:kb-updated', st);
  });
  knowledgeBase.setAiConfig(store.getSettings().ai);
  demoRecorder = new DemoRecorder(osDriver, (st) => {
    broadcastToAll('pilot:demo-updated', st);
  });
  voiceEngine = new VoiceAsrEngine(osDriver);
  appUpdater = new AppUpdaterManager();

  // Connect configured MCP servers asynchronously so startup stays instant
  pluginManager.syncMcpServers(store.getSettings().mcpServers || []).catch(() => {});

  orchestrator = new AgentOrchestrator({
    store,
    osDriver,
    somAnnotator,
    browserEngine,
    pluginManager,
    knowledgeBase,
    getPetWindow: () => petWindow,
    getWorkbenchWindow: () => workbenchWindow,
    onPresenceChange: (state) => {
      currentPresence = { ...state, isRecordingDemo: demoRecorder.isRecording() };
      broadcastToAll('pilot:presence', currentPresence);
    },
    onSessionUpdate: (session: AgentSession) => {
      broadcastToAll('pilot:session-updated', session);
    },
    onSettingsChanged: () => {
      broadcastToAll('pilot:settings-updated', store.getSettings());
    },
    onPetSpeak: (text, opts) => {
      petWindow?.webContents.send('pet:command', {
        type: 'speak',
        text,
        celebrate: opts?.celebrate,
        isError: opts?.isError
      });
    }
  });

  selectionCompanion = new SelectionCompanionManager({
    osDriver,
    store,
    modelRouter: sharedModelRouter,
    isDemoRecording: () => demoRecorder.isRecording(),
    onMemorySaved: (snippet) => {
      broadcastToAll('pilot:settings-updated', store.getSettings());
      petWindow?.webContents.send('pet:command', {
        type: 'speak',
        text: `🧠 已从划词伴侣记住：「${snippet}」`,
        celebrate: true
      });
    },
    onSendToWorkbench: (prompt) => {
      createWorkbenchWindow(true);
      const sess = store.createSession('✨ 划词深聊分析');
      broadcastToAll('pilot:session-updated', sess);
      workbenchWindow?.webContents.send('pet:command', {
        type: 'switchWorkbenchTab',
        tab: 'tasks',
        sessionId: sess.id
      });
      orchestrator.sendMessage({ sessionId: sess.id, prompt, mode: 'auto' });
    }
  });

  registerIPC();
  setupTray();
  createPetWindow();
  // Ensure initial ghost mode flag is synced cleanly
  syncPetGhostWindowFlag(Boolean(store.getSettings().pet.ghostMode));
  createWorkbenchWindow(true);
  startPetSimulationLoop();
  startAutomationDaemon();
  selectionCompanion.startPolling();

  // Global Hotkey: Alt/Option + Space -> Summon Quick Task Bar right on the Desktop Pet!
  globalShortcut.register('Alt+Space', () => {
    if (petWindow && !petWindow.isDestroyed()) {
      if (store.getSettings().pet.ghostMode) {
        toggleGhostMode(false);
      }
      petWindow.setIgnoreMouseEvents(false);
      petWindow.setFocusable(true);
      petWindow.focus();
      petWindow.webContents.send('pet:command', { type: 'openChat' });
    }
  });

  // Global Hotkey: Alt/Option + G -> Toggle Pet Ghost Click-Through Mode anytime!
  globalShortcut.register('Alt+G', () => {
    toggleGhostMode();
  });

  // Global Hotkey: Alt/Option + V -> Offline Voice Wake on Desktop Pet!
  globalShortcut.register('Alt+V', () => {
    if (petWindow && !petWindow.isDestroyed()) {
      if (store.getSettings().pet.ghostMode) {
        toggleGhostMode(false);
      }
      petWindow.setIgnoreMouseEvents(false);
      petWindow.setFocusable(true);
      petWindow.focus();
      petWindow.webContents.send('pet:command', { type: 'toggleVoiceChat' });
    }
  });

  // Global Hotkey: Alt/Option + Q -> Summon Global Selection Companion near cursor!
  globalShortcut.register('Alt+Q', () => {
    selectionCompanion.summonManuallyWithHotkey();
  });

  // Global Hotkey: Alt/Option + R -> Start/Stop Teach-by-Demonstration Recording!
  globalShortcut.register('Alt+R', async () => {
    if (!demoRecorder.isRecording()) {
      demoRecorder.startRecording();
      currentPresence = { ...currentPresence, isRecordingDemo: true };
      broadcastToAll('pilot:presence', currentPresence);
      petWindow?.webContents.send('pet:command', {
        type: 'speak',
        text: '🔴 已开启操作示范录制（再按 Option+R 自动提炼技能卡）'
      });
    } else {
      currentPresence = { ...currentPresence, isRecordingDemo: false };
      broadcastToAll('pilot:presence', currentPresence);
      const out = await demoRecorder.stopAndSynthesize(store.getSettings().ai, sharedModelRouter);
      if (out.ok && out.skill) {
        const cur = store.getSettings();
        const updated = store.updateSettings({
          customSkills: [out.skill, ...(cur.customSkills || [])]
        });
        broadcastToAll('pilot:settings-updated', updated);
        petWindow?.webContents.send('pet:command', {
          type: 'speak',
          text: `🎉 已提炼保存「${out.skill.appName}」技能卡！`,
          celebrate: true
        });
      }
    }
  });

  // Global Emergency Stop Hotkey: Cmd/Ctrl + .
  globalShortcut.register('CommandOrControl+.', () => {
    if (currentPresence.phase !== 'idle') {
      orchestrator.stopActiveRun('⏹ 已通过全局快捷键紧急中断任务');
    }
  });

  app.on('activate', () => {
    createWorkbenchWindow(true);
  });
});

app.on('before-quit', () => {
  isQuitting = true;
  osDriver?.destroy();
  somAnnotator?.destroy();
  browserEngine?.destroy();
  pluginManager?.destroy();
  knowledgeBase?.destroy();
  selectionCompanion?.destroy();
  globalShortcut.unregisterAll();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
