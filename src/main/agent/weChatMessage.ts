import { setTimeout as delay } from 'node:timers/promises';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { OcrTextBlock, OSDriver, WindowText } from '../drivers/osDriver';

const bundle = 'com.tencent.xinWeChat';
const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
const messageText = (value: string) => normalize(value).replace(/\s+/g, '');
const looseMessageText = (value: string) => messageText(value).replace(/[\p{P}\p{S}]+/gu, '');

const TOOLBAR_PLACEHOLDER_TEXTS = new Set([
  '发送',
  '发送(s)',
  'send',
  '按enter发送',
  '输入消息',
  '请输入消息'
]);

/**
 * Filter out macOS WeChat 4.x input-box toolbar icon artifacts misread by Apple Vision OCR
 * (e.g. smiley/folder/scissors/clock/call icons OCR'd as "⑦", "☺", "○", "0", "Q", "✂", etc.)
 * so an empty WeChat input box is NEVER misclassified as having an unsent user draft!
 */
export function isOcrToolbarOrIconNoise(block: OcrTextBlock): boolean {
  const raw = block.text.trim();
  if (!raw) return true;
  const normText = normalize(raw);
  if (TOOLBAR_PLACEHOLDER_TEXTS.has(normText)) return true;
  // Pure symbols, punctuation, circled numbers (①-⑳ = \p{No}), or emojis
  if (/^[\p{S}\p{P}\p{No}\s]+$/u.test(raw)) return true;
  // Isolated single non-CJK character at low/medium confidence (e.g. icon misread as "O", "C", "Q", "v", "0")
  if ([...raw].length === 1 && !/[\p{Script=Han}]/u.test(raw) && block.confidence < 0.88) return true;
  // Compact icon glyph clusters (<=2 non-CJK chars in tiny <=26px bounding box, e.g. smiley/folder/scissors toolbar icons)
  if ([...raw].length <= 2 && !/[\p{Script=Han}]/u.test(raw) && block.w <= 26 && block.h <= 26 && block.confidence < 0.92) {
    return true;
  }
  return false;
}

export interface WeChatMessage {
  recipient: string;
  text: string;
}

export interface WeChatDispatch extends WeChatMessage {
  windowId: number;
  previousCount: number;
}

