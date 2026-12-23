import { desktopPermissionNotice, type DesktopPermissionIssue } from '../../shared/desktopAccess';
import { checkDesktopAccess } from './desktopAccess';
import { setTimeout as delay } from 'node:timers/promises';
import * as path from 'node:path';
import type { WeChatDispatch, WeChatFileDispatch } from '../../shared/imDispatch';
import type { OcrTextBlock, OSDriver, WindowText } from '../drivers/osDriver';
import { deliveryRequirements, forbidsImDispatch, looksLikeAttachment } from './imIntent';
import { attachmentVersion, countOutgoing, draftEvidence, exactDraft, exactFileDraft, inDraftRegion } from './imEvidence';

export type { WeChatDispatch, WeChatFileDispatch } from '../../shared/imDispatch';

const bundle = 'com.tencent.xinWeChat';
const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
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

type DispatchProof = Pick<WeChatDispatch, 'windowId' | 'previousCount' | 'heading'>;

// Direct single-step WeChat instruction parser supporting natural everyday phrasings.
// Multi-step/compound or file-sending requests return undefined so the LLM orchestrator handles them via `im_messenger`.
export function parseWeChatMessage(prompt: string): WeChatMessage | undefined {
  const request = prompt.trim();
  if (
    !request || forbidsImDispatch(request) || deliveryRequirements(request).length > 1 ||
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

  if (!quoted && !spokenVerb && body && looksLikeAttachment(body.trim())) return;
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
  if (frame.searchFocused || (frame.primaryWindowId ?? frame.windowId) !== frame.windowId) return;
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

  if (buttons.length > 1) return;
  const send = buttons[0];
  if (send && send.x - left < 130) return;
  if (!send && (frame.width < 480 || frame.height < 340 || frame.x + frame.width - left < 180)) return;
  const region = {
    left: left - (send ? 4 : 6),
    right: frame.x + frame.width - (send ? 18 : 16),
    top: send ? send.y - 95 : frame.y + frame.height - 104,
    bottom: (send ? send.y : frame.y + frame.height) - 14
  };
  const drafts = frame.blocks.filter((block) => {
    if (!inDraftRegion(block, region)) return false;
    if (block.y < region.top + 25 && isOcrToolbarOrIconNoise(block)) return false;
    return !/^(?:按\s*enter\s*发送|输入消息|请输入消息)$/iu.test(block.text.trim());
  });
  return {
    heading,
    send,
    drafts,
    editor: {
      x: Math.round(left + (send ? 20 : 28)),
      y: Math.round(send ? send.y - 60 : frame.y + frame.height - 56)
    },
    editorTop: region.top,
    region
  };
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
  Partial<Pick<OSDriver, 'pressVerifiedWindowEnter' | 'pasteVerifiedWindow' | 'pasteFilesNonDestructive' | 'checkPermissions'>>;

export interface SendResult {
  desktopPermission?: DesktopPermissionIssue;
  status: 'sent' | 'blocked' | 'uncertain';
  detail: string;
  candidates?: string[];
  fileVerified?: boolean;
}

export async function openVerifiedWeChatConversation(
  recipient: string,
  driver: Driver,
  signal: AbortSignal,
  markRead?: () => void,
  targetValid?: () => boolean
): Promise<
  | {
      ok: true;
      first: WindowText;
      frame: WindowText;
      view: NonNullable<ReturnType<typeof conversation>>;
    }
  | { ok: false; detail: string; candidates?: string[]; desktopPermission?: DesktopPermissionIssue }
> {
  const issue = await checkDesktopAccess(driver);
  signal.throwIfAborted();
  if (issue) return { ok: false, detail: desktopPermissionNotice(issue) + '完成授权后请返回原任务继续。', desktopPermission: issue };
  const changed = { ok: false as const, detail: '联系人备注已变化，未填写消息。' };
  if (targetValid && !targetValid()) return changed;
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
  if (targetValid && !targetValid()) return changed;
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

interface SendPartOptions {
  recipient: string;
  content: string;
  filePath?: string;
  prior?: DispatchProof;
  prepared?: WeChatDispatch;
  beforePaste?: (draft: WeChatDispatch) => void;
  // A caption must remain in the original chat, even when the file succeeded.
  boundTo?: DispatchProof;
  approve?: () => Promise<boolean>;
  markRead?: () => void;
  targetValid?: () => boolean;
  beforeDispatch: (proof: DispatchProof) => void;
  forceOverwriteDraft?: boolean;
}

function boundConversation(frame: WindowText, recipient: string, proof: Pick<DispatchProof, 'windowId' | 'heading'>) {
  if (frame.windowId !== proof.windowId) return;
  const view = conversation(frame, recipient);
  if (!view || (proof.heading !== undefined && view.heading.text !== proof.heading)) return;
  return view;
}

async function sendWeChatPart(
  options: SendPartOptions,
  driver: Driver,
  signal: AbortSignal
): Promise<SendResult> {
  const { recipient, content, filePath, prior, boundTo, prepared } = options;
  const blocked = (detail: string, candidates?: string[]): SendResult => ({
    status: 'blocked',
    detail,
    candidates
  });
  const uncertain: SendResult = {
    status: 'uncertain',
    detail: `微信${filePath ? '文件' : '消息'}发送结果尚未核实。请先核对原会话里的新消息，再决定下一步。`
  };
  const sent: SendResult = {
    status: 'sent',
    detail: `已在微信向「${recipient}」发送${filePath ? '本地文件' : ''}「${content}」，并核对了新消息。`
  };
  const read = async () => {
    signal.throwIfAborted();
    const frame = await driver.readWindowText(bundle);
    signal.throwIfAborted();
    if (frame) options.markRead?.();
    return frame;
  };
  const poll = async <T>(check: (frame: WindowText) => T | undefined) => {
    const deadline = Date.now() + 3900;
    do {
      const frame = await read();
      if (frame) {
        const value = check(frame);
        if (value !== undefined) return value;
      }
      await delay(125, undefined, { signal });
    } while (Date.now() < deadline);
  };

  const outgoing = (frame: WindowText, top: number) => countOutgoing(frame, top, content, Boolean(filePath));
  const verify = async (proof: DispatchProof) => {
    if (!Number.isSafeInteger(proof.previousCount) || proof.previousCount < 0) return uncertain;
    let seen = false;
    const result = await poll((frame) => {
      const view = boundConversation(frame, recipient, proof);
      if (!view) return uncertain;
      const fresh =
        !view.drafts.length &&
        outgoing(frame, view.editorTop) === proof.previousCount + 1;
      if (seen && fresh) return sent;
      seen = fresh;
    });
    return result ?? uncertain;
  };

  let dispatched = Boolean(prior);
  let writeBlocked: SendResult | undefined;
  const checkWrite = async (draft = false): Promise<SendResult | undefined> => {
    const issue = await checkDesktopAccess(driver);
    signal.throwIfAborted();
    const suffix = draft ? '未点击发送，请先核对微信中的草稿。' : '未发送。';
    if (issue) return { ...blocked(desktopPermissionNotice(issue) + suffix), desktopPermission: issue };
    if (options.targetValid && !options.targetValid()) return blocked('联系人备注已变化。' + suffix);
  };
  try {
    signal.throwIfAborted();
    if (prior) {
      const issue = await checkDesktopAccess(driver);
      signal.throwIfAborted();
      if (issue) return { ...uncertain, desktopPermission: issue,
        detail: desktopPermissionNotice(issue) + '继续时只核对原发送记录，不会重发。' };
      await driver.focusMacBundle(bundle);
      return await verify(prior);
    }

    const identity = filePath && attachmentVersion(filePath);
    if (filePath && !identity) return blocked(`无法读取要发送的本地文件：${filePath}`);
    if (!recipient.trim() || !content.trim()) return blocked('请提供收件人和完整的发送内容。');

    let frame: WindowText;
    if (prepared) {
      if (filePath || prepared.recipient !== recipient || prepared.text !== content ||
          typeof prepared.heading !== 'string' || !prepared.heading ||
          !Number.isSafeInteger(prepared.previousCount) || prepared.previousCount < 0) {
        return blocked('原微信草稿记录与任务不一致，未发送。');
      }
      const issue = await checkWrite(true);
      if (issue) return issue;
      await driver.focusMacBundle(bundle);
      const current = await read();
      const view = current && boundConversation(current, recipient, prepared);
      if (!current || !view) return blocked('原微信草稿窗口或联系人已变化，未发送。');
      const count = outgoing(current, view.editorTop);
      if (!view.drafts.length && count === prepared.previousCount + 1) {
        const result = await verify(prepared);
        if (result.status !== 'sent') return result;
        return { status: 'sent', detail: `已核实「${recipient}」会话中有符合原草稿的新消息，本次没有再次发送。` };
      }
      if (count !== prepared.previousCount || !exactDraft(view.drafts, content))
        return blocked('原微信草稿或会话记录已变化，未重新粘贴或发送。请在微信中核对。');
      if (!options.approve)
        return blocked('已保留微信中的原草稿。请在微信中确认发送，或在「权限与安全」开启逐条确认后继续。');
      frame = current;
    } else if (boundTo) {
      const current = await read();
      if (!current || !boundConversation(current, recipient, boundTo)) {
        return blocked('微信会话已变化，未填写附言。');
      }
      frame = current;
    } else {
      const opened = await openVerifiedWeChatConversation(recipient, driver, signal, options.markRead, options.targetValid);
      if (!opened.ok) return { ...blocked(opened.detail, opened.candidates), desktopPermission: opened.desktopPermission };
      frame = opened.frame;
    }

    let initial = conversation(frame, recipient);
    if (!initial) return blocked('微信会话未能核实。');
    if (!prepared && initial.drafts.length && !options.forceOverwriteDraft) {
      return blocked(`「${recipient}」会话输入框里已有未发送草稿。请先处理现有草稿后再试。`);
    }

    const target = { windowId: frame.windowId, heading: initial.heading.text };
    const { windowId } = target;
    let baseline = outgoing(frame, initial.editorTop);
    if (filePath && options.approve) {
      if (!(await options.approve())) return blocked('已取消发送，未粘贴文件。');
      const issue = await checkWrite();
      if (issue) return issue;
      await driver.focusMacBundle(bundle);
      const current = await read();
      initial = current && boundConversation(current, recipient, target);
      if (!current || !initial || initial.drafts.length || attachmentVersion(filePath) !== identity ||
          outgoing(current, initial.editorTop) !== baseline) {
        return blocked('确认期间微信会话、草稿或文件已变化，未粘贴文件。');
      }
    }
    const paste = async () => {
      writeBlocked = await checkWrite();
      if (writeBlocked) throw new Error(writeBlocked.detail);
      const current = await read();
      const view = current && boundConversation(current, recipient, target);
      if (!current || !view || (view.drafts.length && !options.forceOverwriteDraft) ||
          (filePath && attachmentVersion(filePath) !== identity)) {
        throw new Error('粘贴前微信目标、草稿或文件已变化。');
      }
      if (options.targetValid && !options.targetValid()) {
        writeBlocked = blocked('联系人备注已变化，未粘贴消息。');
        throw new Error(writeBlocked.detail);
      }
      if (filePath) {
        // Some clients send on paste. Persist the baseline before the first
        // possible external effect, including when the driver loses connection.
        if (outgoing(current, view.editorTop) !== baseline) {
          throw new Error('粘贴前会话记录已变化。');
        }
        options.beforeDispatch({ ...target, previousCount: baseline });
        dispatched = true;
        signal.throwIfAborted();
      }
      if (!filePath && options.beforePaste) {
        if (outgoing(current, view.editorTop) !== baseline) throw new Error('粘贴前会话记录已变化。');
        options.beforePaste({ ...target, recipient, text: content, previousCount: baseline });
        signal.throwIfAborted();
      }
      const pasted = driver.pasteVerifiedWindow
        ? await driver.pasteVerifiedWindow(
            bundle,
            windowId,
            view.heading,
            draftEvidence(current, view.region),
            filePath ? { filePath } : { text: content }
          )
        : await driver.keyInWindow(bundle, windowId, 'cmd+v');
      if (!pasted) throw new Error('微信窗口或剪贴板已变化。');
    };

    if (!prepared) {
      if (!(await driver.clickWindowText(bundle, windowId, initial.editor.x, initial.editor.y))) {
        return blocked('未能聚焦微信输入框。');
      }
      if (initial.drafts.length && options.forceOverwriteDraft &&
          !(await driver.keyInWindow(bundle, windowId, 'cmd+a'))) {
        return blocked('未能选中原有草稿。');
      }
      if (filePath) {
        if (!driver.pasteFilesNonDestructive) return blocked('当前驱动不支持文件粘贴。');
        await driver.pasteFilesNonDestructive([filePath], signal, paste);
      } else {
        await driver.pasteTextNonDestructive(content, signal, undefined, paste);
      }
    }

    const checkDraft = (current: WindowText) => {
      const view = boundConversation(current, recipient, target);
      if (!view) return null;
      if (filePath && outgoing(current, view.editorTop) > baseline) return null;
      const matched = filePath ? exactFileDraft(view.drafts, content) : exactDraft(view.drafts, content);
      return matched ? { frame: current, view } : undefined;
    };
    let draft = await poll(checkDraft);
    if (filePath) {
      if (!dispatched) return uncertain;
      if (draft === undefined) return uncertain;
      if (draft) {
        await delay(125, undefined, { signal });
        const latest = await read();
        draft = latest && checkDraft(latest);
      }
      if (!draft) return await verify({ ...target, previousCount: baseline });
    }
    if (!draft) return blocked('未能核实完整的微信草稿，已停止发送。');
    if (options.beforePaste && outgoing(draft.frame, draft.view.editorTop) !== baseline) {
      return blocked('微信草稿对应的会话记录有变化，未点击发送。');
    }
    if (!filePath && options.approve) {
      baseline = Math.max(baseline, outgoing(draft.frame, draft.view.editorTop));
      if (!(await options.approve())) {
        return blocked('草稿已保留在微信输入框，未发送。');
      }
      const issue = await checkWrite(true);
      if (issue) return issue;
      await driver.focusMacBundle(bundle);
      const current = await read();
      draft = current && checkDraft(current);
      if (!draft || outgoing(draft.frame, draft.view.editorTop) !== baseline) {
        return blocked('确认期间微信收件人、窗口、记录或草稿已变化。');
      }
    }

    const { view } = draft;
    const anchors = [view.heading, ...view.drafts];
    if (view.send) anchors.push(view.send);
    if (anchors.length > 32 || (!view.send && !driver.pressVerifiedWindowEnter)) {
      return blocked('当前驱动无法逐行核对发送内容，请在微信中手动确认。');
    }
    if (filePath && attachmentVersion(filePath) !== identity) return blocked('待发送文件已变化，请重新选择。');

    signal.throwIfAborted();
    const proof = {
      ...target,
      previousCount: Math.max(baseline, outgoing(draft.frame, view.editorTop))
    };
    const evidence = draftEvidence(draft.frame, view.region);
    if (!dispatched) options.beforeDispatch(proof);
    dispatched = true;
    signal.throwIfAborted();
    const issued = view.send
      ? await driver.clickVerifiedWindowText(bundle, windowId, anchors, evidence)
      : await driver.pressVerifiedWindowEnter?.(bundle, windowId, anchors, evidence);
    return issued ? await verify(proof) : uncertain;
  } catch {
    if (dispatched) return uncertain;
    signal.throwIfAborted();
    return writeBlocked ?? blocked('微信窗口连接中断或发送目标已变化，未发送。');
  }
}

export async function sendWeChatMessage(
  message: WeChatMessage,
  driver: Driver,
  signal: AbortSignal,
  options: {
    prior?: WeChatDispatch;
    prepared?: WeChatDispatch;
    beforePaste?: (draft: WeChatDispatch) => void;
    approve?: () => Promise<boolean>;
    markRead?: () => void;
    targetValid?: () => boolean;
    beforeDispatch: (dispatch: WeChatDispatch) => void;
    forceOverwriteDraft?: boolean;
  }
): Promise<SendResult> {
  const { prior } = options;
  if (prior && (prior.recipient !== message.recipient || prior.text !== message.text)) {
    return { status: 'uncertain', detail: '原发送记录与当前消息不一致，未再次发送。' };
  }
  return sendWeChatPart({
    ...options,
    recipient: message.recipient,
    content: message.text,
    beforeDispatch: (proof) => options.beforeDispatch({ ...message, ...proof })
  }, driver, signal);
}

export async function sendWeChatFileMac(
  params: { recipient: string; filePath: string; caption?: string },
  driver: Driver,
  signal: AbortSignal,
  approve?: () => Promise<boolean>,
  beforeDispatch?: (dispatch: WeChatFileDispatch) => void,
  prior?: WeChatFileDispatch
): Promise<SendResult> {
  const recipient = params.recipient;
  const filePath = path.resolve(params.filePath);
  const caption = params.caption?.trim() || undefined;
  if (prior && (prior.recipient !== recipient || prior.filePath !== filePath || prior.caption !== caption)) {
    return { status: 'uncertain', detail: '原发送记录与当前文件不一致，未再次发送。' };
  }
  let fileDispatch = prior;
  const file = await sendWeChatPart({
    recipient,
    filePath,
    content: path.basename(filePath),
    approve,
    prior,
    beforeDispatch: (proof) => {
      fileDispatch = { recipient, filePath, caption, ...proof };
      beforeDispatch?.(fileDispatch);
    }
  }, driver, signal);
  if (file.status !== 'sent' || !fileDispatch) return file;
  if (!caption) return { ...file, fileVerified: true };

  const incomplete = (reason: string): SendResult => ({
    status: 'uncertain',
    fileVerified: true,
    detail: `${file.detail}附言尚未核实。${reason}请勿重复发送文件。`
  });
  const saved = fileDispatch;
  const previous = saved.captionDispatch;
  if (prior && (!previous || previous.recipient !== recipient || previous.text !== caption ||
      previous.windowId !== saved.windowId || previous.heading !== saved.heading)) {
    return incomplete('没有与原会话相符的附言发送记录。');
  }
  try {
    const result = await sendWeChatPart({
      recipient,
      content: caption,
      prior: previous,
      boundTo: saved,
      beforeDispatch: (proof) => beforeDispatch?.({
        ...saved, captionDispatch: { recipient, text: caption, ...proof }
      })
    }, driver, signal);
    if (result.status !== 'sent') return incomplete(result.detail);
    return { status: 'sent', fileVerified: true, detail: `${file.detail}已核对附言「${caption}」。` };
  } catch {
    return incomplete('核对附言时中断。');
  }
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
