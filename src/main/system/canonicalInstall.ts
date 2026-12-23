import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { CanonicalBundleStatus, CanonicalInstallResult } from '../../shared/types';

const execFileAsync = promisify(execFile);

export const CANONICAL_MAC_APP_PATH = '/Applications/Intovo.app';
export const CANONICAL_BUNDLE_ID = 'com.petpilot.assistant';
const LSREGISTER_BIN =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

export function resolveCurrentBundlePath(execPath = process.execPath): string {
  const match = (execPath || '').match(/^(.+?\.app)(?:\/|$)/);
  return match ? match[1] : execPath;
}

export async function listKeychainSigningIdentities(): Promise<string[]> {
  if (process.platform !== 'darwin') return [];
  try {
    const { stdout } = await execFileAsync(
      '/usr/bin/security',
      ['find-identity', '-v', '-p', 'codesigning'],
      { timeout: 4000 }
    );
    const identities: string[] = [];
    const regex = /"([^"]+)"/g;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(stdout)) !== null) {
      const name = m[1].trim();
      if (name && !identities.includes(name)) identities.push(name);
    }
    return identities;
  } catch {
    return [];
  }
}

export function selectPreferredSigningIdentity(
  available: string[],
  envOverride = process.env.PETPILOT_CODESIGN_IDENTITY
): {
  arg: string;
  mode: CanonicalBundleStatus['signingMode'];
  label: string;
} {
  if (envOverride && envOverride.trim() && envOverride.trim() !== '-') {
    const trimmed = envOverride.trim();
    const mode = /Developer ID Application/i.test(trimmed)
      ? 'developer_id'
      : /Apple Development|Mac Developer/i.test(trimmed)
        ? 'apple_development'
        : 'custom_cert';
    return { arg: trimmed, mode, label: trimmed };
  }

  const devId = available.find((name) => /^Developer ID Application:/i.test(name));
  if (devId) return { arg: devId, mode: 'developer_id', label: devId };

  const appleDev = available.find((name) => /^(?:Apple Development|Mac Developer):/i.test(name));
  if (appleDev) return { arg: appleDev, mode: 'apple_development', label: appleDev };

  const custom = available.find((name) => /Intovo|PetPilot/i.test(name)) || available[0];
  if (custom) return { arg: custom, mode: 'custom_cert', label: custom };

  return {
    arg: '-',
    mode: 'adhoc_sealed',
    label: `Ad-hoc 固化签名 (${CANONICAL_BUNDLE_ID})`
  };
}

export async function inspectBundleSignature(bundlePath: string): Promise<{
  signingMode: CanonicalBundleStatus['signingMode'];
  signingIdentity: string;
  teamIdentifier?: string;
  cdHash?: string;
}> {
  if (process.platform !== 'darwin' || !bundlePath.endsWith('.app') || !fs.existsSync(bundlePath)) {
    return {
      signingMode: 'adhoc_sealed',
      signingIdentity: '未打包开发进程'
    };
  }
  try {
    const { stderr, stdout } = await execFileAsync('/usr/bin/codesign', ['-dvvv', bundlePath], {
      timeout: 4000
    });
    const out = `${stdout}\n${stderr}`;
    const cdHash = /^CDHash=([a-f0-9]+)/im.exec(out)?.[1];
    const teamRaw = /^TeamIdentifier=(.+)$/im.exec(out)?.[1]?.trim();
    const teamIdentifier = teamRaw && teamRaw !== 'not set' ? teamRaw : undefined;
    const authorities = [...out.matchAll(/^Authority=(.+)$/gim)].map((m) => m[1].trim());
    const topAuth = authorities[0];
    if (topAuth) {
      const signingMode: CanonicalBundleStatus['signingMode'] = /Developer ID Application/i.test(topAuth)
        ? 'developer_id'
        : /Apple Development|Mac Developer/i.test(topAuth)
          ? 'apple_development'
          : 'custom_cert';
      return { signingMode, signingIdentity: topAuth, teamIdentifier, cdHash };
    }
    return {
      signingMode: 'adhoc_sealed',
      signingIdentity: `Ad-hoc 固化签名 (${CANONICAL_BUNDLE_ID})`,
      teamIdentifier,
      cdHash
    };
  } catch {
    return {
      signingMode: 'adhoc_sealed',
      signingIdentity: '未签名副本'
    };
  }
}