// Direct single-step WeChat instruction parser supporting natural everyday phrasings.
// Multi-step/compound or file-sending requests return undefined so the LLM orchestrator handles them via `im_messenger`.
export function parseWeChatMessage(prompt: string): WeChatMessage | undefined {
  const request = prompt.trim();
  if (
    !request ||
    /(?:如果|假如|若是|先帮我|顺便|同时|并且.*(?:创建|打开|查询|搜索|导出)|把.*(?:文件|图片|表格|文档|报告|截图)|刚才|上一条|上面)/.test(
      request
    )
  ) {
    return;
  }

  // Direct conversational question pattern: e.g. "在微信上帮我问一下 静静，今天几点下班" / "微信问下张三在不在"
  const directAsk =
    /^(?:请|麻烦)?\s*(?:你)?\s*(?:帮我)?\s*(?:打开|切换到|去|在|用|通过)?\s*(?:微信|wechat)(?:\s*app|\s*客户端|\s*应用)?(?:中|里|上)?\s*[,，]?\s*(?:请|麻烦)?\s*(?:你)?\s*(?:帮我)?\s*问(?:一下|下|问)?\s*([\p{L}\p{N}_.· -]{1,24}?)\s*(?:[,，:：]\s*|\s+)([^\r\n]+)$/iu.exec(
      request
    );
  if (directAsk) {
    const askRecipient = directAsk[1].trim();
    const askClause = directAsk[2].trim().replace(/[。.!！]+$/, '');
    if (askRecipient && !/、|群发|所有人/.test(askRecipient) && askClause && [...askClause].length <= 360) {
      const qText = /[？?]$/.test(askClause) ? askClause : `${askClause}？`;
      return { recipient: askRecipient, text: qText };
    }
  }

  // Direct conversational tell/say pattern without "发": e.g. "在微信上给杨鹏程说，杨总，前程似锦" / "微信告诉老王我到了"
  const directTell =
    /^(?:请|麻烦)?\s*(?:你)?\s*(?:帮我)?\s*(?:打开|切换到|去|在|用|通过)?\s*(?:微信|wechat)(?:\s*app|\s*客户端|\s*应用)?(?:中|里|上)?\s*[,，]?\s*(?:请|麻烦)?\s*(?:你)?\s*(?:帮我)?\s*(?:给|向|跟|对)\s*([\p{L}\p{N}_.· -]{1,24}?)\s*(?:说|讲|转告|留言|带句话)\s*(?:[,，:：]\s*|\s+)([^\r\n]+)$/iu.exec(
      request
    );
  if (directTell) {
    const tellRecipient = directTell[1].trim();
    const tellBody = directTell[2].trim().replace(/^[“"「『'](.+)[”"」』']$/, '$1');
    if (tellRecipient && !/、|群发|所有人/.test(tellRecipient) && tellBody && [...tellBody].length <= 360) {
      return { recipient: tellRecipient, text: tellBody };
    }
  }

  const match =
    /^(?:请|麻烦)?\s*(?:你)?\s*(?:帮我)?\s*(?:打开|切换到|去|在|用|通过)?\s*(?:微信|wechat)(?:\s*app|\s*客户端|\s*应用)?(?:中|里|上)?\s*[,，]?\s*(?:帮我)?\s*(?:给|向|找|对)\s*([\p{L}\p{N}_.· -]{1,32}?)\s*(?:发送|发|回|带)(?:(?:一)?(?:条(?:微信|消息)?|句(?:话)?|个(?:消息|微信|话)?)|消息|微信|话)?(.*)$/iu.exec(
      request
    ) ??
    /^(?:请|麻烦)?\s*(?:你)?\s*(?:帮我)?\s*(?:给|向|找)\s*([\p{L}\p{N}_.· -]{1,32}?)\s*(?:发送|发|回)(?:(?:一)?(?:条|句|个))?微信(?:消息)?(.*)$/iu.exec(
      request
    );
  if (!match) return;

  const recipient = match[1].trim();
  if (!recipient || /、|群发|所有人/.test(recipient)) return;

  const rawRest = match[2] ?? '';
  const rest = rawRest.trim();
  if (!rest) return;

  const quoted = /^(?:[,，:：]\s*)?(?:“([^”]+)”|「([^」]+)」|『([^』]+)』|"([^"]+)"|'([^']+)')[。.!！]?$/.exec(
    rest
  );
  const question = /^(?:[,，:：]\s*)?问(?:问)?(?:她|他|对方)(?:一下)?\s*([^；;\r\n]+?)[？?。.]?$/.exec(
    rest
  );
  const literalColon = /^[:：]\s*([^\r\n]+)$/.exec(rest);
  const spokenVerb = /^(?:[,，]\s*)?(?:说|告诉(?:他|她|对方)?|跟(?:他|她)说|通知(?:他|她)?|提醒(?:他|她)?)\s*[:：,，]?\s*([^\r\n]+)$/.exec(
    rest
  );
  const spacedDirect = /^(?:[,，]\s*|\s+)([^\r\n]+)$/.exec(rawRest);

  let body: string | undefined;
  if (question) {
    const qBody = question[1].trim();
    body = `你${qBody.replace(/^你/, '')}？`;
  } else {
    body =
      quoted?.slice(1).find(Boolean) ??
      literalColon?.[1] ??
      spokenVerb?.[1] ??
      spacedDirect?.[1];
  }

  if (!body?.trim() || [...body].length > 360 || /[\r\n\u0000-\u001f]/.test(body)) return;
  return { recipient, text: body.trim() };
}

function atText(block: OcrTextBlock, text: string, minConf = 0.82): boolean {
  return block.confidence >= minConf && normalize(block.text) === normalize(text);
}

