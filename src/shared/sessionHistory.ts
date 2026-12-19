import { EXECUTION_MODES, type AgentSession } from './types';

export type SessionChange =
  | { action: 'pin'; id: string; pinned: boolean }
  | { action: 'rename'; id: string; title: string }
  | { action: 'archive'; id: string }
  | { action: 'restore'; id: string }
  | { action: 'delete'; id: string }
  | { action: 'deleteArchived'; id: string };

export type SessionChangeResult = { ok: true; session?: AgentSession } | { ok: false; error: string };

export interface ArchivePage {
  sessions: AgentSession[];
  next?: string;
  unreadable?: number;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isSessionId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    /^[a-zA-Z0-9_-]{1,96}$/.test(id) &&
    !(id in Object.prototype) &&
    id !== 'prototype' &&
    !id.startsWith('draft-')
  );
}

export function parseSessionChange(value: unknown): SessionChange | undefined {
  if (!record(value) || !isSessionId(value.id)) return;
  const { action, id } = value;
  switch (action) {
    case 'archive':
    case 'restore':
    case 'delete':
    case 'deleteArchived':
      return { action, id };
    case 'pin':
      if (typeof value.pinned === 'boolean') return { action, id, pinned: value.pinned };
      return;
    case 'rename': {
      if (typeof value.title !== 'string') return;
      const title = value.title.trim();
      if (title && title.length <= 80 && !/[\u0000-\u001f\u007f]/.test(title)) return { action, id, title };
    }
  }
}

function validInputContext(value: unknown) {
  return (
    record(value) &&
    EXECUTION_MODES.some((mode) => mode === value.mode) &&
    (value.goal === undefined || typeof value.goal === 'string') &&
    (value.skillId === undefined || typeof value.skillId === 'string') &&
    (value.generated === undefined || typeof value.generated === 'boolean')
  );
}

/** Validate the identity and structure before displaying or restoring a local record. */
export function isHistorySession(value: unknown): value is AgentSession {
  return (
    record(value) &&
    isSessionId(value.id) &&
    typeof value.title === 'string' &&
    typeof value.workspaceDir === 'string' &&
    Number.isFinite(value.updatedAt) &&
    Number.isFinite(value.createdAt) &&
    (value.goal === undefined || typeof value.goal === 'string') &&
    (value.rollingSummary === undefined || typeof value.rollingSummary === 'string') &&
    (value.forkedFrom === undefined ||
      (record(value.forkedFrom) &&
        isSessionId(value.forkedFrom.sessionId) &&
        value.id !== value.forkedFrom.sessionId &&
        Number.isFinite(value.forkedFrom.forkedAt) &&
        (value.forkedFrom.title === undefined || typeof value.forkedFrom.title === 'string') &&
        (value.forkedFrom.messageId === undefined || typeof value.forkedFrom.messageId === 'string') &&
        (value.forkedFrom.kind === undefined ||
          value.forkedFrom.kind === 'edit' ||
          value.forkedFrom.kind === 'reply'))) &&
    Array.isArray(value.screenActions) &&
    Array.isArray(value.fileDiffs) &&
    Array.isArray(value.messages) &&
    value.messages.every(
      (message: unknown) =>
        record(message) &&
        typeof message.id === 'string' &&
        (message.role === 'assistant' || message.role === 'user') &&
        typeof message.content === 'string' &&
        Number.isFinite(message.createdAt) &&
        (message.inherited === undefined || typeof message.inherited === 'boolean') &&
        (message.originalPrompt === undefined ||
          (message.role === 'user' && typeof message.originalPrompt === 'string')) &&
        (message.inputContext === undefined || validInputContext(message.inputContext)) &&
        (message.attachments === undefined ||
          (Array.isArray(message.attachments) &&
            message.attachments.every((path: unknown) => typeof path === 'string'))) &&
        (message.toolCalls === undefined || Array.isArray(message.toolCalls)) &&
        (message.steeringNotes === undefined ||
          (Array.isArray(message.steeringNotes) &&
            message.steeringNotes.every(
              (note: unknown) => record(note) && typeof note.id === 'string' && typeof note.text === 'string'
            )))
    )
  );
}

export function isArchivePage(value: unknown): value is ArchivePage {
  return (
    record(value) &&
    Array.isArray(value.sessions) &&
    value.sessions.every(isHistorySession) &&
    (value.next === undefined || typeof value.next === 'string') &&
    (value.unreadable === undefined ||
      (Number.isSafeInteger(value.unreadable) && Number(value.unreadable) >= 0))
  );
}

export function isSessionChangeResult(value: unknown, change: SessionChange): value is SessionChangeResult {
  if (!record(value)) return false;
  if (value.ok === false) return typeof value.error === 'string';
  if (value.ok !== true) return false;
  return ['restore', 'pin', 'rename'].includes(change.action)
    ? isHistorySession(value.session) && value.session.id === change.id
    : value.session === undefined;
}
