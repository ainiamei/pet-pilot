// Prepare the native worker on the build host, never on a customer's computer.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const source = path.join(root, 'drivers-native', 'harness');
const win = process.platform === 'win32';
const executable = win ? 'IntovoHarness.exe' : 'IntovoHarness';
const revision = '6868817518876de8fd170c6a8354daca273b6191';
const dependencies = [
  'run',
  '--no-project',
  '--isolated',
  '--python',
  '3.12',
  '--with',
  'git+https://github.com/google-research/harness2.git@' + revision,
  '--with',
  'pyinstaller==6.16.0'
];

function verifyWorker(dir) {
  const result = JSON.parse(
    execFileSync(path.join(dir, executable), [], {
      cwd: dir,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 120000,
      input: JSON.stringify({ columns: ['22', '32', '23', '33'], prior: [1] })
    })
  );
  if (result.agg !== 3 || result.seq !== 3) throw Error('Harness² 无法组合两项修正。');
}

function buildWorker() {
  const target = path.join(root, 'resources', 'harness2');
  const temp = fs.mkdtempSync(path.join(root, 'resources', '.harness-'));
  try {
    execFileSync(
      'uv',
      [
        ...dependencies,
        'python',
        '-m',
        'PyInstaller',
        '--noconfirm',
        '--noupx',
        '--onedir',
        '--log-level',
        'WARN',
        '--name',
        'IntovoHarness',
        '--copy-metadata',
        'harness2',
        '--python-option',
        'X utf8',
        '--specpath',
        temp,
        '--workpath',
        path.join(temp, 'work'),
        '--distpath',
        temp,
        ...(win ? ['--paths', path.join(source, 'windows'), '--hidden-import', 'fcntl'] : []),
        path.join(source, 'optimizer.py')
      ],
      { cwd: root, stdio: 'inherit' }
    );
    const bundle = path.join(temp, 'IntovoHarness');
    execFileSync(
      'uv',
      [
        ...dependencies,
        'python',
        '-c',
        'import pathlib, shutil, sysconfig, sys; base = pathlib.Path(sys.base_prefix if sys.platform == "win32" else sysconfig.get_path("stdlib")); shutil.copyfile(base / "LICENSE.txt", sys.argv[1])',
        path.join(bundle, 'PYTHON-LICENSE.txt')
      ],
      { cwd: root, stdio: 'inherit' }
    );
    fs.writeFileSync(
      path.join(bundle, 'NOTICE.txt'),
      'Google Research Harness² ' +
        revision +
        '\nCopyright Google LLC. Apache License 2.0, see bundled harness2 distribution metadata.\n'
    );
    verifyWorker(bundle);
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(bundle, target);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

if (require.main === module) buildWorker();
module.exports = { buildWorker, verifyWorker };
