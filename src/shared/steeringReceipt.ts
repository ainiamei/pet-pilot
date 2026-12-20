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
