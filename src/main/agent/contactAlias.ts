import { randomUUID } from 'node:crypto';
import type { AgentSession, ChatQuickAction, MemoryItem } from '../../shared/types';
import { reconcileMemories } from '../memory/memoryEngine';

export type SupportedImApp = 'wechat' | 'wecom' | 'lark' | 'dingtalk';

export const IM_APP_LABELS: Record<SupportedImApp, string> = {
  wechat: '微信',
  wecom: '企业微信',
  lark: '飞书',
  dingtalk: '钉钉'
};

const norm = (value: string) => value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();

export function stripDecorativeContactText(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/^[\s\p{Extended_Pictographic}\uFE0F\u200D⭐️📌🔕·•-]+/gu, '')
    .replace(/[\s\p{Extended_Pictographic}\uFE0F\u200D⭐️📌🔕]+$/gu, '')
    .replace(/\s*[（(]\d+[)）]\s*$/, '')
    .trim();
}

export function buildContactSubjectKey(app: SupportedImApp | 'any', alias: string): string {
  const safeAlias = norm(alias).replace(/[^\p{L}\p{N}_.-]+/gu, '_').slice(0, 36) || 'unknown';
  return `contact.${app}.${safeAlias}`;
}

export function createContactAliasCandidate(
  app: SupportedImApp,
  alias: string,
  resolvedName: string
): Pick<MemoryItem, 'category' | 'content' | 'subjectKey' | 'confidence'> {
  const cleanAlias = alias.trim();
  const cleanTarget = resolvedName.trim();
  const label = IM_APP_LABELS[app] || '即时通讯';
  return {
    category: 'contact',
    subjectKey: buildContactSubjectKey(app, cleanAlias),
    content: `${label}联系人称呼「${cleanAlias}」对应真实备注「${cleanTarget}」`,
    confidence: 1
  };
}

export function saveContactAliasToMemories(
  existing: MemoryItem[],
  app: SupportedImApp,
  alias: string,
  resolvedName: string,
  sessionId = 'contact-disambiguation',
  at = Date.now()
): MemoryItem[] {
  if (!alias.trim() || !resolvedName.trim() || norm(alias) === norm(resolvedName)) {
    return existing;
  }
  const candidate = createContactAliasCandidate(app, alias, resolvedName);
  return reconcileMemories(existing, [candidate], sessionId, at);
}

const STRUCTURED_ALIAS_RE =
  /^(微信|企业微信|企微|飞书|钉钉|即时通讯)联系人称呼「([^」]+)」对应真实备注「([^」]+)」$/u;

// Also support natural user-taught memories like: "微信里的老婆备注是王晓梅" / "以后给老板发飞书就是发给张建国"
const NATURAL_ALIAS_PATTERNS = [
  /(?:记住|以后|今后|默认)?[：:\s]*(?:在|用)?(微信|企业微信|企微|飞书|钉钉)?(?:里|上|中)?(?:的)?[“"「]?([\p{L}\p{N}_.· -]{1,20}?)[”"」]?(?:的)?(?:真实)?(?:备注(?:名)?|名字|微信名|昵称|账号)(?:是|叫|为|对应)[“"「]?([^\s，。,；;”"」]{1,32})[”"」]?/u,
  /(?:记住|以后|今后)[：:\s]*(?:给|找|向)[“"「]?([\p{L}\p{N}_.· -]{1,20}?)[”"」]?发(微信|企业微信|企微|飞书|钉钉)(?:就是|都是|指|发给)[“"「]?([^\s，。,；;”"」]{1,32})[”"」]?/u
];

function parseAppName(raw?: string): SupportedImApp | undefined {
  if (!raw) return undefined;
  if (/企业微信|企微|wecom|wxwork/i.test(raw)) return 'wecom';
  if (/微信|wechat/i.test(raw)) return 'wechat';
  if (/飞书|lark|feishu/i.test(raw)) return 'lark';
  if (/钉钉|dingtalk/i.test(raw)) return 'dingtalk';
  return undefined;
}

export function extractSpokenContactAlias(userText: string):
  | {
      app: SupportedImApp;
      alias: string;
      resolvedName: string;
      candidate: ReturnType<typeof createContactAliasCandidate>;
    }
  | undefined {
  const text = userText.trim();
  if (!text || text.length > 240) return undefined;

  const m1 = NATURAL_ALIAS_PATTERNS[0].exec(text);
  if (m1) {
    const app = parseAppName(m1[1]) || 'wechat';
    const alias = m1[2]?.trim();
    const resolvedName = m1[3]?.trim();
    if (alias && resolvedName && norm(alias) !== norm(resolvedName)) {
      return {
        app,
        alias,
        resolvedName,
        candidate: createContactAliasCandidate(app, alias, resolvedName)
      };
    }
  }

  const m2 = NATURAL_ALIAS_PATTERNS[1].exec(text);
  if (m2) {
    const alias = m2[1]?.trim();
    const app = parseAppName(m2[2]) || 'wechat';
    const resolvedName = m2[3]?.trim();
    if (alias && resolvedName && norm(alias) !== norm(resolvedName)) {
      return {
        app,
        alias,
        resolvedName,
        candidate: createContactAliasCandidate(app, alias, resolvedName)
      };
    }
  }

  return undefined;
}