function matchesHeaderTitle(block: OcrTextBlock, recipient: string): boolean {
  if (block.confidence < 0.8) return false;
  const rawNorm = normalize(block.text);
  const wanted = normalize(recipient);
  if (rawNorm === wanted) return true;
  // Match WeChat group titles with member counts like "研发群 (28)" or decorative emojis / mute / pin badges
  const stripDecorations = (val: string) =>
    val
      .replace(/\s*[（(]\d+[)）]\s*$/, '')
      .replace(/^[\s\p{Extended_Pictographic}\uFE0F\u200D🔕⭐️📌]+/gu, '')
      .replace(/[\s\p{Extended_Pictographic}\uFE0F\u200D🔕⭐️📌]+$/gu, '')
      .trim();
  const strippedRaw = stripDecorations(rawNorm);
  const strippedWanted = stripDecorations(wanted);
  return Boolean(strippedRaw && strippedRaw === strippedWanted);
}

const otherSearchSections = new Set([
  '聊天记录',
  '聊天消息',
  '消息',
  '小程序',
  '公众号',
  '视频号',
  '文章',
  '网页',
  '功能',
  '搜索网络结果',
  '搜一搜',
  '网络搜索',
  '搜索结果'
]);
const contactSearchSections = new Set([
  '联系人',
  '通讯录',
  '好友',
  '群聊',
  '最匹配',
  '最佳匹配',
  '最近使用',
  '最近聊天'
]);

function findRecipientRows(
  surface: WindowText,
  recipient: string,
  options?: { inlineLeftSidebarOnly?: boolean }
) {
  const maxX = options?.inlineLeftSidebarOnly
    ? surface.x + Math.min(370, surface.width * 0.45)
    : Infinity;
  const minY = options?.inlineLeftSidebarOnly ? surface.y + 66 : -Infinity;

  const candidateBlocks = surface.blocks.filter((b) => b.x <= maxX && b.y >= minY);
  const headings = candidateBlocks.filter(
    (block) =>
      block.confidence >= 0.8 &&
      (otherSearchSections.has(normalize(block.text)) ||
        contactSearchSections.has(normalize(block.text)))
  );
  const systemChat = normalize(recipient) === '文件传输助手';

  const inAllowedSection = (block: OcrTextBlock) => {
    const previousHeading = headings
      .filter((heading) => heading.y + 3 < block.y)
      .sort((a, b) => b.y - a.y)[0];
    const section = normalize(previousHeading?.text ?? '');
    return systemChat ? section === '功能' || !section : !otherSearchSections.has(section);
  };

  const exactHits = candidateBlocks.filter(
    (block) => matchesHeaderTitle(block, recipient) && inAllowedSection(block)
  );

  const wanted = normalize(recipient);
  const inContactSection = (block: OcrTextBlock) => {
    const previousHeading = headings
      .filter((heading) => heading.y + 3 < block.y)
      .sort((a, b) => b.y - a.y)[0];
    return Boolean(previousHeading && contactSearchSections.has(normalize(previousHeading.text)));
  };
  const partialSuggestions =
    exactHits.length === 0
      ? [
          ...new Set(
            candidateBlocks
              .filter((b) => {
                if (b.confidence < 0.8) return false;
                const bNorm = normalize(b.text);
                if (
                  !bNorm ||
                  bNorm === wanted ||
                  bNorm === '取消' ||
                  bNorm === '搜索' ||
                  otherSearchSections.has(bNorm) ||
                  contactSearchSections.has(bNorm) ||
                  !inAllowedSection(b)
                ) {
                  return false;
                }
                // Include substring matches OR real fuzzy/remark rows rendered directly under Contact/Group search headings!
                return bNorm.includes(wanted) || (inContactSection(b) && b.text.trim().length <= 32);
              })
              .map((b) => b.text.trim())
          )
        ].slice(0, 6)
      : [];

  return { exactHits, partialSuggestions };
}

