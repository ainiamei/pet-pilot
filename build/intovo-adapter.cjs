const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { buildSync } = require('esbuild');

// The source is a single release directory chosen by the release engineer.
// Never recurse into the experiment workspace or ship training sidecars.
async function stageAdapter(offline, source = process.env.INTOVO_INDUSTRIAL_RELEASE) {
  if (!source) return;
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'intovo-release-'));
  try {
    const helper = path.join(temp, 'verify.cjs');
    buildSync({
      entryPoints: [path.resolve(__dirname, '../src/main/models/industrialAdapter.ts')],
      outfile: helper,
      bundle: true,
      platform: 'node',
      format: 'cjs'
    });
    const { verifyAdapter } = require(helper);
    const target = path.join(offline, 'industrial');
    const base = path.join(offline, 'models', 'text.gguf');
    const expected = await verifyAdapter(source, base);
    await fs.mkdir(target);
    for (const name of ['manifest.json', 'adapter.gguf']) {
      await fs.copyFile(path.join(source, name), path.join(target, name), fs.constants.COPYFILE_EXCL);
    }
    const staged = await verifyAdapter(target, base);
    if (staged.sha256 !== expected.sha256 || staged.version !== expected.version)
      throw Error('适配器在复制时发生变化。');
    console.log('Intovo 已核验离线适配器', staged.version);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}
module.exports = { stageAdapter };
