import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FileVersionGuard } from '../../shared/fileReview';
import { captureFileVersion, matchesFileVersion, restoreExisting } from './fileVersionGuard';
import { readJsonWithBackupRecovery, writeJsonAtomicSync } from './atomicPersistence';

export type UndoOpKind = 'file_write' | 'file_move' | 'todo_add' | 'memory_add';

export interface UndoOperation {
  kind: UndoOpKind;
  label: string;
  filePath?: string;
  existedBefore?: boolean;
  snapshotFile?: string;
  snapshotVersion?: FileVersionGuard;
  fromPath?: string;
  toPath?: string;
  todoId?: string;
  memoryId?: string;
}

export interface UndoTransaction {
  id: string;
  sessionId?: string;
  label: string;
  createdAt: number;
  rolledBackAt?: number;
  requireSeal?: boolean;
  seal?: Array<{ filePath: string; version: FileVersionGuard }>;
  ops: UndoOperation[];
}

export interface RollbackHooks {
  requireSealedFiles?: boolean;
  deleteTodo?: (id: string) => void;
  deleteMemory?: (id: string) => void;
}

export interface RollbackResult {
  ok: boolean;
  txId?: string;
  restoredCount: number;
  warnings: string[];
  summary: string;
}

interface RecordOptions {
  txId?: string;
  sessionId?: string;
  label?: string;
  requireSeal?: boolean;
}

// Collect every final path, including missing paths and both sides of a move.
// Reject incomplete or damaged metadata before undoing even the first change.
function filePaths(tx: UndoTransaction): Set<string> {
  const paths = new Set<string>();
  for (const op of tx.ops) {
    if (op.kind === 'file_write') {
      if (!op.filePath || typeof op.existedBefore !== 'boolean') throw new Error('原文件记录不完整。');
      paths.add(op.filePath);
      if (op.existedBefore) {
        if (!op.snapshotFile || !op.snapshotVersion?.exists) throw new Error('缺少完整的历史快照。');
        paths.add(op.snapshotFile);
      }
    } else if (op.kind === 'file_move') {
      if (!op.fromPath || !op.toPath) throw new Error('移动记录不完整。');
      paths.add(op.fromPath);
      paths.add(op.toPath);
    }
  }
  return paths;
}

function verifySeal(tx: UndoTransaction): Map<string, FileVersionGuard> {
  if (!tx.seal?.length) throw new Error('操作未完成或缺少可核验的写入记录。');
  const paths = filePaths(tx);
  const expected = new Map(tx.seal.map(({ filePath, version }) => [filePath, version]));
  if (paths.size !== expected.size || paths.size !== tx.seal.length) throw new Error('文件版本记录不完整。');
  for (const file of paths) {
    const version = expected.get(file);
    if (!version || !matchesFileVersion(file, version))
      throw new Error('文件或快照已变化，请先核对：' + path.basename(file));
  }
  // Simulate path occupancy in reverse. A source in an earlier move might
  // itself be the destination of a later rename in the same batch.
  const occupied = new Map([...expected].map(([file, version]) => [file, version.exists]));
  for (const op of [...tx.ops].reverse()) {
    if (op.kind === 'file_move' && op.fromPath && op.toPath) {
      if (occupied.get(op.fromPath) || !occupied.get(op.toPath))
        throw new Error('移动路径冲突，请核对文件位置。');
      occupied.set(op.fromPath, true);
      occupied.set(op.toPath, false);
    } else if (op.kind === 'file_write' && op.filePath) {
      if (!op.existedBefore && !occupied.get(op.filePath))
        throw new Error('新建文件不存在，请核对文件位置。');
      if (op.snapshotFile && expected.get(op.snapshotFile)?.realPath !== op.snapshotVersion?.realPath) {
        throw new Error('原始文件与备份记录不一致。');
      }
      occupied.set(op.filePath, Boolean(op.existedBefore));
    }
  }
  return expected;
}

export class ActionUndoLedger {
  private filePath: string;
  private snapshotDir: string;
  private maxTransactions: number;
  private transactions: UndoTransaction[] = [];

  constructor(dataDir: string, maxTransactions = 60) {
    this.filePath = path.join(dataDir, 'undo-ledger.json');
    this.snapshotDir = path.join(dataDir, 'undo-snapshots');
    this.maxTransactions = Math.max(10, Math.min(200, maxTransactions));
    const loaded = readJsonWithBackupRecovery<{ transactions?: UndoTransaction[] }>(this.filePath);
    if (loaded.data && Array.isArray(loaded.data.transactions)) {
      this.transactions = loaded.data.transactions.slice(0, this.maxTransactions);
    }
  }

