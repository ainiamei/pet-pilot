const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const run = promisify(execFile);

async function verifyDeveloperIdentity(item) {
  const { stderr } = await run('/usr/bin/codesign', ['--display', '--verbose=4', item]);
  if (!/^Authority=Developer ID Application:/m.test(stderr) || !/^Timestamp=.+/m.test(stderr)) {
    throw new Error(`缺少带安全时间戳的 Developer ID Application 签名：${path.basename(item)}`);
  }
}

async function verifyApp(app, local) {
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
  if (!local) {
    await verifyDeveloperIdentity(app);
    await run('/usr/bin/xcrun', ['stapler', 'validate', app]);
  }
}

async function verifyMacDmg(image, { local = true } = {}) {
  const dmg = path.resolve(image);
  await run('/usr/bin/hdiutil', ['verify', dmg]);
  if (!local) {
    await run('/usr/bin/codesign', ['--verify', '--strict', dmg]);
    await verifyDeveloperIdentity(dmg);
    await run('/usr/bin/xcrun', ['stapler', 'validate', dmg]);
  }
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'petpilot-dmg-'));
  const mount = path.join(temporary, 'mount');
  let mounted = false;
  try {
    await run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, dmg]);
    mounted = true;
    try {
      const mountedApp = path.join(mount, 'PetPilot.app');
      await verifyApp(mountedApp, local);
      const copiedApp = path.join(temporary, 'PetPilot.app');
      await run('/usr/bin/ditto', [mountedApp, copiedApp]);
      await verifyApp(copiedApp, local);
      if (!local) await run('/usr/sbin/spctl', ['--assess', '--type', 'execute', '--verbose=2', copiedApp]);
    } finally {
      await run('/usr/bin/hdiutil', ['detach', mount]);
      mounted = false;
    }
  } finally {
    if (!mounted) await fs.rm(temporary, { recursive: true, force: true });
  }
}

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

module.exports = { verifyMacDmg, verifyDeveloperIdentity, sha256 };

if (require.main === module) {
  const [file, mode] = process.argv.slice(2);
  if (!file || (mode && mode !== '--notarized')) {
    console.error('用法：npm run verify:mac -- <安装包.dmg> [--notarized]');
    process.exitCode = 1;
  } else {
    verifyMacDmg(file, { local: mode !== '--notarized' })
      .then(async () => {
        console.log(mode === '--notarized' ? 'DMG 和 App 的签名、公证票据及 Gatekeeper 检查均通过。' : '挂载及复制后的 App 均通过签名完整性校验。');
        console.log(`SHA-256  ${await sha256(file)}`);
      })
      .catch((error) => {
        console.error(error.stderr?.trim() || error.message);
        process.exitCode = 1;
      });
  }
}
