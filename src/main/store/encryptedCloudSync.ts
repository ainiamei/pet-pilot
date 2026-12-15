import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface SyncMemoryFileRecord {
  projectSlug: string;
  filename: string;
  updatedAt: string;
  content: string;
}

export interface SyncSnapshotPayload {
  schemaVersion: 1;
  deviceId: string;
  capturedAt: string;
  projectMemories: SyncMemoryFileRecord[];
  userExecPolicyJson?: string;
  userHooksJson?: string;
  patrolJobsJson?: string;
}

export interface EncryptedSyncEnvelope {
  format: 'petpilot-e2e-sync-v1';
  revisionHash: string;
  createdAt: string;
  kdf: 'scrypt';
  cipher: 'aes-256-gcm';
  saltB64: string;
  ivB64: string;
  authTagB64: string;
  ciphertextB64: string;
}

export interface SyncMergeStats {
  memoriesAdded: number;
  memoriesUpdated: number;
  execPolicyRulesMerged: number;
  hooksMerged: number;
  patrolsMerged: number;
}

function getDeviceId(): string {
  return crypto.createHash('sha1').update(`${os.hostname()}:${os.platform()}:${os.arch()}`).digest('hex').slice(0, 12);
}

function readOptionalText(filePath: string): string | undefined {
  try {
    return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf-8') : undefined;
  } catch {
    return undefined;
  }
}

export function collectSyncSnapshot(opts?: { userHome?: string }): SyncSnapshotPayload {
  const home = opts?.userHome || os.homedir();
  const petDir = path.join(home, '.petpilot');
  const projectMemories: SyncMemoryFileRecord[] = [];

  const projectsRoot = path.join(petDir, 'projects');
  if (fs.existsSync(projectsRoot)) {
    try {
      for (const proj of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
        if (!proj.isDirectory()) continue;
        const memDir = path.join(projectsRoot, proj.name, 'memory');
        if (!fs.existsSync(memDir)) continue;
        for (const f of fs.readdirSync(memDir, { withFileTypes: true })) {
          if (!f.isFile() || !f.name.endsWith('.md')) continue;
          const full = path.join(memDir, f.name);
          const stat = fs.statSync(full);
          projectMemories.push({
            projectSlug: proj.name,
            filename: f.name,
            updatedAt: stat.mtime.toISOString(),
            content: fs.readFileSync(full, 'utf-8')
          });
        }
      }
    } catch {
      // ignore unreadable directories
    }
  }

  return {
    schemaVersion: 1,
    deviceId: getDeviceId(),
    capturedAt: new Date().toISOString(),
    projectMemories,
    userExecPolicyJson: readOptionalText(path.join(petDir, 'execpolicy.json')),
    userHooksJson: readOptionalText(path.join(petDir, 'hooks.json')),
    patrolJobsJson: readOptionalText(path.join(petDir, 'patrols', 'jobs.json'))
  };
}

export function encryptSyncEnvelope(snapshot: SyncSnapshotPayload, passphrase: string): EncryptedSyncEnvelope {
  if (!passphrase || passphrase.length < 6) {
    throw new Error('同步加密口令长度至少需要 6 个字符。');
  }
  const plaintext = Buffer.from(JSON.stringify(snapshot), 'utf-8');
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    format: 'petpilot-e2e-sync-v1',
    revisionHash: crypto.createHash('sha256').update(plaintext).digest('hex').slice(0, 16),
    createdAt: new Date().toISOString(),
    kdf: 'scrypt',
    cipher: 'aes-256-gcm',
    saltB64: salt.toString('base64'),
    ivB64: iv.toString('base64'),
    authTagB64: authTag.toString('base64'),
    ciphertextB64: encrypted.toString('base64')
  };
}

export function decryptSyncEnvelope(envelope: EncryptedSyncEnvelope, passphrase: string): SyncSnapshotPayload {
  if (!envelope || envelope.format !== 'petpilot-e2e-sync-v1' || envelope.cipher !== 'aes-256-gcm') {
    throw new Error('不支持的加密同步包格式。');
  }
  const salt = Buffer.from(envelope.saltB64, 'base64');
  const iv = Buffer.from(envelope.ivB64, 'base64');
  const authTag = Buffer.from(envelope.authTagB64, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertextB64, 'base64');
  const key = crypto.scryptSync(passphrase, salt, 32);

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf-8');
    const parsed = JSON.parse(plain) as SyncSnapshotPayload;
    if (parsed.schemaVersion !== 1) throw new Error('同步包版本不兼容');
    return parsed;
  } catch {
    throw new Error('同步包解密失败：口令错误或密文已损坏。');
  }
}

