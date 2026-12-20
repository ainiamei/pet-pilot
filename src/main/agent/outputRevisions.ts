import { lstatSync } from 'node:fs';
import path from 'node:path';
import type { FileOutputCheck, TaskCheck, TaskRequirements } from '../../shared/types';
import { fileOutputContent, guardedTextVersion } from './taskChecks';
import { assertTaskPath } from './taskPath';

function exactText(requirements: TaskRequirements, file: string) {
  return requirements.outputContent
    ?.find((rule) => rule.kind === 'exact' && rule.path === file)
    ?.text.replace(/\r\n/g, '\n');
}

/** Retire only the model's obsolete prediction. Keep the original baseline,
 * the write receipt, and independent checks on all other deliverables. */
export function reconcileOutputChecks(
  before: TaskRequirements,
  after: TaskRequirements,
  checks: readonly TaskCheck[],
  written: readonly FileOutputCheck[]
): TaskCheck[] {
  const existing = new Set(before.outputs.map((output) => output.path));
  const active = new Set(after.outputs.map((output) => output.path));
  return checks.flatMap((check): TaskCheck[] => {
    if (check.type !== 'file_output' && check.type !== 'office_content') return [check];
    if (existing.has(check.path) && !active.has(check.path)) {
      return written.some((output) => output.path === check.path) ? [check] : [];
    }
    if (check.type === 'file_output' && check.content && active.has(check.path)) {
      const text = exactText(after, check.path);
      if (text !== undefined && text !== exactText(before, check.path)) {
        // The latest write's digest is merged at verification. Text rules are
        // checked independently, including the case where no rewrite occurred.
        return [
          {
            type: check.type,
            path: check.path,
            baseline: check.baseline,
            baselineContent: check.baselineContent
          }
        ];
      }
    }
    return [check];
  });
}

function targetVersion(workspace: string, file: string) {
  try {
    assertTaskPath(workspace, file);
    const stat = lstatSync(file, { bigint: true });
    return stat.nlink === 1n ? guardedTextVersion(file, stat) : null;
  } catch {
    return null;
  }
}

export function recordExactWrite(workspace: string, requirements: TaskRequirements, output: FileOutputCheck) {
  const text = exactText(requirements, output.path);
  if (text === undefined || !output.content) return;
  output.exactWrite = {
    version: targetVersion(workspace, output.path),
    ruleHash: fileOutputContent(text).sha256
  };
}

/** A changed instruction can revise this task's own text once. It never
 * authorizes replacing another file, even if its contents are identical. */
export function prepareOutputRevision(
  workspace: string,
  requirements: TaskRequirements,
  output: FileOutputCheck
) {
  const receipt = output.exactWrite;
  const text = exactText(requirements, output.path);
  if (
    !receipt ||
    !output.content ||
    text === undefined ||
    fileOutputContent(text).sha256 === receipt.ruleHash
  ) {
    throw new Error('该文件已写入，未收到新的明确正文要求，已阻止重复写入。');
  }
  const verify = (file: string) => {
    if (
      !receipt.version ||
      path.resolve(file) !== output.path ||
      targetVersion(workspace, file) !== receipt.version
    ) {
      throw new Error('更正前文件已被编辑、替换或移走。已保留现有内容，请重新核对文件。');
    }
  };
  verify(output.path);
  return verify;
}