function conversation(frame: WindowText, recipient: string) {
  if (frame.searchFocused) return;
  const headers = frame.blocks.filter(
    (block) =>
      matchesHeaderTitle(block, recipient) &&
      block.x > frame.x + frame.width * 0.25 &&
      block.x < frame.x + frame.width * 0.84 &&
      block.y > frame.y + 8 &&
      block.y < frame.y + 78
  );
  if (headers.length !== 1) return;
  const heading = headers[0];
  const left = heading.x - heading.w / 2;

  const buttons = frame.blocks.filter(
    (block) =>
      (atText(block, '发送') || atText(block, 'send')) &&
      block.x > frame.x + frame.width * 0.74 &&
      block.x < frame.x + frame.width - 8 &&
      block.y > frame.y + frame.height - 80 &&
      block.y < frame.y + frame.height - 6
  );

  if (buttons.length === 1) {
    const send = buttons[0];
    if (send.x - left < 130) return;
    const editorTop = send.y - 95;
    const drafts = frame.blocks.filter(
      (block) =>
        block.x >= left - 4 &&
        block.x < frame.x + frame.width - 18 &&
        block.y >= editorTop &&
        block.y < send.y - 14 &&
        block.confidence >= 0.5 &&
        !isOcrToolbarOrIconNoise(block)
    );
    return {
      heading,
      send,
      drafts,
      editor: { x: Math.round(left + 20), y: send.y - 60 },
      editorTop
    };
  }

  // Standard macOS WeChat 3.8 / 4.2 layout without a visible "发送" button (press Return to send!)
  // Keep editorTop strictly below the toolbar icon strip (-104px from bottom) and filter icon OCR artifacts like "⑦".
  if (frame.width < 480 || frame.height < 340 || frame.x + frame.width - left < 180) return;
  const editorBottom = frame.y + frame.height - 14;
  const editorTop = frame.y + frame.height - 104;
  const drafts = frame.blocks.filter(
    (block) =>
      block.x >= left - 6 &&
      block.x < frame.x + frame.width - 16 &&
      block.y >= editorTop &&
      block.y < editorBottom &&
      block.confidence >= 0.5 &&
      !isOcrToolbarOrIconNoise(block)
  );
  return {
    heading,
    send: undefined,
    drafts,
    editor: { x: Math.round(left + 28), y: Math.round(frame.y + frame.height - 56) },
    editorTop
  };
}

function outgoingCount(
  frame: WindowText,
  view: NonNullable<ReturnType<typeof conversation>>,
  text: string
) {
  const targetNorm = messageText(text);
  const targetLoose = looseMessageText(text);
  const prefixNorm = targetNorm.slice(0, 18);
  return frame.blocks.filter((block) => {
    if (block.confidence < 0.72) return false;
    const bNorm = messageText(block.text);
    const bLoose = looseMessageText(block.text);
    const matched =
      bNorm === targetNorm ||
      (targetLoose.length >= 2 && bLoose === targetLoose) ||
      (targetNorm.length > 20 && prefixNorm.length >= 8 && bNorm.includes(prefixNorm));
    return (
      matched &&
      block.x + block.w / 2 > frame.x + frame.width * 0.54 &&
      block.y < view.editorTop &&
      block.y > frame.y + 72
    );
  }).length;
}

type Driver = Pick<
  OSDriver,
  | 'focusMacBundle'
  | 'readWindowText'
  | 'keyInWindow'
  | 'clickWindowText'
  | 'clickVerifiedWindowText'
  | 'pasteTextNonDestructive'
> &
  Partial<Pick<OSDriver, 'pressVerifiedWindowEnter' | 'pasteFilesNonDestructive' | 'checkPermissions'>>;

export type SendResult = { status: 'sent' | 'blocked' | 'uncertain'; detail: string; candidates?: string[] };

export async function openVerifiedWeChatConversation(
  recipient: string,
  driver: Driver,
  signal: AbortSignal,
  markRead?: () => void
): Promise<
  | {
      ok: true;
      first: WindowText;
      frame: WindowText;
      view: NonNullable<ReturnType<typeof conversation>>;
    }
  | { ok: false; detail: string; candidates?: string[] }
