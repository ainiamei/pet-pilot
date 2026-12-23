import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readRevocations } from './revocations';

/**
 * Embedded Ed25519 public key for zero-network offline activation verification.
 * The matching private key resides strictly outside this repository
 * (`~/.petpilot-issuer/license-signing-private.pem`).
 */
export const PETPILOT_LICENSE_PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEA0MtStutG0MwpIAaMFSdHVoAAxPpG2GqHEwrL5lnoFzs=',
  '-----END PUBLIC KEY-----'
].join('\n');

/**
 * Built-in offline revocation list for leaked/refunded license IDs.
 * Checked locally with zero network calls during both activation and startup.
 */
export const EMBEDDED_REVOKED_LICENSE_IDS: readonly string[] = [];

export type LicenseTier = 'personal' | 'pro' | 'team';

export interface OfflineLicensePayload {
  v: 1;
  id: string;
  tier: LicenseTier;
  holder?: string;
  issuedAt: string;
  expiresAt?: string;
  machineId?: string;
}

export interface OfflineLicenseVerifyResult {
  valid: boolean;
  payload?: OfflineLicensePayload;
  normalizedCode?: string;
  error?: string;
}

export interface OfflineLicenseStatus {
  activated: boolean;
  machineId: string;
  activatedAt?: string;
  license?: OfflineLicensePayload;
  reason?: string;
}

let cachedMachineId: string | null = null;

function readHardwareUuid(): string {
  try {
    if (process.platform === 'darwin') {
      const out = execFileSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
        encoding: 'utf-8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore']
      });
      const m = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out);
      if (m?.[1]) return m[1].trim();
    } else if (process.platform === 'linux' && fs.existsSync('/etc/machine-id')) {
      return fs.readFileSync('/etc/machine-id', 'utf-8').trim();
    }
  } catch {
    // fallback below
  }
  return `${os.hostname()}:${os.platform()}:${os.arch()}:${os.homedir()}`;
}

export function normalizeMachineId(raw: string): string {
  const hex = String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (hex.length === 16) {
    return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`;
  }
  return hex;
}

/**
 * Returns a deterministic, privacy-preserving 16-character hardware fingerprint
 * formatted as `XXXX-XXXX-XXXX-XXXX` for optional machine-bound offline licenses.
 */
export function getLocalMachineFingerprint(): string {
  if (cachedMachineId) return cachedMachineId;
  const seed = readHardwareUuid();
  const hex = crypto
    .createHash('sha256')
    .update(`petpilot:machine:v1:${seed}`)
    .digest('hex')
    .slice(0, 16)
    .toUpperCase();
  cachedMachineId = `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`;
  return cachedMachineId;
}

export function signOfflineActivationCode(payload: OfflineLicensePayload, privateKeyPem: string): string {
  const canonical = JSON.stringify({
    v: 1,
    id: payload.id,
    tier: payload.tier,
    ...(payload.holder ? { holder: payload.holder } : {}),
    issuedAt: payload.issuedAt,
    ...(payload.expiresAt ? { expiresAt: payload.expiresAt } : {}),
    ...(payload.machineId ? { machineId: normalizeMachineId(payload.machineId) } : {})
  });
  const payloadB64 = Buffer.from(canonical, 'utf-8').toString('base64url');
  const signingInput = `PP1.${payloadB64}`;
  const sig = crypto.sign(null, Buffer.from(signingInput, 'utf-8'), privateKeyPem);
  return `${signingInput}.${sig.toString('base64url')}`;
}

// The administrator also needs to inspect the signed fields of expired records.
// Only verifyOfflineActivationCode applies the client activation policy.
export function readSignedLicense(rawCode: string, publicKeyPem?: string): OfflineLicenseVerifyResult {
  const cleaned = String(rawCode || '')
    .trim()
    .replace(/^["'`\s]+|["'`\s]+$/g, '')
    .replace(/\s+/g, '');
  if (!cleaned) {
    return { valid: false, error: '请输入离线激活码。' };
  }

  const parts = cleaned.split('.');
  if (parts.length !== 3 || parts[0] !== 'PP1' || !parts[1] || !parts[2]) {
    return { valid: false, error: '激活码格式无效（应以 PP1. 开头并包含三段校验码）。' };
  }

  const signingInput = `${parts[0]}.${parts[1]}`;
  let sigBuf: Buffer;
  try {
    sigBuf = Buffer.from(parts[2], 'base64url');
    if (sigBuf.length !== 64) {
      return { valid: false, error: '激活码签名长度无效，请检查是否完整复制。' };
    }
  } catch {
    return { valid: false, error: '激活码编码损坏，请重新复制完整激活码。' };
  }

  const pubPem = publicKeyPem || PETPILOT_LICENSE_PUBLIC_KEY_PEM;
  let verified = false;
  try {
    verified = crypto.verify(null, Buffer.from(signingInput, 'utf-8'), pubPem, sigBuf);
  } catch {
    verified = false;
  }
  if (!verified) {
    return { valid: false, error: '激活码数字签名校验失败（无效或已被篡改）。' };
  }

  let payload: OfflineLicensePayload;
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8')) as OfflineLicensePayload;
  } catch {
    return { valid: false, error: '激活码载荷解析失败。' };
  }

  if (!payload || payload.v !== 1 || typeof payload.id !== 'string' || !payload.id.trim()) {
    return { valid: false, error: '激活码版本或编号无效。' };
  }

  return { valid: true, payload, normalizedCode: cleaned };
}

