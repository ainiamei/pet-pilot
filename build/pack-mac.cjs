const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { Arch, Platform, build } = require('electron-builder');
const { notarize } = require('@electron/notarize');
const { verifyMacDmg, verifyDeveloperIdentity, sha256 } = require('./verify-mac-dmg.cjs');
const { offlineMacBinaries, offlineResources } = require('./offline-assets.cjs');
const { version } = require('../package.json');

const run = promisify(execFile);
const root = path.resolve(__dirname, '..');

function notarizationCredentials() {
  const env = process.env;
  if (env.APPLE_ID || env.APPLE_APP_SPECIFIC_PASSWORD) {
    if (!env.APPLE_ID || !env.APPLE_APP_SPECIFIC_PASSWORD || !env.APPLE_TEAM_ID) {
      throw new Error('Apple ID 公证需要 APPLE_ID、APPLE_APP_SPECIFIC_PASSWORD、APPLE_TEAM_ID。');
    }
    return { appleId: env.APPLE_ID, appleIdPassword: env.APPLE_APP_SPECIFIC_PASSWORD, teamId: env.APPLE_TEAM_ID };
  }
  if (env.APPLE_API_KEY || env.APPLE_API_KEY_ID || env.APPLE_API_ISSUER) {
    if (!env.APPLE_API_KEY || !env.APPLE_API_KEY_ID || !env.APPLE_API_ISSUER) {
      throw new Error('API Key 公证需要 APPLE_API_KEY、APPLE_API_KEY_ID、APPLE_API_ISSUER。');
    }
    return { appleApiKey: env.APPLE_API_KEY, appleApiKeyId: env.APPLE_API_KEY_ID, appleApiIssuer: env.APPLE_API_ISSUER };
  }
  if (env.APPLE_KEYCHAIN_PROFILE) {
    return { keychainProfile: env.APPLE_KEYCHAIN_PROFILE, keychain: env.APPLE_KEYCHAIN };
  }
  throw new Error('未配置 Apple 公证凭据。请设置 APPLE_KEYCHAIN_PROFILE，或配置 Apple ID / App Store Connect API Key。');
}

async function verifyReleasePrerequisites() {
  if (!process.env.CSC_LINK) {
    const { stdout } = await run('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning']);
    if (!/"Developer ID Application:/.test(stdout)) {
      throw new Error('缺少 Developer ID Application 证书和私钥。请安装到钥匙串，或配置 CSC_LINK 和 CSC_KEY_PASSWORD。');
    }
  }
  return notarizationCredentials();
}

function runNpm(script) {
  return new Promise((resolve, reject) => {
    const child = spawn('npm', ['run', script], { cwd: root, stdio: 'inherit' });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`npm run ${script} 失败（退出状态 ${code}）。`));
    });
  });
}

async function pack() {
  if (process.platform !== 'darwin') throw new Error('macOS 打包需要在 macOS 上运行。');
  const local = !process.argv.includes('--notarized');
  const dirOnly = process.argv.includes('--dir');
  if (dirOnly && !local) throw new Error('--dir 适用于本地 .app 构建。');
  const resource = await offlineResources('darwin-arm64');
  const offlineOptions = {
    extraResources: [{ ...resource, filter: [...resource.filter, '!models/**/*'] }],
    minimumSystemVersion: '26.0'
  };
  const credentials = local ? undefined : await verifyReleasePrerequisites();
  const releaseRoot = process.env.PETPILOT_RELEASE_ROOT ? path.resolve(process.env.PETPILOT_RELEASE_ROOT) : path.join(root, 'release');
  const releaseDir = path.join(releaseRoot, local ? 'macos-arm64' : 'macos-arm64-notarized') + '-offline' + (dirOnly ? '-app' : '');
  const output = path.join(releaseDir, version);
  await fs.mkdir(releaseDir, { recursive: true });
  const staging = await fs.mkdtemp(path.join(releaseDir, '.building-'));
  try {
    await runNpm('build:mac-driver');
    await runNpm('build');

    const files = await build({
      projectDir: root,
      targets: Platform.MAC.createTarget(dirOnly ? ['dir'] : local ? ['dmg'] : ['dmg', 'zip'], Arch.arm64),
      publish: 'never',
      config: {
        extends: path.join(root, 'electron-builder.yml'),
        directories: { output: staging },
        forceCodeSigning: !local,
        artifactName: '${productName}-Offline-${os}-${arch}-${version}.${ext}',
        mac: {
          ...offlineOptions,
          ...(local ? { identity: null, notarize: false } : {}),
          ...(!local ? {
            binaries: [
              'Contents/Resources/bin/mac-driver',
              'Contents/Resources/harness2/IntovoHarness',
              ...await offlineMacBinaries(resource.from, 'Contents/Resources/offline')
            ]
          } : {})
        },
        afterPack: async (context) => {
          const target = path.join(context.appOutDir, context.packager.appInfo.productFilename + '.app', 'Contents', 'Resources', 'offline', 'models');
          await fs.mkdir(target, { recursive: true });
          // Keep build inputs and the App independent while sharing APFS blocks when available.
          const modelFiles = ['text.gguf', 'image.safetensors', 'vision.gguf', 'vision-projector.gguf', 'embedding.gguf'];
          for (const file of modelFiles) {
            await run('/bin/cp', ['-c', path.join(resource.from, 'models', file), path.join(target, file)]);
          }
          await require('./intovo-adapter.cjs').stageAdapter(path.dirname(target));
          if (local) await require('./afterPack.cjs')(context);
          require('./intovo-harness.cjs').verifyWorker(path.resolve(target, '../../harness2'));
        },
        ...(local ? { dmg: { sign: false } } : {})
      }
    });
    if (dirOnly) {
      const bundle = path.join('mac-arm64', 'Intovo.app');
      await fs.stat(path.join(staging, bundle));
      await fs.rename(staging, output);
      console.log('已验证本地 App 签名完整性。');
      console.log(path.join(output, bundle));
      return;
    }
    const dmg = files.find((file) => file.endsWith('.dmg'));
    const zip = files.find((file) => file.endsWith('.zip'));
    if (!dmg || (!local && !zip)) throw new Error('打包未生成预期的 macOS 产物。');
    if (credentials) {
      await verifyDeveloperIdentity(dmg);
      await notarize({ appPath: dmg, ...credentials });
    }

    await verifyMacDmg(dmg, { local });
    const artifacts = zip ? [dmg, zip] : [dmg];
    const checksums = await Promise.all(artifacts.map(async (file) => `${await sha256(file)}  ${path.basename(file)}`));
    await fs.writeFile(path.join(staging, 'SHA256SUMS.txt'), checksums.join('\n') + '\n');

    // Verified output is published together. A failed build leaves any previous release intact.
    await fs.rename(staging, output);
    console.log(local ? '已验证安装包及 App 签名完整性。' : '正式分发安装包已通过签名、公证及 Gatekeeper 检查。');
    console.log(path.join(output, path.basename(dmg)));
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

pack().catch((error) => {
  console.error(error.stderr?.trim() || error.message);
  process.exitCode = 1;
});