> {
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
        detail: `当前正在运行的 PetPilot 实例尚未获得 macOS ${missing}授权（注意：若电脑上有多个旧打包版 PetPilot.app，系统设置里的旧开关不会对当前运行程序生效！请打开工作台「设置 → 系统授权」，点击「在访达中定位当前运行的 PetPilot.app」将其拖入系统隐私列表，然后点击「一键重启应用」即可永久生效）。`
      };
    }
  }
  const poll = async <T>(
    check: (frame: WindowText) => T | undefined | Promise<T | undefined>,
    timeoutMs = 3900
  ): Promise<T | undefined> => {
    const deadline = Date.now() + timeoutMs;
    do {
      signal.throwIfAborted();
      const frame = await driver.readWindowText(bundle);
      signal.throwIfAborted();
      if (frame) {
        markRead?.();
        const value = await check(frame);
        if (value !== undefined) return value;
      }
      await delay(125, undefined, { signal });
    } while (Date.now() < deadline);
  };

  try {
    await driver.focusMacBundle(bundle);
  } catch {
    return { ok: false, detail: '未能打开微信，请确认已安装并登录桌面版。' };
  }

  const first = await poll((frame) => frame);
  if (!first) {
    return {
      ok: false,
      detail: '无法读取微信窗口。请确认已登录，并在 macOS 设置中允许 PetPilot 使用辅助功能和屏幕录制。'
    };
  }

  // Fast path: if the target conversation is ALREADY open and active in the right pane!
  const alreadyOpen = conversation(first, recipient);
  if (alreadyOpen) {
    return { ok: true, first, frame: first, view: alreadyOpen };
  }

  const key = (value: 'cmd+f' | 'cmd+a' | 'cmd+v' | 'escape' | 'enter') =>
    driver.keyInWindow(bundle, first.windowId, value);
  const click = (point: { x: number; y: number }) =>
    driver.clickWindowText(bundle, first.windowId, point.x, point.y);
  const paste = async (text: string) =>
    driver.pasteTextNonDestructive(text, signal, undefined, async () => {
      if (!(await key('cmd+v'))) throw new Error('微信的目标窗口已经改变。');
    });

  const searchFocus = (frame: WindowText) =>
    frame.windowId === first.windowId && frame.searchFocused ? true : undefined;
  let focused = first.searchFocused || ((await key('cmd+f')) && (await poll(searchFocus, 950)));
  if (!focused && first.width >= 480 && first.height >= 340) {
    // WeChat 4.x empty search box may not draw a green border or "取消" button until text is entered;
    // click the top-left search box & trigger cmd+f so focus is guaranteed in the search field!
    const frame = await driver.readWindowText(bundle);
    if (
      frame?.windowId === first.windowId &&
      (await click({ x: frame.x + 120, y: frame.y + 34 }))
    ) {
      focused = (await poll(searchFocus, 900)) || (await key('cmd+f'));
    }
  }
  if (!focused) {
    return { ok: false, detail: '未能核实微信搜索框已获得焦点。' };
  }
  if (!(await key('cmd+a'))) {
    return { ok: false, detail: '微信搜索框焦点已改变。' };
  }
  await paste(recipient);

  let previousHit: { windowId: number; hit: OcrTextBlock } | undefined;
  let latestSuggestions: string[] = [];

  const match = await poll(async (frame) => {
    if (frame.windowId !== first.windowId) return { error: '微信窗口已改变。' };

    // 1. Check WeChat 3.8 floating search popup window first
    const popup = await driver.readWindowText(bundle, true);
    const hasFloatingPopup = Boolean(
      popup && popup.primaryWindowId === first.windowId && popup.windowId !== first.windowId
    );

    // Verify searchValue when reliably extracted; on WeChat 4.x pill inputs where input OCR may be empty,
    // allow matching when search overlay or floating popup is visibly active!
    const sv = normalize(frame.searchValue ?? '');
    const wantedNorm = normalize(recipient);
    if (
      frame.searchValue !== undefined &&
      sv.length > 0 &&
      !sv.includes(wantedNorm) &&
      !wantedNorm.includes(sv) &&
      !hasFloatingPopup &&
      !frame.searchFocused
    ) {
      return;
    }
    if (frame.searchValue !== undefined && sv === '' && !hasFloatingPopup && !frame.searchFocused) {
      return;
    }

    let targetWindowId = first.windowId;
    let searchRes: { exactHits: OcrTextBlock[]; partialSuggestions: string[] };

    if (hasFloatingPopup && popup) {
      targetWindowId = popup.windowId;
      searchRes = findRecipientRows(popup, recipient);
    } else {
      // 2. Fallback to WeChat 4.0/4.2 inline left-pane search overlay inside the main window!
      searchRes = findRecipientRows(frame, recipient, { inlineLeftSidebarOnly: true });
    }

    if (searchRes.partialSuggestions.length > 0) {
      latestSuggestions = searchRes.partialSuggestions;
    }

    if (searchRes.exactHits.length > 1) {
      return {
        error: `微信里有多个同名搜索结果（共 ${searchRes.exactHits.length} 项），请先在微信确认具体收件人或提供更精确备注名。`
      };
    }

    const hit = searchRes.exactHits[0];
    const stable =
      hit &&
      previousHit?.windowId === targetWindowId &&
      Math.abs(hit.x - previousHit.hit.x) <= 4 &&
      Math.abs(hit.y - previousHit.hit.y) <= 4;
    previousHit = hit ? { windowId: targetWindowId, hit } : undefined;
    return stable ? previousHit : undefined;
  }, 4200);

  if (!match) {
    if (latestSuggestions.length > 0) {
      return {
        ok: false,
        candidates: latestSuggestions,
        detail: `未找到完全同名的「${recipient}」，但在微信搜索列表中发现相近联系人：${latestSuggestions.map((s, i) => `${i + 1}.「${s}」`).join(' ')}。请告知具体要发给哪一位。`
      };
    }
    return { ok: false, detail: `未能在微信搜索结果里核实唯一的收件人「${recipient}」。` };
  }
  if ('error' in match) return { ok: false, detail: match.error };

  signal.throwIfAborted();
  if (!(await driver.clickWindowText(bundle, match.windowId, match.hit.x, match.hit.y))) {
    return { ok: false, detail: '打开会话前，目标窗口被遮挡或切换。' };
  }

  const current = await poll((frame) => {
    const view = frame.windowId === first.windowId ? conversation(frame, recipient) : undefined;
    return view ? { frame, view } : undefined;
  });
  if (!current) {
    return { ok: false, detail: '没有读到微信会话抬头或聊天输入区，未填写消息。' };
  }

  return { ok: true, first, frame: current.frame, view: current.view };
}

