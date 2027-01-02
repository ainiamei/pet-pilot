const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

if (process.platform === 'darwin' && process.arch === 'arm64') {
  const root = path.resolve(__dirname, '..');

  // 1. Ensure native mac-driver is compiled and up to date
  const source = fs.statSync(path.join(root, 'drivers-native/mac/mac-driver.swift'));
  const driver = fs.statSync(path.join(root, 'resources/bin/mac-driver'), { throwIfNoEntry: false });
  if (!driver || source.mtimeMs > driver.mtimeMs) {
    const result = spawnSync('npm', ['run', 'build:mac-driver'], { cwd: root, stdio: 'inherit' });
    if (result.error) throw result.error;
    if ((result.status ?? 1) !== 0) process.exit(result.status ?? 1);
  }

  // 2. Ensure bespoke Intovo icon.icns exists
  const icnsPath = path.join(root, 'build/icon.icns');
  const iconSwift = path.join(root, 'build/generate-icon.swift');
  if (!fs.existsSync(icnsPath) && fs.existsSync(iconSwift)) {
    spawnSync('swift', [iconSwift], { cwd: root, stdio: 'inherit' });
    const iconsetDir = path.join(root, 'build/icon.iconset');
    if (fs.existsSync(iconsetDir)) {
      spawnSync('/usr/bin/iconutil', ['-c', 'icns', iconsetDir, '-o', icnsPath], { cwd: root });
      fs.rmSync(iconsetDir, { recursive: true, force: true });
    }
  }
}
