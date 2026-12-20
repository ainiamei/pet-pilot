import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isCommentPath, type FileVersionGuard } from '../../shared/fileReview';

export function sourceFileName(workspace: string, file: string): string | undefined {
  if (!path.isAbsolute(workspace) || !path.isAbsolute(file)) return;
  const relative = path.relative(workspace, file).split(path.sep).join('/');
  if (isCommentPath(relative)) return relative;
}

function identity(stat: fs.BigIntStats): string {
  return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
}

// A missing leaf still has a location. Resolve the existing prefix so replacing
// its parent with a symlink or junction cannot redirect a later restoration.
function missingVersion(absolute: string): FileVersionGuard {
  let parent = path.dirname(absolute);
  while (true) {
    const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (stat) {
      const real = fs.realpathSync.native(parent);
      const directory = fs.statSync(real, { bigint: true });
      if (!directory.isDirectory()) throw new Error('无法确认文件的上级目录。');
      return {
        realPath: path.resolve(real, path.relative(parent, absolute)),
        exists: false,
        identity: identity(directory)
      };
    }
    const next = path.dirname(parent);
    if (next === parent) throw new Error('找不到文件的上级目录。');
    parent = next;
  }
}

/** Capture the actual file, including its identity when replaced with identical bytes. */
export function captureFileVersion(
  filePath: string,
  read?: { realPath: string; maxBytes: number; chunks: Buffer[] },
  expected?: fs.BigIntStats
): FileVersionGuard {
  const absolute = path.resolve(filePath);
  const initial = fs.lstatSync(absolute, { bigint: true, throwIfNoEntry: false });
  if (!initial && expected) throw new Error('核验期间文件已消失。');
  if (!initial) return missingVersion(absolute);
  const check = (stat: fs.BigIntStats) => {
    if (!stat.isFile() || stat.nlink !== 1n) throw new Error('仅支持没有链接的普通文件。');
    if (
      identity(initial) !== identity(stat) ||
      initial.size !== stat.size ||
      initial.mtimeNs !== stat.mtimeNs ||
      initial.ctimeNs !== stat.ctimeNs
    ) {
      throw new Error('核验期间文件已发生变化。');
    }
  };
  check(initial);
  if (expected) check(expected);
  const realPath = fs.realpathSync.native(absolute);
  if (read && (read.realPath !== realPath || initial.size > BigInt(read.maxBytes))) {
    throw new Error('文件路径或大小超出预览范围。');
  }
  const fd = fs.openSync(
    realPath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
  );
  try {
    check(fs.fstatSync(fd, { bigint: true }));
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const size = Number(initial.size);
    let remaining = size;
    while (remaining > 0) {
      const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null);
      if (!count) throw new Error('无法完整核验文件。');
      hash.update(buffer.subarray(0, count));
      read?.chunks.push(Buffer.from(buffer.subarray(0, count)));
      remaining -= count;
    }
    check(fs.fstatSync(fd, { bigint: true }));
    check(fs.lstatSync(absolute, { bigint: true }));
    if (realPath !== fs.realpathSync.native(absolute)) throw new Error('核验期间文件路径发生变化。');
    return { realPath, exists: true, identity: identity(initial), digest: hash.digest('hex'), size };
  } finally {
    fs.closeSync(fd);
  }
}

/** HFS and some shared drives can report identical metadata across edits.
 * Hash in fixed-size chunks, skipping the extra pass on high-resolution clocks. */
export function coarseFileDigest(file: string, info: fs.BigIntStats) {
  if (
    !info.isFile() ||
    info.nlink !== 1n ||
    info.mtimeNs % 1_000_000n !== 0n ||
    info.ctimeNs % 1_000_000n !== 0n
  )
    return undefined;
  return captureFileVersion(file, undefined, info).digest;
}

export function matchesFileVersion(filePath: string, expected: FileVersionGuard): boolean {
  try {
    const current = captureFileVersion(filePath);
    return (
      current.realPath === expected.realPath &&
      current.exists === expected.exists &&
      current.identity === expected.identity &&
      current.digest === expected.digest &&
      current.size === expected.size
    );
  } catch {
    return false;
  }
}

function checkDescriptor(fd: number, version: FileVersionGuard) {
  const actual = fs.fstatSync(fd, { bigint: true });
  if (!actual.isFile() || actual.nlink !== 1n || identity(actual) !== version.identity) {
    throw new Error('文件身份已变化，已停止撤销。');
  }
}

const noFollow = fs.constants.O_NOFOLLOW ?? 0;

function copyVerified(source: string, expected: FileVersionGuard, destination: number) {
  const input = fs.openSync(source, fs.constants.O_RDONLY | noFollow);
  try {
    checkDescriptor(input, expected);
    if (expected.size === undefined || !expected.digest) throw new Error('快照记录不完整。');
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    while (position < expected.size) {
      const count = fs.readSync(
        input,
        buffer,
        0,
        Math.min(buffer.length, expected.size - position),
        position
      );
      if (!count) throw new Error('快照读取不完整。');
      hash.update(buffer.subarray(0, count));
      let offset = 0;
      while (offset < count) {
        const written = fs.writeSync(destination, buffer, offset, count - offset, position + offset);
        if (!written) throw new Error('快照写入不完整。');
        offset += written;
      }
      position += count;
    }
    if (hash.digest('hex') !== expected.digest || fs.fstatSync(input).size !== expected.size) {
      throw new Error('恢复期间备份内容已变化。');
    }
    fs.ftruncateSync(destination, position);
    fs.fsyncSync(destination);
  } finally {
    fs.closeSync(input);
  }
}

// Bind writes to the verified descriptor to preserve the identity for earlier
// undos. Keep a temporary recovery copy until the restore has been verified.
export function restoreExisting(
  backup: string,
  file: string,
  version: FileVersionGuard,
  backupVersion = captureFileVersion(backup)
): void {
  if (!backupVersion.exists || !matchesFileVersion(backup, backupVersion))
    throw new Error('历史快照已变化，未执行撤销。');
  const recovery = path.join(path.dirname(backup), '.recovery-' + randomUUID() + '.bak');
  const fd = fs.openSync(file, fs.constants.O_RDWR | noFollow);
  let cleanup = false;
  try {
    checkDescriptor(fd, version);
    fs.copyFileSync(file, recovery, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
    cleanup = true;
    const current = captureFileVersion(recovery);
    if (!current.exists || current.digest !== version.digest || !matchesFileVersion(file, version)) {
      throw new Error('文件已变化，未执行撤销。');
    }
    try {
      copyVerified(backup, backupVersion, fd);
      if (!matchesFileVersion(file, { ...version, digest: backupVersion.digest, size: backupVersion.size }))
        throw new Error('恢复后的文件内容不一致。');
    } catch (error) {
      try {
        checkDescriptor(fd, version);
        copyVerified(recovery, current, fd);
        if (!matchesFileVersion(file, version)) throw new Error('无法核验原始内容。');
      } catch {
        cleanup = false;
        throw new Error('撤销中断，已保留操作前的副本：' + recovery);
      }
      throw error;
    }
  } finally {
    fs.closeSync(fd);
    if (cleanup) {
      try {
        fs.unlinkSync(recovery);
      } catch {
        // Deleting an extra recovery copy must not trigger a repeated file action.
      }
    }
  }
}
