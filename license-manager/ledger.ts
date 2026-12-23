import { createHash, createPublicKey, randomUUID, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildWorkbook } from '../src/main/export/spreadsheetWorkbook';
import {
  EMBEDDED_REVOKED_LICENSE_IDS,
  PETPILOT_LICENSE_PUBLIC_KEY_PEM,
  getLocalMachineFingerprint,
  readSignedLicense,
  signOfflineActivationCode,
  verifyOfflineActivationCode
} from '../src/main/security/offlineLicense';
import { readRevocations } from '../src/main/security/revocations';
import {
  machine,
  maxBatch,
  maxExport,
  status,
  statuses,
  tiers,
  type Customer,
  type Grant,
  type Snapshot,
  type Term
} from './shared';

export class ManagerError extends Error {}
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ManagerError(message);
}
export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function field(value: unknown, limit: number) {
  check(
    typeof value === 'string' && value.length <= limit && !/[\x00-\x1f\x7f]/.test(value),
    '客户、订单或备注内容过长或含有控制字符。'
  );
  return value.trim();
}
function customer(input: unknown): Customer {
  check(isObject(input), '请检查客户资料。');
  return { contact: field(input.contact, 120), order: field(input.order, 80), note: field(input.note, 300) };
}
function term(input: unknown): Term {
  check(input === 30 || input === 'permanent', '请选择 30 天或永久。');
  return input;
}
interface SavedGrant {
  code: string;
  batch: string;
  previous?: string;
}
interface Records {
  version: 1;
  grants: SavedGrant[];
  customers: Record<string, Customer>;
  revoked: Record<string, string>;
}
function parseRecords(raw: string): Records {
  const obj: unknown = JSON.parse(raw);
  const invalid = '台账格式异常，已停止写入。请从备份恢复。';
  check(
    isObject(obj) &&
      obj.version === 1 &&
      Array.isArray(obj.grants) &&
      isObject(obj.customers) &&
      isObject(obj.revoked),
    invalid
  );
  const records: Records = { version: 1, grants: [], customers: {}, revoked: {} };
  for (const entry of obj.grants) {
    check(
      isObject(entry) &&
        typeof entry.code === 'string' &&
        (entry.previous === undefined || typeof entry.previous === 'string'),
      invalid
    );
    records.grants.push({ code: entry.code, batch: field(entry.batch, 80), previous: entry.previous });
  }
  for (const [id, v] of Object.entries(obj.customers)) {
    check(/^PP-[A-Z0-9-]{1,96}$/.test(id), invalid);
    records.customers[id] = customer(v);
  }
  for (const [id, v] of Object.entries(obj.revoked)) {
    check(
      /^PP-[A-Z0-9-]{1,96}$/.test(id) && typeof v === 'string' && Number.isFinite(Date.parse(v)),
      invalid
    );
    records.revoked[id] = v;
  }
  return records;
}

// The original issuer allows quoted commas, doubled quotes and line breaks.
// Only the signed payload is authoritative for identity, dates and device.
function legacyRows(csv: string) {
  const rows: string[][] = [];
  let cells: string[] = [],
    word = '',
    quoted = false;
  for (let i = 0; i <= csv.length; i++) {
    const c = csv[i] ?? '\n';
    if (c === '"') {
      if (quoted && csv[i + 1] === '"') {
        word += '"';
        i++;
      } else quoted = !quoted;
    } else if (!quoted && (c === ',' || c === '\n')) {
      cells.push(word.trim());
      word = '';
      if (c === '\n') {
        if (cells.some(Boolean) && cells[0] !== 'id') rows.push(cells);
        cells = [];
      }
    } else word += c;
  }
  if (quoted) rows.push([]);
  return rows;
}
function readIfPresent(file: string) {
  if (!fs.existsSync(file)) return;
  const stat = fs.lstatSync(file);
  check(stat.isFile() && stat.size < 64 * 1024 * 1024, '台账文件异常或过大，已停止读写。');
  return fs.readFileSync(file, 'utf8');
}