export async function sendWeChatMessage(
  message: WeChatMessage,
  driver: Driver,
  signal: AbortSignal,
  options: {
    prior?: WeChatDispatch;
    approve?: () => Promise<boolean>;
    markRead?: () => void;
    beforeDispatch: (dispatch: WeChatDispatch) => void;
    forceOverwriteDraft?: boolean;
  }
): Promise<SendResult> {
  const blocked = (detail: string, candidates?: string[]): SendResult => ({
    status: 'blocked',
    detail,
    candidates
  });
  const uncertain = {
    status: 'uncertain',
    detail: '微信发送结果尚未核实。请先核对原会话里的新消息，再决定下一步。'
  } as const;
  const sent = {
    status: 'sent',
    detail: `已在微信向「${message.recipient}」发送「${message.text}」，并核对了新消息。`
  } as const;

  const poll = async <T>(
    check: (frame: WindowText) => T | undefined | Promise<T | undefined>,
    timeoutMs = 3900
  ): Promise<T | undefined> => {
    const deadline = Date.now() + timeoutMs;
    do {
      signal.throwIfAborted();
      const frame = await driver.readWindowText(bundle);
      signal.throwIfAborted();
      if (frame) {
        options.markRead?.();
        const value = await check(frame);
        if (value !== undefined) return value;
      }
      await delay(125, undefined, { signal });
    } while (Date.now() < deadline);
  };

  const findReceipt = (dispatch: WeChatDispatch) =>
    poll((frame) => {
      if (frame.windowId !== dispatch.windowId) return;
      const view = conversation(frame, message.recipient);
      if (view && !view.drafts.length && outgoingCount(frame, view, message.text) > dispatch.previousCount) {
        return true;
      }
    });

  let dispatched = Boolean(options.prior);
  try {
    signal.throwIfAborted();
    if (options.prior) {
      try {
        await driver.focusMacBundle(bundle);
      } catch {
        return uncertain;
      }
      return (await findReceipt(options.prior)) ? sent : uncertain;
    }

    const opened = await openVerifiedWeChatConversation(
      message.recipient,
      driver,
      signal,
      options.markRead
    );
    if (!opened.ok) {
      return blocked(opened.detail, opened.candidates);
    }

    const { first, view: initialView } = opened;
    if (initialView.drafts.length && !options.forceOverwriteDraft) {
      return blocked(
        `「${message.recipient}」会话输入框里已有未发送草稿（${initialView.drafts.map((d) => d.text).join(' ').slice(0, 32)}）。为免误覆盖，请先处理现有草稿后再试。`
      );
    }

    const key = (value: 'cmd+f' | 'cmd+a' | 'cmd+v' | 'enter') =>
      driver.keyInWindow(bundle, first.windowId, value);
    const click = (point: { x: number; y: number }) =>
      driver.clickWindowText(bundle, first.windowId, point.x, point.y);
    const paste = async (text: string) =>
      driver.pasteTextNonDestructive(text, signal, undefined, async () => {
        if (!(await key('cmd+v'))) throw new Error('微信的目标窗口已经改变。');
      });

    if (!(await click(initialView.editor))) {
      return blocked('未能聚焦微信消息输入框。');
    }
    if (initialView.drafts.length && options.forceOverwriteDraft) {
      await key('cmd+a');
    }
    await paste(message.text);

    const checkDraft = (frame: WindowText) => {
      const view = frame.windowId === first.windowId ? conversation(frame, message.recipient) : undefined;
      if (!view || view.drafts.length === 0) return;
      const combinedDraft = view.drafts.map((d) => d.text).join('');
      const targetLoose = looseMessageText(message.text);
      const exactSingle =
        view.drafts.length === 1 &&
        view.drafts[0].confidence >= 0.72 &&
        (messageText(view.drafts[0].text) === messageText(message.text) ||
          (targetLoose.length >= 2 && looseMessageText(view.drafts[0].text) === targetLoose));
      const multiLineMatch =
        messageText(combinedDraft) === messageText(message.text) ||
        (targetLoose.length >= 2 && looseMessageText(combinedDraft) === targetLoose) ||
        (message.text.length > 24 &&
          messageText(combinedDraft).includes(messageText(message.text).slice(0, 16)));
      return exactSingle || multiLineMatch ? { frame, view } : undefined;
    };

    let draft = await poll(checkDraft);
    if (!draft) return blocked('已尝试填写，未能核实输入框中的完整消息。');

    if (options.approve) {
      if (!(await options.approve())) {
        return blocked('消息停在微信输入框，等待你决定是否发送。');
      }
      signal.throwIfAborted();
      await driver.focusMacBundle(bundle);
      draft = await poll(checkDraft);
      if (!draft) return blocked('确认期间微信收件人、窗口或草稿已变化。');
    }

    signal.throwIfAborted();
    const dispatch: WeChatDispatch = {
      ...message,
      windowId: first.windowId,
      previousCount: outgoingCount(draft.frame, draft.view, message.text)
    };
    options.beforeDispatch(dispatch);
    dispatched = true;

    let sendOk = false;
    if (draft.view.send) {
      sendOk = await driver.clickVerifiedWindowText(bundle, first.windowId, [
        draft.view.heading,
        draft.view.drafts[0],
        draft.view.send
      ]);
    } else if (driver.pressVerifiedWindowEnter) {
      sendOk = await driver.pressVerifiedWindowEnter(bundle, first.windowId, [
        draft.view.heading,
        draft.view.drafts[0]
      ]);
    } else {
      sendOk = await key('enter');
    }

    if (!sendOk) return uncertain;
    return (await findReceipt(dispatch)) ? sent : uncertain;
  } catch {
    if (dispatched) return uncertain;
    signal.throwIfAborted();
    return blocked('连接微信窗口时中断。请确认窗口可见，再继续。');
  }
}

