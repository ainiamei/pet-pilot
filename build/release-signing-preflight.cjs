#!/usr/bin/env node
/**
 * Release Signing, Notarization & HTTPS Domain Preflight (`npm run release:preflight`)
 *
 * Audits all prerequisites for zero-warning ("pain-free first launch") distribution across:
 *   1. macOS Developer ID signing + Apple Notarization
 *   2. Windows Authenticode / Azure Trusted Signing
 *   3. Official HTTPS download domain DNS -> ECS mapping
 *
 * Usage:
 *   npm run release:preflight
 *   npm run release:preflight -- --domain dl.example.com --json
 */
const dns = require('node:dns');
const { execFileSync } = require('node:child_process');

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t.startsWith('--')) {
      const k = t.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[k] = true;
      } else {
        flags[k] = next;
        i++;
      }
    }
  }
  return flags;
}

function hasLocalMacDeveloperId() {
  if (process.platform !== 'darwin') return false;
  try {
    const out = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], {
      encoding: 'utf-8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    return /Developer ID Application:/i.test(out);
  } catch {
    return false;
  }
}

async function evaluateReleasePreflight(opts = {}) {
  const env = opts.env || process.env;
  const ecsHost = env.ECS_HOST || '106.14.137.99';
  const domain = String(opts.domain || env.ECS_HTTPS_DOMAIN || '').trim();

  // 1. macOS Notarization readiness
  const hasMacCert = Boolean(env.CSC_LINK) || Boolean(opts.hasLocalMacCert ?? hasLocalMacDeveloperId());
  const hasAppleIdNotary = Boolean(env.APPLE_ID && env.APPLE_APP_SPECIFIC_PASSWORD && env.APPLE_TEAM_ID);
  const hasAppleApiKeyNotary = Boolean(env.APPLE_API_KEY && env.APPLE_API_KEY_ID && env.APPLE_API_ISSUER);
  const macReady = hasMacCert && (hasAppleIdNotary || hasAppleApiKeyNotary);

  // 2. Windows Authenticode readiness
  const hasWinPfx = Boolean((env.WIN_CSC_LINK && env.WIN_CSC_KEY_PASSWORD) || (env.CSC_LINK && env.CSC_KEY_PASSWORD));
  const hasAzureSigning = Boolean(
    env.AZURE_TRUSTED_SIGNING_ENDPOINT &&
      env.AZURE_TRUSTED_SIGNING_ACCOUNT &&
      env.AZURE_TRUSTED_SIGNING_CERT_PROFILE
  );
  const winReady = hasWinPfx || hasAzureSigning;

  // 3. Official HTTPS Domain DNS readiness
  let httpsReady = false;
  let resolvedIps = [];
  let httpsDetail = '尚未配置正式域名（可通过 --domain <域名> 或 ECS_HTTPS_DOMAIN 检查）';
  if (domain) {
    if (opts.mockResolvedIps) {
      resolvedIps = opts.mockResolvedIps;
    } else {
      try {
        resolvedIps = await dns.promises.resolve4(domain);
      } catch {
        resolvedIps = [];
      }
    }
    httpsReady = resolvedIps.includes(ecsHost);
    httpsDetail = httpsReady
      ? `域名 ${domain} 已解析至 ${ecsHost}，可直接运行 npm run setup:ecs:https -- --domain ${domain} --apply`
      : `域名 ${domain} 当前解析结果 [${resolvedIps.join(', ') || '无 A 记录'}]，需指向 ${ecsHost} 后再签发 HTTPS 证书`;
  }

  return {
    macOS: {
      ready: macReady,
      hasCertificate: hasMacCert,
      hasNotaryCredentials: hasAppleIdNotary || hasAppleApiKeyNotary,
      missing: [
        ...(!hasMacCert ? ['Developer ID Application 证书（钥匙串或 CSC_LINK）'] : []),
        ...(!hasAppleIdNotary && !hasAppleApiKeyNotary
          ? ['Apple 公证凭据（APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID 或 APPLE_API_KEY*）']
          : [])
      ]
    },
    windows: {
      ready: winReady,
      mode: hasAzureSigning ? 'azure_trusted_signing' : hasWinPfx ? 'pfx' : 'unsigned',
      missing: winReady
        ? []
        : ['Windows Authenticode 证书（WIN_CSC_LINK + WIN_CSC_KEY_PASSWORD 或 AZURE_TRUSTED_SIGNING_*）']
    },
    https: {
      ready: httpsReady,
      domain: domain || null,
      ecsHost,
      resolvedIps,
      detail: httpsDetail
    },
    allReady: macReady && winReady && httpsReady
  };
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  const report = await evaluateReleasePreflight({ domain: flags.domain });
  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log('=== Intovo 无痛首次启动 · 签名 / 公证 / HTTPS 预检报告 ===\n');
  console.log(`🍎 macOS 签名与 Apple 公证: ${report.macOS.ready ? '✅ 就绪' : '⚠️ 待补齐'}`);
  for (const m of report.macOS.missing) console.log(`   - 缺少: ${m}`);
  console.log(`🪟 Windows Authenticode 签名: ${report.windows.ready ? `✅ 就绪 (${report.windows.mode})` : '⚠️ 待补齐'}`);
  for (const m of report.windows.missing) console.log(`   - 缺少: ${m}`);
  console.log(`🔒 ECS 正式域名 HTTPS: ${report.https.ready ? '✅ 就绪' : '⚠️ 待补齐'} — ${report.https.detail}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { evaluateReleasePreflight };
