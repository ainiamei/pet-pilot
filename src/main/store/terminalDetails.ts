import type { SafeStorage } from 'electron';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import {
  MAX_TERMINAL_DETAIL,
  detailUnavailable,
  isTerminalDetail,
  validDetailText,
  type TerminalDetail,
  type TerminalDetailOutput
} from '../../shared/terminalDetail';
import { compactDiagnostic, detailDiagnostic } from '../../shared/terminalDiagnostics';
import {
  commandResult,
  terminalQuoteVersion,
  terminalRecord,
  type TerminalTarget
} from '../../shared/terminalQuote';
import type { AgentSession, TerminalLogRecord } from '../../shared/types';
import { sanitizeCommandText } from '../agent/commandOutput';

export interface TerminalDetailReader {
  read(session: AgentSession, target: TerminalTarget): TerminalDetailOutput;
}

type Storage = Pick<
  SafeStorage,
  'encryptString' | 'decryptString' | 'isEncryptionAvailable' | 'getSelectedStorageBackend'
>;

const maxFile = 2 * 1024 * 1024;
const maxBytes = 32 * 1024 * 1024;
const maxFiles = 128;
const maxTemporary = 16;
const storedName = /^[0-9a-f]{64}-[0-9a-f]{64}\.log$/;

function hash(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function key(sessionId: string, logId: string) {
  return hash(sessionId) + '-' + hash(logId) + '.log';
}

function removeFile(file: string) {
  try {
    fs.unlinkSync(file);
  } catch {
    // Best effort. A locked or expired file must not prevent sibling cleanup.
  }
}

function seal(session: AgentSession, target: TerminalTarget, detail: TerminalDetail) {
  const version = terminalQuoteVersion(session, {
    sessionId: target.sessionId,
    messageId: target.messageId,
    logId: target.logId,
    start: 0,
    end: 0
  });
  const range = detail.diagnostic;
  const compact = detail.compactDiagnostic;
  // Preserve the header of previously saved logs. A caller cannot retarget a
  // suggested excerpt to different bytes of the same retained output.
  return (
    hash(
      JSON.stringify([
        version,
        detail.digest,
        detail.length,
        detail.truncated,
        ...(range ? [range.start, range.end] : []),
        ...(compact ? [compact.start, compact.end] : [])
      ])
    ) + '\n'
  );
}

/** One encrypted, bounded output per local command. No path, ciphertext or
 * extended text is part of a session, a model observation or a queue receipt. */
export class TerminalDetails implements TerminalDetailReader {
  private readonly temporary = new Map<string, string>();

  constructor(
    private readonly directory: string,
    private readonly storage: Storage
  ) {}

  private available() {
    return (
      this.storage.isEncryptionAvailable() &&
      (process.platform !== 'linux' ||
        !['basic_text', 'unknown'].includes(this.storage.getSelectedStorageBackend()))
    );
  }

  private root(create = false) {
    if (create) fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(this.directory).isDirectory()) throw new Error(detailUnavailable);
    return this.directory;
  }

  /** Register only after the summary has joined the correct assistant turn.
   * Failure to store a preview must never cause an executed command to be retried. */
  retain(session: AgentSession, log: TerminalLogRecord, output: TerminalDetailOutput) {
    if (!log.messageId || !validDetailText(output.text) || typeof output.truncated !== 'boolean') return;
    const target = { sessionId: session.id, messageId: log.messageId, logId: log.id };
    if (terminalRecord(session, target) !== log) return;
    try {
      const text = sanitizeCommandText(output.text);
      if (!validDetailText(text) || text === log.output) return;
      const meta: TerminalDetail = { length: text.length, digest: hash(text), truncated: output.truncated };
      const { state } = commandResult(log);
      if (state === '失败' || state === '核验失败') {
        const diagnostic = detailDiagnostic(text, log.output);
        if (diagnostic) {
          meta.diagnostic = diagnostic;
          const compact = compactDiagnostic(text, diagnostic);
          if (compact) meta.compactDiagnostic = compact;
        }
      }
      const name = key(session.id, log.id);
      const value = seal(session, target, meta) + text;
      if (!this.persist(name, value)) {
        // Do not write plaintext when the OS key store or disk is unavailable.
        meta.temporary = true;
        if (this.temporary.size >= maxTemporary) {
          const first = this.temporary.keys().next().value;
          if (first) this.temporary.delete(first);
        }
        this.temporary.set(name, value);
      }
      log.detail = meta;
    } catch {
      // A malformed or unbound output leaves the short receipt intact.
    }
  }

  private persist(name: string, value: string) {
    let created: string | undefined;
    try {
      if (!this.available()) return false;
      const data = this.storage.encryptString(deflateRawSync(value, { level: 1 }).toString('base64'));
      if (!data.length || data.length > maxFile) return false;
      const root = this.root(true);
      const file = path.join(root, name);
      const descriptor = fs.openSync(file, 'wx', 0o600);
      created = file;
      try {
        fs.writeFileSync(descriptor, data);
      } finally {
        fs.closeSync(descriptor);
      }
      this.trim(root, name);
      return true;
    } catch {
      if (created) removeFile(created);
      return false;
    }
  }

  private trim(root: string, keep: string) {
    const files = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isFile() && storedName.test(entry.name))
      .map(({ name }) => {
        const file = path.join(root, name);
        const info = fs.lstatSync(file);
        return { file, name, size: info.size, time: info.mtimeMs };
      })
      .sort((a, b) => b.time - a.time);
    let bytes = 0;
    let count = 0;
    const current = files.find((item) => item.name === keep);
    if (current) {
      bytes = current.size;
      count++;
    }
    for (const entry of files) {
      if (entry.name === keep) continue;
      if (count >= maxFiles || bytes + entry.size > maxBytes) fs.unlinkSync(entry.file);
      else {
        bytes += entry.size;
        count++;
      }
    }
  }

  private load(name: string) {
    if (!this.available()) throw new Error(detailUnavailable);
    const file = path.join(this.root(), name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size < 1 || stat.size > maxFile) throw new Error(detailUnavailable);
    const encoded = this.storage.decryptString(fs.readFileSync(file));
    return inflateRawSync(Buffer.from(encoded, 'base64'), {
      maxOutputLength: MAX_TERMINAL_DETAIL * 3 + 65
    }).toString('utf8');
  }

  read(session: AgentSession, target: TerminalTarget): TerminalDetailOutput {
    try {
      const meta = terminalRecord(session, target)?.detail;
      if (!isTerminalDetail(meta)) throw new Error(detailUnavailable);
      const name = key(session.id, target.logId);
      const value = meta.temporary ? this.temporary.get(name) : this.load(name);
      const header = seal(session, target, meta);
      if (!value?.startsWith(header)) throw new Error(detailUnavailable);
      const text = value.slice(header.length);
      if (!validDetailText(text) || text.length !== meta.length || hash(text) !== meta.digest)
        throw new Error(detailUnavailable);
      return { text, truncated: meta.truncated };
    } catch {
      throw new Error(detailUnavailable);
    }
  }

  remove(sessionId: string, logId: string) {
    const name = key(sessionId, logId);
    this.temporary.delete(name);
    try {
      fs.unlinkSync(path.join(this.root(), name));
    } catch {
      /* May already have aged out. */
    }
  }

  removeSession(sessionId: string) {
    const prefix = hash(sessionId) + '-';
    for (const name of this.temporary.keys()) if (name.startsWith(prefix)) this.temporary.delete(name);
    try {
      const root = this.root();
      for (const name of fs.readdirSync(root)) {
        if (storedName.test(name) && name.startsWith(prefix)) removeFile(path.join(root, name));
      }
    } catch {
      /* No persistent previews or already expired. */
    }
  }
}
