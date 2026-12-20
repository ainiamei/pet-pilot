const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-repair-discovery-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
const bundle = path.join(scratch, 'bundle.cjs');
buildSync({
  stdin: {
    contents: [
      "export { repairCommand } from './src/main/agent/projectContext';",
      "export { captureCheckInputs } from './src/main/agent/projectEvidence';",
      "export { commandKind } from './src/main/agent/projectVerification';",
      "export { checkStamp, bindProjectRepair } from './src/main/agent/quotedChecks';"
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '..'),
    loader: 'ts'
  },
  platform: 'node',
  bundle: true,
  outfile: bundle
});
const { bindProjectRepair, repairCommand, commandKind, checkStamp, captureCheckInputs } = require(bundle);

function fixture() {
  return fs.mkdtempSync(path.join(scratch, 'project-'));
}

function manifest(dir, scripts, packageManager) {
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts, packageManager }));
}

function expectCheck(cwd, kind, expected) {
  const command = repairCommand(cwd, cwd, kind);
  assert.equal(command, expected);
  assert.equal(commandKind(command), kind);
  assert.ok(checkStamp({ command, cwd, exitCode: 1 }, captureCheckInputs(cwd, command), false), command);
}

test('repair checkpoints preserve legacy single checks and bind the full ordered list on resume', () => {
  const dir = fixture();
  manifest(dir, { test: 'node test.cjs', build: 'node build.cjs' });
  const session = { workspaceDir: dir };
  const single = bindProjectRepair(session, ['test'], commandKind);
  const legacy = { project: { cwd: single.cwd, repair: single.discovery[0] } };
  assert.deepEqual(bindProjectRepair(session, ['test'], commandKind, legacy).discovery, single.discovery);

  const kinds = ['test', 'build'];
  const { cwd, discovery, sourceStamp } = bindProjectRepair(session, kinds, commandKind);
  const resume = (repair) =>
    bindProjectRepair(session, kinds, commandKind, {
      project: { cwd, repair, repairSourceStamp: sourceStamp }
    });
  assert.deepEqual(resume(discovery).discovery, discovery);
  assert.throws(() => resume(legacy.project.repair), /原检查/u);
  assert.throws(() => resume([...discovery].reverse()), /原检查/u);
  assert.throws(() => resume([discovery[0], { ...discovery[1], stamp: 'untrusted' }]), /原检查/u);
  fs.writeFileSync(path.join(dir, 'new-source.js'), 'module.exports = 1;');
  assert.throws(() => resume(discovery), /源码/u);
});

test('combined checks cannot repair a generated copy excluded from source verification', () => {
  const dir = fixture();
  manifest(dir, { test: 'node test.cjs', build: 'node build.cjs' });
  fs.mkdirSync(path.join(dir, 'dist'));
  const file = path.join(dir, 'dist', 'price.js');
  fs.writeFileSync(file, 'module.exports = 1;');
  const bound = bindProjectRepair({ workspaceDir: dir }, ['test', 'build'], commandKind);
  assert.throws(() => bound.prepare([{ path: file, content: 'module.exports = 2;' }]), /源码/u);
});

test('discovery uses the actual package manager and returns only fixed script invocations', (t) => {
  for (const method of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']) {
    t.mock.method(childProcess, method, () =>
      assert.fail('No shell, git or package manager during discovery')
    );
  }
  for (const [field, lock, manager] of [
    [undefined, undefined, 'npm'],
    [undefined, 'package-lock.json', 'npm'],
    ['pnpm@10.4.0+sha512.abc', 'pnpm-lock.yaml', 'pnpm'],
    ['yarn@4.6.0', undefined, 'yarn'],
    [undefined, 'yarn.lock', 'yarn'],
    ['bun@1.2.0', 'bun.lock', 'bun'],
    [undefined, 'bun.lockb', 'bun']
  ]) {
    const dir = fixture();
    fs.mkdirSync(path.join(dir, '.git'));
    manifest(
      dir,
      {
        test: 'node verify.cjs && node extra.cjs',
        'test:unit': 'node unit.cjs',
        lint: 'eslint .',
        build: 'vite build',
        typecheck: 'tsc --noEmit'
      },
      field
    );
    if (lock) fs.writeFileSync(path.join(dir, lock), '');
    expectCheck(dir, 'test', manager === 'bun' ? 'bun run test' : manager + ' test');
    for (const kind of ['typecheck', 'build', 'lint']) expectCheck(dir, kind, manager + ' run ' + kind);
  }
});

test('aliases and placeholder tests do not displace a real unit check or authorize a fallback build', () => {
  const dir = fixture();
  manifest(
    dir,
    { test: 'npm run dummy', dummy: 'echo "ok" && exit 0', 'test:unit': 'node tests.cjs' },
    'pnpm@9.1.0'
  );
  expectCheck(dir, 'test', 'pnpm run test:unit');
  manifest(dir, { test: 'npm run cycle', cycle: 'npm test', build: 'vite build', typecheck: 'tsc --noEmit' });
  assert.throws(() => repairCommand(dir, dir, 'test'), /未找到.*测试/);
  manifest(dir, { test: [], lint: 42 }, undefined);
  fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{}');
  assert.throws(() => repairCommand(dir, dir, 'test'), /未找到/);
  assert.throws(() => repairCommand(dir, dir, 'lint'), /未找到/);
  assert.throws(() => repairCommand(dir, dir, 'typecheck'), /未找到.*类型检查/);
});

