import { randomUUID } from 'node:crypto';
import type { ChatMessage, RegressionCase } from '../../shared/types';
import { collectHarnessEvidence, type HarnessEvidence } from './harnessEvidence';

function browserFixtureIds(operation: HarnessEvidence['operation']): number[] {
  switch (operation) {
    case 'fill_fields': return [8];
    case 'fill_ref': return [2];
    case 'select_ref': return [3];
    case 'submit':
    case 'upload': return [4];
    case 'download': return [6];
    default: return [1, 5];
  }
}

// Only fixed categories, evidence codes and fixture IDs leave the chat. In particular no
// prompts, provider metadata, parameters, paths, URLs, or screenshots travel.
export function recordRegression(message: ChatMessage): RegressionCase {
  if (!message.wrongAction) throw new Error('请先标记已结束任务的误操作。');
  const evidence = collectHarnessEvidence(message);
  if (!evidence) throw new Error('请先标记已结束任务的误操作。');
  return {
    id: message.regressionCase?.id ?? randomUUID(),
    family: evidence.family,
    check: evidence.check,
    browserCases: evidence.family === 'browser' ? browserFixtureIds(evidence.operation) : [],
    evidence: { reason: evidence.reason, recovery: evidence.recovery, verification: evidence.verification }
  };
}