export function resolveContactAlias(
  memories: MemoryItem[] | undefined,
  app: SupportedImApp,
  rawRecipient: string
): {
  resolvedRecipient: string;
  matchedAlias?: string;
  memoryId?: string;
} {
  const trimmed = rawRecipient.trim();
  if (!trimmed || !memories?.length) {
    return { resolvedRecipient: trimmed };
  }

  const wantedKey = buildContactSubjectKey(app, trimmed);
  const wantedNorm = norm(trimmed);
  const activeContacts = memories.filter((item) => !item.supersededBy && item.category === 'contact');

  // 1. Exact structured subjectKey match for target IM app
  for (const item of activeContacts) {
    if (item.subjectKey === wantedKey) {
      const m = STRUCTURED_ALIAS_RE.exec(item.content.trim());
      if (m && parseAppName(m[1]) === app && norm(m[2]) === wantedNorm && m[3].trim()) {
        return {
          resolvedRecipient: m[3].trim(),
          matchedAlias: trimmed,
          memoryId: item.id
        };
      }
    }
  }

  // 2. Structured or natural contact memory match (same app or generic contact alias)
  for (const item of activeContacts) {
    const m = STRUCTURED_ALIAS_RE.exec(item.content.trim());
    if (m) {
      const itemApp = parseAppName(m[1]);
      if ((!itemApp || itemApp === app) && norm(m[2]) === wantedNorm && m[3].trim()) {
        return {
          resolvedRecipient: m[3].trim(),
          matchedAlias: trimmed,
          memoryId: item.id
        };
      }
    }
    const natural = extractSpokenContactAlias(item.content);
    if (natural && natural.app === app && norm(natural.alias) === wantedNorm) {
      return {
        resolvedRecipient: natural.resolvedName,
        matchedAlias: trimmed,
        memoryId: item.id
      };
    }
  }

  return { resolvedRecipient: trimmed };
}

export function buildContactDisambiguationActions(params: {
  app: SupportedImApp;
  alias: string;
  candidates: string[];
  pendingAction: 'send_text' | 'send_file' | 'open_chat' | 'read_recent';
  text?: string;
  filePath?: string;
}): ChatQuickAction[] {
  const unique = [...new Set(params.candidates.map((c) => c.trim()).filter(Boolean))].slice(0, 6);
  const rememberHint = (cand: string) =>
    norm(cand) !== norm(params.alias) ? `（记住“${params.alias}”）` : '';

  return unique.map((candidate, idx) => {
    const actionPrefix =
      params.pendingAction === 'send_file'
        ? '📎 发文件给'
        : params.pendingAction === 'send_text'
          ? '💬 发给'
          : '👤 选择';
    return {
      id: `contact_choice_${params.app}_${idx}_${candidate}`,
      label: `${actionPrefix}「${candidate}」${rememberHint(candidate)}`,
      kind: 'contact_disambiguate',
      contactChoice: {
        requestId: randomUUID(),
        app: params.app,
        alias: params.alias,
        resolvedName: candidate,
        pendingAction: params.pendingAction,
        text: params.text,
        filePath: params.filePath
      }
    };
  });
}

/** Only the last assistant reply may nominate a recipient. Use the stored payload verbatim. */
export function pendingContactChoice(session: AgentSession, input: unknown) {
  const reply = session.messages.at(-1);
  if (!reply || reply.role !== 'assistant' || reply.runStatus === 'running' ||
      session.tabHandoffOrigin || session.checkpoint?.restricted ||
      session.checkpoint?.imDispatches?.some((record) => !record.verified) ||
      session.checkpoint?.weChatDispatch || !input || typeof input !== 'object') return;
  for (const action of reply.quickActions ?? []) {
    const choice = action.contactChoice;
    if (action.kind !== 'contact_disambiguate' || !choice || !Object.hasOwn(IM_APP_LABELS, choice.app) ||
        !choice.alias?.trim() || !choice.resolvedName?.trim()) continue;
    const fields = ['requestId', 'app', 'pendingAction', 'alias', 'resolvedName', 'text', 'filePath'] as const;
    if (fields.every((key) => Reflect.get(input, key) === choice[key])) return {reply, choice};
  }
}