test('conflicting or unrecognized package metadata never selects a tool or inserts command text', () => {
  const dir = fixture();
  manifest(dir, { test: 'node test.cjs' });
  for (const kind of ['__proto__', 'test; pwd', ['test'], null]) {
    assert.throws(() => repairCommand(dir, dir, kind), /检查类型/);
  }
  const npm = path.join(dir, 'package-lock.json');
  fs.writeFileSync(npm, '');
  manifest(dir, { test: 'node test.cjs' }, 'pnpm@10.0.0');
  assert.throws(() => repairCommand(dir, dir, 'test'), /冲突/);
  manifest(dir, { test: 'node test.cjs' });
  fs.writeFileSync(path.join(dir, 'yarn.lock'), '');
  assert.throws(() => repairCommand(dir, dir, 'test'), /冲突/);
  fs.unlinkSync(npm);
  for (const field of [
    'yarn@1 && npm test',
    'other@1.1',
    'pnpm@https://example.invalid',
    'npm test',
    null,
    { name: 'yarn' }
  ]) {
    manifest(dir, { test: 'node test.cjs' }, field);
    assert.throws(() => repairCommand(dir, dir, 'test'), /packageManager/);
  }
  manifest(dir, { 'test:unit': 'node unit.cjs', 'test:integration': 'node integration.cjs' });
  assert.throws(() => repairCommand(dir, dir, 'test'), /多个测试/);
});

test('manifest discovery supports standard non-Node toolchains and requires a choice for competing checks', () => {
  const suites = [
    [['pyproject.toml', 'pytest.ini', 'requirements.txt'], { test: 'pytest' }],
    [['Cargo.toml'], { test: 'cargo test', typecheck: 'cargo check', build: 'cargo build' }],
    [['go.mod'], { test: 'go test ./...', build: 'go build ./...' }],
    [['Package.swift'], { test: 'swift test', build: 'swift build' }]
  ];
  for (const [files, commands] of suites) {
    const dir = fixture();
    for (const name of files) fs.writeFileSync(path.join(dir, name), '');
    for (const [kind, command] of Object.entries(commands)) expectCheck(dir, kind, command);
    manifest(dir, { test: 'node test.cjs', lint: 'eslint .' });
    assert.throws(() => repairCommand(dir, dir, 'test'), /多个测试命令.*npm test/);
    expectCheck(dir, 'lint', 'npm run lint');
  }
});

test('the active project has to be within the workspace and the check must cover its root', () => {
  const root = fixture();
  assert.throws(() => repairCommand('.', root, 'test'), /工作区/);
  assert.throws(() => repairCommand(root, undefined, 'test'), /工作区/);
  const child = path.join(root, 'packages', 'app');
  const src = path.join(child, 'src');
  fs.mkdirSync(src, { recursive: true });
  manifest(root, { test: 'node test.cjs', build: 'node build.cjs' });
  // A workspace inside a checkout must not implicitly select the parent project.
  assert.throws(() => repairCommand(child, child, 'test'), /未找到/);
  manifest(child, { test: 'node unit.cjs' }, 'pnpm@9.3.1');
  assert.equal(repairCommand(root, child, 'test'), 'pnpm test');
  assert.throws(() => repairCommand(root, child, 'build'), /未找到/);
  assert.throws(() => repairCommand(root, src, 'test'), /切换.*项目根目录.*app/);
  assert.throws(() => repairCommand(child, root, 'test'), /工作区内/);
  const outside = fixture();
  manifest(outside, { test: 'node outside.cjs' });
  const link = path.join(child, 'link');
  fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => repairCommand(child, link, 'test'), /工作区内/);
});

test('invalid files never supply commands or allow falling through to a parent script', () => {
  const root = fixture();
  const child = path.join(root, 'child');
  fs.mkdirSync(child);
  manifest(root, { test: 'node root.cjs' });
  const pkg = path.join(child, 'package.json');
  for (const body of ['{broken', '[]', ' '.repeat(1024 * 1024) + '{"scripts":{"test":"node huge.cjs"}}']) {
    fs.writeFileSync(pkg, body);
    assert.throws(() => repairCommand(root, child, 'test'), /无法核对 package\.json/);
  }
  fs.unlinkSync(pkg);
  fs.linkSync(path.join(root, 'package.json'), pkg);
  assert.throws(() => repairCommand(root, child, 'test'), /普通文件/);
  fs.unlinkSync(pkg);
  manifest(child, { test: 'node child.cjs' });
  fs.mkdirSync(path.join(child, 'pnpm-lock.yaml'));
  assert.throws(() => repairCommand(root, child, 'test'), /普通文件/);
});
