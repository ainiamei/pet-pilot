import { lstatSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import type { FileOutputCheck, TaskCheckpoint, TaskRequirements } from '../../shared/types';
import { fileOutputContent, prepareTextWrite } from './taskChecks';
import { protectOriginalFiles } from './taskRequirements';
import { assertOutputContent } from './outputContent';

/** Record the expected bytes before the first write. Prior edits to the same file share one baseline. */
export function recordPlannedEdits(
  checkpoint: TaskCheckpoint,
  requirements: TaskRequirements,
  edits: ReadonlyArray<{ path: string; content: string | null }>,
  assertPath: (file: string) => void,
  capture?: (proof: FileOutputCheck, previous?: FileOutputCheck) => void
) {
  protectOriginalFiles(
    requirements,
    edits.map((edit) => edit.path)
  );
  const outputs = new Map((checkpoint.fileOutputs ?? []).map((output) => [output.path, output]));
  if (requirements.outputContent?.length) {
    const final = new Map(edits.map((edit) => [edit.path, edit.content]));
    for (const [file, body] of final) assertOutputContent(requirements, file, body);
  }
  const removed = new Set(checkpoint.removedFiles);
  const proofs: FileOutputCheck[] = [];
  for (const { path, content } of edits) {
    assertPath(path);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry && !entry.isFile()) throw new Error('编辑目标不是普通文件，请核对实际路径。');
    if (content === null) {
      outputs.delete(path);
      removed.add(path);
      continue;
    }
    const previous = outputs.get(path);
    const proof: FileOutputCheck = previous
      ? {
          type: 'file_output',
          path,
          baseline: previous.baseline,
          baselineContent: previous.baselineContent,
          content: fileOutputContent(content)
        }
      : prepareTextWrite(path, content);
    capture?.(proof, previous);
    proofs.push(proof);
    outputs.set(path, proof);
    removed.delete(path);
  }
  checkpoint.removedFiles = [...removed];
  checkpoint.fileOutputs = [...outputs.values()];
  return proofs;
}

export async function verifyRemovals(files: readonly string[] = []): Promise<boolean[]> {
  return Promise.all(
    files.map((file) =>
      lstat(file).then(
        () => false,
        (error: NodeJS.ErrnoException) => error.code === 'ENOENT'
      )
    )
  );
}