export async function findDuplicatePetPilotBundles(
  excludePaths: string[] = [CANONICAL_MAC_APP_PATH]
): Promise<string[]> {
  if (process.platform !== 'darwin') return [];
  const excluded = new Set(
    excludePaths.filter(Boolean).map((p) => {
      try {
        return fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    })
  );

  const found = new Set<string>();
  try {
    const { stdout } = await execFileAsync(
      '/usr/bin/mdfind',
      [
        `kMDItemCFBundleIdentifier == '${CANONICAL_BUNDLE_ID}' || kMDItemCFBundleIdentifier == 'com.petpilot.assistant.dev' || kMDItemFSName == 'Intovo.app'`
      ],
      { timeout: 3500 }
    );
    for (const raw of stdout.split('\n')) {
      const candidate = raw.trim();
      if (!candidate || !candidate.endsWith('.app') || candidate.includes('/.Trash/')) continue;
      if (!fs.existsSync(candidate)) continue;
      let real = path.resolve(candidate);
      try {
        real = fs.realpathSync(candidate);
      } catch {}
      if (!excluded.has(real) && path.basename(real) === 'Intovo.app') {
        found.add(real);
      }
    }
  } catch {}

  // Also check local workspace .local-app/Intovo.app explicitly since Spotlight skips hidden dot-folders
  const wsRoot = process.env.PETPILOT_WORKSPACE_ROOT || process.cwd();
  const localDevBundle = path.join(wsRoot, '.local-app', 'Intovo.app');
  if (fs.existsSync(localDevBundle)) {
    let realLocal = path.resolve(localDevBundle);
    try {
      realLocal = fs.realpathSync(localDevBundle);
    } catch {}
    if (!excluded.has(realLocal)) found.add(realLocal);
  }

  return [...found].sort();
}

export function getCanonicalWorkspaceConfigPath(userDataDir: string): string {
  return path.join(userDataDir, 'canonical-workspace.json');
}

export function readLinkedWorkspaceRoot(userDataDir: string): string | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(getCanonicalWorkspaceConfigPath(userDataDir), 'utf8'));
    if (raw && typeof raw.workspaceRoot === 'string' && fs.existsSync(raw.workspaceRoot)) {
      return raw.workspaceRoot;
    }
  } catch {}
  return undefined;
}

export function writeLinkedWorkspaceRoot(userDataDir: string, workspaceRoot: string): void {
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(
    getCanonicalWorkspaceConfigPath(userDataDir),
    JSON.stringify({ workspaceRoot: path.resolve(workspaceRoot), updatedAt: Date.now() }, null, 2),
    'utf8'
  );
}

export async function getCanonicalBundleStatus(opts: {
  userDataDir: string;
  canonicalPath?: string;
  execPath?: string;
}): Promise<CanonicalBundleStatus> {
  const canonicalPath = opts.canonicalPath || CANONICAL_MAC_APP_PATH;
  const currentBundlePath = resolveCurrentBundlePath(opts.execPath);
  let realCurrent = currentBundlePath;
  let realCanonical = canonicalPath;
  try {
    if (fs.existsSync(currentBundlePath)) realCurrent = fs.realpathSync(currentBundlePath);
  } catch {}
  try {
    if (fs.existsSync(canonicalPath)) realCanonical = fs.realpathSync(canonicalPath);
  } catch {}

  const canonicalInstalled = fs.existsSync(canonicalPath);
  const isCanonical = canonicalInstalled && realCurrent === realCanonical;
  const [availableIdentities, sig, duplicateBundles] = await Promise.all([
    listKeychainSigningIdentities(),
    inspectBundleSignature(isCanonical ? canonicalPath : currentBundlePath),
    findDuplicatePetPilotBundles([canonicalPath, ...(isCanonical ? [] : [currentBundlePath])])
  ]);

  return {
    canonicalPath,
    currentBundlePath,
    isCanonical,
    canonicalInstalled,
    signingMode: sig.signingMode,
    signingIdentity: sig.signingIdentity,
    teamIdentifier: sig.teamIdentifier,
    cdHash: sig.cdHash,
    availableIdentities,
    duplicateBundles,
    linkedWorkspaceRoot: readLinkedWorkspaceRoot(opts.userDataDir)
  };
}

