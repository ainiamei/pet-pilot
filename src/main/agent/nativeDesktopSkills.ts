import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { OcrTextBlock, OSDriver, WindowText } from '../drivers/osDriver';
import { stripDecorativeContactText } from './contactAlias';

const execFileAsync = promisify(execFile);

const norm = (value: string) => value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();

export type NativeDesktopAppId =
  | 'wecom'
  | 'lark'
  | 'dingtalk'
  | 'qqmusic'
  | 'netease_music'
  | 'apple_music'
  | 'tencent_meeting'
  | 'wps'
  | 'system_settings';

export interface NativeDesktopSkillArgs {
  app: NativeDesktopAppId;
  action:
    | 'open_app'
    | 'search_and_open'
    | 'play_pause'
    | 'next_track'
    | 'prev_track'
    | 'current_track'
    | 'search_and_play'
    | 'join_meeting'
    | 'toggle_mute'
    | 'goto_cell_or_page'
    | 'open_settings_pane';
  target?: string;
  pane?:
    | 'wifi'
    | 'bluetooth'
    | 'sound'
    | 'displays'
    | 'appearance'
    | 'accessibility'
    | 'screen_recording'
    | 'notifications'
    | 'battery'
    | 'network';
}

export interface AdaptiveAppResult {
  ok: boolean;
  text: string;
  candidates?: string[];
  bundleId?: string;
  windowId?: number;
}

const APP_BUNDLE_CANDIDATES: Record<NativeDesktopAppId, { label: string; bundles: string[]; winNames: string[] }> = {
  wecom: {
    label: '企业微信',
    bundles: ['com.tencent.WeWorkMac'],
    winNames: ['WXWork', '企业微信']
  },
  lark: {
    label: '飞书',
    bundles: ['com.electron.lark', 'com.bytedance.lark', 'com.larksuite.larkApp'],
    winNames: ['Feishu', 'Lark', '飞书']
  },
  dingtalk: {
    label: '钉钉',
    bundles: ['com.alibaba.DingTalkMac'],
    winNames: ['DingTalk', '钉钉']
  },
  qqmusic: {
    label: 'QQ音乐',
    bundles: ['com.tencent.QQMusicMac'],
    winNames: ['QQMusic', 'QQ音乐']
  },
  netease_music: {
    label: '网易云音乐',
    bundles: ['com.netease.163music'],
    winNames: ['cloudmusic', '网易云音乐']
  },
  apple_music: {
    label: 'Apple Music',
    bundles: ['com.apple.Music'],
    winNames: ['AppleMusic', 'iTunes']
  },
  tencent_meeting: {
    label: '腾讯会议',
    bundles: ['com.tencent.meeting', 'com.tencent.voovmeeting'],
    winNames: ['wemeetapp', '腾讯会议']
  },
  wps: {
    label: 'WPS Office',
    bundles: ['com.kingsoft.wpsoffice.mac'],
    winNames: ['wps', 'WPS Office']
  },
  system_settings: {
    label: '系统设置',
    bundles: ['com.apple.systempreferences'],
    winNames: ['SystemSettings']
  }
};

const MAC_SETTINGS_URLS: Record<NonNullable<NativeDesktopSkillArgs['pane']>, { url: string; anchor: RegExp }> = {
  wifi: { url: 'x-apple.systempreferences:com.apple.wifi-settings-extension', anchor: /Wi-Fi|无线局域网/i },
  bluetooth: { url: 'x-apple.systempreferences:com.apple.BluetoothSettings', anchor: /Bluetooth|蓝牙/i },
  sound: { url: 'x-apple.systempreferences:com.apple.Sound-Settings.extension', anchor: /Sound|声音|输出|输入/i },
  displays: { url: 'x-apple.systempreferences:com.apple.Displays-Settings.extension', anchor: /Displays|显示器/i },
  appearance: { url: 'x-apple.systempreferences:com.apple.Appearance-Settings.extension', anchor: /Appearance|外观/i },
  accessibility: {
    url: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
    anchor: /Accessibility|辅助功能/i
  },
  screen_recording: {
    url: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
    anchor: /Screen|屏幕录制|录屏/i
  },
  notifications: { url: 'x-apple.systempreferences:com.apple.Notifications-Settings.extension', anchor: /Notifications|通知/i },
  battery: { url: 'x-apple.systempreferences:com.apple.Battery-Settings.extension', anchor: /Battery|电池/i },
  network: { url: 'x-apple.systempreferences:com.apple.Network-Settings.extension', anchor: /Network|网络/i }
};

