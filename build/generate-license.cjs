#!/usr/bin/env node
/**
 * PetPilot Offline Activation Code Issuer (`npm run license:gen`)
 *
 * Uses your local Ed25519 private key at `~/.petpilot-issuer/license-signing-private.pem`
 * (or PETPILOT_LICENSE_PRIVATE_KEY) to mint cryptographically signed offline activation codes.
 *
 * Examples:
 *   npm run license:gen
 *   npm run license:gen -- --count 10 --batch beta-dec --tier pro --holder "内测用户"
 *   npm run license:gen -- --days 30 --holder "体验版"
 *   npm run license:gen -- --machine ABCD-1234-EF56-7890 --holder "张三"
 *   npm run license:gen -- --verify "PP1.xxxx.yyyy"
 *   npm run license:gen -- --list-ledger [--batch beta-dec]
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const issuerDir = path.join(os.homedir(), '.petpilot-issuer');
const defaultPrivPath = path.join(issuerDir, 'license-signing-private.pem');
const defaultPubPath = path.join(issuerDir, 'license-signing-public.pem');
const defaultLedgerPath = path.join(issuerDir, 'issued-ledger.csv');
const LEDGER_HEADER = 'id,batch,tier,holder,machineId,issuedAt,expiresAt,code';

function csvEscape(val) {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function appendLedgerRows(ledgerPath, batchTag, items) {
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  const exists = fs.existsSync(ledgerPath) && fs.statSync(ledgerPath).size > 0;
  const lines = [];
  if (!exists) lines.push(LEDGER_HEADER);
  for (const item of items) {
    const p = item.payload;
    lines.push(
      [
        p.id,
        batchTag || '',
        p.tier || '',
        p.holder || '',
        p.machineId || '',
        p.issuedAt || '',
        p.expiresAt || '',
        item.code
      ]
        .map(csvEscape)
        .join(',')
    );
  }
  fs.appendFileSync(ledgerPath, `${lines.join('\n')}\n`, 'utf-8');
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(ledgerPath, 0o600);
    } catch {}
  }
}

function listLedger(ledgerPath, batchFilter) {
  if (!fs.existsSync(ledgerPath)) {
    console.log(`📒 尚无签发台账记录（${ledgerPath}）。`);
    return;
  }
  const lines = fs
    .readFileSync(ledgerPath, 'utf-8')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  if (lines.length <= 1) {
    console.log(`📒 签发台账为空（${ledgerPath}）。`);
    return;
  }
  const rows = lines.slice(1).filter((line) => {
    if (!batchFilter) return true;
    return line.includes(`,${batchFilter},`) || line.includes(`,"${batchFilter}",`);
  });
  console.log(`📒 离线激活码签发台账（${ledgerPath} · 共 ${rows.length} 条${batchFilter ? ` · 批次 ${batchFilter}` : ''}）：`);
  for (const row of rows) {
    const cols = row.split(',');
    console.log(`  - ${cols[0]} | batch=${cols[1] || '-'} | tier=${cols[2] || '-'} | holder=${cols[3] || '-'} | exp=${(cols[6] || 'permanent').slice(0, 10)}`);
  }
}

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t.startsWith('--')) {
      const k = t.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[k] = true;
      } else {
        flags[k] = next;
        i++;
      }
    }
  }
  return flags;
}

function normalizeMachineId(raw) {
  const hex = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (hex.length === 16) {
    return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`;
  }
  return hex;
}

function signCode(payload, privateKeyPem) {
  const canonical = JSON.stringify(payload);
  const b64 = Buffer.from(canonical, 'utf-8').toString('base64url');
  const signingInput = `PP1.${b64}`;
  const sig = crypto.sign(null, Buffer.from(signingInput, 'utf-8'), privateKeyPem);
  return `${signingInput}.${sig.toString('base64url')}`;
}

function main() {
  const flags = parseArgs(process.argv.slice(2));
  const ledgerPath = typeof flags.ledger === 'string' ? path.resolve(flags.ledger) : defaultLedgerPath;
  const batchTag = typeof flags.batch === 'string' ? flags.batch.trim() : '';

  if (flags['list-ledger']) {
    listLedger(ledgerPath, batchTag);
    return;
  }

  if (flags.verify) {
    const pubPath = typeof flags.pub === 'string' ? path.resolve(flags.pub) : defaultPubPath;
    const pubPem = process.env.PETPILOT_LICENSE_PUBLIC_KEY || (fs.existsSync(pubPath) ? fs.readFileSync(pubPath, 'utf-8') : '');
    if (!pubPem) throw new Error(`找不到公钥文件：${pubPath}`);
    const code = String(flags.verify).trim();
    const parts = code.split('.');
    if (parts.length !== 3 || parts[0] !== 'PP1') {
      console.error('❌ 格式无效');
      process.exit(1);
    }
    const ok = crypto.verify(null, Buffer.from(`${parts[0]}.${parts[1]}`, 'utf-8'), pubPem, Buffer.from(parts[2], 'base64url'));
    if (!ok) {
      console.error('❌ 签名校验失败');
      process.exit(1);
    }
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'));
    console.log('✅ 激活码有效：', JSON.stringify(payload, null, 2));
    return;
  }

  const privPath = typeof flags.key === 'string' ? path.resolve(flags.key) : defaultPrivPath;
  const privKeyPem =
    process.env.PETPILOT_LICENSE_PRIVATE_KEY ||
    (fs.existsSync(privPath) ? fs.readFileSync(privPath, 'utf-8') : '');
  if (!privKeyPem) {
    throw new Error(`未找到发码私钥：${privPath}（或设置环境变量 PETPILOT_LICENSE_PRIVATE_KEY）`);
  }

  const count = Math.max(1, Math.min(500, Number(flags.count || 1)));
  const tier = ['personal', 'pro', 'team'].includes(String(flags.tier)) ? String(flags.tier) : 'pro';
  const holder = typeof flags.holder === 'string' ? flags.holder.trim() : undefined;
  const days = flags.days ? Number(flags.days) : undefined;
  const machineId = typeof flags.machine === 'string' ? normalizeMachineId(flags.machine) : undefined;
  const now = new Date();
  const dateTag = now.toISOString().slice(0, 10).replace(/-/g, '');
  const expiresAt =
    days && Number.isFinite(days) && days > 0
      ? new Date(now.getTime() + days * 86_400_000).toISOString()
      : undefined;

  const out = [];
  for (let i = 0; i < count; i++) {
    const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
    const payload = {
      v: 1,
      id: `PP-${dateTag}-${suffix}`,
      tier,
      ...(holder ? { holder } : {}),
      issuedAt: now.toISOString(),
      ...(expiresAt ? { expiresAt } : {}),
      ...(machineId ? { machineId } : {})
    };
    const code = signCode(payload, privKeyPem);
    out.push({ payload, code, ...(batchTag ? { batch: batchTag } : {}) });
  }

  if (!flags['no-ledger']) {
    appendLedgerRows(ledgerPath, batchTag, out);
  }

  if (flags.json) {
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  console.log(`🔑 已签发 ${out.length} 个离线激活码（档位: ${tier.toUpperCase()}${batchTag ? ` · 批次 ${batchTag}` : ''} · ${expiresAt ? `有效期至 ${expiresAt.slice(0, 10)}` : '永久有效'}${machineId ? ` · 绑定设备 ${machineId}` : ' · 通用不限设备'}）：\n`);
  for (const item of out) {
    console.log(`[${item.payload.id}]${item.payload.holder ? ` (${item.payload.holder})` : ''}`);
    console.log(item.code);
    console.log('');
  }
  if (!flags['no-ledger']) {
    console.log(`📒 已自动归档至本地台账：${ledgerPath}`);
  }
}

main();
