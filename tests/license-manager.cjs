const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const JSZip = require('jszip');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'intovo-issuer-test-'));
app.setPath('userData', dir);
app.disableHardwareAcceleration();
delete process.env.PETPILOT_BYPASS_ACTIVATION;
const root = path.resolve(__dirname, '..');
const fixture = path.join(dir, 'test.cjs');
require('esbuild').buildSync({
  stdin: {
    contents:
      "export * from './license-manager/ledger';export * from './license-manager/window';export * from './src/main/security/offlineLicense'",
    resolveDir: root,
    loader: 'ts'
  },
  platform: 'node',
  bundle: true,
  external: ['electron'],
  outfile: fixture
});
const { Ledger, openManager, OfflineLicenseStore, signOfflineActivationCode } = require(fixture);
const issuer = path.join(dir, 'issuer');
const testKey = generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' }
});
const machineId = 'AAAA-0000-BBBB-1111';
const other = 'CCCC-2222-DDDD-3333';
const client = (device = machineId) =>
  new OfflineLicenseStore(path.join(dir, device), { machineId: device, publicKeyPem: testKey.publicKey });
async function test() {
  const ledger = new Ledger(issuer, testKey.publicKey);
  const input = {
    tier: 'pro',
    term: 30,
    holder: '测试客户',
    batch: '测试批次',
    order: '00013',
    contact: '',
    note: '',
    machines: [machineId]
  };
  assert.throws(() => ledger.issue(input), /私钥/);
  fs.mkdirSync(issuer);
  const key = path.join(issuer, 'license-signing-private.pem');
  fs.writeFileSync(key, testKey.privateKey, { mode: 0o600 });
  assert.throws(() => new Ledger(issuer).useKey(key), /不匹配/);
  const old = signOfflineActivationCode(
    {
      v: 1,
      id: 'PP-20250901-012345',
      issuedAt: '2025-09-01T12:00:00Z',
      holder: '历史客户',
      machineId,
      tier: 'pro'
    },
    testKey.privateKey
  );
  fs.writeFileSync(
    path.join(issuer, 'issued-ledger.csv'),
    'id,batch,tier,holder,machineId,issuedAt,expiresAt,code\nPP-1,"A,B",pro,,,2025,,invalid\nPP-2,"A,B",pro,,,2025,,' +
      old
  );
  const initial = ledger.snapshot();
  assert.equal(initial.rows[0].batch, 'A,B');
  assert.equal(initial.skipped, 1);
  assert.equal(initial.rows[0].id, 'PP-20250901-012345');
  assert(!JSON.stringify(initial).includes(old));
  assert.throws(() => ledger.issue({ ...input, machines: [machineId, machineId.toLowerCase()] }), /重复/);
  assert.throws(() => ledger.issue({ ...input, term: 45 }), /30/);
  const now = new Date();
  const [id, second] = ledger.issue({ ...input, machines: [machineId, other] }, undefined, now);
  assert.throws(() => ledger.ensureCurrent(initial.revision), /刷新/);
  const code = ledger.code(id);
  const store = client();
  assert.equal(client(other).activate(code).ok, false);
  assert.equal(store.activate(code).ok, true);
  assert.equal(client().isActivated(new Date(+now + 30 * 86400000 + 1000)), false);
  const [renewed] = ledger.renew(id, 30);
  assert.equal(Date.parse(ledger.lookup(renewed).expiresAt), +now + 60 * 86400000);
  assert.throws(() => ledger.renew(id, 30), /不能续期/);
  const [forever] = ledger.renew(renewed, 'permanent');
  const permanent = ledger.code(forever);
  assert.equal(store.activate(permanent).ok, true);
  assert(client().isActivated(new Date('2100-01-01')));
  ledger.update(forever, { ...input, note: '客户纸质订单' });
  const reopened = new Ledger(issuer, testKey.publicKey);
  assert.equal(reopened.lookup(forever).note, '客户纸质订单');
  for (const include of [false, true]) {
    const zip = await JSZip.loadAsync(await reopened.workbook([forever], include));
    const xml = await zip.file('xl/worksheets/sheet1.xml').async('string');
    assert.equal(xml.includes(permanent), include);
    assert(xml.includes('客户纸质订单'));
  }
  ledger.revoke(forever);
  assert.throws(() => ledger.code(forever), /失效/);
  const list = ledger.revocations();
  assert.throws(() => store.importRevocations(list + 'x'), /无效/);
  assert(store.isActivated());
  store.importRevocations(list);
  assert.equal(client().isActivated(), false);
  assert.equal(client().activate(permanent).ok, false);
  ledger.revoke(second);
  store.importRevocations(ledger.revocations());
  assert.throws(() => client().importRevocations(list), /缺少/);
  assert.equal(client().activate(code).ok, true);
  const win = openManager(ledger, path.join(root, 'dist/license-manager/app'), false);
  const run = (code) => win.webContents.executeJavaScript(code);
  async function waitFor(expression) {
    for (let i = 0; i < 100; i++) {
      if (await run(expression)) return;
      await delay(50);
    }
    throw Error('管理端未呈现 ' + expression);
  }
  try {
    await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
    await waitFor('!!document.querySelector(".key.ok")');
    assert.equal(await run('document.querySelectorAll("tbody tr").length'), 5);
    assert(await run('document.querySelector("input[name=duration]").checked'));
    await run("document.querySelector('button[title=查看授权详情]').click()");
    await waitFor('!!document.querySelector("dialog[open]")');
    await run("document.querySelector('dialog button[aria-label=关闭]').click()");
    await run(
      "const el=document.getElementById('devices');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,'1234-5678-ABCD-ABCD');el.dispatchEvent(new Event('input',{bubbles:true}));document.querySelectorAll('[name=duration]')[1].click();"
    );
    await run('document.querySelector("aside form").requestSubmit()');
    await waitFor('!!document.querySelector("dialog[open] .primary")');
    await run('document.querySelector("dialog .primary").click()');
    await waitFor('!!document.querySelector(".result")');
    assert.equal(ledger.snapshot().rows.length, 6);
    assert.equal(ledger.snapshot().rows[0].expiresAt, undefined);
    assert.equal(ledger.snapshot().rows[0].machineId, '1234-5678-ABCD-ABCD');
    // Hidden windows may retain their previous native bounds on the Windows runner.
    // Exercise the actual CSS breakpoint and wait for the new renderer viewport.
    for (const width of [1210, 1041, 1040, 740]) {
      win.webContents.enableDeviceEmulation({
        screenPosition: 'desktop',
        screenSize: { width, height: 800 },
        viewPosition: { x: 0, y: 0 },
        deviceScaleFactor: 1,
        viewSize: { width, height: 800 },
        scale: 1
      });
      await waitFor('innerWidth===' + width);
      if (process.env.INTOVO_TEST_SCREENSHOTS)
        fs.writeFileSync(
          path.join(process.env.INTOVO_TEST_SCREENSHOTS, 'manager-' + width + '.png'),
          (await win.webContents.capturePage()).toPNG()
        );
      assert(await run('document.body.scrollWidth<=innerWidth'));
      assert.equal(
        await run("getComputedStyle(document.querySelector('aside')).display!=='none'"),
        width > 1040
      );
    }
    console.log(
      'PASS manager form, device binding, expiration, renewal, signed import, rollback rejection, legacy records, Excel'
    );
  } finally {
    win.destroy();
  }
}
app
  .whenReady()
  .then(test)
  .then(
    () => app.exit(0),
    (error) => {
      console.error(error);
      app.exit(1);
    }
  );
app.on('will-quit', () => fs.rm(dir, { force: true, recursive: true, maxRetries: 3 }, () => {}));