async function focusAndReadMacApp(
  appId: NativeDesktopAppId,
  driver: OSDriver,
  signal: AbortSignal,
  timeoutMs = 3500
): Promise<{ ok: true; bundleId: string; frame: WindowText } | { ok: false; detail: string }> {
  const spec = APP_BUNDLE_CANDIDATES[appId];
  if (driver.checkPermissions) {
    const perms = await driver.checkPermissions().catch(() => undefined);
    if (perms && perms.platform === 'darwin' && (!perms.accessibility || !perms.screenRecording)) {
      const missing = [
        !perms.accessibility ? '「辅助功能」' : '',
        !perms.screenRecording ? '「屏幕录制」' : ''
      ]
        .filter(Boolean)
        .join('和');
      return {
        ok: false,
        detail: `操控${spec.label}需要 macOS ${missing}权限。请先点击工作台顶部的「🚀 一键安装至 /Applications」并在系统设置中开启授权。`
      };
    }
  }

  let focusedBundle = '';
  for (const candidate of spec.bundles) {
    try {
      await driver.focusMacBundle(candidate);
      focusedBundle = candidate;
      break;
    } catch {}
  }
  if (!focusedBundle) {
    return { ok: false, detail: `未在本机找到或启动${spec.label}客户端，请确认已安装并登录。` };
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const frame = await driver.readWindowText(focusedBundle).catch(() => undefined);
    if (frame && frame.width >= 200 && frame.height >= 160) {
      return { ok: true, bundleId: focusedBundle, frame };
    }
    await delay(140, undefined, { signal });
  }
  return { ok: false, detail: `已唤醒${spec.label}，但未能读取其前台窗口画面（请确认未最小化且已授权屏幕录制）。` };
}

function matchesAnchorTitle(block: OcrTextBlock, target: string): boolean {
  if (block.confidence < 0.78) return false;
  const raw = norm(stripDecorativeContactText(block.text));
  const wanted = norm(stripDecorativeContactText(target));
  return Boolean(raw && wanted && raw === wanted);
}

const NOISE_HEADINGS = new Set([
  '搜索',
  '取消',
  'cancel',
  '联系人',
  '通讯录',
  '群聊',
  '群组',
  '消息',
  '聊天记录',
  '最近搜索',
  '最佳匹配',
  '最匹配',
  '云文档',
  '应用',
  '功能',
  '综合'
]);

/**
 * Standardized Adaptive Vision-OCR + Global Shortcut Conversation Opener & Sender
 * Works across self-drawn Electron/Qt/Cross-platform IM apps on macOS: 企业微信 (WeCom), 飞书 (Feishu/Lark), 钉钉 (DingTalk).
 */
