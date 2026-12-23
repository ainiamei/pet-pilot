const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const staging = path.join(root, 'dist', 'license-manager', 'app');
const productName = 'Intovo License Manager';
const { version, author } = require('../package.json');

async function bundle() {
  fs.mkdirSync(staging, { recursive: true });
  for (const [name, output] of [
    ['main.ts', 'main.cjs'],
    ['preload.ts', 'preload.cjs'],
    ['renderer.tsx', 'renderer.js']
  ]) {
    const browser = name.endsWith('tsx');
    await esbuild.build({
      entryPoints: [path.join(__dirname, name)],
      outfile: path.join(staging, output),
      bundle: true,
      platform: browser ? 'browser' : 'node',
      target: browser ? 'chrome120' : 'node20',
      jsx: 'automatic',
      minify: true,
      external: ['electron']
    });
  }
  for (const file of ['manager.css', 'index.html'])
    fs.copyFileSync(path.join(__dirname, file), path.join(staging, file));
  fs.copyFileSync(path.join(root, 'src/renderer/public/intovo.png'), path.join(staging, 'mark.png'));
  fs.copyFileSync(path.join(root, 'build/icon.png'), path.join(staging, 'icon.png'));
  fs.writeFileSync(
    path.join(staging, 'package.json'),
    JSON.stringify({
      name: 'intovo-license-manager',
      version,
      author,
      productName,
      description: 'Intovo offline license administration',
      main: 'main.cjs'
    })
  );
}
async function pack() {
  const { build, Platform, Arch } = require('electron-builder');
  const mac = process.platform === 'darwin';
  if (!mac && process.platform !== 'win32') throw Error('请在 macOS 或 Windows 上打包管理端。');
  const targets = (mac ? Platform.MAC : Platform.WINDOWS).createTarget(
    process.argv.includes('--dir') ? ['dir'] : mac ? ['dmg'] : ['nsis'],
    process.arch === 'arm64' ? Arch.arm64 : Arch.x64
  );
  await build({
    projectDir: staging,
    targets,
    publish: 'never',
    config: {
      productName,
      appId: 'com.intovo.license-manager',
      electronVersion: require('electron/package.json').version,
      directories: { output: path.join(root, 'release', 'license-manager') },
      asar: true,
      npmRebuild: false,
      files: ['main.cjs', 'preload.cjs', 'renderer.js', 'manager.css', 'index.html', 'mark.png', 'icon.png'],
      mac: { identity: null, icon: path.join(root, 'build/icon.icns') },
      dmg: { sign: false },
      win: { icon: path.join(root, 'build/icon.png') },
      nsis: { oneClick: false, allowToChangeInstallationDirectory: true },
      afterPack: async (ctx) => {
        if (ctx.electronPlatformName !== 'darwin') return;
        const app = path.join(ctx.appOutDir, productName + '.app');
        await require('@electron/osx-sign').signAsync({
          app,
          platform: 'darwin',
          identity: '-',
          identityValidation: false,
          preAutoEntitlements: false,
          optionsForFile: () => ({
            timestamp: 'none',
            entitlements: path.join(__dirname, 'entitlements.plist')
          })
        });
        execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
      }
    }
  });
}
bundle()
  .then(() => process.argv.includes('--pack') && pack())
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