function buildWorkspaceBootstrapFiles(defaultWorkspaceRoot: string) {
  const pkgJson = JSON.stringify(
    {
      name: 'pet-pilot',
      productName: 'Intovo',
      version: '1.0.3',
      main: 'bootstrap.cjs'
    },
    null,
    2
  );

  const bootstrapJs = [
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const { app } = require('electron');",
    "app.setName('Intovo');",
    `let ws = ${JSON.stringify(path.resolve(defaultWorkspaceRoot))};`,
    'try {',
    "  const argDir = process.argv.slice(1).find((a) => a && !a.startsWith('-') && fs.existsSync(path.join(a, 'out/main/index.js')));",
    '  if (argDir) ws = path.resolve(argDir);',
    '  else {',
    "    const profile = app.commandLine.getSwitchValue('user-data-dir') || path.join(app.getPath('appData'), 'PetPilot');",
    "    const cfgFile = path.join(profile, 'canonical-workspace.json');",
    '    if (fs.existsSync(cfgFile)) {',
    "      const parsed = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));",
    "      if (parsed && parsed.workspaceRoot && fs.existsSync(path.join(parsed.workspaceRoot, 'out/main/index.js'))) {",
    '        ws = path.resolve(parsed.workspaceRoot);',
    '      }',
    '    }',
    '  }',
    '} catch {}',
    'process.env.PETPILOT_WORKSPACE_ROOT = ws;',
    'app.setAppPath(ws);',
    "require(path.join(ws, 'out/main/index.js'));",
    ''
  ].join('\n');

  return { pkgJson, bootstrapJs };
}

async function applyPlistBranding(bundlePath: string): Promise<void> {
  const plist = path.join(bundlePath, 'Contents', 'Info.plist');
  if (!fs.existsSync(plist)) return;
  const entries: Array<[string, string]> = [
    ['CFBundleName', 'Intovo'],
    ['CFBundleDisplayName', 'Intovo'],
    ['CFBundleIdentifier', CANONICAL_BUNDLE_ID],
    ['CFBundleIconFile', 'icon.icns'],
    ['NSCalendarsUsageDescription', 'Intovo 需要读取您的日历以生成日程简报与会议提醒。'],
    ['NSCalendarsFullAccessUsageDescription', 'Intovo 需要读取与创建您指定的日历日程。'],
    ['NSRemindersUsageDescription', 'Intovo 需要访问提醒事项以帮您查询和创建待办提醒。'],
    ['NSRemindersFullAccessUsageDescription', 'Intovo 需要访问提醒事项以帮您查询和创建待办提醒。'],
    ['NSAppleEventsUsageDescription', 'Intovo 需要通过自动化控制备忘录、访达、浏览器与音乐等桌面应用。']
  ];
  for (const [key, val] of entries) {
    try {
      await execFileAsync('/usr/libexec/PlistBuddy', ['-c', `Set :${key} "${val}"`, plist]);
    } catch {
      try {
        await execFileAsync('/usr/libexec/PlistBuddy', ['-c', `Add :${key} string "${val}"`, plist]);
      } catch {}
    }
  }
}

