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
  //    Preserves valid ad-hoc code signature (required by macOS TCC Accessibility / Screen Recording) and skips re-signing once valid.
  const srcElectronApp = path.join(root, 'node_modules/electron/dist/Electron.app');
  const localAppDir = path.join(root, '.local-app');
  const petPilotDevApp = path.join(localAppDir, 'PetPilot.app');

  function isBundleHealthyAndBranded(appBundlePath, expectedStamp) {
    if (!fs.existsSync(appBundlePath)) return false;
    const stampFile = path.join(appBundlePath, 'Contents/Resources/.petpilot-brand-stamp');
    if (!fs.existsSync(stampFile)) return false;
    try {
      if (fs.readFileSync(stampFile, 'utf-8').trim() !== expectedStamp) return false;
      const check = spawnSync('/usr/bin/codesign', ['-v', appBundlePath], { stdio: 'ignore' });
      return check.status === 0;
    } catch {
      return false;
    }
  }

  function applyBrandingToBundle(appBundlePath, bundleId, expectedStamp) {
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
      setPlist('NSCalendarsUsageDescription', 'PetPilot can read your calendar for the morning brief.');
      setPlist('NSCalendarsFullAccessUsageDescription', 'PetPilot can read your calendar and create events you request.');
      setPlist('NSRemindersUsageDescription', 'PetPilot can read reminders for the morning brief.');
      setPlist('NSRemindersFullAccessUsageDescription', 'PetPilot can read and create reminders you request.');
      setPlist('NSAppleEventsUsageDescription', 'PetPilot can read and create notes you request in Apple Notes.');
      fs.writeFileSync(path.join(resDir, '.petpilot-brand-stamp'), expectedStamp, 'utf-8');

      // Re-seal signature (prefers Apple Developer cert / PETPILOT_CODESIGN_IDENTITY, falling back to designated ad-hoc seal)
      let signIdentity = process.env.PETPILOT_CODESIGN_IDENTITY || '';
      if (!signIdentity) {
        try {
          const secOut = execFileSync('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' });
          const certs = [...secOut.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
          signIdentity =
            certs.find((c) => /^Developer ID Application:/i.test(c)) ||
            certs.find((c) => /^(?:Apple Development|Mac Developer):/i.test(c)) ||
            certs[0] ||
            '';
        } catch {}
      }
      const signArgs = signIdentity
        ? ['--force', '--deep', '--sign', signIdentity, appBundlePath]
        : ['--force', '--deep', '--sign', '-', '-i', bundleId, appBundlePath];
      spawnSync('/usr/bin/codesign', signArgs, { stdio: 'ignore' });

      // Touch bundle & register with LaunchServices so macOS Dock refreshes cached icon immediately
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
    const icnsStat = fs.statSync(icnsPath);
    const stamp = `${icnsStat.size}:${Math.floor(icnsStat.mtimeMs)}:personal-agenda-v1`;

    if (!isBundleHealthyAndBranded(srcElectronApp, `${stamp}:dev`)) {
      applyBrandingToBundle(srcElectronApp, 'com.petpilot.assistant.dev', `${stamp}:dev`);
    }

    const canonicalApp = '/Applications/PetPilot.app';
    const canonicalValid =
      fs.existsSync(canonicalApp) &&
      spawnSync('/usr/bin/codesign', ['-v', canonicalApp], { stdio: 'ignore' }).status === 0;

    // Only build .local-app/PetPilot.app when canonical /Applications/PetPilot.app is not yet installed!
    if (!canonicalValid && !isBundleHealthyAndBranded(petPilotDevApp, `${stamp}:app`)) {
      fs.mkdirSync(localAppDir, { recursive: true });
      fs.rmSync(petPilotDevApp, { recursive: true, force: true });
      spawnSync('/usr/bin/ditto', [srcElectronApp, petPilotDevApp]);
      applyBrandingToBundle(petPilotDevApp, 'com.petpilot.assistant', `${stamp}:app`);
    } else if (canonicalValid && fs.existsSync(petPilotDevApp)) {
      fs.rmSync(petPilotDevApp, { recursive: true, force: true });
    }
  }
}
