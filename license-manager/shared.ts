import type { LicenseTier, OfflineLicensePayload } from '../src/main/security/offlineLicense';

export const tiers: Record<LicenseTier, string> = { personal: '个人版', pro: '专业版', team: '团队版' };
export const maxBatch = 500;
export const maxExport = 3800;

export interface Customer {
  contact: string;
  order: string;
  note: string;
}
export interface Grant extends OfflineLicensePayload, Customer {
  batch: string;
  previous?: string;
  successor?: string;
  revokedAt?: string;
}
export type Term = 30 | 'permanent';
export interface Issue extends Customer {
  holder: string;
  machines: string[];
  tier: LicenseTier;
  term: Term;
  batch: string;
}
export interface Snapshot {
  rows: Grant[];
  keyReady: boolean;
  skipped: number;
  machine: string;
  revision: string;
}
export const statuses = {
  active: '有效',
  soon: '即将到期',
  expired: '已过期',
  permanent: '永久',
  revoked: '已撤销',
  renewed: '已续期'
};
export function status(row: Grant, now: number): keyof typeof statuses {
  if (row.revokedAt) return 'revoked';
  if (row.successor) return 'renewed';
  if (!row.expiresAt) return 'permanent';
  const delta = Date.parse(row.expiresAt) - now;
  return delta < 0 ? 'expired' : delta <= 7 * 86400000 ? 'soon' : 'active';
}
export function machine(raw: string) {
  const compact = raw.trim().toUpperCase().replace(/[\s-]/g, '');
  if (!/^[A-F0-9]{16}$/.test(compact))
    throw new Error('设备码应为 16 位数字或字母 A–F，可从 Intovo 激活窗口复制。');
  return compact.match(/.{4}/g)?.join('-') ?? '';
}
export function parseMachines(input: string) {
  const raw = input
    .trim()
    .split(/[\n\r,，;；]+/)
    .filter((v) => v.trim());
  if (!raw.length || raw.length > maxBatch) throw new Error('请填写 1 至 500 个设备码，每行一个。');
  const ids = raw.map(machine);
  if (new Set(ids).size !== ids.length) throw new Error('设备码重复，请去掉重复的行。');
  return ids;
}
export type Command =
  | { action: 'list' | 'key' | 'exportRevocations' }
  | { action: 'issue'; input: Issue }
  | { action: 'renew'; id: string; term: Term }
  | { action: 'update'; id: string; customer: Customer }
  | { action: 'copy' | 'revoke'; id: string }
  | { action: 'export'; ids: string[]; withCodes: boolean };
export type Request = Command & { revision?: string };
export type Reply =
  | { ok: true; snapshot: Snapshot; created?: string[]; message?: string; cancelled?: boolean }
  | { ok: false; message: string };
declare global {
  interface Window {
    manager: { request: (request: Request) => Promise<Reply> };
  }
}
