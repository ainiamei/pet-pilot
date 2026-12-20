import { createHash } from 'node:crypto';
import { BROWSER_PROFILES, type BrowserProfile, type ResearchOptions } from '../../shared/types';
import type { DurableTasks, StoredTask, TaskInput } from './durableTasks';
import { mentionsIn } from '../../shared/contextMention';
import { assertQuoteMode, parseSourceQuotes } from '../../shared/sourceQuote';
import { isSessionId } from '../../shared/sessionHistory';

export interface PromptIdentity {
  readonly requestId: string;
  readonly digest: string;
}

interface DispatchDependencies {
  tasks: Pick<DurableTasks, 'promptReceipt'>;
  enqueue: (input: Omit<TaskInput, 'sessionId'> & { sessionId?: string }) => StoredTask | undefined;
  currentProfile: () => BrowserProfile | undefined;
  tabAnchor: (id: string) => NonNullable<ResearchOptions['tabs']>[number] | undefined;
  normalizeQueries: (value: string[]) => string[];
}

const modes = ['auto', 'chat', 'safe_code', 'plan', 'computer_use', 'deep_research', 'background'] as const;
const promptFields = new Set([
  'requestId',
  'prompt',
  'sessionId',
  'mode',
  'browserProfile',
  'skillId',
  'attachments',
  'sourceQuotes',
  'sourcePlanId',
  'mentionCwd',
  'research'
]);
const researchFields = new Set(['includeKnowledge', 'tabIds', 'approvedQueries']);

function record(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requestId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
  );
}

export function validPromptIdentity(value: unknown): value is PromptIdentity {
  return (
    record(value) &&
    requestId(value.requestId) &&
    typeof value.digest === 'string' &&
    /^[0-9a-f]{64}$/.test(value.digest)
  );
}

function strings(value: unknown, strict: boolean, limit: number): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    if (strict) throw new Error('消息列表参数无效。');
    return [];
  }
  if (strict && value.length > limit) throw new Error('消息附件或研究来源数量超出限制。');
  const items = value.filter((item): item is string => typeof item === 'string');
  if (strict && (items.length !== value.length || items.some((item) => !item.trim())))
    throw new Error('消息附件或研究来源无效。');
  return items;
}

// Bind the original client request, before choosing a lane, resolving tabs or copying files.
// Retries compare only these fields, not mutable queue text or the currently active profile.
function parsePrompt(data: unknown, lookup: boolean) {
  if (!record(data)) throw new Error('消息参数无效。');
  const strict = lookup || 'requestId' in data;
  const id = data.requestId;
  if (strict && !requestId(id)) throw new Error('消息请求标识无效。');
  const mode = modes.find((value) => value === data.mode);
  const browserProfile = BROWSER_PROFILES.find((value) => value === data.browserProfile);
  const sessionId = typeof data.sessionId === 'string' ? data.sessionId : undefined;
  const skillId = typeof data.skillId === 'string' ? data.skillId : undefined;
  const research = mode === 'deep_research' && record(data.research) ? data.research : undefined;
  if (
    strict &&
    (Object.keys(data).some((field) => !promptFields.has(field)) ||
      (data.mode !== undefined && !mode) ||
      (data.sessionId !== undefined && !sessionId?.trim()) ||
      (data.skillId !== undefined && !skillId?.trim()) ||
      (data.browserProfile !== undefined && !browserProfile) ||
      (data.prompt !== undefined && typeof data.prompt !== 'string') ||
      (data.research !== undefined && !research) ||
      (research &&
        (Object.keys(research).some((field) => !researchFields.has(field)) ||
          (research.includeKnowledge !== undefined && typeof research.includeKnowledge !== 'boolean'))))
  )
    throw new Error('消息内容、目标或执行选项无效。');
  const prompt = typeof data.prompt === 'string' ? data.prompt.trim() : '';
  const attachments = strings(data.attachments, strict, 20).slice(0, 20);
  const sourceQuotes = parseSourceQuotes(data.sourceQuotes, sessionId);
  const sourcePlanId = data.sourcePlanId;
  const mentionCwd = data.mentionCwd;
  if (
    mentionCwd !== undefined &&
    (typeof mentionCwd !== 'string' || !mentionCwd.trim() || mentionCwd.length > 8192 || !mentionsIn(prompt))
  )
    throw new Error('引用的工作目录无效。');
  if (
    sourcePlanId !== undefined &&
    ((!sourceQuotes && !mentionsIn(prompt)) || !isSessionId(sourcePlanId) || mode !== 'safe_code' || skillId)
  )
    throw new Error('计划的代码引用无效。');
  if (sourceQuotes) {
    if (!requestId(id) || !prompt) throw new Error('请在原会话填写与引用代码相关的问题。');
    assertQuoteMode(mode ?? 'auto', prompt);
  }
  if (!prompt && !attachments.length) throw new Error('请输入任务或添加附件。');
  const input = {
    prompt,
    sessionId,
    mode: mode ?? 'auto',
    skillId,
    browserProfile,
    attachments,
    ...(sourceQuotes && { sourceQuotes }),
    ...(sourcePlanId && { sourcePlanId }),
    ...(mentionCwd && { mentionCwd }),
    research: research && {
      includeKnowledge: research.includeKnowledge === true,
      tabIds: strings(research.tabIds, strict, 6),
      approvedQueries:
        research.approvedQueries !== undefined && (strict || Array.isArray(research.approvedQueries))
          ? strings(research.approvedQueries, strict, 6).map((query) => query.trim())
          : undefined
    }
  };
  const identity = requestId(id)
    ? {
        requestId: id,
        digest: createHash('sha256').update(JSON.stringify(input)).digest('hex')
      }
    : undefined;
  return { input, identity };
}

/** Read-only lookups never create a destination, resolve a tab or wake the scheduler. */
export function dispatchPrompt(data: unknown, deps: DispatchDependencies, lookup = false) {
  try {
    const { input, identity } = parsePrompt(data, lookup);
    if (identity) {
      const prior = deps.tasks.promptReceipt(identity);
      if (prior) return prior;
    }
    if (lookup) return { ok: false, notFound: true };
    const { research, browserProfile, ...fields } = input;
    const job = deps.enqueue({
      ...fields,
      source: 'chat',
      label: input.prompt.slice(0, 60) || '附件任务',
      browserProfile: browserProfile ?? deps.currentProfile(),
      research: research && {
        includeKnowledge: research.includeKnowledge,
        approvedQueries: research.approvedQueries && deps.normalizeQueries(research.approvedQueries),
        tabs: [...new Set(research.tabIds)].slice(0, 6).flatMap((id) => {
          const anchor = deps.tabAnchor(id);
          return anchor ? [anchor] : [];
        })
      },
      ...(identity && { promptIdentity: identity })
    });
    if (!job) throw new Error('没有收到任务队列的确认，请核对会话记录。');
    return {
      ok: true,
      ...(identity && { requestId: identity.requestId }),
      sessionId: job.sessionId,
      executionId: job.id
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '提交消息失败，请核对会话记录。' };
  }
}
