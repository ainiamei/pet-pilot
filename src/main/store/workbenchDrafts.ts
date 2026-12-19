import type { SafeStorage } from 'electron';
import { lstatSync, readFileSync, rmSync } from 'node:fs';
import { isBlankDraftId, parseDraftArchive, type DraftArchive } from '../../shared/workbenchDrafts';
import { writeJsonAtomicSync } from './atomicPersistence';

type Storage = Pick<
  SafeStorage,
  'isEncryptionAvailable' | 'getSelectedStorageBackend' | 'encryptString' | 'decryptString'
>;
type Failure = { ok: false; error: string };
type Saved = { ok: true; persistent: boolean } | Failure;
type Loaded = { ok: true; persistent: boolean; archive?: DraftArchive } | Failure;

const unreadable: Failure = {
  ok: false,
  error: '无法读取已保存的草稿，原文件已保留。请检查系统密钥或明确清除本地草稿。'
};
const writeFailed: Failure = {
  ok: false,
  error: '本地草稿保存失败，当前输入仍在内存中。请检查磁盘空间与权限。'
};

function diskRevision(file: string): string | undefined {
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile()) throw new Error('草稿路径不是普通文件。');
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/');
}

function explicitReset(value: unknown): boolean {
  return Boolean(
    value &&
    typeof value === 'object' &&
    'activeId' in value &&
    value.activeId === '' &&
    'drafts' in value &&
    value.drafts &&
    typeof value.drafts === 'object' &&
    !Object.keys(value.drafts).length
  );
}

/** One workbench, one writer. Acknowledgements follow the latest coalesced write. */
export class WorkbenchDrafts {
  private state: 'cold' | 'encrypted' | 'memory' | 'unreadable' = 'cold';
  private revision?: string;
  private archiveOnDisk?: boolean;
  private resetAllowed = false;
  private archive?: DraftArchive;
  private dirty = false;
  private pending?: {
    timer: ReturnType<typeof setTimeout>;
    result: Promise<Saved>;
    settle: (result: Saved) => void;
  };

  constructor(
    private readonly file: string,
    private readonly storage: Storage,
    private readonly sessionExists: (id: string) => boolean,
    private readonly platform: NodeJS.Platform = process.platform
  ) {}

  /** Keep unfinished input out of automatic history eviction. Explicit deletion is independent. */
  preservesSession(id: string): boolean {
    if (!id || isBlankDraftId(id)) return false;
    // The parser drops empty drafts but retains submissions awaiting a receipt.
    if (this.archive && Object.hasOwn(this.archive.drafts, id)) return true;
    if (this.state === 'encrypted') return false;
    if (this.state === 'unreadable') return true;
    // Creation can precede the workbench's first load. Don't prompt for the
    // keychain or stat the file once per session while its contents are unknown.
    try {
      this.archiveOnDisk ??= Boolean(diskRevision(this.file));
    } catch {
      this.archiveOnDisk = true;
    }
    return this.archiveOnDisk;
  }

  private canEncrypt(): boolean {
    try {
      return (
        this.storage.isEncryptionAvailable() &&
        (this.platform !== 'linux' ||
          !['basic_text', 'unknown'].includes(this.storage.getSelectedStorageBackend()))
      );
    } catch {
      return false;
    }
  }

  private initialize(): boolean {
    if (this.state !== 'cold') return this.state !== 'unreadable';
    this.archiveOnDisk = undefined;
    // Never replace an inaccessible archive with a fresh, empty in-memory session.
    if (!this.canEncrypt()) {
      this.state = 'memory';
      return true;
    }
    try {
      this.revision = diskRevision(this.file);
      if (this.revision) {
        // The shared schema caps drafts at 4 Mi characters. Bound the encrypted
        // envelope too, before decoding a potentially damaged file.
        if (lstatSync(this.file).size > 32 * 1024 * 1024) throw new Error('草稿文件过大。');
        const data: unknown = JSON.parse(readFileSync(this.file, 'utf8'));
        if (
          !data ||
          typeof data !== 'object' ||
          !('version' in data) ||
          data.version !== 1 ||
          !('ciphertext' in data) ||
          typeof data.ciphertext !== 'string' ||
          !data.ciphertext
        ) {
          throw new Error('无效的草稿存档。');
        }
        const bytes = Buffer.from(data.ciphertext, 'base64');
        if (bytes.toString('base64') !== data.ciphertext) throw new Error('无效的草稿密文。');
        this.archive = parseDraftArchive(JSON.parse(this.storage.decryptString(bytes)));
      }
      this.state = 'encrypted';
      return true;
    } catch {
      this.state = 'unreadable';
      return false;
    }
  }

