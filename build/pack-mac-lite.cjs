#!/usr/bin/env node
/**
 * Builds the lightweight macOS arm64 DMG (~150 MB, without bundled 3.6 GB offline model weights).
 * Users can download in seconds, use any Cloud API key immediately, or download local models on demand.
 */
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { version } = require('../package.json');

const root = path.resolve(__dirname, '..');
const outRoot = path.join(root, 'release', `v${version}`);
const stageDir = path.join(outRoot, 'mac-arm64-lite');
const dmgName = `Intovo-mac-arm64-${version}-Lite.dmg`;
const dmgPath = path.join(outRoot, dmgName);

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { cwd: root, stdio: 'inherit', ...opts });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}`);
  }
}

function main() {
  if (process.platform !== 'darwin') {
    throw new Error('pack-mac-lite.cjs must run on macOS.');
  }
  fs.mkdirSync(outRoot, { recursive: true });
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.rmSync(dmgPath, { force: true });

  if (!process.argv.includes('--skip-build')) {
    run('npm', ['run', 'build']);
  }

  run('npx', [
    'electron-builder',
    '--mac',
    'dir',
    '--arm64',
    `-c.directories.output=${path.relative(root, outRoot)}`,
    '-c.mac.identity=null'
  ]);

  const packedDir = path.join(outRoot, 'mac-arm64');
  if (!fs.existsSync(path.join(packedDir, 'Intovo.app'))) {
    throw new Error(`Expected unpacked app at ${packedDir}/Intovo.app`);
  }
  fs.renameSync(packedDir, stageDir);

  // Ensure no multi-GB offline model weights crept into the Lite bundle
  const offlineDir = path.join(stageDir, 'Intovo.app', 'Contents', 'Resources', 'offline');
  if (fs.existsSync(offlineDir)) {
    fs.rmSync(offlineDir, { recursive: true, force: true });
  }

  // Ad-hoc sign cleanly so macOS local launch stays consistent
  try {
    execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', '-i', 'com.petpilot.assistant', path.join(stageDir, 'Intovo.app')], {
      stdio: 'inherit'
    });
  } catch (err) {
    console.warn('[pack-mac-lite] ad-hoc codesign warning:', err.message);
  }

  const appsLink = path.join(stageDir, 'Applications');
  require('./intovo-harness.cjs').verifyWorker(path.join(stageDir, 'Intovo.app', 'Contents', 'Resources', 'harness2'));
  try {
    fs.unlinkSync(appsLink);
  } catch {}
  fs.symlinkSync('/Applications', appsLink);

  run('hdiutil', [
    'create',
    '-volname',
    `Intovo ${version} Lite`,
    '-srcfolder',
    stageDir,
    '-ov',
    '-fs',
    'APFS',
    '-format',
    'UDZO',
    dmgPath
  ]);

  run('hdiutil', ['verify', dmgPath]);
  fs.rmSync(stageDir, { recursive: true, force: true });

  const sizeMb = (fs.statSync(dmgPath).size / (1024 * 1024)).toFixed(1);
  console.log(`\n✅ Lightweight macOS DMG built & verified: ${dmgPath} (${sizeMb} MB)`);
}

main();