export function verifyOfflineActivationCode(
  rawCode: string,
  opts?: { publicKeyPem?: string; machineId?: string; now?: Date; revokedIds?: readonly string[] }
): OfflineLicenseVerifyResult {
  const checked = readSignedLicense(rawCode, opts?.publicKeyPem);
  if (!checked.valid || !checked.payload) return checked;
  const payload = checked.payload;
  const revokedSet = new Set(
    [...EMBEDDED_REVOKED_LICENSE_IDS, ...(opts?.revokedIds || [])]
      .map((id) =>
        String(id || '')
          .trim()
          .toUpperCase()
      )
      .filter(Boolean)
  );
  if (revokedSet.has(payload.id.trim().toUpperCase())) {
    return { valid: false, error: `激活码 ${payload.id} 已被吊销，请联系管理员重新获取。` };
  }

  const now = opts?.now || new Date();
  if (payload.expiresAt) {
    const exp = Date.parse(payload.expiresAt);
    if (!Number.isFinite(exp) || now.getTime() > exp) {
      return {
        valid: false,
        error: `该激活码已于 ${payload.expiresAt.slice(0, 10)} 过期，请联系获取新激活码。`
      };
    }
  }

  if (payload.machineId) {
    const localId = normalizeMachineId(opts?.machineId || getLocalMachineFingerprint());
    const boundId = normalizeMachineId(payload.machineId);
    if (boundId && localId !== boundId) {
      return {
        valid: false,
        error: `该激活码已绑定设备 ${boundId}，与当前设备码（${localId}）不匹配。`
      };
    }
  }

  return checked;
}

interface PersistedLicenseRecord {
  version: 1;
  code: string;
  activatedAt: string;
}

export class OfflineLicenseStore {
  private readonly filePath: string;
  private readonly publicKeyPem?: string;
  private readonly machineIdOverride?: string;
  private readonly revocationPath: string;
  private revokedIds: string[];
  private revocationError = false;

  constructor(
    storageDir: string,
    opts?: { publicKeyPem?: string; machineId?: string; revokedIds?: readonly string[] }
  ) {
    fs.mkdirSync(storageDir, { recursive: true });
    this.filePath = path.join(storageDir, 'offline-license.json');
    this.publicKeyPem = opts?.publicKeyPem;
    this.machineIdOverride = opts?.machineId;
    this.revokedIds = [...(opts?.revokedIds ?? [])];
    this.revocationPath = path.join(storageDir, 'offline-revocations.intovo');
    if (fs.existsSync(this.revocationPath)) {
      try {
        const entries = readRevocations(
          fs.readFileSync(this.revocationPath, 'utf8'),
          this.publicKeyPem ?? PETPILOT_LICENSE_PUBLIC_KEY_PEM
        );
        for (const id of entries) this.revokedIds.push(id);
      } catch {
        this.revocationError = true;
      }
    }
  }

