import { createHash } from 'node:crypto';
import {
  additionalChecks,
  additionalCommands,
  afterRepair,
  ambiguousAddition
} from '../../shared/repairIntent';
import type { TaskCheckpoint } from '../../shared/types';
import type { SteeringNote } from './planAndSteering';
import { npmInvocation } from './projectContext';
import { BoundChecks, discoverCheck } from './quotedChecks';
import { steeringLimit } from './steeringLimits';
import { repairSourceStamp } from './repairSnapshot';
import type { VerifyCheckKind } from './tools/codexVerifyAndReview';

type Proofs = NonNullable<NonNullable<TaskCheckpoint['project']>['checkAdditions']>;
type Target = { kind: VerifyCheckKind; command?: string };
const changed = '补充检查与原任务或执行记录不一致，请重新发起项目检查。';
const sourceChanged = '无法确认补充检查与原检查针对同一份源码，请核对项目后重新发起检查。';

export function requestedAdditions(text: string): Target[] | undefined {
  return additionalCommands(text) ?? additionalChecks(text)?.map((kind) => ({ kind }));
}

/** Record the pre-execution inventory once. An oversized or linked tree may
 * still run a single check but cannot safely reuse that result in a group. */
export function reserveRepairSource(targets: BoundChecks, checkpoint: TaskCheckpoint) {
  if (!checkpoint.project || targets.sourceStamp) return;
  try {
    checkpoint.project.steeringSourceStamp = repairSourceStamp(targets.cwd);
  } catch {
    delete checkpoint.project.steeringSourceStamp;
  }
}

/** A checkpoint cannot introduce, remove or change an instruction. The note
 * belongs to the original assistant reply, including across repeated resumes. */
function verifyOwners(targets: BoundChecks, checkpoint: TaskCheckpoint) {
  const { messages } = targets.session;
  const notes = checkpoint.steeringNotes ?? [];
  const owners = messages.flatMap((message, index) =>
    message.role === 'assistant' &&
    !message.inherited &&
    (messages[index - 1]?.id === checkpoint.userMessageId ||
      message.taskOriginId === checkpoint.userMessageId)
      ? (message.steeringNotes ?? [])
      : []
  );
  // A missing withdrawal or read-only instruction could re-enable a check.
  if (
    !checkpoint.project?.checkAdditions &&
    ![...owners, ...notes].some(
      (note) =>
        steeringLimit(note.text) ||
        requestedAdditions(note.text) ||
        ambiguousAddition(note.text) ||
        /(?:只|仅)(?:需|要)?(?:跑|运行|执行)|\bonly (?:run|execute)\b/iu.test(note.text)
    )
  )
    return;
  if (
    owners.length !== notes.length ||
    new Set(notes.map((note) => note.id)).size !== notes.length ||
    notes.some(
      (note, i) =>
        note.id !== owners[i].id ||
        note.text !== owners[i].text ||
        note.createdAt !== owners[i].createdAt ||
        note.appliedAt !== owners[i].appliedAt ||
        note.control !== owners[i].control
    )
  )
    throw new Error(changed);
}

/** Derive every new entry locally. Preserve the original task's ordered
 * bindings and filters. A saved proof never supplies executable text. */
export function extendRepairChecks(
  targets: BoundChecks,
  checkpoint: TaskCheckpoint,
  notes: readonly SteeringNote[],
  classify: (command: string) => VerifyCheckKind | undefined,
  restoring = false
) {
  const state = checkpoint.project;
  if (!state) throw new Error(changed);
  if (restoring) verifyOwners(targets, checkpoint);
  const saved = state.checkAdditions ?? [];
  if (!Array.isArray(saved)) throw new Error(changed);
  const proofs: Proofs = restoring ? [] : [...saved];
  const checks = [...targets.checks];
  const sourceStamp = targets.sourceStamp ?? state.steeringSourceStamp;
  for (const note of notes) {
    if (note.control || (restoring && !note.appliedAt)) continue;
    const requests = requestedAdditions(note.text);
    if (!requests) {
      if (ambiguousAddition(note.text))
        throw new Error('补充要求包含额外限制或命令参数，无法确认执行范围。请核对后单独指定要运行的检查。');
      continue;
    }
    const deferred = afterRepair(note.text);
    if (deferred && targets.intent !== 'repair')
      throw new Error('当前任务仅复验，没有源码修复步骤。请明确要追加的检查。');
    for (const { kind, command } of requests) {
      const previous = checks.filter((item) => item.kind === kind);
      if (previous.length > 1) throw new Error('原任务包含多条同类命令，请明确要运行的检查。');
      const item = previous[0] ?? discoverCheck(targets.session, targets.cwd, kind, classify);
      if (command && npmInvocation(command) !== npmInvocation(item.command))
        throw new Error('指定命令与项目配置或原检查参数不一致，未替换原命令。');
      if (previous.length) continue;
      if (checks.length >= 4) throw new Error('一次最多核对四项检查，请缩小范围。');
      const proof = saved[proofs.length];
      const revision = restoring
        ? proof?.revision
        : (targets.revision(checkpoint) ??
          (checkpoint.fileOutputs?.length || checkpoint.removedFiles?.length ? undefined : 'baseline'));
      if (!revision || !/^(?:baseline|rerun|[a-f0-9]{64})$/u.test(revision)) throw new Error(sourceChanged);
      const stamp = createHash('sha256')
        .update(
          JSON.stringify([
            checkpoint.userMessageId,
            targets.cwd,
            targets.intent,
            sourceStamp,
            revision,
            note.id,
            note.text,
            ...checks.map((check) => [check.command, check.inputs.stamp, check.reference?.stamp]),
            item.kind,
            item.command,
            item.inputs.stamp
          ])
        )
        .digest('hex');
      if (restoring && proof?.stamp !== stamp) throw new Error(changed);
      proofs.push({ stamp, revision });
      checks.push({ ...item, addedAtRevision: revision, afterRepair: deferred });
    }
  }
  if (restoring && saved.length !== proofs.length) throw new Error(changed);
  if (checks.length === targets.checks.length) return { targets, proofs };
  if (!sourceStamp) throw new Error(sourceChanged);
  const expanded = new BoundChecks(targets.session, targets.cwd, targets.intent, checks, sourceStamp);
  expanded.assertCurrent();
  expanded.assertSources(checkpoint);
  // Includes edits already made before the user named a new test entry.
  if (!expanded.revision(checkpoint)) throw new Error(sourceChanged);
  return { targets: expanded, proofs };
}