function mergeJsonArrayByKey(
  localRaw: string | undefined,
  remoteRaw: string | undefined,
  arrayField: string,
  keyField: string
): { json: string | undefined; addedCount: number } {
  if (!localRaw && !remoteRaw) return { json: undefined, addedCount: 0 };
  if (!remoteRaw) return { json: localRaw, addedCount: 0 };
  if (!localRaw) {
    try {
      const rp = JSON.parse(remoteRaw);
      const arr = Array.isArray(rp?.[arrayField]) ? rp[arrayField] : [];
      return { json: remoteRaw, addedCount: arr.length };
    } catch {
      return { json: remoteRaw, addedCount: 0 };
    }
  }
  try {
    const lp = JSON.parse(localRaw);
    const rp = JSON.parse(remoteRaw);
    const localArr: any[] = Array.isArray(lp?.[arrayField]) ? lp[arrayField] : [];
    const remoteArr: any[] = Array.isArray(rp?.[arrayField]) ? rp[arrayField] : [];
    const byKey = new Map<string, any>();
    for (const item of localArr) {
      if (item && item[keyField]) byKey.set(String(item[keyField]), item);
    }
    let addedCount = 0;
    for (const item of remoteArr) {
      if (!item || !item[keyField]) continue;
      const k = String(item[keyField]);
      if (!byKey.has(k)) {
        byKey.set(k, item);
        addedCount++;
      }
    }
    return {
      json: JSON.stringify({ ...lp, [arrayField]: [...byKey.values()] }, null, 2),
      addedCount
    };
  } catch {
    return { json: localRaw, addedCount: 0 };
  }
}

export function mergeSyncSnapshots(
  local: SyncSnapshotPayload,
  remote: SyncSnapshotPayload
): { merged: SyncSnapshotPayload; stats: SyncMergeStats } {
  const memMap = new Map<string, SyncMemoryFileRecord>();
  for (const m of local.projectMemories) {
    memMap.set(`${m.projectSlug}/${m.filename}`, m);
  }
  let memoriesAdded = 0;
  let memoriesUpdated = 0;
  for (const rm of remote.projectMemories) {
    const key = `${rm.projectSlug}/${rm.filename}`;
    const existing = memMap.get(key);
    if (!existing) {
      memMap.set(key, rm);
      memoriesAdded++;
    } else if (rm.updatedAt > existing.updatedAt && rm.content !== existing.content) {
      memMap.set(key, rm);
      memoriesUpdated++;
    }
  }

  const ep = mergeJsonArrayByKey(local.userExecPolicyJson, remote.userExecPolicyJson, 'rules', 'id');
  const hk = mergeJsonArrayByKey(local.userHooksJson, remote.userHooksJson, 'hooks', 'id');
  const pt = mergeJsonArrayByKey(local.patrolJobsJson, remote.patrolJobsJson, 'jobs', 'id');

  return {
    merged: {
      schemaVersion: 1,
      deviceId: local.deviceId,
      capturedAt: new Date().toISOString(),
      projectMemories: [...memMap.values()],
      userExecPolicyJson: ep.json,
      userHooksJson: hk.json,
      patrolJobsJson: pt.json
    },
    stats: {
      memoriesAdded,
      memoriesUpdated,
      execPolicyRulesMerged: ep.addedCount,
      hooksMerged: hk.addedCount,
      patrolsMerged: pt.addedCount
    }
  };
}