  importRevocations(raw: string): number {
    const next = new Set(readRevocations(raw, this.publicKeyPem ?? PETPILOT_LICENSE_PUBLIC_KEY_PEM));
    if (this.revokedIds.some((id) => !next.has(id)))
      throw new Error('名单缺少已撤销的授权，请向管理员获取最新的完整名单。');
    const temp = this.revocationPath + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temp, raw, { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, this.revocationPath);
    } finally {
      fs.rmSync(temp, { force: true });
    }
    const added = next.size - new Set(this.revokedIds).size;
    this.revokedIds = [...next];
    this.revocationError = false;
    return added;
  }

  getMachineId(): string {
    return normalizeMachineId(this.machineIdOverride || getLocalMachineFingerprint());
  }

  getStatus(now = new Date()): OfflineLicenseStatus {
    const machineId = this.getMachineId();
    if (this.revocationError)
      return { activated: false, machineId, reason: '本地撤销名单损坏，请重新导入管理员签发的完整名单。' };
    if (process.env.PETPILOT_BYPASS_ACTIVATION === '1') {
      return {
        activated: true,
        machineId,
        activatedAt: now.toISOString(),
        license: {
          v: 1,
          id: 'DEV-BYPASS',
          tier: 'pro',
          holder: 'Developer Mode',
          issuedAt: now.toISOString()
        }
      };
    }

    if (!fs.existsSync(this.filePath)) {
      return { activated: false, machineId, reason: '尚未激活，请输入离线激活码。' };
    }

    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as PersistedLicenseRecord;
      if (!raw || typeof raw.code !== 'string') {
        return { activated: false, machineId, reason: '本地激活记录已损坏，请重新输入激活码。' };
      }
      const checked = verifyOfflineActivationCode(raw.code, {
        publicKeyPem: this.publicKeyPem,
        machineId,
        now,
        revokedIds: this.revokedIds
      });
      if (!checked.valid || !checked.payload) {
        return { activated: false, machineId, reason: checked.error || '本地激活码校验未通过。' };
      }
      return {
        activated: true,
        machineId,
        activatedAt: raw.activatedAt,
        license: checked.payload
      };
    } catch {
      return { activated: false, machineId, reason: '本地激活文件无法读取，请重新激活。' };
    }
  }

  isActivated(now = new Date()): boolean {
    return this.getStatus(now).activated;
  }

  activate(rawCode: string, now = new Date()): { ok: boolean; status: OfflineLicenseStatus; error?: string } {
    if (this.revocationError)
      return { ok: false, status: this.getStatus(now), error: '请先重新导入撤销名单。' };
    const machineId = this.getMachineId();
    const checked = verifyOfflineActivationCode(rawCode, {
      publicKeyPem: this.publicKeyPem,
      machineId,
      now,
      revokedIds: this.revokedIds
    });
    if (!checked.valid || !checked.normalizedCode || !checked.payload) {
      return {
        ok: false,
        status: this.getStatus(now),
        error: checked.error || '激活码无效。'
      };
    }
    const record: PersistedLicenseRecord = {
      version: 1,
      code: checked.normalizedCode,
      activatedAt: now.toISOString()
    };
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2), 'utf-8');
    fs.renameSync(tmp, this.filePath);

    return {
      ok: true,
      status: {
        activated: true,
        machineId,
        activatedAt: record.activatedAt,
        license: checked.payload
      }
    };
  }

  deactivate(): OfflineLicenseStatus {
    try {
      if (fs.existsSync(this.filePath)) fs.unlinkSync(this.filePath);
    } catch {
      // ignore
    }
    return this.getStatus();
  }
}
