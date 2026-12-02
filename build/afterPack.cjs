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
  const identity = context.packager.appInfo.id;
  const entitlements = path.resolve(__dirname, 'entitlements.mac.plist');
  await signAsync({
    app: bundle,
    platform: 'darwin',
    identity: '-',
    identityValidation: false,
    preAutoEntitlements: false,
    binaries: [driver],
    optionsForFile(file) {
      return {
        timestamp: 'none',
        entitlements: file === driver || file === bundle || file.endsWith('.app') ? entitlements : undefined,
        additionalArguments: file === bundle || file === driver
          ? ['--identifier', file === bundle ? identity : identity + '.driver'] : []
      };
    }
  });
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle]);
  console.log('Verified ad-hoc signature for ' + identity);
};
