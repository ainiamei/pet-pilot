const { spawnSync } = require('node:child_process');
const { statSync } = require('node:fs');
const path = require('node:path');

if (process.platform === 'darwin' && process.arch === 'arm64') {
  const root = path.resolve(__dirname, '..');
  const source = statSync(path.join(root, 'drivers-native/mac/mac-driver.swift'));
  const driver = statSync(path.join(root, 'resources/bin/mac-driver'), { throwIfNoEntry: false });
  if (!driver || source.mtimeMs > driver.mtimeMs) {
    const result = spawnSync('npm', ['run', 'build:mac-driver'], { cwd: root, stdio: 'inherit' });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  }
}
