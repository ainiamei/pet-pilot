import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AgentSession } from '../../shared/types';
import { isHistorySession, isSessionId, type ArchivePage } from '../../shared/sessionHistory';
import { writeJsonAtomicSync } from './atomicPersistence';

const namePattern = /^(\d{16})-([a-f0-9]{2,192})\.json$/;
const pageSize = 20;

/** Keep the durable representation identical for active and archived sessions. */
export function compactSession(session: AgentSession): AgentSession {
  return {
    ...session,
    screenActions: (session.screenActions || []).map((action, index) =>
      index < 6 ? action : { ...action, screenshotDataUrl: undefined }
    ),
    messages: (session.messages || []).map((message) => ({
      ...message,
      toolCalls: message.toolCalls?.map((call) => ({ ...call, screenshotDataUrl: undefined }))
    }))
  };
}

function readSession(id: string, json: string): AgentSession {
  const session: unknown = JSON.parse(json);
  if (!isHistorySession(session) || session.id !== id) throw new Error('归档记录不完整，已保留原文件。');
  return session;
}

// Only visible chat fields are needed by the existing Markdown search. No tools,
// screenshots, files, shell output, checkpoint actions or model traces over IPC.
function searchable({
  id,
  title,
  createdAt,
  updatedAt,
  workspaceDir,
  goal,
  rollingSummary,
  messages
}: AgentSession): AgentSession {
  return {
    id,
    title,
    createdAt,
    updatedAt,
    workspaceDir,
    goal,
    rollingSummary,
    screenActions: [],
    fileDiffs: [],
    messages: messages.map(({ id, createdAt, role, content, originalPrompt, steeringNotes }) => ({
      id,
      createdAt,
      role,
      content: originalPrompt ?? content,
      steeringNotes: steeringNotes?.map(({ id, text, createdAt }) => ({ id, text, createdAt }))
    }))
  };
}

/**
 * One atomic file per archived chat. Directory entries are the index, so saving
 * a new turn never rewrites the archive or loads old transcripts into memory.
 */
export class SessionArchive {
  private index?: Map<string, string>;
  private ordered?: Array<[string, string]>;
  private sequence = 0;

  constructor(private readonly directory: string) {}

  private files() {
    if (!fs.lstatSync(this.directory, { throwIfNoEntry: false })) {
      fs.mkdirSync(this.directory, { mode: 0o700 });
    }
    if (!fs.lstatSync(this.directory).isDirectory()) throw new Error('归档目录不可用。');
    if (this.index) return this.index;
    const files = new Map<string, string>();
    for (const name of fs.readdirSync(this.directory).sort().reverse()) {
      const match = namePattern.exec(name);
      if (!match) continue;
      const id = Buffer.from(match[2], 'hex').toString('utf8');
      if (!isSessionId(id) || Buffer.from(id).toString('hex') !== match[2] || files.has(id)) continue;
      this.sequence = Math.max(this.sequence, Number(match[1]));
      files.set(id, name);
    }
    this.index = files;
    return files;
  }

  store(session: AgentSession) {
    if (!isHistorySession(session)) throw new Error('无法归档不完整的会话。');
    const files = this.files();
    this.sequence = Math.max(Date.now(), this.sequence + 1);
    const name =
      files.get(session.id) ??
      String(this.sequence).padStart(16, '0') + '-' + Buffer.from(session.id).toString('hex') + '.json';
    writeJsonAtomicSync(path.join(this.directory, name), compactSession(session), {
      durable: true,
      backup: false,
      pretty: false
    });
    files.set(session.id, name);
    this.ordered = undefined;
  }

  read(id: string) {
    const name = this.files().get(id);
    if (!name) throw new Error('归档会话已不存在。');
    const file = path.join(this.directory, name);
    if (!fs.lstatSync(file).isFile()) throw new Error('归档文件不可用。');
    return readSession(id, fs.readFileSync(file, 'utf8'));
  }

  remove(id: string, optional = false) {
    const files = this.files();
    const name = files.get(id);
    if (!name) {
      if (optional) return;
      throw new Error('归档会话已不存在。');
    }
    fs.unlinkSync(path.join(this.directory, name));
    files.delete(id);
    this.ordered = undefined;
  }

  async page(cursor: unknown, active: (id: string) => boolean): Promise<ArchivePage> {
    if (cursor !== undefined && (typeof cursor !== 'string' || !namePattern.test(cursor))) {
      throw new Error('请重新打开归档。');
    }
    const files = this.files();
    // A cursor is the last examined key, not a mutable position. Deleting
    // that record between requests must not skip the following one.
    const entries = (this.ordered ??= Array.from(files).sort((a, b) => (a[1] < b[1] ? 1 : -1)));
    let start = 0;
    if (cursor) {
      let end = entries.length;
      while (start < end) {
        const mid = Math.floor((start + end) / 2);
        if (entries[mid][1] >= cursor) start = mid + 1;
        else end = mid;
      }
    }
    const sessions: AgentSession[] = [];
    let unreadable = 0;
    let characters = 0;
    let next: string | undefined;
    for (let index = start; index < entries.length; index++) {
      const [id, name] = entries[index];
      if (sessions.length + unreadable >= pageSize || characters >= 1_000_000) break;
      next = name;
      if (active(id)) continue;
      try {
        const file = path.join(this.directory, name);
        if (!(await fs.promises.lstat(file)).isFile()) throw new Error('归档文件不可用。');
        const json = await fs.promises.readFile(file, 'utf8');
        if (files.get(id) !== name || active(id)) continue;
        const session = searchable(readSession(id, json));
        sessions.push(session);
        characters += session.messages.reduce((sum, message) => sum + message.content.length, 0);
      } catch {
        if (files.get(id) === name && !active(id)) unreadable++;
      }
    }
    return {
      sessions: sessions.filter(({ id }) => files.has(id) && !active(id)),
      unreadable,
      next: next === entries.at(-1)?.[1] ? undefined : next
    };
  }
}
