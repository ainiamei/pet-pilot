import { mentionsIn } from './contextMention';
import { assertQuoteMode, parseSourceQuotes, sameSourceRange, type TurnQuote } from './sourceQuote';
import { isSessionId } from './sessionHistory';
import { isSteeringRequest, type SteeringRequest } from './steeringReceipt';
import { BROWSER_PROFILES, EXECUTION_MODES, type BrowserProfile, type ExecutionMode } from './types';

export interface DraftImage {
  path: string;
  preview: string;
  label: string;
}

export interface DraftContents {
  promptRevision?: number;
  attachments: string[];
  images: DraftImage[];
  sourceQuotes?: TurnQuote[];
  mode: ExecutionMode;
  skillId?: string;
}

export interface PendingSubmission {
  requestId: string;
  key: string;
  input: {
    sessionId?: string;
    prompt: string;
    attachments: string[];
    sourceQuotes?: TurnQuote[];
    sourcePlanId?: string;
    mentionCwd?: string;
    mode: ExecutionMode;
    skillId?: string;
    browserProfile?: BrowserProfile;
    research?: { includeKnowledge: boolean; tabIds: string[]; approvedQueries?: string[] };
  };
  draft?: DraftContents;
}

export interface PendingSteering {
  request: SteeringRequest;
  promptRevision: number;
}

export interface SavedDraft extends DraftContents {
  prompt: string;
  unconfirmed?: PendingSubmission;
  pendingSteering?: PendingSteering[];
  workspaceDir?: string;
}

export interface DraftArchive {
  activeId: string;
  drafts: Record<string, SavedDraft>;
}

export function isBlankDraftId(id: string) {
  return /^draft-\d{1,16}$/.test(id);
}

export function hasDraft(draft: SavedDraft): boolean {
  return Boolean(
    draft.prompt.trim() ||
    draft.attachments.length ||
    draft.images.length ||
    draft.sourceQuotes?.length ||
    draft.skillId ||
    draft.unconfirmed ||
    draft.pendingSteering?.length
  );
}

// A new selection at the same coordinates has its own ID and must survive
// acknowledgement of the previous selection.
export function sameDraftQuote(a: TurnQuote, b: TurnQuote): boolean {
  if (a.id !== b.id || a.messageId !== b.messageId || !sameSourceRange(a, b)) return false;
  if ('kind' in a) {
    if (!('kind' in b)) return false;
    if (a.kind === 'terminal')
      return (
        b.kind === 'terminal' && a.digest === b.digest && a.followUp === b.followUp && a.detail === b.detail
      );
    if (a.kind === 'message') return b.kind === 'message' && a.digest === b.digest;
    return (
      b.kind === 'review' &&
      a.comment === b.comment &&
      a.replacement === b.replacement &&
      a.revision === b.revision &&
      a.path === b.path &&
      a.side === b.side &&
      a.line === b.line
    );
  }
  return !('kind' in b) && a.referenceId === b.referenceId;
}

export function sameDraftQuotes(a: TurnQuote[] = [], b: TurnQuote[] = []): boolean {
  return a.length === b.length && a.every((item, index) => sameDraftQuote(item, b[index]));
}

function ensure(condition: unknown): asserts condition {
  if (!condition) throw new Error('草稿格式无效或超出容量。');
}

function object(value: unknown): asserts value is Record<string, unknown> {
  ensure(value && typeof value === 'object' && !Array.isArray(value));
}

function string(value: unknown, limit = 8192): string {
  ensure(typeof value === 'string' && value.length <= limit && !value.includes('\0'));
  return value;
}

function nonempty(value: unknown, limit?: number) {
  const text = string(value, limit);
  ensure(text.trim());
  return text;
}

function strings(value: unknown, count: number) {
  ensure(Array.isArray(value) && value.length <= count);
  return value.map((item) => nonempty(item));
}

function mode(value: unknown) {
  const found = EXECUTION_MODES.find((item) => item === value);
  ensure(found);
  return found;
}

function contents(value: Record<string, unknown>, sessionId: string | undefined): DraftContents {
  const { promptRevision, images, attachments, skillId } = value;
  const sourceQuotes = parseSourceQuotes(value.sourceQuotes, sessionId);
  ensure(
    promptRevision === undefined ||
      (typeof promptRevision === 'number' && Number.isSafeInteger(promptRevision) && promptRevision >= 0)
  );
  ensure(Array.isArray(images) && images.length <= 4);
  return {
    attachments: strings(attachments, 20),
    ...(sourceQuotes && { sourceQuotes }),
    images: images.map((image: unknown) => {
      object(image);
      const preview = nonempty(image.preview, 160_000);
      ensure(/^data:image\/(?:png|jpeg|gif|webp);base64,[a-zA-Z0-9+/]+={0,2}$/.test(preview));
      return { path: nonempty(image.path), label: nonempty(image.label, 512), preview };
    }),
    mode: mode(value.mode),
    ...(promptRevision !== undefined && { promptRevision }),
    ...(skillId !== undefined && { skillId: nonempty(skillId, 512) })
  };
}

