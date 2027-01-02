const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');
const fs = require('node:fs/promises');
const { Arch, Platform, build } = require('electron-builder');
const { offlineResources, run, verifyOfflineWeights } = require('./offline-assets.cjs');

const probe = promisify(execFile);

async function pack() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('请在 Windows x64 上构建离线版。');
  const resource = await offlineResources('win32-x64');
  const dirOnly = process.argv.includes('--dir');
  const root = path.resolve(__dirname, '..');
  const releaseRoot = process.env.PETPILOT_RELEASE_ROOT ? path.resolve(process.env.PETPILOT_RELEASE_ROOT) : path.join(root, 'release');
  const extraResource = dirOnly ? { ...resource, filter: [...resource.filter, '!models/**/*'] } : resource;
  await run(process.execPath, [path.join(root, 'node_modules/electron-vite/bin/electron-vite.js'), 'build'], { cwd: root });
  await build({
    projectDir: root,
    targets: Platform.WINDOWS.createTarget([dirOnly ? 'dir' : 'zip'], Arch.x64),
    publish: 'never',
    config: {
      extends: path.join(root, 'electron-builder.yml'),
      artifactName: '${productName}-Offline-${os}-${arch}-${version}.${ext}',
      directories: { output: path.join(releaseRoot, 'windows-x64-offline') },
      win: { extraResources: [extraResource] },
      afterPack: async ({ appOutDir }) => {
        require('./intovo-harness.cjs').verifyWorker(path.join(appOutDir, 'resources', 'harness2'));
        const offline = path.join(appOutDir, 'resources', 'offline');
        if (dirOnly) {
          const source = path.join(resource.from, 'models');
          const target = path.join(offline, 'models');
          await fs.mkdir(target, { recursive: true });
          // The disposable acceptance directory can share immutable verified weights
          // on the same volume. Normal ZIP releases retain independent copies.
          for (const entry of await fs.readdir(source, { withFileTypes: true })) {
            if (!entry.isFile() || !/\.(?:gguf|safetensors)$/i.test(entry.name)) continue;
            await fs.link(path.join(source, entry.name), path.join(target, entry.name)).catch((error) => {
              if (['EXDEV', 'ENOTSUP', 'EPERM'].includes(error.code)) {
                throw new Error('Windows 离线验收目录需要与模型缓存位于支持硬链接的同一磁盘。');
              }
              throw error;
            });
          }
        }
        await verifyOfflineWeights(offline);
        await require('./intovo-adapter.cjs').stageAdapter(offline);
        for (const [folder, binary] of [['llama', 'llama-server.exe'], ['diffusion', 'sd-cli.exe']]) {
          const cwd = path.join(offline, folder);
          await probe(path.join(cwd, binary), ['--help'], { cwd, windowsHide: true, timeout: 15000 });
        }
      }
    }
  });
}

pack().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