  private prune(): void {
    const current = this.archive;
    if (!current) return;
    const valid = (id: string) => isBlankDraftId(id) || this.sessionExists(id);
    const drafts = Object.fromEntries(Object.entries(current.drafts).filter(([id]) => valid(id)));
    const activeId = Object.hasOwn(drafts, current.activeId) ? current.activeId : '';
    const size = Object.keys(drafts).length;
    if (!size || size !== Object.keys(current.drafts).length || activeId !== current.activeId) {
      this.archive = size ? { activeId, drafts } : undefined;
      this.dirty = true;
    }
  }

  load(): Loaded {
    if (this.initialize()) this.flushSync();
    if (this.state === 'unreadable') {
      this.resetAllowed = true;
      return unreadable;
    }
    // A failed disk write must not hide newer edits on a renderer reload.
    return {
      ok: true,
      persistent: this.state === 'encrypted' && !this.dirty,
      ...(this.archive ? { archive: structuredClone(this.archive) } : {})
    };
  }

  async save(value: unknown, flush: unknown = false): Promise<Saved> {
    let parsed: DraftArchive;
    try {
      if (typeof flush !== 'boolean') throw new Error('invalid flush');
      parsed = parseDraftArchive(value);
    } catch {
      return { ok: false, error: '草稿内容格式或大小无效，未覆盖已保存的草稿。' };
    }
    if (!this.initialize()) {
      // A failed read must reach the UI before an explicit, empty reset is accepted.
      if (!this.resetAllowed || !flush || !explicitReset(value)) return unreadable;
      try {
        if (diskRevision(this.file) !== this.revision) return unreadable;
        rmSync(this.file, { force: true });
        this.resetAllowed = false;
        this.revision = undefined;
        this.archiveOnDisk = false;
        this.state = this.canEncrypt() ? 'encrypted' : 'memory';
      } catch {
        return writeFailed;
      }
    }
    this.archive = parsed;
    this.dirty = true;
    this.prune();
    if (flush || !this.archive || this.state === 'memory') return this.flushSync();
    if (!this.pending) {
      let settle!: (result: Saved) => void;
      const result = new Promise<Saved>((resolve) => {
        settle = resolve;
      });
      const timer = setTimeout(() => this.flushSync(), 180);
      this.pending = { result, settle, timer };
    }
    return this.pending.result;
  }

  /** Called after deletion so a delayed renderer save cannot resurrect a session. */
  pruneDeletedSessions(): Saved {
    if (!this.initialize()) return unreadable;
    return this.flushSync();
  }

  private commit(): Saved {
    if (this.state === 'unreadable') return unreadable;
    this.prune();
    // Even after losing keychain access we can remove a previously loaded
    // archive. Never remove an archive we couldn't open in this process.
    if (this.dirty && (this.state === 'encrypted' || (!this.archive && this.revision))) {
      const current = diskRevision(this.file);
      if (current !== this.revision) {
        this.revision = current;
        this.state = 'unreadable';
        return unreadable;
      }
      if (!this.archive) {
        rmSync(this.file, { force: true });
        this.revision = undefined;
        this.archiveOnDisk = false;
      } else {
        let ciphertext: string | undefined;
        try {
          if (this.canEncrypt())
            ciphertext = this.storage.encryptString(JSON.stringify(this.archive)).toString('base64');
        } catch {
          // Keychain access was revoked. Keep the new text only in memory.
        }
        if (!ciphertext) {
          this.state = 'memory';
        } else {
          writeJsonAtomicSync(
            this.file,
            { version: 1, ciphertext },
            { durable: true, backup: false, pretty: false }
          );
          this.revision = diskRevision(this.file);
          this.archiveOnDisk = true;
        }
      }
    }
    this.dirty = false;
    return { ok: true, persistent: this.state === 'encrypted' };
  }

  flushSync(): Saved {
    const pending = this.pending;
    this.pending = undefined;
    if (pending) clearTimeout(pending.timer);
    let result: Saved;
    try {
      result = this.commit();
    } catch {
      result = writeFailed;
    }
    pending?.settle(result);
    return result;
  }
}
