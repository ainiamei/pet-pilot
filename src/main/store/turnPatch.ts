import { formatPatch, structuredPatch } from 'diff';
import { isCommentPath } from '../../shared/fileReview';

type FileMode = '100644' | '100755';

export interface TurnPatchFile {
  path: string;
  /** Missing means absent. A zero-length buffer represents an existing empty file. */
  before?: Buffer;
  after?: Buffer;
  beforeMode?: FileMode;
  afterMode?: FileMode;
}

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_LINES = 120_000;

// Bound tokenization before jsdiff allocates a string for every line.
function countLines(text: string) {
  let lines = 0;
  let index = 0;
  while (index < text.length) {
    lines++;
    if (lines > MAX_LINES) break;
    const end = text.indexOf('\n', index);
    if (end < 0) break;
    index = end + 1;
  }
  return lines;
}

function readText(bytes?: Buffer) {
  if (bytes === undefined) return '';
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_BYTES)
    throw new Error('文件内容无效或超过 2 MiB，无法生成补丁。');
  if (bytes.includes(0)) throw new Error('二进制文件无法生成文本补丁。');
  try {
    // Keep the BOM as part of the first line and reject lossy decoding.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error('文件不是有效的 UTF-8 文本，无法生成补丁。');
  }
}

function filePatch(file: TurnPatchFile) {
  const { before, after, path, beforeMode, afterMode } = file;
  const isCreate = before === undefined;
  const isDelete = after === undefined;
  if (isCreate && isDelete) throw new Error('缺少补丁所需的文件版本。');
  if (
    (beforeMode !== undefined && (isCreate || (beforeMode !== '100644' && beforeMode !== '100755'))) ||
    (afterMode !== undefined && (isDelete || (afterMode !== '100644' && afterMode !== '100755')))
  )
    throw new Error('补丁的文件权限记录无效。');

  const source = readText(before);
  const target = readText(after);
  const changedMode = beforeMode !== undefined && afterMode !== undefined && beforeMode !== afterMode;
  if (!isCreate && !isDelete && source === target && !changedMode) return '';
  if (countLines(source) + countLines(target) > MAX_LINES) throw new Error('文件行数过多，无法生成补丁。');
  const patch = structuredPatch(
    isCreate ? '/dev/null' : 'a/' + path,
    isDelete ? '/dev/null' : 'b/' + path,
    source,
    target,
    undefined,
    undefined,
    { context: 3, timeout: 50, maxEditLength: 4000 }
  );
  if (!patch) throw new Error('改动范围过大，无法生成完整补丁。');
  // Git's extended headers carry creations and deletions even without a text hunk.
  return formatPatch({
    ...patch,
    isGit: true,
    isCreate,
    isDelete,
    oldMode: isDelete || changedMode ? beforeMode : undefined,
    newMode: isCreate || changedMode ? afterMode : undefined
  });
}

/** Produce one complete patch without consulting the working tree or the index. */
export function buildTurnPatch(files: readonly TurnPatchFile[]): string {
  if (!Array.isArray(files)) throw new Error('补丁文件清单无效。');
  const paths = new Set<string>();
  const patches: string[] = [];
  let size = 0;
  const deadline = performance.now() + 400;
  for (const file of files) {
    if (!isCommentPath(file?.path) || /[\uD800-\uDFFF]/u.test(file.path))
      throw new Error('补丁包含不可用的工作区路径。');
    const key = file.path.normalize('NFC').toLowerCase();
    if (paths.has(key)) throw new Error('补丁包含重复或易混淆的文件路径。');
    paths.add(key);
    const patch = filePatch(file);
    size += Buffer.byteLength(patch);
    if (size > MAX_BYTES) throw new Error('完整补丁超过 2 MiB，请分文件查看。');
    if (performance.now() > deadline) throw new Error('生成补丁超时，请分文件查看。');
    patches.push(patch);
  }
  return patches.join('');
}
