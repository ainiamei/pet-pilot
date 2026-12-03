import type { ChatMessage, HarnessFailure, HarnessVerification, RegressionCase, ToolCallEntry } from '../../shared/types';
import { BROWSER_ENTER } from './browserEffects';

type HarnessTool = Pick<ToolCallEntry, 'name'> & Partial<ToolCallEntry>;
type HarnessAction =
  | 'browser_fields' | 'browser_submit' | 'browser_target' | 'browser_download'
  | 'desktop_value' | 'desktop_target' | 'office_artifact' | 'task_resume' | 'task_result';

interface ToolClassification {
  family: RegressionCase['family'];
  check: RegressionCase['check'];
  action: HarnessAction;
  mutates?: true;
  proof?: HarnessVerification;
}

const operations = {
  fill_fields: { family: 'browser', check: 'readback', action: 'browser_fields', mutates: true, proof: 'readback' },
  fill_ref: { family: 'browser', check: 'readback', action: 'browser_fields', mutates: true, proof: 'readback' },
  select_ref: { family: 'browser', check: 'readback', action: 'browser_fields', mutates: true, proof: 'readback' },
  submit: { family: 'browser', check: 'submission', action: 'browser_submit', mutates: true, proof: 'receipt' },
  upload: { family: 'browser', check: 'submission', action: 'browser_submit', mutates: true, proof: 'receipt' },
  download: { family: 'browser', check: 'artifact', action: 'browser_download', proof: 'artifact' },
  browser_control: { family: 'browser', check: 'target', action: 'browser_target', mutates: true },
  browser_observation: { family: 'browser', check: 'target', action: 'browser_target' },
  set_element_value: { family: 'desktop', check: 'readback', action: 'desktop_value', mutates: true, proof: 'readback' },
  desktop_control: { family: 'desktop', check: 'target', action: 'desktop_target', mutates: true },
  desktop_observation: { family: 'desktop', check: 'target', action: 'desktop_target' },
  office_write: { family: 'office', check: 'artifact', action: 'office_artifact', mutates: true, proof: 'artifact' },
  office_observation: { family: 'office', check: 'artifact', action: 'office_artifact' },
  write_file: { family: 'task', check: 'artifact', action: 'task_result', mutates: true, proof: 'artifact' },
  edit_file: { family: 'task', check: 'artifact', action: 'task_result', mutates: true, proof: 'artifact' },
  resume: { family: 'task', check: 'resume', action: 'task_resume' },
  task: { family: 'task', check: 'readback', action: 'task_result' }
} as const satisfies Record<string, ToolClassification>;

type Operation = keyof typeof operations;

type RegressionEvidence = NonNullable<RegressionCase['evidence']>;

export interface HarnessEvidence extends RegressionEvidence {
  family: RegressionCase['family'];
  check: RegressionCase['check'];
  action: HarnessAction;
  operation: Operation;
  outcome: 'feedback' | 'verified' | 'unconfirmed';
}

export function normalizeBrowserTool(name: string, args: Record<string, unknown>) {
  if (name === 'browser_fill_fields') return { name: 'browser_control', args: { ...args, action: 'fill_fields' } };
  if (name === 'browser_diagnostics') return { name: 'browser_control', args: { ...args, action: 'diagnose_page' } };
  return { name, args };
}

function operationFor(call: HarnessTool): Operation {
  const { name, args } = normalizeBrowserTool(call.name, call.args ?? {});
  const action = args.action;
  if (name === 'browser_control') {
    if (action === 'upload_files') return 'upload';
    if (action === 'fill_fields' || action === 'select_ref') return action;
    if (action === 'fill_ref') return args.pressEnter === true ? 'submit' : 'fill_ref';
    if (action === 'click_ref' && (call.verification === 'receipt' || args.intent === 'submit' ||
        args.intent === 'send' || args.intent === 'upload')) return 'submit';
    if (action === 'press_key' && (call.verification === 'receipt' ||
        (typeof args.key === 'string' && BROWSER_ENTER.test(args.key.trim())))) return 'submit';
    if (action === 'wait_for_download' || action === 'list_downloads' || (call.verification === 'artifact' && action === 'click_ref')) return 'download';
    return action === 'click_ref' || action === 'press_key' ? 'browser_control' : 'browser_observation';
  }
  if (name === 'desktop_app_control') {
    if (action === 'set_element_value') return 'set_element_value';
    return action === 'press_element' || action === 'right_click_element' ? 'desktop_control' : 'desktop_observation';
  }
  if (name === 'visual_screen_fallback') {
    return action === 'screenshot' || action === 'list_displays' || action === 'ocr_extract' ? 'desktop_observation' : 'desktop_control';
  }
  if (name === 'execute_gui_macro' || name === 'replay_recorded_skill') return 'desktop_control';
  if (name === 'export_office_document') return 'office_write';
  if (name === 'office_file') return action === 'patch' || action === 'recalculate' ||
    (action === 'audit' && typeof args.outputPath === 'string' && args.outputPath.trim()) ? 'office_write' : 'office_observation';
  if (name === 'write_file' || name === 'edit_file') return name;
  if (name === 'table_aggregate' && typeof args.outputPath === 'string' && args.outputPath.trim()) return 'write_file';
  return 'task';
}