export class Ledger {
  private readonly ledger: string;
  private readonly csv: string;
  private keyFile: string;
  private readonly localId: string;
  private revision = '';
  private records: Records = { version: 1, grants: [], customers: {}, revoked: {} };
  private rows = new Map<string, Grant>();
  private codes = new Map<string, string>();
  private skipped = 0;
  constructor(
    private readonly directory: string,
    private readonly publicKey = PETPILOT_LICENSE_PUBLIC_KEY_PEM
  ) {
    this.ledger = path.join(directory, 'manager-v1.json');
    this.csv = path.join(directory, 'issued-ledger.csv');
    this.keyFile = path.join(directory, 'license-signing-private.pem');
    this.localId = getLocalMachineFingerprint();
  }
  private signingKey(file = this.keyFile) {
    try {
      if (!fs.lstatSync(file).isFile() || fs.statSync(file).size > 16384) return;
      const pem = fs.readFileSync(file, 'utf8');
      if (!pem.includes('BEGIN PRIVATE KEY')) return;
      const pub = createPublicKey(pem).export({ type: 'spki', format: 'pem' }).toString().trim();
      if (pub === this.publicKey.trim()) return pem;
    } catch {
      return;
    }
  }
  useKey(file: string) {
    check(this.signingKey(file), '此私钥与 Intovo 不匹配，或无法读取。请选用原始签发私钥。');
    this.keyFile = file;
  }
  private requireKey() {
    const key = this.signingKey();
    check(key, '未找到匹配的签发私钥。请选择原始 PEM 文件。');
    return key;
  }
  private reload() {
    const raw = readIfPresent(this.ledger);
    const csv = readIfPresent(this.csv) ?? '';
    const revision = createHash('sha256')
      .update(raw ?? '')
      .update('\0')
      .update(csv)
      .digest('hex');
    if (this.revision === revision) return;
    const records: Records =
      raw === undefined ? { version: 1, grants: [], customers: {}, revoked: {} } : parseRecords(raw);
    const rows = new Map<string, Grant>(),
      codes = new Map<string, string>();
    let skipped = 0;
    const add = (saved: SavedGrant) => {
      const checked = readSignedLicense(saved.code, this.publicKey);
      const p = checked.payload;
      if (
        !checked.valid ||
        !p ||
        !/^PP-[A-Z0-9-]{1,96}$/.test(p.id) ||
        !Object.hasOwn(tiers, p.tier) ||
        !Number.isFinite(Date.parse(p.issuedAt)) ||
        (p.expiresAt !== undefined && !Number.isFinite(Date.parse(p.expiresAt))) ||
        (p.machineId !== undefined && typeof p.machineId !== 'string') ||
        (p.holder !== undefined && typeof p.holder !== 'string')
      )
        return false;
      if (codes.has(p.id)) return codes.get(p.id) === saved.code;
      const meta = records.customers[p.id] ?? { contact: '', order: '', note: '' };
      rows.set(p.id, {
        ...p,
        ...meta,
        batch: saved.batch,
        previous: saved.previous,
        revokedAt:
          records.revoked[p.id] ?? (EMBEDDED_REVOKED_LICENSE_IDS.includes(p.id) ? p.issuedAt : undefined)
      });
      codes.set(p.id, saved.code);
      return true;
    };
    for (const item of records.grants) check(add(item), '台账中有无法验证的授权，请恢复正确的台账。');
    for (const fields of legacyRows(csv)) {
      if (fields.length !== 8 || !add({ code: fields[7], batch: fields[1].slice(0, 80) })) skipped++;
    }
    for (const row of rows.values()) {
      const parent = row.previous && rows.get(row.previous);
      if (parent) parent.successor = row.id;
    }
    this.records = records;
    this.rows = rows;
    this.codes = codes;
    this.revision = revision;
    this.skipped = skipped;
  }
  snapshot(): Snapshot {
    this.reload();
    return {
      keyReady: !!this.signingKey(),
      rows: [...this.rows.values()].reverse().sort((a, b) => b.issuedAt.localeCompare(a.issuedAt)),
      revision: this.revision,
      skipped: this.skipped,
      machine: this.localId
    };
  }
  ensureCurrent(revision: unknown) {
    this.reload();
    check(revision === this.revision, '台账已更新。请刷新后核对记录，再试一次。');
  }
  private commit(next: Records) {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const temp = path.join(this.directory, randomUUID() + '.tmp');
    const raw = JSON.stringify(next);
    check(Buffer.byteLength(raw) < 64 * 1024 * 1024, '台账已满，请先备份并归档。');
    try {
      fs.writeFileSync(temp, raw, { mode: 0o600, flag: 'wx', flush: true });
      fs.renameSync(temp, this.ledger);
    } finally {
      fs.rmSync(temp, { force: true });
    }
    this.reload();
  }
  lookup(id: unknown) {
    this.reload();
    const row = typeof id === 'string' && this.rows.get(id);
    check(row, '授权记录不存在，请刷新台账。');
    return row;
  }
  issue(input: unknown, previous?: string, now = new Date()) {
    this.reload();
    check(isObject(input), '请检查签发资料。');
    const holder = field(input.holder, 80),
      batch = field(input.batch, 80);
    const details = customer(input);
    const tier = input.tier;
    check(tier === 'personal' || tier === 'pro' || tier === 'team', '请选择授权版本。');
    const duration = term(input.term);
    check(
      Array.isArray(input.machines) && input.machines.length > 0 && input.machines.length <= maxBatch,
      '一次可签发 1 至 500 台设备。'
    );
    const devices = input.machines.map((value: unknown) => {
      check(typeof value === 'string' && value.length < 80, '设备码无效。');
      try {
        return machine(value);
      } catch {
        throw new ManagerError('请填写有效的 16 位设备码。');
      }
    });
    check(devices.length === new Set(devices).size, '请移除重复的设备码。');
    const base = previous ? this.lookup(previous) : undefined;
    if (base) {
      check(
        !base.revokedAt &&
          !base.successor &&
          base.expiresAt &&
          base.machineId === devices[0] &&
          devices.length === 1 &&
          base.holder === (holder || undefined) &&
          base.tier === tier,
        '此记录不能续期，请重新选择。'
      );
    }
    const start = Math.max(now.getTime(), base?.expiresAt ? Date.parse(base.expiresAt) : 0);
    const expiresAt = duration === 30 ? new Date(start + 30 * 86400000).toISOString() : undefined;
    const key = this.requireKey();
    const next = structuredClone(this.records);
    const created: string[] = [];
    for (const machineId of devices) {
      const id =
        'PP-' +
        now.toISOString().slice(0, 10).replaceAll('-', '') +
        '-' +
        randomUUID().replaceAll('-', '').slice(0, 16).toUpperCase();
      check(!this.rows.has(id) && !next.revoked[id] && !created.includes(id), '授权编号冲突，请重新签发。');
      const code = signOfflineActivationCode(
        { v: 1, id, tier, holder: holder || undefined, machineId, issuedAt: now.toISOString(), expiresAt },
        key
      );
      const verified = verifyOfflineActivationCode(code, { machineId, publicKeyPem: this.publicKey, now });
      check(
        verified.valid && verified.payload?.machineId === machineId && verified.payload.id === id,
        '签发后核验失败，未保存。'
      );
      next.grants.push({ code, batch, previous });
      next.customers[id] = details;
      created.push(id);
    }
    this.commit(next);
    return created;
  }
  renew(id: unknown, term: unknown, now = new Date()) {
    const row = this.lookup(id);
    return this.issue({ ...row, holder: row.holder ?? '', term, machines: [row.machineId] }, row.id, now);
  }
  update(id: unknown, info: unknown) {
    const row = this.lookup(id);
    const next = structuredClone(this.records);
    next.customers[row.id] = customer(info);
    this.commit(next);
  }
  revoke(id: unknown) {
    const row = this.lookup(id);
    check(!row.revokedAt, '此授权已经撤销。');
    this.requireKey();
    const next = structuredClone(this.records);
    next.revoked[row.id] = new Date().toISOString();
    this.commit(next);
  }
  revocations() {
    this.reload();
    const ids = [...new Set([...EMBEDDED_REVOKED_LICENSE_IDS, ...Object.keys(this.records.revoked)])].sort();
    check(ids.length, '暂无已撤销的授权。');
    const body = 'IR1.' + Buffer.from(JSON.stringify(ids)).toString('base64url');
    const raw = body + '.' + sign(null, Buffer.from(body), this.requireKey()).toString('base64url');
    check(readRevocations(raw, this.publicKey).length === ids.length, '撤销名单生成失败。');
    return raw;
  }
  code(id: unknown) {
    const row = this.lookup(id);
    const code = this.codes.get(row.id);
    check(
      code && !row.revokedAt && !row.successor && status(row, Date.now()) !== 'expired',
      '该授权已失效或已续期。'
    );
    return code;
  }
  async workbook(ids: unknown, withCodes: boolean) {
    check(Array.isArray(ids) && ids.length > 0 && ids.length <= maxExport, '请筛选 1 至 3800 条记录后导出。');
    const columns = [
      '授权编号',
      '客户',
      '设备码',
      '版本',
      '状态',
      '签发时间',
      '有效期至',
      '批次',
      '联系方式',
      '订单号',
      '备注',
      '原授权编号'
    ];
    if (withCodes) columns.push('激活码');
    const now = Date.now();
    this.reload();
    const rows = ids.map((id: unknown) => {
      const row = typeof id === 'string' && this.rows.get(id);
      check(row, '授权记录不存在，请刷新台账。');
      const state = status(row, now);
      const cells = [
        row.id,
        row.holder ?? '',
        row.machineId ?? '通用',
        tiers[row.tier],
        statuses[state],
        row.issuedAt,
        row.expiresAt ?? '永久',
        row.batch,
        row.contact,
        row.order,
        row.note,
        row.previous ?? ''
      ];
      if (withCodes)
        cells.push(['active', 'soon', 'permanent'].includes(state) ? (this.codes.get(row.id) ?? '') : '');
      return cells;
    });
    return buildWorkbook([{ name: 'Intovo 授权', rows: [columns, ...rows] }]);
  }
}
