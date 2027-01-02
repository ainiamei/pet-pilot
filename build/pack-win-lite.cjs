#!/usr/bin/env node
/**
 * Builds the lightweight Windows x64 NSIS installer (`npm run pack:win:lite`)
 * without bundled multi-GB offline model weights (~120-160 MB).
 *
 * Signing (optional, auto-enabled when env vars are present):
 *   - Classic PFX: WIN_CSC_LINK + WIN_CSC_KEY_PASSWORD (or CSC_LINK + CSC_KEY_PASSWORD)
 *   - Azure Trusted Signing: AZURE_TRUSTED_SIGNING_ENDPOINT + AZURE_TRUSTED_SIGNING_ACCOUNT + AZURE_TRUSTED_SIGNING_CERT_PROFILE
 *
 * Flags:
 *   --dry-run      Validate build configuration and emit staging metadata without running electron-builder
 *   --skip-build   Skip `npm run build`
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { buildSync } = require('esbuild');
const { version } = require('../package.json');

const root = path.resolve(__dirname, '..');
const outDir = path.join(root, 'release', `v${version}-win-lite`);
const dryRun = process.argv.includes('--dry-run');
const skipBuild = process.argv.includes('--skip-build');
const artifactFilename = `Intovo-Setup-${version}-win-x64-Lite.exe`;

function loadManifestHelper() {
  const tmpFile = path.join(os.tmpdir(), 'intovo-win-release-manifest-helper.cjs');
  buildSync({
    entryPoints: [path.join(root, 'src/main/system/releaseManifest.ts')],
    outfile: tmpFile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent'
  });
  return require(tmpFile);
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function detectWindowsSigningConfig(env = process.env) {
  if (env.WIN_CSC_LINK || env.CSC_LINK) {
    return {
      mode: 'pfx',
      signed: true,
      detail: '已检测到 PFX 代码签名证书环境变量 (WIN_CSC_LINK / CSC_LINK)，将自动执行 Authenticode + RFC3161 时间戳签名。'
    };
  }
  if (
    env.AZURE_TRUSTED_SIGNING_ENDPOINT &&
    env.AZURE_TRUSTED_SIGNING_ACCOUNT &&
    env.AZURE_TRUSTED_SIGNING_CERT_PROFILE
  ) {
    return {
      mode: 'azure_trusted_signing',
      signed: true,
      detail: '已检测到 Azure Trusted Signing 配置，将自动执行微软云托管 Authenticode 签名。'
    };
  }
  return {
    mode: 'unsigned',
    signed: false,
    detail: '未配置 Windows 代码签名证书，将产出未签名测试包（正式分发前请配置 WIN_CSC_LINK 或 Azure Trusted Signing 以消除 SmartScreen 提示）。'
  };
}

function main() {
  const signing = detectWindowsSigningConfig();
  const publicUrl = (process.env.ECS_PUBLIC_URL || 'http://106.14.137.99/downloads/petpilot').replace(/\/+$/, '');

  if (dryRun) {
    const { buildLatestWinYml, buildSha256SumsText } = loadManifestHelper();
    const mockArtifact = {
      kind: 'lite',
      filename: artifactFilename,
      sizeBytes: 145_000_000,
      sha256: '0'.repeat(64),
      label: 'Windows 轻量极速版 (NSIS)',
      subtitle: 'Windows 10/11 x64',
      recommended: true
    };
    const preview = {
      ok: true,
      dryRun: true,
      version,
      artifactFilename,
      outDir,
      signing,
      latestYmlPreview: buildLatestWinYml({ version, baseUrl: publicUrl, artifacts: [mockArtifact] }),
      shaSumsPreview: buildSha256SumsText([mockArtifact])
    };
    console.log(JSON.stringify(preview, null, 2));
    return;
  }

  if (process.platform !== 'win32') {
    throw new Error('pack-win-lite.cjs 需要在 Windows x64 机器或 GitHub Actions windows-latest 上执行（可追加 --dry-run 做跨平台预检）。');
  }

  console.log(`🪟 开始构建 Windows Lite NSIS 安装包：${artifactFilename}`);
  console.log(`🔐 签名模式：${signing.detail}`);

  if (!skipBuild) {
    const buildRes = spawnSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit', shell: true });
    if (buildRes.status !== 0) throw new Error('electron-vite build 失败');
  }

  fs.mkdirSync(outDir, { recursive: true });
  const ebArgs = [
    'electron-builder',
    '--win',
    'nsis',
    '--x64',
    `-c.directories.output=${path.relative(root, outDir)}`,
    `-c.artifactName=Intovo-Setup-\${version}-win-x64-Lite.\${ext}`
  ];
  const ebRes = spawnSync('npx', ebArgs, { cwd: root, stdio: 'inherit', shell: true });
  if (ebRes.status !== 0) throw new Error('electron-builder Windows NSIS 打包失败');

  const exePath = path.join(outDir, artifactFilename);
  if (!fs.existsSync(exePath)) {
    throw new Error(`未找到预期安装包：${exePath}`);
  }

  const stat = fs.statSync(exePath);
  const sha = sha256File(exePath);
  const { buildLatestWinYml, buildSha256SumsText } = loadManifestHelper();
  const artifact = {
    kind: 'lite',
    filename: artifactFilename,
    sizeBytes: stat.size,
    sha256: sha,
    label: 'Windows 轻量极速版 (NSIS)',
    subtitle: 'Windows 10/11 x64 · 开箱支持云端模型与按需拉取离线模型',
    recommended: true
  };
  fs.writeFileSync(path.join(outDir, 'latest.yml'), buildLatestWinYml({ version, baseUrl: publicUrl, artifacts: [artifact] }), 'utf-8');
  fs.writeFileSync(path.join(outDir, 'SHA256SUMS.txt'), buildSha256SumsText([artifact]), 'utf-8');

  console.log(`✅ Windows Lite NSIS 安装包构建完成：${exePath} (${(stat.size / (1024 * 1024)).toFixed(1)} MB)`);
}

main();
