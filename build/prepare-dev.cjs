const { execFileSync, spawnSync } = require('node:child_process');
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

  // 2. Ensure bespoke PetPilot icon.icns exists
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

  // 3. Brand local dev Electron.app AND create dedicated .local-app/PetPilot.app so Dock & Cmd+Tab NEVER show generic Electron!
  const srcElectronApp = path.join(root, 'node_modules/electron/dist/Electron.app');
  const localAppDir = path.join(root, '.local-app');
  const petPilotDevApp = path.join(localAppDir, 'PetPilot.app');

  function applyBrandingToBundle(appBundlePath, bundleId) {
    if (!fs.existsSync(appBundlePath) || !fs.existsSync(icnsPath)) return;
    const plist = path.join(appBundlePath, 'Contents/Info.plist');
    const resDir = path.join(appBundlePath, 'Contents/Resources');
    try {
      fs.copyFileSync(icnsPath, path.join(resDir, 'electron.icns'));
      fs.copyFileSync(icnsPath, path.join(resDir, 'icon.icns'));
      const setPlist = (key, val) => {
        try {
          execFileSync('/usr/libexec/PlistBuddy', ['-c', `Set :${key} "${val}"`, plist], { stdio: 'ignore' });
        } catch {
          try {
            execFileSync('/usr/libexec/PlistBuddy', ['-c', `Add :${key} string "${val}"`, plist], { stdio: 'ignore' });
          } catch {}
        }
      };
      setPlist('CFBundleName', 'PetPilot');
      setPlist('CFBundleDisplayName', 'PetPilot');
      setPlist('CFBundleIdentifier', bundleId);
      setPlist('CFBundleIconFile', 'icon.icns');
      // Touch bundle so macOS Dock refreshes cached icon immediately
      const now = new Date();
      fs.utimesSync(appBundlePath, now, now);
      const lsregister =
        '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
      if (fs.existsSync(lsregister)) {
        spawnSync(lsregister, ['-f', appBundlePath], { stdio: 'ignore' });
      }
    } catch {}
  }

  if (fs.existsSync(srcElectronApp) && fs.existsSync(icnsPath)) {
    if (!fs.existsSync(petPilotDevApp)) {
      fs.mkdirSync(localAppDir, { recursive: true });
      spawnSync('/bin/cp', ['-R', srcElectronApp, petPilotDevApp]);
    }
    applyBrandingToBundle(petPilotDevApp, 'com.petpilot.assistant');
    applyBrandingToBundle(srcElectronApp, 'com.petpilot.assistant.dev');
  }
}
