const { execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const original = require('electron');
const mac = process.platform === 'darwin';
const product = 'Intovo';

function prepareMac(folder, testing) {
  const bundle = path.join(folder, 'Intovo.app');
  const source = path.resolve(path.dirname(original), '../..');
  execFileSync('/usr/bin/ditto', [source, bundle]);
  const contents = path.join(bundle, 'Contents');
  const resources = path.join(contents, 'Resources');
  const plist = path.join(contents, 'Info.plist');
  const binary = path.join(contents, 'MacOS', path.basename(original));
  fs.renameSync(binary, path.join(contents, 'MacOS', product));
  for (const name of ['icon.icns', 'electron.icns'])
    fs.copyFileSync(path.join(__dirname, 'icon.icns'), path.join(resources, name));
  const values = {
    CFBundleExecutable: product,
    CFBundleName: product,
    CFBundleDisplayName: product,
    CFBundleIdentifier: testing ? 'com.intovo.desktop.test' : 'com.petpilot.assistant.dev',
    CFBundleIconFile: 'icon.icns',
    NSCalendarsUsageDescription: 'Intovo can read your calendar for the morning brief.',
    NSCalendarsFullAccessUsageDescription: 'Intovo can read your calendar and create events you request.',
    NSRemindersUsageDescription: 'Intovo can read reminders for the morning brief.',
    NSRemindersFullAccessUsageDescription: 'Intovo can read and create reminders you request.',
    NSAppleEventsUsageDescription: 'Intovo can read and create notes you request in Apple Notes.'
  };
  for (const [key, value] of Object.entries(values))
    execFileSync('/usr/bin/plutil', ['-replace', key, '-string', value, plist]);
  if (testing) execFileSync('/usr/bin/plutil', ['-replace', 'LSUIElement', '-bool', 'true', plist]);
  const identity = testing ? '-' : process.env.PETPILOT_CODESIGN_IDENTITY || '-';
  // A clean runtime archive can carry partial ad-hoc signatures on its
  // embedded frameworks. Re-seal this private copy, including nested code.
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', identity, '--timestamp=none', bundle], {
    encoding: 'utf8'
  });
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle]);
}

function prepareWindows(folder) {
  const { NtExecutable, NtExecutableResource, Resource, Data } = require('resedit');
  const exe = NtExecutable.from(fs.readFileSync(original), { ignoreCert: true });
  const resources = NtExecutableResource.from(exe);
  const png = fs.readFileSync(path.join(root, 'src/renderer/public/intovo.png'));
  const icon = new Data.RawIconItem(png, png.readUInt32BE(16), png.readUInt32BE(20), 32);
  const groups = Resource.IconGroupEntry.fromEntries(resources.entries);
  if (!groups.length) throw Error('无法定位 Intovo 图标资源。');
  for (const group of groups)
    Resource.IconGroupEntry.replaceIconsForResource(resources.entries, group.id, group.lang, [icon]);
  for (const version of Resource.VersionInfo.fromEntries(resources.entries)) {
    for (const language of version.getAllLanguagesForStringValues()) {
      version.setStringValues(language, {
        FileDescription: product,
        ProductName: product,
        InternalName: product,
        OriginalFilename: product + '.exe'
      });
    }
    version.outputToResourceEntries(resources.entries);
  }
  resources.outputResource(exe);
  fs.cpSync(path.dirname(original), folder, {
    recursive: true,
    filter: (file) => file.toLowerCase() !== original.toLowerCase()
  });
  fs.writeFileSync(path.join(folder, product + '.exe'), Buffer.from(exe.generate()));
}

// Build outside the dependency itself. Tests never launch a legacy .local-app or
// modify the installed product, and production packaging retains its original runtime.
function runtime(testing) {
  if (!mac && process.platform !== 'win32') return original;
  const icon = path.join(root, mac ? 'build/icon.icns' : 'src/renderer/public/intovo.png');
  const key = createHash('sha256')
    .update(fs.readFileSync(icon))
    .update(fs.readFileSync(__filename))
    .update(require('electron/package.json').version)
    .update(process.arch)
    .update(process.platform)
    .update(testing ? 'test' : 'dev' + (process.env.PETPILOT_CODESIGN_IDENTITY || ''))
    .digest('hex')
    .slice(0, 16);
  const cache = path.join(root, 'node_modules/.cache/intovo');
  const folder = path.join(cache, key);
  const binary = path.join(folder, mac ? 'Intovo.app/Contents/MacOS/Intovo' : 'Intovo.exe');
  if (fs.existsSync(binary)) return binary;
  fs.mkdirSync(cache, { recursive: true });
  const staging = fs.mkdtempSync(path.join(cache, 'stage-'));
  try {
    if (mac) prepareMac(staging, testing);
    else prepareWindows(staging);
    try {
      fs.renameSync(staging, folder);
    } catch (error) {
      if (!fs.existsSync(binary)) throw error;
    }
    return binary;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const [command, ...args] = process.argv.slice(2);
  const preview = command === 'dev' || command === 'preview';
  const binary = runtime(!preview && command !== 'path');
  if (command === 'path') console.log(binary);
  else {
    const entry = path.resolve(__dirname, '../node_modules/electron-vite/bin/electron-vite.js');
    const result = spawnSync(
      preview ? process.execPath : binary,
      preview ? [entry, command, ...args] : [path.join(__dirname, 'intovo-test.cjs'), command, ...args],
      {
        stdio: 'inherit',
        env: { ...process.env, ELECTRON_EXEC_PATH: binary }
      }
    );
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  }
}
module.exports = { runtime };