export async function sendWeChatFileMac(
  params: { recipient: string; filePath: string; caption?: string },
  driver: Driver,
  signal: AbortSignal,
  approve?: () => Promise<boolean>
): Promise<SendResult> {
  const absPath = path.resolve(params.filePath);
  if (!fs.existsSync(absPath)) {
    return { status: 'blocked', detail: `要发送的本地文件不存在：${absPath}` };
  }
  if (!driver.pasteFilesNonDestructive) {
    return { status: 'blocked', detail: '当前系统驱动暂不支持剪贴板文件粘贴。' };
  }

  const opened = await openVerifiedWeChatConversation(params.recipient, driver, signal);
  if (!opened.ok) {
    return { status: 'blocked', detail: opened.detail, candidates: opened.candidates };
  }

  const { first, view } = opened;
  if (!(await driver.clickWindowText(bundle, first.windowId, view.editor.x, view.editor.y))) {
    return { status: 'blocked', detail: '未能聚焦微信输入框以粘贴文件。' };
  }

  await driver.pasteFilesNonDestructive([absPath], signal, async () => {
    if (!(await driver.keyInWindow(bundle, first.windowId, 'cmd+v'))) {
      throw new Error('粘贴文件时微信目标窗口已改变。');
    }
  });

  if (approve) {
    const ok = await approve();
    if (!ok) {
      return {
        status: 'blocked',
        detail: `文件「${path.basename(absPath)}」已粘贴到「${params.recipient}」输入框，等待你手动确认发送。`
      };
    }
    await driver.focusMacBundle(bundle);
  }

  const sentFile = await driver.keyInWindow(bundle, first.windowId, 'enter');
  if (!sentFile) {
    return { status: 'uncertain', detail: '文件发送按键未确认，请检查微信会话窗口。' };
  }

  if (params.caption && params.caption.trim()) {
    await delay(350, undefined, { signal });
    await sendWeChatMessage(
      { recipient: params.recipient, text: params.caption.trim() },
      driver,
      signal,
      { beforeDispatch: () => {} }
    );
  }

  return {
    status: 'sent',
    detail: `已在微信向「${params.recipient}」发送本地文件「${path.basename(absPath)}」${params.caption ? ` 并附言「${params.caption}」` : ''}。`
  };
}

