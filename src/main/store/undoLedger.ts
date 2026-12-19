import * as fs from 'node:fs';
import * as path from 'node:path';
import { readJsonWithBackupRecovery, writeJsonAtomicSync } from './atomicPersistence';

export type UndoOpKind = 'file_write' | 'file_move' | 'todo_add' | 'memory_add';

export interface UndoOperation {
  kind: UndoOpKind;
  label: string;
  filePath?: string;
  existedBefore?: boolean;
  snapshotFile?: string;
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
  ops: UndoOperation[];
}

export interface RollbackHooks {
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

  private ensureTx(opts: { txId?: string; sessionId?: string; label: string }): UndoTransaction {
    if (opts.txId) {
      const existing = this.transactions.find((t) => t.id === opts.txId && !t.rolledBackAt);
      if (existing) return existing;
    }
    const tx: UndoTransaction = {
      id: opts.txId || `tx_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      sessionId: opts.sessionId,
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
  recordFileBeforeChange(
    filePath: string,
    opts: { txId?: string; sessionId?: string; label?: string }
  ): UndoTransaction {
    const abs = path.resolve(filePath);
    const existedBefore = fs.existsSync(abs) && fs.statSync(abs).isFile();
    let snapshotFile: string | undefined;

    if (existedBefore) {
      const stat = fs.statSync(abs);
      if (stat.size <= 15 * 1024 * 1024) {
        fs.mkdirSync(this.snapshotDir, { recursive: true });
        snapshotFile = path.join(
          this.snapshotDir,
          `snap_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.bak`
        );
        fs.copyFileSync(abs, snapshotFile);
      }
    }

    return this.recordFileWrite(abs, opts, existedBefore, snapshotFile);
  }

  // The exclusive create has already succeeded. A failed create must never
  // put someone else's file in the undo history.
  recordCreatedFile(filePath: string, label: string): UndoTransaction {
    return this.recordFileWrite(path.resolve(filePath), { label }, false);
  }

  private recordFileWrite(
    abs: string,
    opts: { txId?: string; sessionId?: string; label?: string },
    existedBefore: boolean,
    snapshotFile?: string
  ): UndoTransaction {
    const tx = this.ensureTx({
      txId: opts.txId,
      sessionId: opts.sessionId,
      label: opts.label || `修改文件 ${path.basename(abs)}`
    });
    tx.ops.push({
      kind: 'file_write',
      label: existedBefore ? `覆盖/编辑 ${path.basename(abs)}` : `新建文件 ${path.basename(abs)}`,
      filePath: abs,
      existedBefore,
      snapshotFile
    });
    this.persist();
    return tx;
  }

  recordFileMove(
    fromPath: string,
    toPath: string,
    opts: { txId?: string; sessionId?: string; label?: string }
  ): UndoTransaction {
    const fromAbs = path.resolve(fromPath);
    const toAbs = path.resolve(toPath);
    const tx = this.ensureTx({
      txId: opts.txId,
      sessionId: opts.sessionId,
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
    opts?: { txId?: string; sessionId?: string }
  ): UndoTransaction | undefined {
    if (!moves.length) return undefined;
    const tx = this.ensureTx({
      txId: opts?.txId,
      sessionId: opts?.sessionId,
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

    const details: string[] = [];
    const warnings: string[] = [];
    let restoredCount = 0;

    // Replay operations in strict LIFO reverse order
    for (let i = tx.ops.length - 1; i >= 0; i--) {
      const op = tx.ops[i];
      try {
        if (op.kind === 'file_write' && op.filePath) {
          if (op.existedBefore) {
            if (op.snapshotFile && fs.existsSync(op.snapshotFile)) {
              fs.mkdirSync(path.dirname(op.filePath), { recursive: true });
              fs.copyFileSync(op.snapshotFile, op.filePath);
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
        } else if (op.kind === 'file_move' && op.fromPath && op.toPath) {
          if (fs.existsSync(op.toPath)) {
            if (fs.existsSync(op.fromPath)) {
              warnings.push(`原路径已存在同名文件，跳过移回：${op.fromPath}`);
            } else {
              fs.mkdirSync(path.dirname(op.fromPath), { recursive: true });
              const movedDir = path.dirname(op.toPath);
              fs.renameSync(op.toPath, op.fromPath);
              restoredCount++;
              details.push(`↩️ 已移回原位置：${path.basename(op.fromPath)}`);
              // Clean up empty category directory left behind by batch folder organize
              if (movedDir !== path.dirname(op.fromPath)) {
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
      } catch (err: any) {
        warnings.push(`${op.label} 撤销失败：${err?.message || String(err)}`);
      }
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