export function classifyHarnessTool(call: HarnessTool, resumed = false): ToolClassification & { operation: Operation } {
  const detected = operationFor(call);
  const operation = resumed && detected === 'task' ? 'resume' : detected;
  return { operation, ...operations[operation] };
}

interface TypedStep {
  call: HarnessTool;
  classification: ReturnType<typeof classifyHarnessTool>;
}

function verifiedProof(step: TypedStep): HarnessVerification | undefined {
  const { call, classification } = step;
  if (call.status === 'done' && !knownFailure(step) && call.verification === classification.proof) return classification.proof;
}

function knownFailure({ call }: TypedStep): HarnessFailure | undefined {
  switch (call.harnessFailure) {
    case 'observation_required':
    case 'readback_failed':
    case 'duplicate_risk':
      return call.harnessFailure;
  }
}

function argumentText(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 2_000 && value.trim() ? value.trim() : undefined;
}

function retryTarget({ call, classification }: TypedStep): string | undefined {
  const args = call.args ?? {};
  if (classification.action === 'browser_submit') return;
  const url = argumentText(args.url);
  const app = argumentText(args.app);
  if (classification.operation === 'fill_fields' && Array.isArray(args.fields)) {
    const labels = args.fields.map((field: unknown) => typeof field === 'object' && field !== null &&
      'label' in field ? argumentText(field.label) : undefined);
    if (labels.length && labels.every((label) => label !== undefined)) return JSON.stringify([url, labels.sort()]);
  }
  const selector = argumentText(args.selector);
  const label = argumentText(args.label) ?? (selector && !/^@?(?:u|ocr)\d+$/i.test(selector) ? selector : undefined);
  const inputPath = argumentText(args.path);
  const outputPath = argumentText(args.outputPath);
  if (label || inputPath || outputPath) return JSON.stringify([app, url, label, inputPath, outputPath]);
}

function sameRetryTarget(left: TypedStep, right: TypedStep): boolean {
  if (left.classification.operation !== right.classification.operation) return false;
  const target = retryTarget(left);
  return target !== undefined && target === retryTarget(right);
}

function isFreshObservation({ call, classification }: TypedStep): boolean {
  if (call.status !== 'done') return false;
  if (classification.operation === 'browser_observation') {
    return ['snapshot', 'navigate', 'wait_for', 'wait_for_text'].includes(String(call.args?.action));
  }
  return classification.operation === 'desktop_observation' &&
    ['inspect_tree', 'open_or_focus_app', 'screenshot'].includes(String(call.args?.action));
}

export function collectHarnessEvidence(reply: ChatMessage): HarnessEvidence | undefined {
  if (reply.runStatus === 'running' || !reply.toolCalls?.length) return;
  const steps = reply.toolCalls.map((call) => ({ call, classification: classifyHarnessTool(call, Boolean(reply.taskOriginId)) }));
  const feedback = reply.wrongAction === true;
  const completed = reply.runStatus === 'completed';
  const explicit = feedback && reply.wrongActionToolId ? steps.find(({ call }) => call.id === reply.wrongActionToolId) : undefined;
  const relevant = steps.filter(({ classification }) => classification.operation !== 'task' && classification.operation !== 'resume');
  const chosen = explicit ??
    (!feedback && completed ? relevant.filter(verifiedProof).at(-1) : undefined) ??
    relevant.find(({ classification }) => classification.action === 'browser_submit') ??
    (feedback ? relevant.find((step) => knownFailure(step) && !verifiedProof(step)) : undefined) ??
    relevant.find(({ classification, call }) => classification.mutates && call.status === 'error') ??
    relevant.find(({ classification }) => classification.mutates) ??
    relevant[0] ?? steps[0];
  const { classification, call } = chosen;
  const index = steps.indexOf(chosen);
  const proof = verifiedProof(chosen);
  const verified = completed && !reply.assistedExecution && proof !== undefined;
  const previousFailure = verified ? steps.slice(0, index).find((step) =>
    (step.call.status === 'error' || knownFailure(step) !== undefined) && sameRetryTarget(step, chosen)) : undefined;
  const verifiedCorrection = feedback && completed && !reply.assistedExecution &&
    steps.slice(index + 1).some((step) => verifiedProof(step) && sameRetryTarget(chosen, step));
  const reobserved = feedback && steps.slice(index + 1).some((step) =>
    step.classification.family === classification.family && isFreshObservation(step));
  let recovery: HarnessEvidence['recovery'] = 'none';
  if (previousFailure || verifiedCorrection) recovery = 'verified_retry';
  else if (reobserved) recovery = 'reobserve';
  else if (reply.taskOriginId && completed) recovery = 'resumed';
  const verification = proof ?? (completed && call.status === 'done' ? 'inferred' : 'none');
  const reason = knownFailure(chosen) ?? (previousFailure ? knownFailure(previousFailure) : undefined) ??
    (feedback ? 'reported_wrong_action' : verified ? 'verified_result' : call.status === 'error' ? 'action_failed' : 'verification_missing');
  // Only bounded operation, outcome and evidence categories may leave this function.
  return {
    family: classification.family, check: classification.check, action: classification.action,
    operation: classification.operation, outcome: feedback ? 'feedback' : verified ? 'verified' : 'unconfirmed',
    reason, recovery, verification
  };
}