  private persist(): void {
    try {
      writeJsonAtomicSync(
        this.filePath,
        { version: 1, updatedAt: Date.now(), transactions: this.transactions },
        { mode: 0o600 }
      );
    } catch {}
  }

  private ensureTx(opts: RecordOptions & { label: string }): UndoTransaction {
    if (opts.txId) {
      const existing = this.transactions.find((t) => t.id === opts.txId && !t.rolledBackAt);
      if (existing) {
        if (existing.seal) throw new Error('已结束的撤销事务不能再追加操作。');
        if (opts.requireSeal) existing.requireSeal = true;
        return existing;
      }
    }
    const tx: UndoTransaction = {
      id: opts.txId || `tx_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      sessionId: opts.sessionId,
      requireSeal: opts.requireSeal,
      label: opts.label.slice(0, 80),
      createdAt: Date.now(),
      ops: []
    };
    this.transactions.unshift(tx);
    if (this.transactions.length > this.maxTransactions) {
      const dropped = this.transactions.splice(this.maxTransactions);
      for (const old of dropped) {
        for (const op of old.ops) {
          if (op.snapshotFile) {
            try {
              fs.rmSync(op.snapshotFile, { force: true });
            } catch {}
          }
        }
      }
    }
    return tx;
  }

  /**
   * Snapshot a file BEFORE writing/editing/overwriting it.
   * Safe for files up to 15 MB.
   */
  recordFileBeforeChange(filePath: string, opts: RecordOptions): UndoTransaction {
    const abs = path.resolve(filePath);
    const entry = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (opts.requireSeal && entry && (!entry.isFile() || entry.nlink !== 1))
      throw new Error('不能写入非普通文件或链接。');
    const existedBefore = fs.existsSync(abs) && fs.statSync(abs).isFile();
    let snapshotFile: string | undefined;

    if (existedBefore) {
      const stat = fs.statSync(abs);
      if (stat.size <= 15 * 1024 * 1024) {
        fs.mkdirSync(this.snapshotDir, { recursive: true });
        snapshotFile = path.join(this.snapshotDir, `snap_${randomUUID()}.bak`);
        fs.copyFileSync(abs, snapshotFile, fs.constants.COPYFILE_EXCL);
      }
    }

    return this.recordFileWrite(abs, opts, existedBefore, snapshotFile);
  }

  // The exclusive create has already succeeded. A failed create must never
  // put someone else's file in the undo history.
  recordCreatedFile(filePath: string, label: string, opts: RecordOptions = {}): UndoTransaction {
    return this.recordFileWrite(path.resolve(filePath), { ...opts, label }, false);
  }

  private recordFileWrite(
    abs: string,
    opts: RecordOptions,
    existedBefore: boolean,
    snapshotFile?: string
  ): UndoTransaction {
    const tx = this.ensureTx({
      txId: opts.txId,
      sessionId: opts.sessionId,
      requireSeal: opts.requireSeal,
      label: opts.label || `修改文件 ${path.basename(abs)}`
    });
    tx.ops.push({
      kind: 'file_write',
      label: existedBefore ? `覆盖/编辑 ${path.basename(abs)}` : `新建文件 ${path.basename(abs)}`,
      filePath: abs,
      existedBefore,
      snapshotFile,
      snapshotVersion: snapshotFile ? captureFileVersion(snapshotFile) : undefined
    });
    this.persist();
    return tx;
  }

  recordFileMove(fromPath: string, toPath: string, opts: RecordOptions): UndoTransaction {
    const fromAbs = path.resolve(fromPath);
    const toAbs = path.resolve(toPath);
    const tx = this.ensureTx({
      txId: opts.txId,
      sessionId: opts.sessionId,
      requireSeal: opts.requireSeal,
      label: opts.label || `移动/重命名 ${path.basename(fromAbs)}`
    });
    tx.ops.push({
      kind: 'file_move',
      label: `${path.basename(fromAbs)} → ${path.basename(toAbs)}`,
      fromPath: fromAbs,
      toPath: toAbs
    });
    this.persist();
    return tx;
  }

  recordBatchFileMoves(
    label: string,
    moves: Array<{ from: string; to: string }>,
    opts?: RecordOptions
  ): UndoTransaction | undefined {
    if (!moves.length) return undefined;
    const tx = this.ensureTx({
      txId: opts?.txId,
      sessionId: opts?.sessionId,
      requireSeal: opts?.requireSeal,
      label
    });
    for (const m of moves) {
      const fromAbs = path.resolve(m.from);
      const toAbs = path.resolve(m.to);
      tx.ops.push({
        kind: 'file_move',
        label: `${path.basename(fromAbs)} → ${path.basename(toAbs)}`,
        fromPath: fromAbs,
        toPath: toAbs
      });
    }
    this.persist();
    return tx;
  }

  recordTodoAdded(
    todoId: string,
    title: string,
    opts: { txId?: string; sessionId?: string }
  ): UndoTransaction {
    const tx = this.ensureTx({
      txId: opts.txId,
      sessionId: opts.sessionId,
      label: `新增待办 ${title.slice(0, 28)}`
    });
    tx.ops.push({
      kind: 'todo_add',
      label: `待办: ${title.slice(0, 48)}`,
      todoId
    });
    this.persist();
    return tx;
  }

  recordMemoryAdded(
    memoryId: string,
    content: string,
    opts: { txId?: string; sessionId?: string }
  ): UndoTransaction {
    const tx = this.ensureTx({
      txId: opts.txId,
      sessionId: opts.sessionId,
      label: `新增记忆 ${content.slice(0, 28)}`
    });
    tx.ops.push({
      kind: 'memory_add',
      label: `记忆: ${content.slice(0, 48)}`,
      memoryId
    });
    this.persist();
    return tx;
  }

  // A crash between recording and sealing leaves guarded transactions inert.
  // Never replace an existing seal with a user's later modifications.
  sealTransaction(txId: string): void {
    const tx = this.transactions.find((item) => item.id === txId);
    if (!tx || tx.rolledBackAt || tx.seal) return;
    tx.requireSeal = true;
    try {
      const paths = filePaths(tx);
      const snapshots = new Map(tx.ops.map((op) => [op.snapshotFile, op.snapshotVersion]));
      tx.seal = [...paths].map((filePath) => ({
        filePath,
        version: snapshots.get(filePath) ?? captureFileVersion(filePath)
      }));
    } catch {
      // Some files have no usable pre-image (e.g. larger than 15 MB).
      // The write succeeded; keep the transaction non-reversible.
      tx.seal = [];
    }
    this.persist();
  }

  retireTransaction(txId: string): void {
    const tx = this.transactions.find((item) => item.id === txId);
    if (!tx || tx.rolledBackAt) return;
    tx.rolledBackAt = Date.now();
    this.persist();
  }

  list(limit = 15, onlyActive = false): UndoTransaction[] {
    const src = onlyActive ? this.transactions.filter((t) => !t.rolledBackAt) : this.transactions;
    return src.slice(0, Math.max(1, Math.min(50, limit)));
  }

  findLatestSince(sinceTs: number, sessionId?: string): UndoTransaction | undefined {
    return this.transactions.find(
      (t) =>
        !t.rolledBackAt &&
        t.createdAt >= sinceTs &&
        t.ops.length > 0 &&
        (!sessionId || !t.sessionId || t.sessionId === sessionId)
    );
  }

  rollback(txId?: string, hooks?: RollbackHooks): RollbackResult {
    const tx = txId
      ? this.transactions.find((t) => t.id === txId)
      : this.transactions.find((t) => !t.rolledBackAt);

    if (!tx) {
      return {
        ok: false,
        restoredCount: 0,
        warnings: [],
        summary: txId ? `未找到事务记录：${txId}` : '当前没有可撤销的变更事务。'
      };
    }

    if (tx.rolledBackAt) {
      return {
        ok: false,
        txId: tx.id,
        restoredCount: 0,
        warnings: [],
        summary: `事务「${tx.label}」(${tx.id}) 已经撤销过，无需重复回滚。`
      };
    }

    let expected: Map<string, FileVersionGuard> | undefined;
    if (
      tx.requireSeal ||
      tx.seal ||
      (hooks?.requireSealedFiles && tx.ops.some((op) => op.kind === 'file_write' || op.kind === 'file_move'))
    ) {
      try {
        expected = verifySeal(tx);
      } catch (error) {
        const reason = error instanceof Error ? error.message : '无法核验最终文件。';
        return {
          ok: false,
          txId: tx.id,
          restoredCount: 0,
          warnings: [reason],
          summary: '未撤销任何变更。' + reason
        };
      }
    }
    const check = (file: string) => {
      if (!expected) return;
      const version = expected.get(file);
      if (!version || !matchesFileVersion(file, version)) throw new Error('撤销期间文件发生变化。');
    };
    const details: string[] = [];
    const warnings: string[] = [];
    let restoredCount = 0;

    // Replay operations in strict LIFO reverse order
    for (let i = tx.ops.length - 1; i >= 0; i--) {
      const op = tx.ops[i];
      try {
        if (op.kind === 'file_write' && op.filePath) {
          check(op.filePath);
          if (op.existedBefore) {
            if (op.snapshotFile && fs.existsSync(op.snapshotFile)) {
              fs.mkdirSync(path.dirname(op.filePath), { recursive: true });
              check(op.snapshotFile);
              const target = expected?.get(op.filePath);
              if (target?.exists) restoreExisting(op.snapshotFile, op.filePath, target, op.snapshotVersion);
              else fs.copyFileSync(op.snapshotFile, op.filePath, target ? fs.constants.COPYFILE_EXCL : 0);
              restoredCount++;
              details.push(`↩️ 已恢复原文件：${path.basename(op.filePath)}`);
            } else {
              warnings.push(`缺少前镜像快照，无法恢复 ${op.filePath}`);
            }
          } else {
            if (fs.existsSync(op.filePath)) {
              fs.rmSync(op.filePath, { force: true });
              restoredCount++;
              details.push(`🗑️ 已移除新建文件：${path.basename(op.filePath)}`);
            }
          }
          if (expected) {
            const actual = captureFileVersion(op.filePath);
            if (actual.exists !== op.existedBefore || actual.digest !== op.snapshotVersion?.digest) {
              throw new Error('未能核验恢复后的文件。');
            }
            expected.set(op.filePath, actual);
          }
        } else if (op.kind === 'file_move' && op.fromPath && op.toPath) {
          check(op.fromPath);
          check(op.toPath);
          if (fs.existsSync(op.toPath)) {
            if (fs.existsSync(op.fromPath)) {
              warnings.push(`原路径已存在同名文件，跳过移回：${op.fromPath}`);
            } else {
              fs.mkdirSync(path.dirname(op.fromPath), { recursive: true });
              const movedDir = path.dirname(op.toPath);
              fs.renameSync(op.toPath, op.fromPath);
              if (expected) {
                const moved = captureFileVersion(op.fromPath);
                const original = captureFileVersion(op.toPath);
                if (original.exists || !moved.exists || moved.digest !== expected.get(op.toPath)?.digest) {
                  throw new Error('未能核验移回后的文件。');
                }
                expected.set(op.toPath, original);
                expected.set(op.fromPath, moved);
              }
              restoredCount++;
              details.push(`↩️ 已移回原位置：${path.basename(op.fromPath)}`);
              // Clean up empty category directory left behind by batch folder organize
              if (!expected && movedDir !== path.dirname(op.fromPath)) {
                try {
                  if (fs.readdirSync(movedDir).length === 0) fs.rmdirSync(movedDir);
                } catch {}
              }
            }
          } else {
            warnings.push(`目标文件已不存在，跳过移回：${op.toPath}`);
          }
        } else if (op.kind === 'todo_add' && op.todoId) {
          if (hooks?.deleteTodo) {
            hooks.deleteTodo(op.todoId);
            restoredCount++;
            details.push(`↩️ 已撤销新增待办：${op.label}`);
          } else {
            warnings.push(`未提供待办删除钩子，跳过 ${op.todoId}`);
          }
        } else if (op.kind === 'memory_add' && op.memoryId) {
          if (hooks?.deleteMemory) {
            hooks.deleteMemory(op.memoryId);
            restoredCount++;
            details.push(`↩️ 已撤销新增记忆：${op.label}`);
          } else {
            warnings.push(`未提供记忆删除钩子，跳过 ${op.memoryId}`);
          }
        }
      } catch (error) {
        warnings.push(`${op.label} 撤销失败：${error instanceof Error ? error.message : String(error)}`);
      }
      if (expected && warnings.length) break;
    }
    if (expected && warnings.length) {
      return {
        ok: false,
        txId: tx.id,
        restoredCount,
        warnings,
        summary: `已停止撤销，已恢复 ${restoredCount} 项。请核对剩余文件。` + warnings.join(' ')
      };
    }

    tx.rolledBackAt = Date.now();
    this.persist();

    const summaryLines = [
      `↩️ 已完成事务回滚「${tx.label}」（恢复 ${restoredCount} 项变更${warnings.length > 0 ? `，${warnings.length} 项提醒` : ''}）：`,
      ...details.map((d) => `- ${d}`),
      ...warnings.map((w) => `- ⚠️ ${w}`)
    ];

    return {
      ok: true,
      txId: tx.id,
      restoredCount,
      warnings,
      summary: summaryLines.join('\n')
    };
  }
}

let sharedUndoLedger: ActionUndoLedger | undefined;

export function getSharedUndoLedger(dataDir: string): ActionUndoLedger {
  if (!sharedUndoLedger) {
    sharedUndoLedger = new ActionUndoLedger(dataDir);
  }
  return sharedUndoLedger;
}