export async function cleanupDuplicatePetPilotBundles(opts: {
  canonicalPath?: string;
  keepCurrentPath?: string;
  trashFn?: (targetPath: string) => Promise<void>;
}): Promise<string[]> {
  if (process.platform !== 'darwin') return [];
  const canonicalPath = opts.canonicalPath || CANONICAL_MAC_APP_PATH;
  const excludes = [canonicalPath];
  if (opts.keepCurrentPath) excludes.push(opts.keepCurrentPath);
  const duplicates = await findDuplicatePetPilotBundles(excludes);
  const cleaned: string[] = [];

  for (const dup of duplicates) {
    try {
      if (fs.existsSync(LSREGISTER_BIN)) {
        await execFileAsync(LSREGISTER_BIN, ['-u', dup], { timeout: 3000 }).catch(() => {});
      }
      if (dup.includes(`${path.sep}.local-app${path.sep}`)) {
        await execFileAsync('/bin/rm', ['-rf', dup], { timeout: 10_000 });
      } else if (opts.trashFn) {
        await opts.trashFn(dup);
      } else {
        const trashDest = path.join(
          process.env.HOME || '/tmp',
          '.Trash',
          `Intovo-old-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.app`
        );
        fs.renameSync(dup, trashDest);
      }
      cleaned.push(dup);
    } catch {}
  }

  if (fs.existsSync(canonicalPath) && fs.existsSync(LSREGISTER_BIN)) {
    await execFileAsync(LSREGISTER_BIN, ['-f', canonicalPath], { timeout: 4000 }).catch(() => {});
  }
  return cleaned;
}