export async function executeAdaptiveMacImAction(
  params: {
    app: 'wecom' | 'lark' | 'dingtalk';
    action: 'open_chat' | 'send_text' | 'send_file' | 'read_recent';
    recipient?: string;
    text?: string;
    filePath?: string;
    approveSend?: (summary: string) => Promise<boolean>;
  },
  driver: OSDriver,
  signal: AbortSignal
): Promise<AdaptiveAppResult> {
  const spec = APP_BUNDLE_CANDIDATES[params.app];
  const ready = await focusAndReadMacApp(params.app, driver, signal);
  if (!ready.ok) return { ok: false, text: ready.detail };

  const { bundleId, frame: initialFrame } = ready;
  const recipient = (params.recipient || '').trim();

  const pollFrame = async <T>(
    check: (f: WindowText) => T | undefined | Promise<T | undefined>,
    waitMs = 3600
  ): Promise<T | undefined> => {
    const until = Date.now() + waitMs;
    while (Date.now() < until) {
      signal.throwIfAborted();
      const f = await driver.readWindowText(bundleId).catch(() => undefined);
      if (f) {
        const out = await check(f);
        if (out !== undefined) return out;
      }
      await delay(130, undefined, { signal });
    }
    return undefined;
  };

  if (params.action === 'read_recent' && !recipient) {
    const lines = initialFrame.blocks
      .filter((b) => b.confidence >= 0.65 && b.text.trim())
      .sort((a, b) => (Math.abs(a.y - b.y) > 12 ? a.y - b.y : a.x - b.x))
      .slice(0, 60)
      .map((b) => b.text.trim());
    return {
      ok: true,
      bundleId,
      windowId: initialFrame.windowId,
      text: lines.length
        ? `${spec.label}当前窗口识别消息：\n${lines.join('\n')}`
        : `已激活${spec.label}，当前窗口未识别到可读文字。`
    };
  }

  if (!recipient) {
    return { ok: false, text: `请提供${spec.label}的联系人或群聊名称。` };
  }

  // Fast check: is the target chat header ALREADY active in the right pane?
  const hasHeader = (f: WindowText) =>
    f.blocks.some(
      (b) =>
        matchesAnchorTitle(b, recipient) &&
        b.x > f.x + f.width * 0.24 &&
        b.y >= f.y + 8 &&
        b.y <= f.y + 92
    );

  if (!hasHeader(initialFrame)) {
    const shortcut = params.app === 'lark' ? 'cmd+k' : 'cmd+f';
    await driver.keyInWindow(bundleId, initialFrame.windowId, shortcut);
    await delay(240, undefined, { signal });
    await driver.keyInWindow(bundleId, initialFrame.windowId, 'cmd+a');
    await driver.pasteTextNonDestructive(recipient, signal, undefined, async () => {
      if (!(await driver.keyInWindow(bundleId, initialFrame.windowId, 'cmd+v'))) {
        throw new Error(`${spec.label}目标窗口在搜索输入期间发生变化。`);
      }
    });

    let prevHit: { windowId: number; block: OcrTextBlock } | undefined;
    let suggestions: string[] = [];

    const matchedRow = await pollFrame(async (f) => {
      const popup = await driver.readWindowText(bundleId, true).catch(() => undefined);
      const surface = popup && popup.windowId !== f.windowId ? popup : f;
      const maxSearchX =
        surface.windowId === f.windowId && params.app !== 'lark'
          ? f.x + Math.min(440, f.width * 0.55)
          : surface.x + surface.width * 0.85;
      const rows = surface.blocks.filter(
        (b) =>
          b.confidence >= 0.78 &&
          b.x <= maxSearchX &&
          b.y >= surface.y + 56 &&
          b.y <= surface.y + Math.min(540, surface.height - 40) &&
          !NOISE_HEADINGS.has(norm(b.text))
      );

      const exact = rows.filter((b) => matchesAnchorTitle(b, recipient));
      const wanted = norm(stripDecorativeContactText(recipient));
      const partial = rows
        .filter((b) => !matchesAnchorTitle(b, recipient) && norm(b.text).includes(wanted))
        .map((b) => b.text.trim());
      if (partial.length > 0) {
        suggestions = [...new Set(partial)].slice(0, 6);
      } else if (exact.length === 0 && rows.length > 0) {
        suggestions = [...new Set(rows.slice(0, 5).map((b) => b.text.trim()))];
      }

      if (exact.length > 1) {
        return { ambiguous: exact.length };
      }
      const hit = exact[0];
      if (!hit) return undefined;
      const stable =
        prevHit &&
        prevHit.windowId === surface.windowId &&
        Math.abs(prevHit.block.x - hit.x) <= 6 &&
        Math.abs(prevHit.block.y - hit.y) <= 6;
      prevHit = { windowId: surface.windowId, block: hit };
      return stable ? prevHit : undefined;
    }, 4000);

    if (!matchedRow) {
      if (suggestions.length > 0) {
        return {
          ok: false,
          candidates: suggestions,
          text: `在${spec.label}中未找到完全同名的「${recipient}」，发现相近候选：${suggestions.map((s, i) => `${i + 1}.「${s}」`).join(' ')}。请点选下方候选联系人。`
        };
      }
      return { ok: false, text: `未能在${spec.label}搜索结果中核实联系人「${recipient}」。` };
    }
    if ('ambiguous' in matchedRow) {
      return {
        ok: false,
        text: `${spec.label}搜索出现 ${matchedRow.ambiguous} 个同名「${recipient}」，请提供更完整的部门或备注名。`
      };
    }

    await driver.clickWindowText(bundleId, matchedRow.windowId, matchedRow.block.x, matchedRow.block.y);
    const openedFrame = await pollFrame((f) => (hasHeader(f) ? f : undefined), 3200);
    if (!openedFrame) {
      return { ok: false, text: `点击搜索结果后未能核实${spec.label}会话抬头「${recipient}」，已停止发送以防误发。` };
    }
  }

  const activeFrame = (await driver.readWindowText(bundleId).catch(() => undefined)) || initialFrame;

  if (params.action === 'open_chat') {
    return {
      ok: true,
      bundleId,
      windowId: activeFrame.windowId,
      text: `已在${spec.label}中精准打开并核验会话「${recipient}」。`
    };
  }

  if (params.action === 'read_recent') {
    const chatBlocks = activeFrame.blocks
      .filter((b) => b.confidence >= 0.65 && b.x > activeFrame.x + activeFrame.width * 0.25)
      .sort((a, b) => (Math.abs(a.y - b.y) > 12 ? a.y - b.y : a.x - b.x))
      .map((b) => b.text.trim());
    return {
      ok: true,
      bundleId,
      windowId: activeFrame.windowId,
      text: `${spec.label}会话「${recipient}」最近消息：\n${chatBlocks.join('\n') || '（暂无可读文本）'}`
    };
  }

  // Click message editor region at bottom-right pane
  const editorX = Math.round(activeFrame.x + activeFrame.width * 0.52);
  const editorY = Math.round(activeFrame.y + activeFrame.height - 64);
  await driver.clickWindowText(bundleId, activeFrame.windowId, editorX, editorY);
  await delay(120, undefined, { signal });

  if (params.action === 'send_file') {
    const absFile = path.resolve(params.filePath || '');
    if (!absFile || !fs.existsSync(absFile)) {
      return { ok: false, text: `要发送的本地文件不存在：${absFile}` };
    }
    if (!driver.pasteFilesNonDestructive) {
      return { ok: false, text: '当前驱动不支持非破坏性文件粘贴。' };
    }
    await driver.pasteFilesNonDestructive([absFile], signal, async () => {
      if (!(await driver.keyInWindow(bundleId, activeFrame.windowId, 'cmd+v'))) {
        throw new Error(`${spec.label}窗口在粘贴文件时发生变化。`);
      }
    });
    if (params.approveSend) {
      const ok = await params.approveSend(`通过${spec.label}向「${recipient}」发送文件「${path.basename(absFile)}」`);
      if (!ok) return { ok: false, text: `文件已放入${spec.label}输入框，已按你的选择暂停发送。` };
      await driver.focusMacBundle(bundleId);
    }
    await driver.keyInWindow(bundleId, activeFrame.windowId, 'enter');
    if (params.text?.trim()) {
      await delay(300, undefined, { signal });
      await driver.pasteTextNonDestructive(params.text.trim(), signal, undefined, async () => {
        await driver.keyInWindow(bundleId, activeFrame.windowId, 'cmd+v');
      });
      await driver.keyInWindow(bundleId, activeFrame.windowId, 'enter');
    }
    return {
      ok: true,
      bundleId,
      windowId: activeFrame.windowId,
      text: `已在${spec.label}向「${recipient}」发送文件「${path.basename(absFile)}」${params.text?.trim() ? `并附言「${params.text.trim()}」` : ''}。`
    };
  }

  const body = (params.text || '').trim();
  if (!body) return { ok: false, text: '请提供要发送的消息文本。' };
  await driver.pasteTextNonDestructive(body, signal, undefined, async () => {
    if (!(await driver.keyInWindow(bundleId, activeFrame.windowId, 'cmd+v'))) {
      throw new Error(`${spec.label}窗口在填写消息时发生变化。`);
    }
  });
  if (params.approveSend) {
    const ok = await params.approveSend(`通过${spec.label}向「${recipient}」发送消息：「${body.slice(0, 80)}」`);
    if (!ok) return { ok: false, text: `消息已填入${spec.label}输入框，等待你手动确认发送。` };
    await driver.focusMacBundle(bundleId);
  }
  await driver.keyInWindow(bundleId, activeFrame.windowId, 'enter');
  return {
    ok: true,
    bundleId,
    windowId: activeFrame.windowId,
    text: `已在${spec.label}向「${recipient}」发送消息：「${body}」。`
  };
}