export function applySyncSnapshot(snapshot: SyncSnapshotPayload, opts?: { userHome?: string }): void {
  const home = opts?.userHome || os.homedir();
  const petDir = path.join(home, '.petpilot');
  fs.mkdirSync(petDir, { recursive: true });

  for (const m of snapshot.projectMemories) {
    const safeSlug = path.basename(m.projectSlug);
    const safeFile = path.basename(m.filename);
    if (!safeSlug || !safeFile.endsWith('.md')) continue;
    const dir = path.join(petDir, 'projects', safeSlug, 'memory');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, safeFile), m.content, 'utf-8');
  }
  if (snapshot.userExecPolicyJson) {
    fs.writeFileSync(path.join(petDir, 'execpolicy.json'), snapshot.userExecPolicyJson, 'utf-8');
  }
  if (snapshot.userHooksJson) {
    fs.writeFileSync(path.join(petDir, 'hooks.json'), snapshot.userHooksJson, 'utf-8');
  }
  if (snapshot.patrolJobsJson) {
    const pDir = path.join(petDir, 'patrols');
    fs.mkdirSync(pDir, { recursive: true });
    fs.writeFileSync(path.join(pDir, 'jobs.json'), snapshot.patrolJobsJson, 'utf-8');
  }
}

function parseSshTarget(target: string): { userHost: string; remotePath: string } | null {
  const m = /^ssh:\/\/([^/]+)(\/.+)$/.exec(target.trim());
  if (!m) return null;
  return { userHost: m[1], remotePath: m[2] };
}

export function pushEncryptedSyncToTarget(
  target: string,
  passphrase: string,
  opts?: { userHome?: string; sshKey?: string }
): { ok: boolean; revisionHash: string; target: string; bytes: number } {
  const snap = collectSyncSnapshot({ userHome: opts?.userHome });
  const env = encryptSyncEnvelope(snap, passphrase);
  const serialized = JSON.stringify(env, null, 2);

  const ssh = parseSshTarget(target);
  if (ssh) {
    const tmpFile = path.join(os.tmpdir(), `petpilot-sync-push-${Date.now()}.enc.json`);
    fs.writeFileSync(tmpFile, serialized, 'utf-8');
    try {
      const scpArgs = ['-o', 'ConnectTimeout=15'];
      if (opts?.sshKey) scpArgs.push('-i', opts.sshKey);
      scpArgs.push(tmpFile, `${ssh.userHost}:${ssh.remotePath}`);
      execFileSync('scp', scpArgs, { stdio: 'pipe' });
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }
    return { ok: true, revisionHash: env.revisionHash, target, bytes: Buffer.byteLength(serialized) };
  }

  const destPath = target.endsWith('.json')
    ? path.resolve(target)
    : path.join(path.resolve(target), 'petpilot-sync.enc.json');
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, serialized, 'utf-8');
  return { ok: true, revisionHash: env.revisionHash, target: destPath, bytes: Buffer.byteLength(serialized) };
}

export function pullEncryptedSyncFromTarget(
  target: string,
  passphrase: string,
  opts?: { userHome?: string; sshKey?: string }
): { ok: boolean; revisionHash: string; stats: SyncMergeStats } {
  let rawEnvelopeText = '';
  const ssh = parseSshTarget(target);
  if (ssh) {
    const tmpFile = path.join(os.tmpdir(), `petpilot-sync-pull-${Date.now()}.enc.json`);
    try {
      const scpArgs = ['-o', 'ConnectTimeout=15'];
      if (opts?.sshKey) scpArgs.push('-i', opts.sshKey);
      scpArgs.push(`${ssh.userHost}:${ssh.remotePath}`, tmpFile);
      execFileSync('scp', scpArgs, { stdio: 'pipe' });
      rawEnvelopeText = fs.readFileSync(tmpFile, 'utf-8');
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }
  } else {
    const srcPath = target.endsWith('.json')
      ? path.resolve(target)
      : path.join(path.resolve(target), 'petpilot-sync.enc.json');
    if (!fs.existsSync(srcPath)) {
      throw new Error(`找不到加密同步包：${srcPath}`);
    }
    rawEnvelopeText = fs.readFileSync(srcPath, 'utf-8');
  }

  const envelope = JSON.parse(rawEnvelopeText) as EncryptedSyncEnvelope;
  const remoteSnap = decryptSyncEnvelope(envelope, passphrase);
  const localSnap = collectSyncSnapshot({ userHome: opts?.userHome });
  const { merged, stats } = mergeSyncSnapshots(localSnap, remoteSnap);
  applySyncSnapshot(merged, { userHome: opts?.userHome });
  return { ok: true, revisionHash: envelope.revisionHash, stats };
}