export async function installCanonicalMacApp(opts: {
  workspaceRoot?: string;
  sourceBundlePath?: string;
  targetCanonicalPath?: string;
  userDataDir: string;
  isStandalonePackaged?: boolean;
  cleanDuplicates?: boolean;
  forceResign?: boolean;
  trashFn?: (targetPath: string) => Promise<void>;
}): Promise<CanonicalInstallResult> {
  const canonicalPath = opts.targetCanonicalPath || CANONICAL_MAC_APP_PATH;
  if (process.platform !== 'darwin') {
    return {
      ok: false,
      canonicalPath,
      signingMode: 'adhoc_sealed',
      signingIdentity: '仅适用于 macOS',
      cleanedDuplicates: [],
      error: '固定 /Applications/Intovo.app 安装仅适用于 macOS。'
    };
  }

  try {
    const workspaceRoot = opts.workspaceRoot
      ? path.resolve(opts.workspaceRoot)
      : process.env.PETPILOT_WORKSPACE_ROOT;

    if (workspaceRoot && fs.existsSync(path.join(workspaceRoot, 'out/main/index.js'))) {
      writeLinkedWorkspaceRoot(opts.userDataDir, workspaceRoot);
    }

    const available = await listKeychainSigningIdentities();
    const chosen = selectPreferredSigningIdentity(available);

    // Check if canonical bundle is ALREADY healthy & signed with valid seal (preserve existing CDHash so macOS TCC stays valid!)
    const stampPath = path.join(canonicalPath, 'Contents', 'Resources', '.petpilot-canonical-stamp');
    const existingBootstrap = path.join(canonicalPath, 'Contents', 'Resources', 'app', 'bootstrap.cjs');
    let alreadySealedAndValid = false;
    if (!opts.forceResign && fs.existsSync(canonicalPath) && fs.existsSync(stampPath)) {
      const canReuseWorkspaceLauncher = !opts.isStandalonePackaged && fs.existsSync(existingBootstrap);
      if (canReuseWorkspaceLauncher) {
        try {
          await execFileAsync('/usr/bin/codesign', ['--verify', '--deep', '--strict', canonicalPath], {
            timeout: 5000
          });
          alreadySealedAndValid = true;
        } catch {
          alreadySealedAndValid = false;
        }
      }
    }

    if (!alreadySealedAndValid) {
      let sourceBundle = opts.sourceBundlePath || '';
      if (!sourceBundle || !fs.existsSync(sourceBundle)) {
        if (workspaceRoot) {
          const electronDist = path.join(workspaceRoot, 'node_modules/electron/dist/Electron.app');
          const localApp = path.join(workspaceRoot, '.local-app/Intovo.app');
          sourceBundle = fs.existsSync(electronDist)
            ? electronDist
            : fs.existsSync(localApp)
              ? localApp
              : resolveCurrentBundlePath();
        } else {
          sourceBundle = resolveCurrentBundlePath();
        }
      }

      if (!sourceBundle.endsWith('.app') || !fs.existsSync(sourceBundle)) {
        throw new Error(`未找到可安装的源应用包 (${sourceBundle})`);
      }

      const parentDir = path.dirname(canonicalPath);
      fs.mkdirSync(parentDir, { recursive: true });
      const stagingPath = path.join(parentDir, `.Intovo-installing-${process.pid}.app`);
      await execFileAsync('/bin/rm', ['-rf', stagingPath], { timeout: 10_000 });

      await execFileAsync('/usr/bin/ditto', [sourceBundle, stagingPath], { timeout: 30_000 });

      const resDir = path.join(stagingPath, 'Contents', 'Resources');
      if (workspaceRoot) {
        const icnsPath = path.join(workspaceRoot, 'build', 'icon.icns');
        if (fs.existsSync(icnsPath)) {
          fs.copyFileSync(icnsPath, path.join(resDir, 'icon.icns'));
          fs.copyFileSync(icnsPath, path.join(resDir, 'electron.icns'));
        }
      }

      await applyPlistBranding(stagingPath);

      // If installing from workspace (non-asar), embed immutable bootstrap.cjs launcher so future JS builds never mutate /Applications/Intovo.app!
      const hasAsar = fs.existsSync(path.join(resDir, 'app.asar'));
      if (!opts.isStandalonePackaged && !hasAsar && workspaceRoot) {
        const appDir = path.join(resDir, 'app');
        await execFileAsync('/bin/rm', ['-rf', appDir], { timeout: 8000 });
        fs.mkdirSync(appDir, { recursive: true });
        const { pkgJson, bootstrapJs } = buildWorkspaceBootstrapFiles(workspaceRoot);
        fs.writeFileSync(path.join(appDir, 'package.json'), pkgJson, 'utf8');
        fs.writeFileSync(path.join(appDir, 'bootstrap.cjs'), bootstrapJs, 'utf8');
        // Remove default_app.asar via /bin/rm so Electron's ASAR fs hook never throws EISDIR
        await execFileAsync('/bin/rm', ['-rf', path.join(resDir, 'default_app.asar')], { timeout: 5000 });
      }

      fs.writeFileSync(stampPath.replace(canonicalPath, stagingPath), `canonical-v1:${chosen.mode}`, 'utf8');

      const signArgs =
        chosen.arg === '-'
          ? ['--force', '--deep', '--sign', '-', '-i', CANONICAL_BUNDLE_ID, stagingPath]
          : ['--force', '--deep', '--sign', chosen.arg, stagingPath];
      await execFileAsync('/usr/bin/codesign', signArgs, { timeout: 25_000 });
      await execFileAsync('/usr/bin/codesign', ['--verify', '--deep', '--strict', stagingPath], {
        timeout: 8000
      });

      await execFileAsync('/bin/rm', ['-rf', canonicalPath], { timeout: 10_000 });
      fs.renameSync(stagingPath, canonicalPath);
    }

    if (fs.existsSync(LSREGISTER_BIN)) {
      await execFileAsync(LSREGISTER_BIN, ['-f', canonicalPath], { timeout: 4000 }).catch(() => {});
    }

    const cleanedDuplicates = opts.cleanDuplicates
      ? await cleanupDuplicatePetPilotBundles({ canonicalPath, trashFn: opts.trashFn })
      : [];

    const sig = await inspectBundleSignature(canonicalPath);
    return {
      ok: true,
      canonicalPath,
      signingMode: sig.signingMode,
      signingIdentity: sig.signingIdentity,
      cdHash: sig.cdHash,
      cleanedDuplicates
    };
  } catch (err: any) {
    return {
      ok: false,
      canonicalPath,
      signingMode: 'adhoc_sealed',
      signingIdentity: '安装失败',
      cleanedDuplicates: [],
      error: err?.message || String(err)
    };
  }
}
