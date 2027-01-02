const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { buildSync } = require('esbuild');
const { stageAdapter } = require('../build/intovo-adapter.cjs');

function gguf(type) {
  const metadata =
    type === 'adapter'
      ? ['general.architecture', 'llama', 'general.type', 'adapter', 'adapter.type', 'lora']
      : ['general.architecture', 'llama', 'general.type', 'model', 'general.name', 'test'];
  const header = Buffer.alloc(24);
  header.write('GGUF');
  header.writeUInt32LE(3, 4);
  header.writeBigUInt64LE(2n, 8);
  header.writeBigUInt64LE(3n, 16);
  const parts = [header];
  for (const [i, s] of metadata.entries()) {
    if (i % 2 === 1) parts.push(Buffer.from([8, 0, 0, 0]));
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(BigInt(s.length));
    parts.push(bytes, Buffer.from(s));
  }
  return Buffer.concat(parts);
}

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('LoRA package boundaries, rejection, fallback and opt-out', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'intovo-stage-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'release');
  const offline = path.join(root, 'offline-assets', process.platform + '-' + process.arch);
  const folder = path.join(offline, 'industrial');
  const base = path.join(offline, 'models', 'text.gguf');
  const manifest = path.join(source, 'manifest.json');
  const real = process.env.INTOVO_TEST_TINY;
  const model = real ? await fs.readFile(path.join(real, 'text.gguf')) : gguf('model');
  const adapter = real ? await fs.readFile(path.join(real, 'adapter.gguf')) : gguf('adapter');
  const data = {
    schema: 1,
    version: 'test',
    baseSha256: hash(model),
    adapterSha256: hash(adapter),
    metrics: { cases: 20, candidate: 19, baseline: 16, accuracy: 0.95, regressions: 0, promoted: true }
  };
  await fs.mkdir(source);
  await fs.mkdir(path.dirname(base), { recursive: true });
  await fs.writeFile(base, model);
  await fs.writeFile(path.join(source, 'adapter.gguf'), adapter);
  await fs.writeFile(path.join(source, 'sessions.jsonl'), 'private');
  const bundle = path.join(root, 'models.cjs');
  const mock = path.join(root, 'app.cjs');
  await fs.writeFile(mock, 'exports.app={getPath:()=>__dirname,getAppPath:()=>__dirname};');
  buildSync({
    stdin: {
      contents:
        "export * from './src/main/models/industrialAdapter';export * from './src/main/models/offlineModels';",
      resolveDir: path.resolve(__dirname, '..'),
      loader: 'ts'
    },
    outfile: bundle,
    platform: 'node',
    bundle: true,
    alias: { electron: mock }
  });
  const {
    BundledAdapter,
    verifyAdapter,
    withBundledText,
    stopOfflineModels,
    offlineAdapterVersion
  } = require(bundle);
  const store = new BundledAdapter();
  assert.equal(await store.resolve(base), undefined);
  for (const bad of [
    { cases: 2 },
    { regressions: 1 },
    { baseline: 19 },
    { accuracy: 1 },
    { promoted: false }
  ]) {
    await fs.writeFile(manifest, JSON.stringify({ ...data, metrics: { ...data.metrics, ...bad } }));
    await assert.rejects(verifyAdapter(source, base));
  }
  for (const bad of [
    { baseSha256: '0'.repeat(64) },
    { adapterSha256: '0'.repeat(64) },
    { version: '../v1' },
    { prompt: 'private' }
  ]) {
    await fs.writeFile(manifest, JSON.stringify({ ...data, ...bad }));
    await assert.rejects(verifyAdapter(source, base));
  }
  await fs.writeFile(manifest, JSON.stringify(data));
  await stageAdapter(offline, source);
  assert.deepEqual((await fs.readdir(folder)).sort(), ['adapter.gguf', 'manifest.json']);
  const active = await store.resolve(base);
  assert.equal(active.version, 'test');
  store.disable(active);
  assert.equal(await store.resolve(base), undefined);
  const another = new BundledAdapter();
  assert.ok(await another.resolve(base));
  await fs.appendFile(path.join(folder, 'adapter.gguf'), 'modified');
  assert.equal(await another.resolve(base), undefined);
  if (real) {
    await fs.symlink(
      path.resolve('offline-assets', process.platform + '-' + process.arch, 'llama'),
      path.join(offline, 'llama'),
      'dir'
    );
    await fs.writeFile(path.join(folder, 'adapter.gguf'), adapter);
    assert.equal(await offlineAdapterVersion(), 'test');
    const loaded = (enableIndustrialAdapter) =>
      withBundledText({ enableIndustrialAdapter }, undefined, async (config) => {
        const res = await fetch(config.baseUrl.replace(/\/v1$/u, '') + '/lora-adapters', {
          headers: { Authorization: 'Bearer ' + config.apiKey }
        });
        assert.equal(res.status, 200);
        return (await res.json()).length;
      });
    try {
      assert.equal(await loaded(true), 1);
      assert.equal(await loaded(false), 0);
      const bad = gguf('adapter');
      await fs.writeFile(path.join(folder, 'adapter.gguf'), bad);
      await fs.writeFile(
        path.join(folder, 'manifest.json'),
        JSON.stringify({ ...data, adapterSha256: hash(bad) })
      );
      assert.equal(await loaded(true), 0);
      assert.equal(await offlineAdapterVersion(), undefined);
    } finally {
      stopOfflineModels();
    }
  }
});
