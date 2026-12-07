const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { link, mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const real = process.argv.includes('--real');
const realStore = process.argv.includes('--real-store');
const textOnly = process.argv.includes('--text-only');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function fixtures(scratch, ModelVersionStore) {
  const imports = path.join(scratch, 'imports');
  const revisions = path.join(scratch, 'registry');
  await mkdir(imports);
  const text1 = Buffer.alloc(4096, 'old text model');
  const text2 = Buffer.alloc(8192, 'resumable update');
  const image = Buffer.alloc(2048, 'new image model');
  const unusable = Buffer.alloc(1024, 'unusable model');
  let space = 2n ** 40n;
  let requests = 0;
  let remainingBody;
  const tried = [];
  const deps = {
    probe: async (kind, candidate) => {
      assert.equal(path.extname(candidate), kind === 'text' ? '.gguf' : '.safetensors');
      const content = await readFile(candidate);
      tried.push(kind);
      if (content.equals(unusable)) throw new Error('engine rejected model');
    },
    freeBytes: async () => space,
    fetch: async (url, options) => {
      assert.equal(url.hostname, 'huggingface.co');
      assert.equal(options.credentials, 'omit');
      if (url.pathname.includes('/redirect/')) {
        return new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/model.gguf' } });
      }
      requests++;
      if (requests === 1) {
        assert.equal(options.headers.Range, undefined);
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(text2.subarray(0, 3072));
            remainingBody = controller;
          }
        }));
      }
      assert.equal(options.headers.Range, 'bytes=3072-');
      return new Response(text2.subarray(3072), {
        status: 206,
        headers: { 'content-range': 'bytes 3072-8191/8192' }
      });
    }
  };
  const makeManifest = async (kind, version, data, options = {}) => {
    const source = options.url ? { url: options.url } : { file: version + (kind === 'text' ? '.gguf' : '.safetensors') };
    if (source.file) await writeFile(path.join(imports, source.file), data);
    const file = path.join(imports, version + '.json');
    await writeFile(file, JSON.stringify({
      schemaVersion: 1, kind, version, bytes: data.length, sha256: options.sha256 || sha256(data), source
    }));
    return file;
  };

  let store = new ModelVersionStore(revisions, deps);
  const original = await makeManifest('text', 'original', text1);
  await store.install(original);
  const originalFile = store.selectedWeight('text').file;
  assert.equal(store.status().text.active.version, 'original');
  assert.equal(store.status().text.previous, null);
  assert.deepEqual(await readFile(originalFile), text1);

  const imageManifest = await makeManifest('image', 'image-v2', image);
  await store.install(imageManifest);
  assert.equal(store.status().text.active.version, 'original');
  assert.deepEqual(await readFile(store.selectedWeight('image').file), image);

  const updated = await makeManifest('text', 'updated', text2, { url: 'https://huggingface.co/example/model/resolve/main/model.gguf' });
  const first = store.install(updated);
  const interrupted = assert.rejects(first, /更新已取消/);
  const partial = path.join(revisions, 'revisions', '.staging-text-' + sha256(text2) + '.gguf');
  const deadline = Date.now() + 3000;
  while ((await stat(partial).catch(() => null))?.size !== 3072 && Date.now() < deadline) await delay(15);
  assert.equal((await stat(partial)).size, 3072);
  assert.equal(store.status().progress?.bytes, 3072);
  assert.equal(store.selectedWeight('text').file, originalFile);
  assert.equal(store.cancel(), true);
  await interrupted;
  assert.equal(store.status().text.active.version, 'original');
  assert.equal((await stat(partial)).size, 3072);
  assert.ok(remainingBody);

  store = new ModelVersionStore(revisions, deps);
  await store.install(updated);
  assert.equal(requests, 2);
  assert.equal(store.status().text.active.version, 'updated');
  assert.equal(store.status().text.previous.version, 'original');
  assert.deepEqual(await readFile(store.selectedWeight('text').file), text2);
  assert.equal(store.status().image.active.version, 'image-v2');
  console.log('PASS 流式下载取消后可重启并续传，推理和绘图版本可分别更新');

  const corrupted = await makeManifest('text', 'bad-sha', Buffer.alloc(128, 'bad'), { sha256: '1'.repeat(64) });
  await assert.rejects(store.install(corrupted), /SHA-256 校验失败/);
  assert.equal(store.status().text.active.version, 'updated');
  assert.ok(!(await readdir(path.join(revisions, 'revisions'))).some((file) => file.includes('1'.repeat(64))));

  const startupFailure = await makeManifest('text', 'bad-runtime', unusable);
  await assert.rejects(store.install(startupFailure), /engine rejected model/);
  assert.equal(store.status().text.active.version, 'updated');
  assert.equal(store.status().text.previous.version, 'original');

  const unavailable = await makeManifest('text', 'bad-space', Buffer.alloc(3072, 'space needed'));
  space = 1024n;
  await assert.rejects(store.install(unavailable), /磁盘空间不足/);
  assert.equal(store.status().text.active.version, 'updated');
  assert.equal(store.status().text.previous.version, 'original');
  assert.deepEqual(await readFile(store.selectedWeight('text').file), text2);

  const disallowed = await makeManifest('text', 'bad-endpoint', Buffer.alloc(64), { url: 'https://127.0.0.1/model.gguf' });
  await assert.rejects(store.install(disallowed), /下载地址须为/);
  const redirected = await makeManifest('text', 'bad-redirect', Buffer.alloc(64), { url: 'https://huggingface.co/example/redirect/model.gguf' });
  await assert.rejects(store.install(redirected), /下载地址须为/);
  assert.equal(requests, 2);
  console.log('PASS 损坏、试运行失败、磁盘不足和非指定下载地址及重定向均保留已启用版本');

  await store.rollback('text');
  assert.deepEqual(await readFile(store.selectedWeight('text').file), text1);
  await store.useBundled('text');
  assert.equal(store.selectedWeight('text'), undefined);
  store = new ModelVersionStore(revisions, deps);
  assert.equal(store.status().text.active, null);
  assert.equal(store.status().text.previous.version, 'original');
  await store.rollback('text');
  assert.equal(store.status().text.active.version, 'original');
  await rm(originalFile);
  assert.equal(store.selectedWeight('text'), undefined);
  assert.equal(store.status().image.active.version, 'image-v2');
  assert.deepEqual(tried, ['text', 'image', 'text', 'text']);
  console.log('PASS 回滚和恢复默认版本可跨应用重启，模型文件缺失时可恢复内置权重');
}