function pendingSubmission(value: unknown, id: string): PendingSubmission {
  object(value);
  const { requestId, input, draft } = value;
  ensure(
    typeof requestId === 'string' &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(requestId)
  );
  object(input);
  const sessionId = isBlankDraftId(id) ? undefined : id;
  ensure(input.sessionId === sessionId);
  const key = 'workbench:' + id + (draft ? ':composer' : ':action');
  ensure(value.key === key);
  const browserProfile = BROWSER_PROFILES.find((item) => item === input.browserProfile);
  ensure(input.browserProfile === undefined || browserProfile);
  const execution = mode(input.mode);
  const prompt = nonempty(input.prompt, 512_000);
  const sourceQuotes = parseSourceQuotes(input.sourceQuotes, sessionId);
  const sourcePlanId = input.sourcePlanId;
  if (sourcePlanId !== undefined)
    ensure(
      !draft && (sourceQuotes || mentionsIn(prompt)) && execution === 'safe_code' && isSessionId(sourcePlanId)
    );
  if (sourceQuotes) assertQuoteMode(execution, prompt);
  let research: PendingSubmission['input']['research'];
  if (input.research !== undefined) {
    const source = input.research;
    object(source);
    ensure(execution === 'deep_research' && typeof source.includeKnowledge === 'boolean');
    research = {
      includeKnowledge: source.includeKnowledge,
      tabIds: strings(source.tabIds, 6),
      ...(source.approvedQueries !== undefined && { approvedQueries: strings(source.approvedQueries, 6) })
    };
  }
  const attachments = strings(input.attachments, 20);
  let snapshot: DraftContents | undefined;
  if (draft !== undefined) {
    object(draft);
    snapshot = contents(draft, sessionId);
    ensure(sameDraftQuotes(snapshot.sourceQuotes, sourceQuotes));
    const files = [...snapshot.attachments, ...snapshot.images.map((image) => image.path)];
    ensure(attachments.length === files.length && files.every((file, index) => file === attachments[index]));
  } else ensure(attachments.length === 0 && (!sourceQuotes || sourcePlanId));
  return {
    requestId,
    key,
    ...(snapshot && { draft: snapshot }),
    input: {
      prompt,
      attachments,
      ...(sourceQuotes && { sourceQuotes }),
      ...(sourcePlanId && { sourcePlanId }),
      ...(input.mentionCwd !== undefined && { mentionCwd: nonempty(input.mentionCwd) }),
      mode: execution,
      ...(input.sessionId !== undefined && { sessionId: id }),
      ...(input.skillId !== undefined && { skillId: nonempty(input.skillId, 512) }),
      ...(browserProfile && { browserProfile }),
      ...(research && { research })
    }
  };
}

// Only the composer crosses this boundary. Never persist chat logs, API settings,
// voice buffers, progress flags or tool error messages with unsent text.
export function parseDraftArchive(value: unknown): DraftArchive {
  object(value);
  object(value.drafts);
  const entries = Object.entries(value.drafts);
  const activeId = string(value.activeId, 128);
  ensure(entries.length <= 100);
  const drafts: Record<string, SavedDraft> = {};
  const ids = new Set<string>();
  for (const [id, raw] of entries) {
    ensure(/^[a-zA-Z0-9_-]{1,128}$/.test(id) && !(id in Object.prototype) && id !== 'prototype');
    if (id.startsWith('draft-')) ensure(isBlankDraftId(id));
    object(raw);
    const draft: SavedDraft = {
      prompt: string(raw.prompt, 512_000),
      ...contents(raw, isBlankDraftId(id) ? undefined : id)
    };
    if (raw.workspaceDir !== undefined) draft.workspaceDir = nonempty(raw.workspaceDir);
    if (raw.pendingSteering !== undefined) {
      const pending = raw.pendingSteering;
      ensure(!isBlankDraftId(id) && Array.isArray(pending) && pending.length <= 24);
      if (pending.length)
        draft.pendingSteering = pending.map((item: unknown) => {
          object(item);
          const { request, promptRevision } = item;
          ensure(isSteeringRequest(request) && request.sessionId === id && !ids.has(request.requestId));
          ensure(
            typeof promptRevision === 'number' && Number.isSafeInteger(promptRevision) && promptRevision >= 0
          );
          ids.add(request.requestId);
          return { request, promptRevision };
        });
    }
    if (raw.unconfirmed !== undefined) {
      const submission = pendingSubmission(raw.unconfirmed, id);
      ensure(!ids.has(submission.requestId));
      ids.add(submission.requestId);
      draft.unconfirmed = submission;
    }
    if (hasDraft(draft)) drafts[id] = draft;
  }
  ensure(!activeId || Object.hasOwn(value.drafts, activeId));
  const archive = { activeId: Object.hasOwn(drafts, activeId) ? activeId : '', drafts };
  ensure(JSON.stringify(archive).length <= 4 * 1024 * 1024);
  return archive;
}
