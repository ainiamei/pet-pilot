#!/usr/bin/env node
/**
 * One-command release publisher to Aliyun ECS (`npm run publish:ecs`):
 *   - Scans release/v<version>/ for Lite and Offline macOS DMGs
 *   - Computes SHA-256 & sizes, builds SHA256SUMS.txt, latest-mac.yml, and index.html
 *   - Uploads via resumable rsync over SSH
 *   - Verifies live HTTP 200 & HTTP 206 Range resume support
 *
 * Env / CLI flags:
 *   ECS_HOST=106.14.137.99
 *   ECS_USER=root
 *   ECS_SSH_KEY=~/.ssh/id_ed25519_aliyun_ecs
 *   ECS_REMOTE_DIR=/var/www/petpilot-downloads
 *   ECS_PUBLIC_URL=http://106.14.137.99/downloads/petpilot
 *   --dry-run   Generate local staging manifests only without uploading
 */
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildSync } = require('esbuild');
const { version } = require('../package.json');

const root = path.resolve(__dirname, '..');
const outDir = path.join(root, 'release', `v${version}`);
const dryRun = process.argv.includes('--dry-run');

const ecsHost = process.env.ECS_HOST || '106.14.137.99';
const ecsUser = process.env.ECS_USER || 'root';
const sshKey = process.env.ECS_SSH_KEY || path.join(os.homedir(), '.ssh', 'id_ed25519_aliyun_ecs');
const remoteDir = process.env.ECS_REMOTE_DIR || '/var/www/petpilot-downloads';
const publicUrl = (process.env.ECS_PUBLIC_URL || `http://${ecsHost}/downloads/petpilot`).replace(/\/+$/, '');