async function run() {
  const scratch = await mkdtemp(path.join(tmpdir(), 'petpilot-model-versions-'));
  try {
    if (real) {
      const { app } = require('electron');
      app.getAppPath = () => root;
      app.setPath('userData', scratch);
      await app.whenReady();
    }
    const probe = real
      ? "export { managedOfflineModels, offlineModelStatus, probeOfflineModel, stopOfflineModels, withBundledText } from './src/main/models/offlineModels';"
      : '';
    const bundle = path.join(scratch, 'test.cjs');
    buildSync({
      stdin: {
        contents: "export { ModelVersionStore } from './src/main/models/modelVersionStore';\n" + probe,
        resolveDir: root, loader: 'ts'
      },
      outfile: bundle, bundle: true, platform: 'node', external: ['electron']
    });
    const entry = require(bundle);
    await fixtures(scratch, entry.ModelVersionStore);
    if (real) {
      const models = path.join(root, 'offline-assets', `${process.platform}-${process.arch}`, 'models');
      const config = { provider: 'openai', modelMode: 'bundled', mainModel: '', apiKey: '' };
      const text = path.join(models, 'text.gguf');
      const versions = entry.managedOfflineModels();
      try {
        let manifestFile;
        if (realStore) {
          const directory = path.join(scratch, 'offline-models', 'revisions');
          const hash = createHash('sha256');
          for await (const chunk of createReadStream(text)) hash.update(chunk);
          const sha256 = hash.digest('hex');
          await mkdir(directory, { recursive: true });
          // A fully downloaded staging file is already available. Link it to avoid copying gigabytes in the test.
          await link(text, path.join(directory, `.staging-text-${sha256}.gguf`));
          manifestFile = path.join(scratch, 'real-probe.json');
          await writeFile(manifestFile, JSON.stringify({
            schemaVersion: 1, kind: 'text', version: 'real-runtime-validation',
            bytes: (await stat(text)).size, sha256, source: { file: 'text.gguf' }
          }));
        }
        await entry.withBundledText(config, AbortSignal.timeout(90000), async (before) => {
          if (manifestFile) await versions.install(manifestFile);
          else await entry.probeOfflineModel('text', text, AbortSignal.timeout(120000));
          const response = await fetch(before.baseUrl + '/models', { headers: { Authorization: 'Bearer ' + before.apiKey } });
          assert.equal(response.ok, true, '旧模型服务在候选试运行期间保留');
          await response.body.cancel();
        });
        console.log('PASS 实际 llama.cpp 生成试运行结果并保留旧推理服务');
        if (manifestFile) {
          assert.equal(entry.offlineModelStatus().textModel, 'real-runtime-validation');
          await entry.withBundledText(config, AbortSignal.timeout(90000), async (active) => {
            assert.equal(active.mainModel, 'PetPilot-Managed');
          });
          await versions.rollback('text');
          assert.equal(entry.offlineModelStatus().textModel, 'Qwen3.5-4B');
          console.log('PASS 真实权重通过版本管理器启用，推理选中新版本，回滚恢复安装包权重');
        }
        if (!textOnly) {
          await entry.probeOfflineModel('image', path.join(models, 'image.safetensors'), AbortSignal.timeout(200000));
          console.log('PASS 实际绘图引擎生成并读回试运行 PNG');
        }
      } finally {
        entry.stopOfflineModels();
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

run().then(() => {
  if (real) require('electron').app.exit(0);
}).catch((error) => {
  console.error(error);
  if (real) require('electron').app.exit(1);
  else process.exitCode = 1;
});