export async function readRecentWeChatMessagesMac(
  recipient: string | undefined,
  driver: Driver,
  signal: AbortSignal
): Promise<{ ok: boolean; text: string }> {
  if (recipient && recipient.trim()) {
    const opened = await openVerifiedWeChatConversation(recipient.trim(), driver, signal);
    if (!opened.ok) return { ok: false, text: opened.detail };
    const { frame, view } = opened;
    const leftEdge = view.heading.x - view.heading.w / 2 - 24;
    const msgBlocks = frame.blocks
      .filter(
        (b) =>
          b.confidence >= 0.65 &&
          b.x >= leftEdge &&
          b.y > frame.y + 72 &&
          b.y < view.editorTop - 8
      )
      .sort((a, b) => (Math.abs(a.y - b.y) > 12 ? a.y - b.y : a.x - b.x));

    const lines = msgBlocks.map((b) => {
      const isOutgoing = b.x + b.w / 2 > frame.x + frame.width * 0.65;
      return `${isOutgoing ? '[我]' : '[对方/群友]'} ${b.text.trim()}`;
    });
    return {
      ok: true,
      text:
        lines.length > 0
          ? `微信会话「${recipient}」当前可见消息（共 ${lines.length} 条）：\n${lines.join('\n')}`
          : `已打开微信会话「${recipient}」，当前可视区域暂无可识别文本消息。`
    };
  }

  try {
    await driver.focusMacBundle(bundle);
  } catch {
    return { ok: false, text: '未能打开微信，请确认已安装并登录。' };
  }
  const frame = await driver.readWindowText(bundle);
  if (!frame) return { ok: false, text: '无法读取微信窗口内容。' };
  const sorted = [...frame.blocks]
    .filter((b) => b.confidence >= 0.65)
    .sort((a, b) => (Math.abs(a.y - b.y) > 12 ? a.y - b.y : a.x - b.x))
    .slice(0, 60);
  return {
    ok: true,
    text: `微信当前窗口文本摘要：\n${sorted.map((b) => b.text).join('\n')}`
  };
}