function loadManifestHelper() {
  const tmpFile = path.join(os.tmpdir(), 'petpilot-release-manifest-helper.cjs');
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

function main() {
  const { buildReleaseDownloadHtml, buildLatestMacYml, buildReleaseJson, buildSha256SumsText } = loadManifestHelper();

  const candidates = [
    {
      kind: 'lite',
      filename: `Intovo-mac-arm64-${version}-Lite.dmg`,
      legacyFilenames: [`PetPilot-mac-arm64-${version}-Lite.dmg`],
      label: '轻量极速版（云端 / 按需下载模型）',
      subtitle: 'macOS Apple Silicon (arm64) · 秒级下载，开箱支持云端模型并在应用内按需拉取离线模型',
      recommended: true
    },
    {
      kind: 'offline',
      filename: `Intovo-mac-arm64-${version}-Qwen3.5-4B.dmg`,
      legacyFilenames: [`PetPilot-mac-arm64-${version}-Qwen3.5-4B.dmg`],
      label: '全离线完整版（内置 Qwen3.5-4B 模型）',
      subtitle: 'macOS Apple Silicon (arm64) · 零联网完全离线可用（内置 4B 文本 + 视觉 + 向量模型）',
      recommended: false
    }
  ];

  const artifacts = [];
  for (const c of candidates) {
    const fullPath = path.join(outDir, c.filename);
    if (fs.existsSync(fullPath)) {
      console.log(`🔍 计算 SHA-256: ${c.filename} ...`);
      const stat = fs.statSync(fullPath);
      artifacts.push({
        ...c,
        fullPath,
        localUpload: true,
        sizeBytes: stat.size,
        sha256: sha256File(fullPath)
      });
    } else if (!dryRun && fs.existsSync(sshKey)) {
      // Preserve already-published remote artifact (current or legacy filename) when doing a Lite-only update
      const remoteNames = [c.filename, ...(c.legacyFilenames || [])];
      for (const remoteName of remoteNames) {
        try {
          const probe = execFileSync(
            'ssh',
            [
              '-i',
              sshKey,
              `${ecsUser}@${ecsHost}`,
              `if [ -f "${remoteDir}/${remoteName}" ]; then stat -c %s "${remoteDir}/${remoteName}"; grep -F "  ${remoteName}" "${remoteDir}/SHA256SUMS.txt" 2>/dev/null | awk '{print $1}' | head -n 1; fi`
            ],
            { encoding: 'utf-8', timeout: 15_000 }
          )
            .trim()
            .split(/\r?\n/)
            .filter(Boolean);
          const remoteSize = Number(probe[0] || 0);
          const remoteSha = (probe[1] || '').trim();
          if (remoteSize > 0 && /^[a-f0-9]{64}$/i.test(remoteSha)) {
            console.log(`☁️ 保留远端已有安装包清单：${remoteName} (${(remoteSize / (1024 * 1024)).toFixed(1)} MB)`);
            artifacts.push({
              ...c,
              filename: remoteName,
              localUpload: false,
              sizeBytes: remoteSize,
              sha256: remoteSha
            });
            break;
          }
        } catch {
          // ignore probe failure
        }
      }
    }
  }

  if (artifacts.length === 0) {
    throw new Error(`未在 ${outDir} 找到任何 DMG 安装包。请先运行 npm run pack:mac:lite 或构建离线版 DMG。`);
  }

  const stageDir = path.join(outDir, '.publish-stage');
  fs.mkdirSync(stageDir, { recursive: true });

  const shaText = buildSha256SumsText(artifacts);
  const ymlText = buildLatestMacYml({ version, baseUrl: publicUrl, artifacts });
  const jsonText = buildReleaseJson({ version, baseUrl: publicUrl, artifacts });
  const htmlText = buildReleaseDownloadHtml({ version, baseUrl: publicUrl, artifacts });

  fs.writeFileSync(path.join(stageDir, 'SHA256SUMS.txt'), shaText, 'utf-8');
  fs.writeFileSync(path.join(stageDir, 'latest-mac.yml'), ymlText, 'utf-8');
  fs.writeFileSync(path.join(stageDir, 'release.json'), jsonText, 'utf-8');
  fs.writeFileSync(path.join(stageDir, 'index.html'), htmlText, 'utf-8');

  console.log(`✅ 已生成发布清单（${artifacts.length} 个安装包）：`);
  for (const a of artifacts) {
    console.log(`   - ${a.filename} (${(a.sizeBytes / (1024 * 1024)).toFixed(1)} MB) sha256=${a.sha256.slice(0, 12)}...`);
  }

  if (dryRun) {
    console.log(`🧪 --dry-run 完成，清单位于 ${stageDir}`);
    return;
  }

  if (!fs.existsSync(sshKey)) {
    throw new Error(`找不到 SSH 私钥：${sshKey}（可通过 ECS_SSH_KEY 指定）`);
  }

  const sshOpts = `ssh -i "${sshKey}" -o ServerAliveInterval=15 -o ServerAliveCountMax=6 -o Compression=no`;
  const filesToSync = [
    path.join(stageDir, 'index.html'),
    path.join(stageDir, 'SHA256SUMS.txt'),
    path.join(stageDir, 'latest-mac.yml'),
    path.join(stageDir, 'release.json'),
    ...artifacts.filter((a) => a.localUpload && a.fullPath).map((a) => a.fullPath)
  ];

  for (const filePath of filesToSync) {
    const base = path.basename(filePath);
    console.log(`📤 正在同步 ${base} -> ${ecsUser}@${ecsHost}:${remoteDir}/${base}`);
    const res = spawnSync(
      'rsync',
      ['-av', '--partial', '--partial-dir=.rsync-partial', '--progress', '-e', sshOpts, filePath, `${ecsUser}@${ecsHost}:${remoteDir}/${base}`],
      { stdio: 'inherit' }
    );
    if (res.status !== 0) {
      throw new Error(`rsync 上传失败：${base}`);
    }
  }

  execFileSync('ssh', ['-i', sshKey, `${ecsUser}@${ecsHost}`, `chmod -R a+rX "${remoteDir}"`], { stdio: 'inherit' });

  // Live HTTP 200 + HTTP 206 Range verification
  for (const a of artifacts) {
    const url = `${publicUrl}/${encodeURIComponent(a.filename)}`;
    const head = execFileSync('curl', ['-sSI', url], { encoding: 'utf-8' });
    if (!/HTTP\/\d(?:\.\d)?\s+200/.test(head)) {
      throw new Error(`公网 HEAD 校验失败 (${url}):\n${head}`);
    }
    const rangeHead = execFileSync('curl', ['-sS', '-D', '-', '-o', '/dev/null', '-r', '0-1023', url], { encoding: 'utf-8' });
    if (!/HTTP\/\d(?:\.\d)?\s+206/.test(rangeHead)) {
      throw new Error(`公网 Range 断点续传校验失败 (${url}):\n${rangeHead}`);
    }
    console.log(`✅ 公网实测通过（HTTP 200 + 206 Range）：${url}`);
  }

  // Verify live release.json feed is valid JSON and returns HTTP 200
  const releaseJsonUrl = `${publicUrl}/release.json`;
  const liveReleaseRaw = execFileSync('curl', ['-sSf', releaseJsonUrl], { encoding: 'utf-8' });
  const liveRelease = JSON.parse(liveReleaseRaw);
  if (liveRelease.version !== version) {
    throw new Error(`公网 release.json 版本不匹配：期望 ${version}，实际 ${liveRelease.version}`);
  }
  console.log(`✅ 公网更新源实测通过（HTTP 200）：${releaseJsonUrl}`);

  console.log(`\n🎉 发布完成！下载引导页：${publicUrl}/`);
}

main();