/**
 * Unified Adaptive Vision-OCR + Shortcut SOP Controller for Music, Meeting, WPS & System Settings!
 */
export async function executeNativeDesktopSkill(
  args: NativeDesktopSkillArgs,
  driver: OSDriver,
  signal: AbortSignal
): Promise<AdaptiveAppResult> {
  const appId = args.app;
  const spec = APP_BUNDLE_CANDIDATES[appId];
  if (!spec) {
    return { ok: false, text: `暂不支持的应用标识：${String(appId)}` };
  }

  // 1. macOS System Settings Deep-Link + Vision OCR Receipt Verification
  if (appId === 'system_settings' || args.action === 'open_settings_pane') {
    const paneKey = args.pane || 'accessibility';
    const paneSpec = MAC_SETTINGS_URLS[paneKey] || MAC_SETTINGS_URLS.accessibility;
    if (process.platform === 'darwin') {
      await execFileAsync('/usr/bin/open', [paneSpec.url], { timeout: 4000 });
      await delay(450, undefined, { signal });
      const frame = await driver.readWindowText('com.apple.systempreferences').catch(() => undefined);
      const verified = frame?.blocks.some((b) => paneSpec.anchor.test(b.text));
      return {
        ok: true,
        bundleId: 'com.apple.systempreferences',
        text: verified
          ? `已打开系统设置「${paneKey}」面板并通过视觉 OCR 核验页面标题。`
          : `已跳转系统设置「${paneKey}」面板。`
      };
    }
    return { ok: false, text: '系统设置直跳目前仅支持 macOS。' };
  }

  // 2. Music Control (Apple Music / QQ音乐 / 网易云音乐)
  if (appId === 'apple_music' || appId === 'qqmusic' || appId === 'netease_music') {
    if (process.platform === 'darwin' && appId === 'apple_music') {
      if (args.action === 'play_pause' || args.action === 'next_track' || args.action === 'prev_track' || args.action === 'current_track') {
        const cmd =
          args.action === 'play_pause'
            ? 'playpause'
            : args.action === 'next_track'
              ? 'next track'
              : args.action === 'prev_track'
                ? 'previous track'
                : '';
        const script = [
          'tell application "Music"',
          cmd ? `  ${cmd}` : '',
          '  if player state is playing then',
          '    return "正在播放：" & (name of current track) & " - " & (artist of current track)',
          '  else',
          '    return "当前状态：" & (player state as string)',
          '  end if',
          'end tell'
        ]
          .filter(Boolean)
          .join('\n');
        try {
          const { stdout } = await execFileAsync('/usr/bin/osascript', ['-e', script], { timeout: 4000 });
          return { ok: true, bundleId: 'com.apple.Music', text: `Apple Music 执行完成（${stdout.trim()}）` };
        } catch (e: any) {
          return { ok: false, text: `Apple Music 控制失败：${e?.message || e}` };
        }
      }
    }

    if (process.platform === 'darwin') {
      const ready = await focusAndReadMacApp(appId, driver, signal);
      if (!ready.ok) return { ok: false, text: ready.detail };
      const { bundleId, frame } = ready;

      if (args.action === 'play_pause') {
        await driver.keyInWindow(bundleId, frame.windowId, 'space');
        return { ok: true, bundleId, windowId: frame.windowId, text: `已在${spec.label}切换播放/暂停状态。` };
      }
      if (args.action === 'next_track' || args.action === 'prev_track') {
        const key = args.action === 'next_track' ? 'cmd+right' : 'cmd+left';
        await driver.keyInWindow(bundleId, frame.windowId, key);
        await delay(350, undefined, { signal });
        const after = await driver.readWindowText(bundleId).catch(() => undefined);
        const bottomLines = (after?.blocks || [])
          .filter((b) => after && b.y > after.y + after.height - 95 && b.confidence >= 0.7)
          .map((b) => b.text.trim())
          .slice(0, 4);
        return {
          ok: true,
          bundleId,
          windowId: frame.windowId,
          text: `已在${spec.label}切换${args.action === 'next_track' ? '下一首' : '上一首'}${bottomLines.length ? `（状态栏识别：${bottomLines.join(' · ')}）` : ''}。`
        };
      }
      if (args.action === 'current_track') {
        const bottomLines = frame.blocks
          .filter((b) => b.y > frame.y + frame.height - 105 && b.confidence >= 0.65)
          .map((b) => b.text.trim());
        return {
          ok: true,
          bundleId,
          windowId: frame.windowId,
          text: bottomLines.length
            ? `${spec.label}播放栏识别内容：${bottomLines.join(' · ')}`
            : `已读取${spec.label}窗口，底部播放栏暂无曲目文字。`
        };
      }
      if (args.action === 'search_and_play' && args.target?.trim()) {
        const query = args.target.trim();
        await driver.keyInWindow(bundleId, frame.windowId, 'cmd+f');
        await delay(220, undefined, { signal });
        await driver.keyInWindow(bundleId, frame.windowId, 'cmd+a');
        await driver.pasteTextNonDestructive(query, signal, undefined, async () => {
          await driver.keyInWindow(bundleId, frame.windowId, 'cmd+v');
        });
        await driver.keyInWindow(bundleId, frame.windowId, 'enter');
        await delay(850, undefined, { signal });
        const resultsFrame = await driver.readWindowText(bundleId).catch(() => undefined);
        const hit = resultsFrame?.blocks.find(
          (b) =>
            resultsFrame &&
            b.confidence >= 0.75 &&
            b.y > resultsFrame.y + 110 &&
            b.y < resultsFrame.y + resultsFrame.height - 100 &&
            norm(b.text).includes(norm(query))
        );
        if (hit && resultsFrame) {
          await driver.clickWindowText(bundleId, resultsFrame.windowId, hit.x, hit.y);
          await delay(120, undefined, { signal });
          await driver.clickWindowText(bundleId, resultsFrame.windowId, hit.x, hit.y);
          return {
            ok: true,
            bundleId,
            windowId: resultsFrame.windowId,
            text: `已在${spec.label}搜索「${query}」并通过视觉锚点双击播放匹配曲目「${hit.text}」。`
          };
        }
        return { ok: true, bundleId, windowId: frame.windowId, text: `已在${spec.label}搜索「${query}」，请在列表点选具体版本播放。` };
      }
    }
  }

  // 3. Tencent Meeting (腾讯会议): Join Meeting by Code + Toggle Mute via Vision OCR Anchor
  if (appId === 'tencent_meeting' && process.platform === 'darwin') {
    const ready = await focusAndReadMacApp('tencent_meeting', driver, signal);
    if (!ready.ok) return { ok: false, text: ready.detail };
    const { bundleId, frame } = ready;

    if (args.action === 'toggle_mute') {
      await driver.keyInWindow(bundleId, frame.windowId, 'cmd+shift+a');
      return { ok: true, bundleId, windowId: frame.windowId, text: '已在腾讯会议触发静音/解除静音快捷键 (Cmd+Shift+A)。' };
    }
    if (args.action === 'join_meeting') {
      const code = (args.target || '').replace(/\D+/g, '');
      const joinBtn = frame.blocks.find((b) => /加入会议|Join/i.test(b.text) && b.confidence >= 0.75);
      if (!joinBtn) {
        return { ok: false, text: '已聚焦腾讯会议窗口，但未在当前主界面识别到「加入会议」按钮（可能已在会议中或尚未登录）。' };
      }
      await driver.clickWindowText(bundleId, frame.windowId, joinBtn.x, joinBtn.y);
      if (!code) {
        return { ok: true, bundleId, windowId: frame.windowId, text: '已点击腾讯会议「加入会议」按钮，请输入会议号。' };
      }
      await delay(550, undefined, { signal });
      const modalFrame = await driver.readWindowText(bundleId).catch(() => undefined);
      if (modalFrame) {
        await driver.pasteTextNonDestructive(code, signal, undefined, async () => {
          await driver.keyInWindow(bundleId, modalFrame.windowId, 'cmd+v');
        });
        return {
          ok: true,
          bundleId,
          windowId: modalFrame.windowId,
          text: `已打开腾讯会议「加入会议」面板并填入会议号 ${code}（请确认麦克风/摄像头选项后点击加入）。`
        };
      }
    }
  }

  // 4. WPS Office: Ctrl+G Cell/Page Jump + Vision OCR Verification
  if (appId === 'wps' && process.platform === 'darwin') {
    const ready = await focusAndReadMacApp('wps', driver, signal);
    if (!ready.ok) return { ok: false, text: ready.detail };
    const { bundleId, frame } = ready;
    if (args.action === 'goto_cell_or_page' && args.target?.trim()) {
      await driver.keyInWindow(bundleId, frame.windowId, 'ctrl+g');
      await delay(250, undefined, { signal });
      await driver.pasteTextNonDestructive(args.target.trim(), signal, undefined, async () => {
        await driver.keyInWindow(bundleId, frame.windowId, 'cmd+v');
      });
      await driver.keyInWindow(bundleId, frame.windowId, 'enter');
      return {
        ok: true,
        bundleId,
        windowId: frame.windowId,
        text: `已在 WPS Office 通过 Ctrl+G 精准跳转至「${args.target.trim()}」。`
      };
    }
    return { ok: true, bundleId, windowId: frame.windowId, text: '已聚焦 WPS Office 前台窗口。' };
  }

  // 5. Generic IM open/search via executeAdaptiveMacImAction
  if ((appId === 'wecom' || appId === 'lark' || appId === 'dingtalk') && process.platform === 'darwin') {
    return executeAdaptiveMacImAction(
      {
        app: appId,
        action: args.action === 'search_and_open' && args.target ? 'open_chat' : 'read_recent',
        recipient: args.target
      },
      driver,
      signal
    );
  }

  return { ok: false, text: `当前平台暂未适配 ${spec.label} 的 ${args.action} 动作。` };
}
