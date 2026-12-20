import { isSessionId } from './sessionHistory';

export interface SteeringRequest {
  requestId: string;
  sessionId: string;
  assistantMessageId: string;
  instruction: string;
}

export type SteeringResult =
  | {
      ok: true;
      requestId: string;
      sessionId: string;
      assistantMessageId: string;
      active: boolean;
      queued: number;
      recovered?: boolean;
      applied?: boolean;
    }
  | { ok: false; error: string; uncertain?: boolean; notFound?: boolean };

const requestId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export function isSteeringRequest(value: unknown): value is SteeringRequest {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === 4 &&
    'requestId' in value &&
    typeof value.requestId === 'string' &&
    requestId.test(value.requestId) &&
    'sessionId' in value &&
    isSessionId(value.sessionId) &&
    'assistantMessageId' in value &&
    isSessionId(value.assistantMessageId) &&
    'instruction' in value &&
    typeof value.instruction === 'string' &&
    value.instruction.length >= 1 &&
    value.instruction.length <= 4000 &&
    value.instruction.trim() === value.instruction &&
    !value.instruction.includes('\0')
  );
}

const successFields = new Set([
  'ok',
  'requestId',
  'sessionId',
  'assistantMessageId',
  'active',
  'queued',
  'recovered',
  'applied'
]);

export function parseSteeringReceipt(
  value: unknown,
  input: SteeringRequest,
  lookup: boolean
): SteeringResult | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return;
  const fields = Object.keys(value);
  if (!('ok' in value)) return;
  if (value.ok === false) {
    if (!('error' in value) || typeof value.error !== 'string' || !value.error.trim()) return;
    if (!lookup && fields.length === 2) return { ok: false, error: value.error };
    if (lookup && fields.length === 3 && 'notFound' in value && value.notFound === true) {
      return { ok: false, notFound: true, error: '暂未查到这条补充，没有重新发送。' };
    }
    return;
  }
  if (
    value.ok !== true ||
    !fields.every((key) => successFields.has(key)) ||
    !('requestId' in value) ||
    value.requestId !== input.requestId ||
    !('sessionId' in value) ||
    value.sessionId !== input.sessionId ||
    !('assistantMessageId' in value) ||
    value.assistantMessageId !== input.assistantMessageId ||
    !('active' in value) ||
    typeof value.active !== 'boolean' ||
    !('queued' in value) ||
    typeof value.queued !== 'number' ||
    !Number.isSafeInteger(value.queued) ||
    value.queued < 0
  )
    return;
  const recovered = 'recovered' in value ? value.recovered : undefined;
  const applied = 'applied' in value ? value.applied : undefined;
  if ((lookup || !value.active) && recovered !== true) return;
  if (recovered !== undefined && typeof recovered !== 'boolean') return;
  if (applied !== undefined && typeof applied !== 'boolean') return;
  return {
    ok: true,
    requestId: input.requestId,
    sessionId: input.sessionId,
    assistantMessageId: input.assistantMessageId,
    active: value.active,
    queued: value.queued,
    ...(recovered !== undefined && { recovered }),
    ...(applied !== undefined && { applied })
  };
}
