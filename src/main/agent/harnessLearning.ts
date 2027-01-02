import type { AgentSession, BrowserProfile, ChatMessage } from '../../shared/types';
import type { HarnessMemory } from './harnessMemory';
import type { ObservationSurface } from './actionObservations';
import { collectHarnessEvidence, type HarnessEvidence } from './harnessEvidence';

export interface HarnessReplayValidator {
  review?(surface: ObservationSurface): void;
  check(surface: ObservationSurface): 'pending' | 'passed' | 'rejected';
}

interface LearningContext {
  replay?: HarnessReplayValidator;
  browserProfile?: BrowserProfile;
  origin?: string;
  memory?: HarnessMemory;
}

function terms(text: string): Set<string> {
  const tokens = text.normalize('NFKC').toLowerCase().slice(0, 1500).match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(tokens.flatMap((token) => {
    if (!/\p{Script=Han}/u.test(token)) return token.length > 1 ? [token] : [];
    const letters = Array.from(token);
    return letters.slice(1).map((letter, i) => letters[i] + letter);
  }));
}

function similar(query: Set<string>, text: string): boolean {
  const source = terms(text);
  const overlap = [...source].filter((term) => query.has(term)).length;
  return overlap >= 3 && overlap / (query.size + source.size - overlap) >= 0.55;
}

function surfaceFor({ family, check }: HarnessEvidence): ObservationSurface | undefined {
  if (family === 'browser' || family === 'desktop') return family;
  if (family === 'office' || family === 'task' && check === 'artifact') return 'file';
}

function verifiedSurfaceFor(evidence: HarnessEvidence): ObservationSurface | undefined {
  if (evidence.verification === 'readback' && (evidence.action === 'browser_fields' || evidence.action === 'desktop_value')) {
    return surfaceFor(evidence);
  }
  if (evidence.verification === 'artifact' && ['office_write', 'write_file', 'edit_file'].includes(evidence.operation)) return 'file';
}

function feedbackHint(evidence: HarnessEvidence, surface: ObservationSurface): string {
  if (evidence.check === 'submission') return '类似任务曾被标记为误操作。先观察当前状态和既有回执，提交前重新核对目标与表单字段。';
  if (surface === 'file') return '类似办公任务曾被标记为误操作。先检查源结构，生成副本并核验交付文件。';
  return '类似界面任务曾被标记为误操作。先观察并确认目标窗口或页面，使用最新控件编号，动作后读回核验。';
}

function verifiedHint(evidence: HarnessEvidence): string {
  if (evidence.recovery === 'verified_retry') {
    return '类似任务在重新观察并核对结果后才成功。先读实际状态，只修正未通过的部分，再读回验收。';
  }
  if (evidence.action === 'browser_fields') {
    return '类似网页任务曾通过填写后读回完成。使用当前页面快照，再按实际字段值核验。';
  }
  if (evidence.action === 'desktop_value') {
    return '类似桌面任务已核验实际控件值。重新观察窗口，操作后按目标控件读回。';
  }
  return '类似任务已有经核验的文件交付。先读取来源和交付位置，再生成文件并重新打开验收。';
}

export function queueHarnessReplay(message: ChatMessage, replay?: HarnessReplayValidator) {
  if (!replay) return;
  const evidence = collectHarnessEvidence(message);
  if (!evidence) return;
  const surface = evidence.outcome === 'feedback' ? surfaceFor(evidence)
    : evidence.outcome === 'verified' ? verifiedSurfaceFor(evidence) : undefined;
  if (!surface) return;
  if (evidence.outcome === 'feedback' || evidence.recovery === 'verified_retry') replay.review?.(surface);
  replay.check(surface);
}

// Prior turns contribute only fixed, allowlisted guidance. Action arguments,
// screenshots, prior approvals and end-user content never enter a replay.
export function learnHarness(
  sessions: AgentSession[], workspace: string, input: string, currentMessageId: string, context: LearningContext = {}
) {
  const query = terms(input);
  const hints = new Set<string>();
  const warnings = new Set<string>();
  const surfaces = new Set<ObservationSurface>();
  const adaptiveSurfaces = new Set<ObservationSurface>();
  const scopedSurfaces = new Set<ObservationSurface>();
  const scopedActions = new Set<HarnessEvidence['action']>();
  let fileFeedback = false;
  for (const entry of context.memory?.match(workspace, input, context.browserProfile, context.origin) ?? []) {
    if (entry.outcome === 'verified' && context.replay?.check(entry.surface) !== 'passed') continue;
    scopedSurfaces.add(entry.surface);
    scopedActions.add(entry.action);
    if (entry.outcome === 'feedback') {
      if (entry.surface === 'file') fileFeedback = true;
      hints.add('同一目标曾有误操作反馈。先重新观察，并检查是否已有结果再操作。');
    } else if (entry.recovered) {
      hints.add('同一目标曾在重新读取当前状态后恢复。先核对已有结果，只修正未通过的部分，再读回验收。');
    } else {
      hints.add('同一目标已有经核验的经验。按当前控件或文件状态执行，并读回验收。');
    }
  }
  if (query.size < 3) return { observeFirst: false, hints: [...hints], surfaces, adaptiveSurfaces, scopedSurfaces, scopedActions, fileFeedback };

  for (const session of sessions.filter((item) => item.workspaceDir === workspace).slice(0, 25)) {
    const messages = session.messages.slice(-80);
    const users = new Map(messages.filter((message) => message.role === 'user').map((message) => [message.id, message]));
    for (let i = messages.length - 1; i >= 1; i--) {
      const reply = messages[i];
      if (reply.role !== 'assistant' || reply.harnessForgotten || context.memory?.isRevoked(reply.id) || !reply.toolCalls?.length) continue;
      const user = reply.taskOriginId ? users.get(reply.taskOriginId) : messages[i - 1];
      if (!user || user.role !== 'user' || user.id === currentMessageId || !similar(query, user.content)) continue;

      const evidence = collectHarnessEvidence(reply);
      if (!evidence) continue;
      const surface = surfaceFor(evidence);
      if (surface === 'browser' && reply.harnessRetained) continue;
      if (!surface || (surface === 'browser' && reply.harnessBrowserProfile && reply.harnessBrowserProfile !== context.browserProfile)) continue;

      if (evidence.outcome === 'feedback') {
        // A user's explicit correction is retained even while automatic rules are being validated.
        if (surface === 'file') fileFeedback = true;
        surfaces.add(surface);
        warnings.add(feedbackHint(evidence, surface));
      } else if (evidence.outcome === 'verified' && verifiedSurfaceFor(evidence) === surface &&
          (surface !== 'browser' || reply.harnessBrowserProfile === context.browserProfile && Boolean(context.browserProfile)) &&
          context.replay?.check(surface) === 'passed') {
        adaptiveSurfaces.add(surface);
        hints.add(verifiedHint(evidence));
      } else if (evidence.verification === 'inferred' && evidence.action === 'browser_fields') {
        hints.add('类似网页任务用过字段填写。先查看当前页面，再读回确认实际的字段值。');
      }
    }
  }
  return { observeFirst: surfaces.size > 0 || adaptiveSurfaces.size > 0 || scopedSurfaces.size > 0, hints: [...warnings, ...hints].slice(0, 3), surfaces, adaptiveSurfaces, scopedSurfaces, scopedActions, fileFeedback };
}
