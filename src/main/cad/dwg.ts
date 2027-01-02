import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, copyFile, lstat, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { captureFileVersion } from '../store/fileVersionGuard';
import { partGeometry, record, type Drawing } from '../../shared/cad';
import {
  commands,
  editModel,
  initialize,
  parseModel,
  summarize,
  verifyDrawing,
  verifyDimensions,
  verifyEdits
} from './dwgModel';

const execute = promisify(execFile);
const maxBytes = 16 * 1024 * 1024;
type Program = 'dwgadd' | 'dwgread' | 'dwgwrite';

async function executable(name: Program) {
  const file = process.platform === 'win32' ? name + '.exe' : name;
  const dirs = [
    process.env.INTOVO_LIBREDWG_BIN,
    ...(process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']),
    ...(process.env.PATH ?? '').split(path.delimiter)
  ];
  for (const dir of dirs) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const bin = path.join(dir, file);
    try {
      await access(bin, constants.X_OK);
      return bin;
    } catch {
      continue;
    }
  }
  throw Error(
    '未找到 LibreDWG 的 ' +
      name +
      '。请安装 LibreDWG 并重启 Intovo，或设置 INTOVO_LIBREDWG_BIN 指向工具目录。'
  );
}
async function run(dir: string, program: Program, args: string[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  const bin = await executable(program);
  try {
    const result = await execute(bin, args, {
      cwd: dir,
      timeout: 30000,
      signal,
      windowsHide: true,
      encoding: 'utf8',
      maxBuffer: 80 * 1024 * 1024,
      killSignal: 'SIGKILL'
    });
    if (/\b(?:ERROR|FATAL)\b/i.test(result.stderr)) throw Error('转换出错');
    return result.stdout;
  } catch {
    signal?.throwIfAborted();
    throw Error(
      'LibreDWG ' + program + ' 无法安全处理这张图，可能存在不兼容的对象、文件损坏或超出处理限制。'
    );
  }
}
async function source(file: string) {
  const info = await lstat(file, { bigint: true });
  if (!info.isFile() || info.size < 6n || info.size > BigInt(maxBytes))
    throw Error('请选择不超过 16 MB 的本地 DWG 文件。');
  const chunks: Buffer[] = [];
  const pin = captureFileVersion(file, { realPath: await realpath(file), maxBytes, chunks }, info);
  if (!pin.exists || !pin.digest) throw Error('无法确认图纸版本。');
  const bytes = Buffer.concat(chunks);
  const version = bytes.subarray(0, 6).toString('latin1');
  if (!/^AC10\d\d$/.test(version)) throw Error('文件头与 DWG 格式不符。');
  // Replacing the selected file with an identical copy must invalidate a pending edit.
  const revision = createHash('sha256')
    .update(JSON.stringify([pin.realPath, pin.identity, pin.digest]))
    .digest('hex');
  return { bytes, version, revision, digest: pin.digest };
}
async function decode(dir: string, file: string, signal?: AbortSignal) {
  const json = await run(dir, 'dwgread', ['-O', 'JSON', file], signal);
  try {
    return parseModel(JSON.parse(json));
  } catch {
    throw Error('无法完整解析 DWG 数据，请检查图纸版本和文件内容。');
  }
}
function fileName(input: unknown, base: string) {
  if (
    typeof input !== 'string' ||
    !input.trim() ||
    path.extname(input).toLowerCase() !== '.dwg' ||
    input.includes('\0')
  )
    throw Error('请选择 .dwg 格式的文件。');
  return path.resolve(base, input);
}
export async function cadDrawing(
  request: unknown,
  base: string,
  signal?: AbortSignal,
  verifyDestination?: (file: string) => void,
  verifyResult?: (drawing: Drawing) => void
): Promise<Drawing> {
  if (!record(request)) throw Error('无效的 CAD 请求。');
  const { action } = request;
  if (action !== 'inspect' && action !== 'create' && action !== 'patch')
    throw Error('请选择新建、读取或修改。');
  const dir = await mkdtemp(path.join(tmpdir(), 'intovo-dwg-'));
  try {
    const out = action === 'inspect' ? '' : fileName(request.outputPath, base);
    let model;
    let changes;
    let original: string | undefined;
    if (action === 'create') {
      const shapes = partGeometry(request.part);
      await writeFile(path.join(dir, 'part.add'), commands(shapes));
      await run(dir, 'dwgadd', ['--as', 'r2000', '-o', 'initial.dwg', 'part.add'], signal);
      model = await decode(dir, 'initial.dwg', signal);
      initialize(model, shapes);
    } else {
      original = fileName(request.path, base);
      const current = await source(original);
      if (action === 'patch' && current.revision !== request.revision)
        throw Error('原图已变化或尚未读取，请重新读取图纸并确认图元编号。');
      await writeFile(path.join(dir, 'source.dwg'), current.bytes);
      model = await decode(dir, 'source.dwg', signal);
      const drawing = summarize(model, original, current.revision, current.version);
      if (action === 'inspect') return drawing;
      if (out === original) throw Error('请为修改后的图纸指定新文件名。');
      changes = editModel(model, drawing, request.edits);
    }
    const expected = summarize(model, out, '', 'AC1015');
    await writeFile(path.join(dir, 'edit.json'), JSON.stringify(model));
    await run(dir, 'dwgwrite', ['--as', 'r2000', '-I', 'JSON', '-o', 'verified.dwg', 'edit.json'], signal);
    const target = path.join(dir, 'verified.dwg');
    const result = await source(target);
    const savedModel = await decode(dir, 'verified.dwg', signal);
    const verified = summarize(savedModel, out, result.revision, result.version);
    verifyDrawing(expected, verified);
    if (changes) verifyEdits(changes, verified);
    verifyDimensions(model, savedModel);
    verifyResult?.(verified);
    if (original && (await source(original)).revision !== request.revision)
      throw Error('保存期间原图发生变化，请重新读取。');
    signal?.throwIfAborted();
    verifyDestination?.(out);
    try {
      await copyFile(target, out, constants.COPYFILE_EXCL);
    } catch (error) {
      if (record(error) && error.code === 'EEXIST') throw Error('目标文件已存在，请另选文件名。');
      throw Error('无法保存，请确认目标文件夹已存在且可写。');
    }
    const published = await source(out);
    if (published.digest !== result.digest) throw Error('目标文件与校验版本不一致，请重新检查保存目录。');
    return { ...verified, revision: published.revision };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
