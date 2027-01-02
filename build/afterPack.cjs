const { offlineMacBinaries } = require('./offline-assets.cjs');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');
const { Arch } = require('electron-builder');
const { signAsync } = require('@electron/osx-sign');

const run = promisify(execFile);

module.exports = async function afterPack(context) {
  if (process.platform !== 'darwin' || context.electronPlatformName !== 'darwin' || context.arch !== Arch.arm64) return;

  const bundle = path.join(context.appOutDir, context.packager.appInfo.productFilename + '.app');
  const driver = path.join(bundle, 'Contents', 'Resources', 'bin', 'mac-driver');
  const offline = path.join(bundle, 'Contents', 'Resources', 'offline');
  const offlineBinaries = await offlineMacBinaries(offline, offline);
  const engines = offlineBinaries.filter((file) => ['llama-server', 'sd-cli'].includes(path.basename(file)));
  const engineEntitlements = path.resolve(__dirname, 'entitlements.offline.mac.plist');
  const optimizer = path.join(bundle, 'Contents', 'Resources', 'harness2', 'IntovoHarness');
  const identity = context.packager.appInfo.id;
  const entitlements = path.resolve(__dirname, 'entitlements.mac.plist');
  await signAsync({
    app: bundle,
    platform: 'darwin',
    identity: '-',
    identityValidation: false,
    preAutoEntitlements: false,
    binaries: [driver, optimizer, ...offlineBinaries],
    optionsForFile(file) {
      return {
        timestamp: 'none',
        entitlements: engines.includes(file) || file === optimizer ? engineEntitlements
          : file === driver || file === bundle || file.endsWith('.app') ? entitlements : undefined,
        additionalArguments: file === bundle || file === driver
          ? ['--identifier', file === bundle ? identity : identity + '.driver'] : []
      };
    }
  });
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle]);
  for (const engine of engines) {
    try {
      // First launch after signing can spend more than a minute in macOS validation.
      await run(engine, ['--help'], { cwd: path.dirname(engine), timeout: 120000 });
    } catch (error) {
      throw new Error(`离线引擎 ${path.basename(engine)} 无法启动（${error.signal || error.code || '未知原因'}）。${error.stderr?.trim() ?? ''}`);
    }
  }
  console.log('Verified ad-hoc signature for ' + identity);
};
