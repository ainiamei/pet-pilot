const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-local-project-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }));
const file = path.join(scratch, 'bundle.cjs');
buildSync({
  stdin: {
    contents:
      "export * from './src/main/agent/projectContext'; export * from './src/main/agent/tools/codexVerifyAndReview';",
    resolveDir: path.resolve(__dirname, '..'),
    loader: 'ts'
  },
  platform: 'node',
  bundle: true,
  outfile: file
});
const {
  buildWorkspaceRepoMap,
  discoverProjectInstructions,
  isPlaceholderScript,
  executeVerifyProject
} = require(file);
function manifest(dir, scripts) {
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture', scripts }));
}
function fixture() {
  const root = fs.mkdtempSync(path.join(scratch, 'repo-'));
  const app = path.join(root, 'packages', 'web');
  const subdir = path.join(app, 'src');
  fs.mkdirSync(path.join(root, '.git'));
  fs.mkdirSync(subdir, { recursive: true });
  manifest(root, { test: 'node root.cjs', build: 'node build.cjs', lint: 'eslint .' });
  return { root, app, subdir };
}

test('nested package commands follow the active directory, while repo instructions stay layered', async () => {
  const { root, app, subdir } = fixture();
  manifest(app, { 'test:unit': 'node unit.cjs', typecheck: 'node --check unit.cjs' });
  fs.writeFileSync(path.join(root, 'AGENTS.md'), 'Root rules');
  fs.writeFileSync(path.join(app, 'AGENTS.override.md'), 'Web rules');
  fs.writeFileSync(
    path.join(root, 'root.cjs'),
    "require('node:fs').writeFileSync('root-called','unexpected'); process.exitCode=9;"
  );
  fs.writeFileSync(path.join(app, 'unit.cjs'), "require('node:fs').writeFileSync('app-called','verified');");
  const rules = discoverProjectInstructions(root, subdir, { homeDir: scratch });
  assert.deepEqual(
    rules.files.map((item) => item.content),
    ['Root rules', 'Web rules']
  );
  const map = buildWorkspaceRepoMap(root, subdir);
  assert.equal(map.testCmd, 'npm run test:unit');
  assert.equal(map.typecheckCmd, 'npm run typecheck');
  assert.equal(map.buildCmd, undefined);
  assert.equal(map.lintCmd, undefined);
  assert.deepEqual(map.availableScripts, ['test:unit', 'typecheck']);
  assert.ok(map.treeSummary.some((entry) => entry.startsWith('packages/')));
  const report = await executeVerifyProject(
    { checks: ['test'] },
    {
      workspaceDir: subdir,
      runCommand: async (command) => {
        assert.equal(command, 'npm run test:unit');
        const result = spawnSync(command, {
          cwd: subdir,
          shell: true,
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            ComSpec: process.env.ComSpec,
            PATHEXT: process.env.PATHEXT,
            USERPROFILE: scratch,
            APPDATA: scratch,
            LOCALAPPDATA: scratch,
            HOME: scratch,
            TMPDIR: scratch,
            TEMP: scratch,
            TMP: scratch,
            npm_config_cache: path.join(scratch, 'cache'),
            npm_config_userconfig: path.join(scratch, 'empty.npmrc'),
            npm_config_offline: 'true',
            npm_config_update_notifier: 'false',
            npm_config_audit: 'false'
          },
          timeout: 15000,
          encoding: 'utf8'
        });
        if (result.error) throw result.error;
        return { exitCode: result.status, output: result.stdout + result.stderr, durationMs: 1 };
      }
    }
  );
  assert.equal(report.ok, true, report.summary);
  assert.equal(fs.readFileSync(path.join(app, 'app-called'), 'utf8'), 'verified');
  assert.equal(fs.existsSync(path.join(root, 'root-called')), false);
});

test('echo-only tests do not turn into verified checks', async () => {
  const { app } = fixture();
  manifest(app, { test: 'echo "tests passed"', lint: 'printf "ok"', build: 'echo built && exit 0' });
  const map = buildWorkspaceRepoMap(app);
  assert.equal(map.testCmd, undefined);
  assert.equal(map.buildCmd, undefined);
  assert.equal(map.lintCmd, undefined);
  const report = await executeVerifyProject(
    { checks: ['test'] },
    {
      workspaceDir: app,
      runCommand: async () => assert.fail('A placeholder should never be run as a real check')
    }
  );
  assert.equal(report.ok, false);
  assert.equal(report.steps.length, 0);
});

test('a real local unit script takes priority over a placeholder without suppressing actual test commands', () => {
  const { root, app, subdir } = fixture();
  manifest(app, {
    test: 'echo "missing && unavailable" && exit 0',
    'test:unit': 'echo starting && node tests/unit.cjs',
    'test:alias': 'npm run noop',
    noop: 'echo placeholder'
  });
  for (const command of [
    'npm test',
    'npm.cmd run test',
    'pnpm test',
    'yarn run test',
    'bun run test',
    'npm run test:alias'
  ]) {
    assert.equal(isPlaceholderScript(command, subdir), true, command);
  }
  assert.equal(isPlaceholderScript('npm test', root), false);
  assert.equal(isPlaceholderScript('npm run test:unit', subdir), false);
  assert.equal(isPlaceholderScript('node tests/unit.cjs', subdir), false);
  assert.equal(buildWorkspaceRepoMap(app).testCmd, 'npm run test:unit');
  manifest(app, { test: 'node validate.cjs' });
  assert.equal(isPlaceholderScript('npm test', subdir), false);
  assert.equal(buildWorkspaceRepoMap(app).testCmd, 'npm test');
});

test('a local manifest boundary excludes foreign root scripts even when the local project is different', () => {
  const { root, app, subdir } = fixture();
  assert.equal(buildWorkspaceRepoMap(root, subdir).testCmd, 'npm test');
  fs.writeFileSync(path.join(app, 'Cargo.toml'), '[package]\nname="fixture"\n');
  const map = buildWorkspaceRepoMap(root, subdir);
  assert.equal(map.testCmd, 'cargo test');
  assert.equal(map.buildCmd, 'cargo build');
  assert.equal(map.lintCmd, undefined);
  assert.deepEqual(map.stacks, ['Rust']);
});

test('recursive aliases are skipped and aliases to real tests still run', () => {
  const { app } = fixture();
  manifest(app, {
    test: 'npm run cycle',
    cycle: 'npm test',
    'test:unit': 'npm run check',
    check: 'node --test'
  });
  assert.equal(isPlaceholderScript('npm test', app), true);
  assert.equal(isPlaceholderScript('npm run test:unit', app), false);
  assert.equal(buildWorkspaceRepoMap(app).testCmd, 'npm run test:unit');
});

test('invalid local manifests and malformed script values cannot authorize parent commands', () => {
  const { app } = fixture();
  fs.writeFileSync(path.join(app, 'package.json'), '{invalid');
  assert.equal(buildWorkspaceRepoMap(app).testCmd, undefined);
  manifest(app, { test: ['node', 'check'], lint: 123, build: '   ' });
  const map = buildWorkspaceRepoMap(app);
  assert.equal(map.testCmd, undefined);
  assert.equal(map.lintCmd, undefined);
  assert.equal(map.buildCmd, undefined);
});
