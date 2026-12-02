const { execFileSync } = require('child_process');
const path = require('path');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  if (process.env.CSC_LINK || process.env.APPLE_ID) {
    // Official Apple Developer certificate is present; let electron-builder sign normally
    return;
  }

  const appName = context.packager.appInfo.productFilename;
  const appPath = path.join(context.appOutDir, `${appName}.app`);
  const entitlements = path.join(context.packager.projectDir, 'build', 'entitlements.mac.plist');

  try {
    console.log(`  • applying stable ad-hoc signature & entitlements to ${appPath}`);
    execFileSync(
      'codesign',
      [
        '--force',
        '--deep',
        '--sign',
        '-',
        '--identifier',
        'com.petpilot.assistant',
        '--entitlements',
        entitlements,
        appPath
      ],
      { stdio: 'inherit' }
    );
  } catch (err) {
    console.warn('  • ad-hoc codesign warning:', err && err.message ? err.message : err);
  }
};
