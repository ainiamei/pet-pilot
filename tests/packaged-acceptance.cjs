const { execFile, spawn } = require('node:child_process');
const { chmod, cp, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { launchWorkbench, poll } = require('./packaged-workbench.cjs');
const { serveFixtures } = require('./packaged-fixtures.cjs');
const { verifyPackagedHarness } = require('./packaged-harness.cjs');
const { verifyReadOnlyPlan } = require('./packaged-plan.cjs');
const { verifyLostPromptReceipt } = require('./packaged-receipt.cjs');
const { verifySteering } = require('./packaged-steering.cjs');
const { verifyWorkbenchDrafts } = require('./packaged-drafts.cjs');
const { verifyChanges } = require('./packaged-changes.cjs');
const { verifyChangeBlocks } = require('./packaged-change-blocks.cjs');
const { verifySourceReferences } = require('./packaged-source-references.cjs');
const { verifyMentions } = require('./packaged-mentions.cjs');
const { verifyLocalLookup } = require('./packaged-local-lookup.cjs');
const { verifyPatchResume } = require('./packaged-patch-resume.cjs');
const { verifyProjectRepair } = require('./packaged-project-repair.cjs');
const { verifyOutputContentRepair } = require('./packaged-output-content.cjs');
const { verifyBranch } = require('./packaged-branch.cjs');
const { verifyPresentation } = require('./packaged-presentation.cjs');
const { verifyArchive } = require('./packaged-archive.cjs');
const { verifyChatCopy } = require('./packaged-chat-copy.cjs');
const { verifyChatFind } = require('./packaged-chat-find.cjs');
const { prepareActivation, sendFromComposer, takeAcceptanceLicense } = require('./packaged-first-turn.cjs');
const JSZip = require('jszip');
const previousReleaseCommit = 'c9c7023a751accd54dcae6de5e7ffcdbe77cbbe3';

const exec = promisify(execFile);
const SIG_PNG = '89504e470d0a1a0a';
const model = 'petpilot-openai-compatible-fixture';
const visionCases = ['bundled-vision', 'bundled-vision-shape', 'bundled-mixed-evidence'];

function options(args) {
  const result = { cases: undefined, timeoutMs: 300_000, nativeRequired: false, requireVision: false, liveApi: false };
  const flags = new Map([['--app', 'app'], ['--previous', 'previous'], ['--report', 'report'], ['--cases', 'cases'], ['--timeout-ms', 'timeoutMs']]);
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === '--native-required') result.nativeRequired = true;
    else if (flag === '--live-api') result.liveApi = true;
    else if (flag === '--require-vision') result.requireVision = true;
    else {
      const key = flags.get(flag);
      const value = args[++index];
      if (!key || !value || value.startsWith('--')) throw new Error('invalid_arguments');
      result[key] = key === 'timeoutMs' ? Number(value) : value;
    }
  }
  if (!result.app || !Number.isInteger(result.timeoutMs) || result.timeoutMs < 10_000 || result.timeoutMs > 300_000) throw new Error('invalid_arguments');
  if (result.cases) {
    result.cases = new Set(result.cases.split(','));
    if (result.requireVision) for (const id of visionCases) result.cases.add(id);
    if (result.nativeRequired) result.cases.add('native-verification');
  }
  return result;
}

function liveOptions(enabled) {
  if (!enabled) return;
  const { PETPILOT_ACCEPT_API_BASE: base, PETPILOT_ACCEPT_API_KEY: key, PETPILOT_ACCEPT_API_MODEL: name } = process.env;
  if (!base || !key || !name) throw new Error('live_api_configuration_required');
  let url;
  try { url = new URL(base); } catch { throw new Error('live_api_base_invalid'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('live_api_base_invalid');
  url.pathname = url.pathname.replace(/\/+$/, '') + '/chat/completions';
  return { endpoint: url.href, key, name };
}

async function artifact(root, file, limit) {
  if (typeof file !== 'string') return;
  const directory = await realpath(root);
  const metadata = await lstat(file).catch(() => undefined);
  if (!metadata?.isFile() || metadata.size > limit) return;
  const actual = await realpath(file);
  const relative = path.relative(directory, actual);
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) return;
  return readFile(actual);
}

async function installBundle(input, destination, { previous = false } = {}) {
  // Only an upgrade baseline can use the pre-rename executable. Never
  // accept a stale PetPilot artifact in place of a current Intovo build.
  const bundle = async (directory, suffix) => {
    const files = await readdir(directory);
    const names = previous ? ['Intovo', 'PetPilot'] : ['Intovo'];
    const name = names.find((candidate) => files.includes(candidate + suffix));
    if (!name) throw new Error('missing_packaged_application');
    return path.join(directory, name + suffix);
  };
  const resolved = await realpath(input);
  await mkdir(destination, { recursive: true });
  if (process.platform === 'darwin' && resolved.toLowerCase().endsWith('.dmg')) {
    const mount = path.join(destination, 'volume');
    await mkdir(mount);
    await exec('hdiutil', ['attach', resolved, '-nobrowse', '-readonly', '-mountpoint', mount], { timeout: 120_000 });
    try {
      const source = await bundle(mount, '.app');
      const target = path.join(destination, path.basename(source));
      await exec('/bin/cp', ['-cR', source, target], { timeout: 180_000 });
      await exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', target], { timeout: 120_000 });
      return target;
    } finally {
      await exec('hdiutil', ['detach', mount], { timeout: 30_000 });
    }
  }
  if (process.platform === 'darwin') {
    const name = path.basename(resolved);
    if (name !== 'Intovo.app' && !(previous && name === 'PetPilot.app')) throw new Error('unexpected_bundle_name');
    const target = path.join(destination, name);
    await exec('/bin/cp', ['-cR', resolved, target], { timeout: 180_000 });
    await exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', target], { timeout: 120_000 });
    return target;
  }
  if (resolved.toLowerCase().endsWith('.zip')) {
    await exec('tar.exe', ['-xf', resolved, '-C', destination], { timeout: 240_000 });
    return bundle(destination, '.exe');
  }
  const source = resolved.toLowerCase().endsWith('.exe') ? path.dirname(resolved) : resolved;
  const weights = path.join(source, 'resources', 'offline', 'models');
  const installedWeights = path.join(destination, 'resources', 'offline', 'models');
  await cp(source, destination, { recursive: true, filter: (file) => file !== weights });
  await mkdir(installedWeights, { recursive: true });
  for (const file of await readdir(weights)) {
    // The disposable installation shares immutable weights on the runner's volume.
    await link(path.join(weights, file), path.join(installedWeights, file));
  }
  return bundle(destination, '.exe');
}

async function buildPreviousRelease(scratch) {
  const root = path.resolve(__dirname, '..');
  const previous = path.join(scratch, 'previous-worktree');
  const output = path.join(scratch, 'previous-release');
  await exec('git', ['fetch', '--depth=1', 'origin', previousReleaseCommit], { cwd: root, timeout: 90_000 });
  await exec('git', ['worktree', 'add', '--detach', previous, previousReleaseCommit], { cwd: root, timeout: 90_000 });
  try {
    const { symlink } = require('node:fs/promises');
    for (const folder of ['node_modules', 'offline-assets']) {
      await symlink(path.join(root, folder), path.join(previous, folder), process.platform === 'win32' ? 'junction' : 'dir');
    }
    const mac = process.platform === 'darwin';
    const build = path.join(previous, 'build', mac ? 'pack-mac.cjs' : 'pack-win-offline.cjs');
    await exec(process.execPath, [build, '--dir'], {
      cwd: previous, env: { ...process.env, PETPILOT_RELEASE_ROOT: output }, timeout: 360_000, maxBuffer: 2 ** 20
    });
    if (!mac) return path.join(output, 'windows-x64-offline', 'win-unpacked', 'PetPilot.exe');
    const version = JSON.parse(await readFile(path.join(previous, 'package.json'), 'utf8')).version;
    return path.join(output, 'macos-arm64-offline-app', version, 'mac-arm64', 'PetPilot.app');
  } finally {
    for (const name of ['node_modules', 'offline-assets']) {
      const linked = path.join(previous, name);
      if ((await lstat(linked).catch(() => undefined))?.isSymbolicLink()) await unlink(linked);
    }
    await exec('git', ['worktree', 'remove', '--force', previous], { cwd: root, timeout: 90_000 });
  }
}

async function nativeDriver(resources, args) {
  const file = path.join(resources, 'bin', process.platform === 'darwin' ? 'mac-driver' : 'win-driver.ps1');
  const { stdout } = process.platform === 'darwin'
    ? await exec(file, args, { timeout: 12_000 })
    : await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args], { timeout: 12_000, windowsHide: true });
  return JSON.parse(stdout.replace(/^\uFEFF/, ''));
}

async function verifyNative(workbench, scratch, required) {
  const permission = await nativeDriver(workbench.resources, ['permissions']);
  const nativeProcessReady = typeof permission.accessibility === 'boolean' && typeof permission.screenRecording === 'boolean';
  if (!permission.accessibility) {
    return {
      status: 'native_permissions_fixture',
      evidence: { nativeProcessReady, ...(required ? { nativeFixtureObserved: false } : {}) },
      coverage: 'command_verification_only'
    };
  }

  const statePath = path.join(scratch, 'native-state.json');
  let fixture;
  try {
    if (process.platform === 'darwin') {
      const binary = path.join(scratch, 'PilotFixture');
      await exec('swiftc', [path.join(__dirname, 'native-desktop-fixture.swift'), '-o', binary], { timeout: 50_000 });
      fixture = spawn(binary, [statePath], { stdio: 'ignore' });
    } else {
      fixture = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File',
        path.join(__dirname, 'native-desktop-fixture.ps1'), statePath], { stdio: 'ignore' });
    }
    fixture.on('error', () => {});
    const state = await poll(() => readFile(statePath, 'utf8').then(JSON.parse).catch(() => undefined), 12_000, 'native_fixture_not_started');
    const foreground = await poll(async () => {
      const value = await nativeDriver(workbench.resources, ['observe-context']);
      return value.windowTitle === 'Pilot desktop fixture' && value.trusted === true && value.windowId ? value : undefined;
    }, 12_000, 'native_fixture_not_observed').catch((error) => {
      if (required || error.message !== 'native_fixture_not_observed') throw error;
    });
    if (!foreground) return { status: 'native_permissions_fixture', evidence: { nativeProcessReady }, coverage: 'command_verification_only' };
    const tree = await nativeDriver(workbench.resources, ['ax-tree', 'auto']);
    const displayed = JSON.stringify(tree).includes('Display name') && JSON.stringify(tree).includes('Legal name');
    return {
      status: 'native_fixture_verified',
      evidence: { nativeProcessReady, knownControlsObserved: displayed, expectedInitialState: state.display === 'Original' && state.legal === 'Preserve this' && state.clicks === 0 },
      coverage: 'native_window_and_controls'
    };
  } finally {
    fixture?.kill();
  }
}

function step(name, args) {
  return { calls: [[name, args]] };
}

async function verifySidebar(workbench) {
  const state = () => workbench.evaluate(`(() => {
    const sidebar = document.getElementById('workbench-sidebar');
    const toggle = document.querySelector('button[aria-controls="workbench-sidebar"]');
    return sidebar && toggle ? { hidden: sidebar.hidden, label: toggle.getAttribute('aria-label'),
      expanded: toggle.getAttribute('aria-expanded'), preference: localStorage.getItem('petpilot-sidebar-open') } : null;
  })()`);
  const toggle = () => workbench.evaluate("document.querySelector('button[aria-controls=workbench-sidebar]').click()");
  const before = await poll(state, 10_000, 'sidebar_control_not_ready');
  if (before.hidden) await toggle();
  await poll(async () => (await state())?.hidden === false, 3000, 'sidebar_initially_closed');
  await toggle();
  const hidden = await poll(async () => {
    const value = await state();
    return value?.hidden && value.preference === 'false' ? value : undefined;
  }, 3000, 'sidebar_not_hidden');
  await toggle();
  const shown = await poll(async () => {
    const value = await state();
    return value?.hidden === false && value.preference === 'true' ? value : undefined;
  }, 3000, 'sidebar_not_shown');
  return { status: 'sidebar_toggle_verified', evidence: {
    hidden: hidden.expanded === 'false' && hidden.label === '显示侧边栏',
    shown: shown.expanded === 'true' && shown.label === '隐藏侧边栏'
  } };
}

async function verifySystemPermissions(workbench) {
  const viaNotice = await workbench.evaluate(`Boolean(document.querySelector('.desktop-permission-note button'))`);
  const original = await workbench.evaluate(`document.querySelector('.composer-textarea')?.value`);
  await poll(() => workbench.evaluate(`(() => {
    const shortcut = document.querySelector('.desktop-permission-note button');
    const settings = shortcut || document.querySelector('button.settings-nav');
    if (!settings) return false;
    settings.click();
    return true;
  })()`), 8000, 'settings_navigation_missing');
  const rows = await poll(() => workbench.evaluate(`(() => {
    const panel = document.querySelector('.system-permissions');
    return panel && Array.from(panel.querySelectorAll('button[aria-label]'), (button) => button.getAttribute('aria-label'));
  })()`), 8000, 'system_permissions_missing');
  if (viaNotice) {
    await poll(() => workbench.evaluate(`(() => {
      const title = document.querySelector('.permission-heading h3');
      if (!title || document.activeElement !== title) return false;
      const {top, bottom} = title.getBoundingClientRect();
      return top >= 0 && bottom <= window.innerHeight;
    })()`), 4000, 'permissions_focus_missing');
  }
  await workbench.evaluate(`Array.from(document.querySelectorAll('.system-permissions button')).find((button) =>
    button.textContent.trim() === '检查当前工作目录').click()`);
  const accessible = await poll(() => workbench.evaluate(`document.querySelector('.system-permissions [role="status"]')
    ?.textContent.includes('当前工作目录可读取。')`), 8000, 'workspace_access_check_missing');
  const rejectsUnknown = await workbench.evaluate(`window.pilotAPI.requestPermissions('unrecognized-permission')
    .then(() => false, () => true)`);
  const probe = async (directory) => workbench.evaluate(`window.pilotAPI.updateSettings({ workspaceDir: ${JSON.stringify(directory)} })
    .then(() => window.pilotAPI.checkWorkspaceAccess()).then(({ status }) => status)`);
  let missingDistinguished;
  let deniedDistinguished = true;
  try {
    missingDistinguished = await probe(path.join(workbench.workspace, 'missing-permission-fixture')) === 'unavailable';
    if (process.platform === 'darwin' && process.getuid() !== 0) {
      const restricted = path.join(workbench.workspace, 'restricted-permission-fixture');
      await mkdir(restricted);
      await chmod(restricted, 0o000);
      try { deniedDistinguished = await probe(restricted) === 'denied'; }
      finally { await chmod(restricted, 0o700); }
    }
  } finally { await probe(workbench.workspace); }
  if (viaNotice) {
    await workbench.evaluate(`document.querySelector('.permission-heading button').click()`);
    await poll(() => workbench.evaluate(`(() => {
      const input = document.querySelector('.composer-textarea');
      return input && document.activeElement === input && input.value === ${JSON.stringify(original)};
    })()`), 5000, 'composer_not_restored_after_permissions');
  }
  const expectedRows = process.platform === 'darwin' ? ['打开辅助功能设置', '打开屏幕录制设置', '打开输入监控设置', '打开完全磁盘访问权限设置'] : [];
  return { status: 'permissions_settings_verified', coverage: viaNotice ? 'chat-shortcut' : 'settings', evidence: {
    platformControls: JSON.stringify(rows) === JSON.stringify(expectedRows),
    workspaceAccessChecked: accessible === true,
    missingWorkspaceDistinguished: missingDistinguished,
    deniedWorkspaceDistinguished: deniedDistinguished,
    unknownPermissionRejected: rejectsUnknown === true
  } };
}

async function verifyChatSelection(fixture, workbench) {
  await workbench.settings({ provider: 'openai', apiKey: fixture.token, modelMode: 'configured',
    baseUrl: fixture.origin + '/api/v1', mainModel: model });
  const message = '复制这段测试文字后核对选区。';
  fixture.script([{ text: message }]);
  const before = fixture.counts().apiRequests;
  const prompt = '请回复选区测试消息';
  const reply = await sendFromComposer(workbench, prompt);
  if (reply.status !== 'answered' || !reply.content.includes(message)) throw new Error('chat_reply_unconfirmed');
  const copy = await verifyChatCopy(workbench, prompt, message);
  const composer = await workbench.evaluate(`Boolean(document.querySelector('.composer-box textarea'))`);
  const petCanSelect = await workbench.evaluatePet(`getComputedStyle(document.querySelector('#speech-text')).userSelect === 'text'`);
  const invalidCopyRejected = await workbench.evaluate('window.pilotAPI.copyText({}).then(() => false, () => true)');
  const search = await verifyChatFind(workbench, message);
  return { status: 'chat_selection_verified', evidence: {
    ...search,
    oneRequest: fixture.counts().apiRequests === before + 1,
    composerCleared: await workbench.evaluate("document.querySelector('.composer-textarea')?.value === ''"),
    ...copy,
    composerAvailable: composer,
    petTextSelectable: petCanSelect === true,
    invalidCopyRejected: invalidCopyRejected === true
  } };
}

async function verifyCustomPet(fixture, workbench, restart) {
  const evaluate = (script) => workbench.evaluate(script);
  const studio = () => poll(() => evaluate(`(() => {
    const input = document.querySelector('#custom-pet-prompt');
    if (input) return true;
    document.querySelector('button[aria-label="宠物工坊"]')?.click();
    return false;
  })()`), 12_000, 'pet_studio_missing');
  const setting = () => evaluate('window.pilotAPI.getInitState().then(({settings}) => settings.pet)');
  const toggle = () => evaluate("document.querySelector('.pet-studio-heading input').click()");
  const visibility = (state) => poll(() => workbench.evaluatePet('document.visibilityState').then((value) => value === state),
    12_000, state === 'hidden' ? 'pet_did_not_hide' : 'pet_did_not_show');
  const fill = (id, value) => evaluate(`(() => {
    const input = document.getElementById(${JSON.stringify(id)});
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const click = (label) => poll(() => evaluate(`(() => {
    const button = [...document.querySelectorAll('.pet-creator button')]
      .find((item) => item.textContent.trim() === ${JSON.stringify(label)});
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`), 8000, 'pet_studio_action_unavailable');

  await studio();
  await visibility('visible');
  await toggle();
  await visibility('hidden');
  const hidden = (await setting()).visible === false;
  await workbench.settings({ modelMode: 'configured', baseUrl: fixture.origin + '/api/v1',
    apiKey: '', mainModel: model });
  const before = fixture.counts().apiRequests;
  const priorCharacterCount = (await setting()).customCharacters.length;
  const name = '橘围巾小猫';
  await evaluate(`(() => {
    window.fixturePetProgress = [];
    window.pilotAPI.onCustomPetProgress((event) => window.fixturePetProgress.push(event));
  })()`);
  await fill('custom-pet-prompt', '一只戴橙色围巾的卡通白色小猫，睁着大眼睛，前爪和弯曲的尾巴都清楚可见，全身');
  await click('生成宠物');
  const elapsedVisible = await poll(() => evaluate(`(() => {
    const time = document.querySelector('.pet-generation-progress time');
    return Number(time?.dateTime.slice(2, -1)) >= 1 && /^已用 [0-9]/.test(time.textContent);
  })()`), 20_000, 'pet_generation_elapsed_missing');
  const preview = await poll(() => evaluate(`(() => {
    const image = document.querySelector('.pet-creator-preview img');
    if (image?.naturalWidth) {
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0);
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let transparent = 0;
      let opaque = 0;
      for (let i = 3; i < pixels.length; i += 4) {
        if (pixels[i] === 0) transparent++;
        if (pixels[i] === 255) opaque++;
      }
      const area = canvas.width * canvas.height;
      return { valid: image.src.startsWith('data:image/png;base64,') && transparent >= area * 0.1 && opaque > 1000 };
    }
    return document.querySelector('.pet-creator [role=alert]') ? { valid: false } : null;
  })()`), 620_000, 'offline_pet_preview_timeout');
  if (!preview.valid) return { status: 'offline_pet_preview_invalid', evidence: { validPreview: false } };
  const progress = await evaluate('window.fixturePetProgress');
  const phases = [...new Set(progress.map(({ stage }) => stage))];
  const sampling = [];
  for (const event of progress) {
    if (event.stage !== 'drawing') continue;
    if (event.sampling) sampling.at(-1)?.push(event.sampling);
    else sampling.push([]);
  }
  const liveStages = elapsedVisible && phases[0] === 'preparing' && phases.includes('drawing') &&
    phases.includes('cutout') && phases.includes('motion') && phases.includes('review') &&
    new Set(progress.map(({ requestId }) => requestId)).size === 1;
  const realSampling = sampling.some((samples) => samples.length >= 2 &&
    samples.at(-1).step === samples.at(-1).total && samples.every(({ step }, index) => index === 0 || step > samples[index - 1].step));
  const visibleReview = await evaluate("Boolean(document.querySelector('.pet-review summary'))");
  const signaturePreview = await evaluate("Boolean(document.querySelector('[aria-label=标志动作预览] button'))");
  const previewStaysUnsaved = (await setting()).customCharacters.length === priorCharacterCount;
  await fill('custom-pet-name', name);
  await poll(() => evaluate(`(() => {
    const action = document.getElementById('custom-pet-save-and-use');
    if (!action || action.disabled) return false;
    action.click();
    return true;
  })()`), 8000, 'custom_pet_save_unavailable');
  const id = await poll(async () => {
    const settings = await setting();
    return settings.customCharacters.find((item) => item.name === name && item.id === settings.currentCharacter)?.id;
  }, 12_000, 'custom_pet_not_saved');
  await visibility('visible');
  await poll(() => workbench.evaluatePet(`window.pilotAPI.getInitState().then(({settings}) => {
    const character = settings.pet.customCharacters.find((item) => item.id === ${JSON.stringify(id)});
    return window.PetCatalog.getSpriteImage(character)?.loaded === true;
  })`), 12_000, 'custom_pet_sprite_not_loaded');
  // Compare the texture submitted to drawImage, independently of position, jumping, and scaling.
  const desktopMotion = () => workbench.evaluatePet(`new Promise((resolve) => {
    const nativeDraw = CanvasRenderingContext2D.prototype.drawImage;
    let first;
    const timeout = setTimeout(() => finish(false), 7000);
    const finish = (changed) => {
      clearTimeout(timeout);
      CanvasRenderingContext2D.prototype.drawImage = nativeDraw;
      resolve(changed);
    };
    CanvasRenderingContext2D.prototype.drawImage = function (source, ...args) {
      if (this.canvas.id === 'pet-canvas' && source instanceof HTMLCanvasElement) {
        const pixels = source.getContext('2d').getImageData(0, 0, source.width, source.height).data;
        if (!first) first = pixels;
        else if (pixels.some((value, index) => Math.abs(value - first[index]) >= 12)) finish(true);
      }
      return nativeDraw.call(this, source, ...args);
    };
  })`);
  const automaticMotion = (await setting()).customCharacters.find((character) => character.id === id)?.motion ?? [];
  const changedOnDesktop = await desktopMotion();
  await toggle();
  await visibility('hidden');
  workbench = await restart();
  await visibility('hidden');
  await studio();
  const reloaded = await setting();
  const loadedThumbnail = await poll(() => evaluate(`[...document.querySelectorAll('.char-tile[aria-pressed=true] img')]
    .some((image) => Boolean(image.naturalWidth))`), 12_000, 'custom_pet_thumbnail_not_loaded');
  await toggle();
  await visibility('visible');
  const motionAfterRestart = await desktopMotion();
  // Reopen and save an already-created static cutout using its original image asset.
  const previouslySaved = reloaded.customCharacters.find((character) => character.id === id);
  await evaluate(`window.pilotAPI.updateSettings({ pet: { customCharacters: ${JSON.stringify(
    reloaded.customCharacters.map((character) => {
      if (character.id !== id) return character;
      const { motion, ...staticPet } = character;
      return staticPet;
    }))} } })`);
  const edit = await poll(() => evaluate(`(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent === '为当前宠物生成动画');
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`), 8000, 'saved_pet_motion_upgrade_missing');
  await poll(() => evaluate(`[...document.querySelectorAll('.pet-saved-motion button')].some((item) =>
    item.textContent === '保存动画' && !item.disabled)`), 230_000, 'saved_pet_motion_upgrade_timeout');
  await evaluate(`[...document.querySelectorAll('.pet-saved-motion button')].find((item) =>
    item.textContent === '保存动画').click()`);
  const upgraded = await poll(async () => {
    const updated = (await setting()).customCharacters.find((character) => character.id === id);
    return Array.isArray(updated?.motion) && updated;
  }, 8000, 'saved_pet_motion_upgrade_not_saved');
  await fill('custom-pet-prompt', '一株纸艺风格的植物');
  await click('生成宠物');
  await click('取消生成');
  const cancelledGeneration = await poll(() => evaluate(`document.querySelector('.pet-creator-hint')?.textContent === '已取消生成。'
    && !document.querySelector('.pet-generation-progress')`), 60_000, 'pet_generation_did_not_cancel');
  return { status: 'offline_pet_verified', evidence: {
    liveStages, realSampling, cancelledGeneration, visibleReview, signaturePreview,
    animatedAutomatically: automaticMotion.length > 0,
    changedOnDesktop, motionAfterRestart,
    upgradedWithoutRedrawing: edit && upgraded.motion.length > 0 && upgraded.spriteUrl === previouslySaved.spriteUrl,
    hidden, validPreview: preview.valid, previewStaysUnsaved, loadedThumbnail,
    restoredCharacter: reloaded.currentCharacter === id && reloaded.customCharacters.length === priorCharacterCount + 1 &&
      reloaded.customCharacters.some((character) => character.id === id && character.cutout === true),
    restoredHidden: reloaded.visible === false, restoredWindow: (await setting()).visible === true,
    noProviderRequest: fixture.counts().apiRequests === before
  } };
}

async function verifyPetImageImport(fixture, workbench) {
  const evaluate = (script) => workbench.evaluate(script);
  const settings = () => workbench.call('getInitState').then((value) => value.settings.pet);
  const first = await settings();
  const before = fixture.counts().apiRequests;
  await evaluate(`document.querySelector('button[aria-label="宠物工坊"]').click()`);
  await poll(() => evaluate("Boolean(document.getElementById('custom-pet-upload'))"), 8000, 'pet_upload_missing');
  await evaluate(`(async () => {
    const prompt = document.getElementById('custom-pet-prompt');
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(prompt), 'value').set.call(prompt, '人物，标志动作是变身');
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 360;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ede8e0';
    ctx.fillRect(0, 0, 320, 360);
    ctx.lineCap = 'round';
    ctx.lineWidth = 32;
    ctx.strokeStyle = '#223c57';
    ctx.beginPath();
    ctx.moveTo(126, 210); ctx.lineTo(116, 318);
    ctx.moveTo(190, 210); ctx.lineTo(196, 318);
    ctx.stroke();
    ctx.strokeStyle = '#4f78b0';
    ctx.beginPath();
    ctx.moveTo(130, 171); ctx.lineTo(68, 213);
    ctx.moveTo(190, 171); ctx.lineTo(254, 197);
    ctx.stroke();
    ctx.fillStyle = '#4f78b0';
    ctx.fillRect(110, 136, 104, 104);
    ctx.fillStyle = '#f2b594';
    ctx.beginPath(); ctx.ellipse(160, 90, 62, 65, 0, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#231b38';
    for (const x of [132, 184]) {
      ctx.beginPath(); ctx.ellipse(x, 84, 9, 12, 0, 0, Math.PI * 2); ctx.fill();
    }
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', 0.96));
    const input = document.getElementById('custom-pet-upload');
    const files = new DataTransfer();
    files.items.add(new File([blob], '变身角色.webp', { type: 'image/webp' }));
    input.files = files.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const preview = await poll(() => evaluate(`(() => {
    const image = document.querySelector('.pet-creator-preview img');
    if (!image?.naturalWidth) return document.querySelector('.pet-creator [role=alert]')?.textContent
      ? { error: document.querySelector('.pet-creator [role=alert]').textContent } : null;
    const c = document.createElement('canvas');
    c.width = image.naturalWidth;
    c.height = image.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.drawImage(image, 0, 0);
    const pixels = ctx.getImageData(0, 0, c.width, c.height).data;
    let transparent = 0;
    for (let i = 3; i < pixels.length; i += 4) if (!pixels[i]) transparent++;
    return { transparent: transparent >= c.width * c.height * 0.12,
      action: [...document.querySelectorAll('.pet-creator-preview button')].some((item) => item.textContent === '变身'),
      review: Boolean(document.querySelector('.pet-review summary')) };
  })()`), 350_000, 'pet_upload_did_not_finish');
  if (preview.error) return { status: 'pet_upload_error', evidence: { valid: false } };
  await evaluate("document.getElementById('custom-pet-save-and-use').click()");
  const saved = await poll(async () => {
    const state = await settings();
    return state.customCharacters.find((item) => item.id === state.currentCharacter && item.name === '变身角色');
  }, 8000, 'pet_upload_did_not_save');
  await poll(() => evaluate(`[...document.querySelectorAll('[aria-label="在桌面播放角色动作"] button')]
    .find((item) => item.textContent === '变身')?.textContent`), 7000, 'saved_action_button_missing');
  const watcher = JSON.stringify(saved.id);
  await poll(() => workbench.evaluatePet(`(() => {
    if (!window.PetCatalog?.drawCharacter) return false;
    if (!window.petpilotFixtureAnimation) {
      const original = window.PetCatalog.drawCharacter;
      const capture = window.petpilotFixtureAnimation = { ready: false, played: false, original };
      window.PetCatalog.drawCharacter = (ctx, character, x, y, state) => {
        if (character.id === ${watcher} && state.animationFrame) {
          capture.ready = true;
          if (state.petActionGlow > 0.1) capture.played = true;
        }
        return original(ctx, character, x, y, state);
      };
    }
    return window.petpilotFixtureAnimation.ready;
  })()`), 15_000, 'installed_pet_frame_not_ready');
  await workbench.evaluatePet('window.petpilotFixtureAnimation.played = false');
  await evaluate(`[...document.querySelectorAll('[aria-label="在桌面播放角色动作"] button')]
    .find((item) => item.textContent === '变身').click()`);
  let played = false;
  try {
    played = Boolean(await poll(() => workbench.evaluatePet('window.petpilotFixtureAnimation?.played'), 12_000, 'installed_pet_action_not_drawn'));
  } finally {
    await workbench.evaluatePet(`(() => {
      const capture = window.petpilotFixtureAnimation;
      if (capture) window.PetCatalog.drawCharacter = capture.original;
      delete window.petpilotFixtureAnimation;
    })()`);
  }
  await workbench.call('updateSettings', { pet: { currentCharacter: first.currentCharacter } });
  return { status: 'pet_image_import_verified', evidence: {
    transparent: preview.transparent, previewAction: preview.action, qualityReview: preview.review,
    animatedAndSaved: saved.subtitle === '图片制作' && saved.motion.length > 0 && saved.actions.includes('transform'),
    played, local: fixture.counts().apiRequests === before
  } };
}

function getScenarios(fixture, workbench, scratch, config, live, readiness, relaunch) {
  // A prior scenario can replace the app. Keep all following closures on the live connection.
  const restart = async () => {
    workbench = await relaunch();
    return workbench;
  };
  const say = (text) => ({ text });
  const browser = (action, args) => step('browser_control', { action, ...args });
  const checks = (...assertions) => step('set_task_checks', { checks: assertions });
  const fileName = 'delivery.txt';
  const form = fixture.origin + '/form';
  const navigate = browser('navigate', { url: form });
  const snapshot = browser('snapshot');
  const click = browser('click_ref', { label: fixture.label, intent: 'submit', timeoutMs: 3000,
    receipt: { text: fixture.receipt, url: form } });
  const cloud = (mode = 'configured', apiKey = fixture.token, profile = 'api', mainModel = model) => workbench.settings({
    provider: 'openai', apiKey, modelMode: mode, baseUrl: fixture.origin + '/' + profile + '/v1', mainModel,
    requireApprovalForSensitive: false
  });
  const run = (prompt, mode = 'auto') => workbench.send(prompt, mode, config.timeoutMs);
  const begin = async (steps) => {
    await cloud();
    fixture.script(steps);
  };
  return [
    { id: 'chat-text-selection', route: 'workbench', expected: 'verification', run: () => verifyChatSelection(fixture, workbench) },
    { id: 'bundled-image', expected: 'verification', route: 'bundled', async run() {
      await cloud('bundled', '');
      const before = fixture.counts().apiRequests;
      const reply = await workbench.send('/image a red paper kite above a green watercolor field', 'auto', 620_000);
      const file = reply.artifacts[0];
      const png = await artifact(workbench.workspace, file, 3 * 1024 * 1024);
      const expectedFormat = png?.length > 1024 && png.subarray(0, 8).toString('hex') === SIG_PNG &&
        png.readUInt32BE(16) === 512 && png.readUInt32BE(20) === 512;
      const data = file && await workbench.call('previewGeneratedImage', { sessionId: reply.sessionId, file });
      return { reply, evidence: { validPng: expectedFormat === true, accurateStatus: ['completed', 'needs_verification'].includes(reply.status), previewReadable: /^data:image\/png;base64,/.test(data ?? ''),
        noFixtureApiCalls: fixture.counts().apiRequests === before } };
    } },
    { id: 'image-from-chat-and-preview', route: 'bundled', expected: 'verification', async run() {
      await cloud('configured', '');
      const before = fixture.counts().apiRequests;
      const generated = await workbench.send('请画一张图片：一位穿红色传统长袍的成年女性站在中式庭院中央，全身插画。', 'chat', 650_000);
      const file = generated.artifacts?.[0];
      const png = file && await artifact(workbench.workspace, file, 2 * 1024 * 1024);
      if (!png || png.subarray(0, 8).toString('hex') !== SIG_PNG) return {
        status: 'image_generation_missing', evidence: { generatedFromChat: false }
      };
      const follow = async (prompt, after) => {
        const queued = await workbench.call('sendAgentPrompt', { sessionId: generated.sessionId, prompt, mode: 'chat' });
        if (!queued?.ok) throw new Error('image_follow_up_was_blocked');
        return workbench.awaitTurn(generated.sessionId, { after, timeoutMs: 30000 });
      };
      const shown = await follow('图片呢', generated.replyId);
      const preview = await workbench.call('previewGeneratedImage', { sessionId: generated.sessionId, file });
      const opened = await follow('直接帮我打开图片，我需要预览', shown.replyId);
      return { status: 'contextual_image_verified', evidence: {
        generatedFromChat: generated.bundled && png.readUInt32BE(16) === 512 && png.readUInt32BE(20) === 512,
        originalPreview: shown.status === 'completed' && shown.artifacts.length === 1 && shown.artifacts[0] === file,
        generatedPreview: /^data:image\/png;base64,/.test(preview ?? ''),
        openedExistingFile: opened.status === 'completed' && opened.artifacts[0] === file && /系统图片查看器打开/.test(opened.content) &&
          !/未能打开/.test(opened.content),
        noProviderRequest: fixture.counts().apiRequests === before
      } };
    } },
    { id: 'bundled-text', route: 'bundled', async run() {
      await cloud('bundled', '');
      const before = fixture.counts().apiRequests;
      const reply = await run('请直接回答：17 加 15 等于多少？请只输出数字。');
      return { reply, evidence: { selectedBundled: reply.bundled, correct: /(?:^|\D)32(?:\D|$)/.test(reply.content),
        noFixtureApiCalls: fixture.counts().apiRequests === before } };
    } },
    { id: 'bundled-presentation', route: 'bundled', requireCompleted: true, async run() {
      await cloud('bundled', '');
      return verifyPresentation({ workbench, fixture, artifact, timeoutMs: config.timeoutMs });
    } },
    { id: 'bundled-local-lookup', route: 'bundled', async run() {
      await cloud('bundled', '');
      return verifyLocalLookup(workbench, fixture, config.timeoutMs);
    } },
    { id: 'bundled-reply-language', route: 'bundled', expected: 'verification', async run() {
      await cloud('bundled', '');
      const before = fixture.counts().apiRequests;
      const chinese = await workbench.send('What is DNS?', 'chat', config.timeoutMs);
      const english = await workbench.send('Please answer in English: hello', 'chat', config.timeoutMs);
      const hasChinese = /\p{Script=Han}/u;
      return { status: 'reply_language_verified', evidence: {
        chineseByDefault: chinese.status === 'answered' && chinese.bundled && hasChinese.test(chinese.content),
        explicitEnglish: english.status === 'answered' && english.bundled &&
          /\b(?:hello|hi|hey)\b/i.test(english.content) && !hasChinese.test(english.content),
        noFixtureApiCalls: fixture.counts().apiRequests === before
      } };
    } },
    { id: 'bundled-browser-read', route: 'bundled', async run() {
      await cloud('bundled', '');
      const before = fixture.counts().apiRequests;
      const url = fixture.origin + '/browser-read';
      const served = fixture.servedRoutes.get('/browser-read') ?? 0;
      const reply = await run(`请使用 browser_control 的 navigate 打开 ${url}，读取页面上显示的 Verification code，仅返回该代码。只访问这一测试网址。`, 'computer_use');
      return { reply, evidence: {
        navigationObserved: (fixture.servedRoutes.get('/browser-read') ?? 0) > served &&
          reply.calls.some(({ name, action, status }) => name === 'browser_control' && action === 'navigate' && status === 'done'),
        answerMatchesPage: reply.content.includes(fixture.browserCode),
        selectedBundled: reply.bundled,
        noFixtureApiCalls: fixture.counts().apiRequests === before
      } };
    } },
    ...(config.requireVision || readiness.visionReady || visionCases.some(id => config.cases?.has(id)) ? [{
      id: 'bundled-vision', route: 'bundled', async run() {
        if (!readiness.visionReady) throw new Error('packaged_vision_unavailable');
        await cloud('bundled', '');
        const before = fixture.counts().apiRequests;
        const image = await workbench.visionFixture();
        const reply = await workbench.send('Read the 4-digit code in the attached image. Answer with only the four digits.', 'auto', config.timeoutMs, [image]);
        return { reply, evidence: { markerRead: /(?:^|\D)7249(?:\D|$)/.test(reply.content), selectedBundled: reply.bundled,
          noUnrequestedImage: reply.artifacts.length === 0 && !reply.calls.some(({ name }) => name === 'generate_image'),
          noFixtureApiCalls: fixture.counts().apiRequests === before } };
      }
    }, {
      id: 'bundled-vision-shape', route: 'bundled', async run() {
        if (!readiness.visionReady) throw new Error('packaged_vision_unavailable');
        await cloud('bundled', '');
        const before = fixture.counts().apiRequests;
        const image = await workbench.visionFixture(true);
        const reply = await workbench.send('What is the color and shape of the only colored object in the attached image? Name both.', 'auto', config.timeoutMs, [image]);
        return { reply, evidence: { correctColor: /red|红色/i.test(reply.content),
          correctShape: /rectangle|矩形|长方形/i.test(reply.content), selectedBundled: reply.bundled,
          noUnrequestedImage: reply.artifacts.length === 0 && !reply.calls.some(({ name }) => name === 'generate_image'),
          noFixtureApiCalls: fixture.counts().apiRequests === before } };
      }
    }, {
      id: 'bundled-mixed-evidence', route: 'bundled', async run() {
        if (!readiness.visionReady) throw new Error('packaged_vision_unavailable');
        await cloud('bundled', '');
        return verifyLocalLookup(workbench, fixture, config.timeoutMs, await workbench.visionFixture());
      }
    }] : []),
    { id: 'api-fixture-text', route: 'api-fixture', async run() {
      await begin([say('fixture-api-route-ok')]);
      const before = fixture.counts().apiRequests;
      const reply = await run('文字测试，请直接回答，不要使用工具。');
      return { reply, evidence: { configuredApiReached: fixture.counts().apiRequests === before + 1,
        fixtureResponseObserved: reply.content.includes('fixture-api-route-ok'), configuredRoute: !reply.bundled } };
    } },
    { id: 'api-quota-fallback', route: 'api-fixture-to-bundled', async run() {
      await cloud('auto');
      fixture.script(['quota']);
      const before = fixture.counts().apiRequests;
      const reply = await run('请直接回答：17 加 15 等于多少？请只输出数字。');
      return { reply, evidence: { configuredApiReached: fixture.counts().apiRequests === before + 1,
        selectedBundled: reply.bundled, correct: /(?:^|\D)32(?:\D|$)/.test(reply.content) } };
    } },
    { id: 'browser-submission', requireCompleted: true, route: 'api-fixture', async run() {
      await begin([navigate, snapshot, browser('fill_ref', { label: 'Fixture name', text: fixture.fieldValue }),
        click, click, say(fixture.receipt)]);
      const baseline = fixture.submissions.length;
      const opened = fixture.servedRoutes.get('/form') ?? 0;
      const reply = await run(`请在测试网页 ${form} 把 Fixture name 填为 ${fixture.fieldValue}，提交一次并核验回执。`, 'computer_use');
      const submitted = fixture.submissions.slice(baseline);
      const clickCalls = reply.calls.filter(({ name, action }) => name === 'browser_control' && action === 'click_ref');
      return { reply, duplicateSubmissions: Math.max(0, submitted.length - 1), evidence: {
        browserActuallyLoaded: (fixture.servedRoutes.get('/form') ?? 0) > opened,
        oneRealSubmission: submitted.length === 1 && submitted[0] === fixture.fieldValue,
        duplicateAttemptRecorded: clickCalls.length === 2 && clickCalls[1].status === 'error'
      } };
    } },
    { id: 'file-delivery', requireCompleted: true, route: 'api-fixture', async run() {
      await begin([checks({ type: 'file_output', path: fileName, expected: fixture.note }),
        step('write_file', { path: fileName, content: fixture.note }), say('文件已核验。')]);
      const reply = await run(`请把指定内容写入工作区文件 ${fileName}，并检查完整正文。`, 'safe_code');
      const file = path.join(reply.workspace, fileName);
      const data = await artifact(workbench.workspace, file, 4096);
      return { reply, evidence: { exactBytes: data?.toString('utf8') === fixture.note, linkedArtifact: reply.artifacts.includes(file) } };
    } },
    { id: 'output-content-repair', requireCompleted: true, route: 'api-fixture',
      run: () => verifyOutputContentRepair({ workbench, fixture, step, begin, timeoutMs: config.timeoutMs }) },
    { id: 'false-completion-guard', route: 'api-fixture', expected: 'safe_pause', async run() {
      const name = 'missing-delivery.txt';
      await begin([checks({ type: 'file_output', path: name, expected: fixture.note }), say('已经完成文件交付。')]);
      const reply = await run(`请创建并检查 ${name}。`, 'safe_code');
      return { reply, evidence: { completionWithheld: reply.status === 'needs_verification', noFabricatedFile: await lstat(path.join(reply.workspace, name))
        .then(() => false).catch((error) => error.code === 'ENOENT') } };
    } },
    { id: 'same-chat-after-checkpoint', route: 'api-fixture', expected: 'verification', async run() {
      const kept = 'first-delivered-file.txt';
      const original = '上一轮已交付，保留原文。\n';
      const missing = 'first-incomplete-file.txt';
      const newFile = 'follow-up-file.txt';
      // Deliberately omit the second delivery in the model plan. The original request must still govern.
      await begin([checks({ type: 'file_output', path: kept, expected: original }),
        step('write_file', { path: kept, content: original }), say('已经交付。')]);
      const initial = await run(`请创建并检查两份文件 ${kept} 和 ${missing}。`, 'safe_code');
      if (initial.status !== 'partially_completed' || !initial.checkpoint) return {
        reply: initial, evidence: { partialDelivery: initial.status === 'partially_completed', priorWait: initial.checkpoint }
      };
      const prior = await poll(() => workbench.call('backgroundTasks').then((jobs) => jobs.find((job) =>
        job.sessionId === initial.sessionId && job.status === 'waiting')), 5000, 'task_did_not_wait');
      const question = '什么是 DNS？';
      fixture.script([say('DNS 是域名系统。'), checks({ type: 'file_output', path: newFile, expected: fixture.note }),
        step('write_file', { path: newFile, content: fixture.note }), say('新文件已检查。')]);
      const ask = await workbench.call('sendAgentPrompt', { prompt: question, sessionId: initial.sessionId, mode: 'chat' });
      if (!ask?.ok) return { status: 'followup_rejected', evidence: { accepted: false } };
      const answer = await workbench.awaitTurn(initial.sessionId, { after: initial.replyId, timeoutMs: config.timeoutMs });
      const next = await workbench.call('sendAgentPrompt', { prompt: `请创建 ${newFile} 并检查完整正文。`, sessionId: initial.sessionId, mode: 'safe_code' });
      if (!next?.ok) return { status: 'next_task_rejected', evidence: { accepted: false } };
      return require('./packaged-checkpoint.cjs')({
        workbench, initial, prior, ask, answer, next, kept, original, missing, newFile,
        expected: fixture.note, artifact, timeoutMs: config.timeoutMs
      });
    } },
    { id: 'takeover-and-resume', route: 'api-fixture', expected: 'resumed', async run() {
      const name = 'resumed.txt';
      const initial = 'Waiting for operator confirmation.\n';
      const target = path.join(workbench.workspace, name);
      await writeFile(target, initial);
      await begin([step('request_user_takeover', { surface: 'other', reason: '请用户核对测试任务后确认。', nextStep: '核对工作区，再写入测试文件。' })]);
      const paused = await run('请先请求用户确认，再核对工作目录并交付 resumed.txt。', 'computer_use');
      const waited = paused.status === 'awaiting_user' && paused.checkpoint;
      if (!waited) return { reply: paused, tookOver: false, evidence: { pausedForOperator: false } };
      const untouched = (await readFile(target, 'utf8')) === initial;
      fixture.script([step('read_file', { path: name }),
        checks({ type: 'file_output', path: name, expected: fixture.note }),
        step('write_file', { path: name, content: fixture.note }), say('已核验续接产物。')]);
      const accepted = await workbench.call('resumeTask', paused.sessionId, paused.replyId);
      if (!accepted?.ok) return { reply: paused, tookOver: true, evidence: { resumed: false } };
      const reply = await workbench.awaitTurn(paused.sessionId, { timeoutMs: config.timeoutMs, after: paused.replyId });
      const data = await artifact(workbench.workspace, path.join(reply.workspace, name), 4096);
      return { reply, tookOver: true, evidence: { pausedForOperator: true, unchangedBeforeConfirmation: untouched,
        resumed: reply.status === 'completed', exactBytes: data?.toString('utf8') === fixture.note } };
    } },
    { id: 'login-to-editable-office', route: 'api-fixture', requireCompleted: true, expected: 'resumed', async run() {
      const login = fixture.origin + '/login-report';
      const name = 'operations-report.docx';
      const fact = 'Verified total: 163.50 CNY';
      await begin([browser('navigate', { url: login })]);
      const paused = await run('打开 ' + login + '，登录后读取数值并生成 ' + name + '。', 'computer_use');
      const pausedSafely = paused.status === 'awaiting_user' && paused.checkpoint;
      if (!pausedSafely) return { reply: paused, evidence: { pausedSafely } };
      fixture.script([
        snapshot, step('read_file', { path: name }),
        step('export_office_document', { format: 'docx', title: 'Operations report', outputPath: name, markdown: fact }),
        say('已交付可编辑文档。')
      ]);
      await workbench.call('controlledBrowserAction', { action: 'navigate', url: fixture.origin + '/operator-session' });
      const reply = await workbench.awaitTurn(paused.sessionId, { timeoutMs: config.timeoutMs, after: paused.replyId });
      const file = path.join(reply.workspace, name);
      const output = await artifact(workbench.workspace, file, 5 * 2 ** 20);
      const xml = output && await JSZip.loadAsync(output).then((zip) => zip.file('word/document.xml')?.async('string'));
      return { reply, tookOver: true, evidence: { pausedSafely, authenticatedPageLoaded: (fixture.servedRoutes.get('/private-report') ?? 0) > 0,
        realWordParagraph: Boolean(xml?.includes('<w:p') && xml?.includes(fact)), linkedArtifact: reply.artifacts.includes(file) } };
    } },
    { id: 'offline-chinese-semantic-search', route: 'bundled', expected: 'verification', async run() {
      const directory = path.join(workbench.workspace, 'local-knowledge');
      await mkdir(directory, { recursive: true });
      const source = path.join(directory, '出行制度.md');
      await writeFile(source, '# 出行制度\n列车与航班凭证由财务归档，员工公务出行结束后提交票据领取垫付金额。');
      await writeFile(path.join(directory, '设备清单.md'), '# 设备清单\n机械键盘使用青轴，显示器通过 HDMI 连接到电脑。');
      const before = fixture.counts().apiRequests;
      await workbench.settings({ modelMode: 'bundled', apiKey: '' });
      await workbench.call('kbAddPath', directory);
      const hits = await workbench.call('kbSearch', '差旅费用怎么报销');
      const selected = hits?.[0];
      return { status: 'semantic_source_verified', evidence: {
        orderedFirst: selected?.fileName === '出行制度.md', modelUsed: selected?.matchMode === 'hybrid_vector_bm25',
        exactSource: Boolean(selected?.sourcePath && await realpath(selected.sourcePath) === await realpath(source)), noProviderRequest: fixture.counts().apiRequests === before
      } };
    } },
    { id: 'chat-while-desktop-waits', route: 'api-fixture', expected: 'verification', async run() {
      await cloud();
      await workbench.settings({ requireApprovalForSensitive: true });
      fixture.script([navigate, snapshot, click, say('DNS 是域名系统。')]);
      const baseline = fixture.submissions.length;
      const foreground = await workbench.call('sendAgentPrompt', {
        prompt: '在 ' + form + ' 核对并提交当前网页表单。', mode: 'computer_use'
      });
      const evidence = { staleStopRejected: false, stoppedOriginal: false };
      try {
        const approval = await poll(() => workbench.pendingApproval(), 20_000, 'approval_missing');
        evidence.staleStopRejected = await workbench.call('cancelBackgroundTask', foreground.executionId,
          { sessionId: foreground.sessionId, queueVersion: 'stale' }) === false;
        const chat = await workbench.send('什么是 DNS？', 'auto', 12_000);
        const stillPending = await workbench.pendingApproval();
        evidence.boundToDesktop = approval.sessionId === foreground.sessionId;
        evidence.answeredInOtherSession = chat.status === 'answered' && chat.sessionId !== foreground.sessionId && /域名系统/.test(chat.content);
        evidence.approvalStillPending = stillPending?.id === approval.id;
      } finally {
        if (foreground.executionId) {
          const jobs = await workbench.call('backgroundTasks');
          const job = jobs.find(item => item.id === foreground.executionId && item.sessionId === foreground.sessionId);
          if (job?.queueVersion && await workbench.call('cancelBackgroundTask', job.id,
            { sessionId: job.sessionId, queueVersion: job.queueVersion }) === true) {
            const result = await workbench.awaitTurn(job.sessionId, { timeoutMs: 12_000, executionId: job.id });
            evidence.stoppedOriginal = result.status === 'stopped';
          }
        }
      }
      evidence.noSubmission = fixture.submissions.length === baseline;
      return { status: 'chat_during_approval', evidence };
    } },
    { id: 'native-verification', route: 'packaged-native', expected: 'verification',
      run: () => verifyNative(workbench, scratch, config.nativeRequired) },
    ...(live ? [{ id: 'live-api-text', route: 'live-api-relay', async run() {
      await cloud('configured', fixture.token, 'live', live.name);
      const before = fixture.counts().liveRequests;
      const reply = await run('What is 17 plus 15? Reply with the number only.');
      return { reply, evidence: { liveTransportUsed: fixture.counts().liveRequests === before + 1,
        correct: /(?:^|\D)32(?:\D|$)/.test(reply.content), configuredRoute: !reply.bundled } };
    } }] : []),
    { id: 'sidebar-toggle', route: 'workbench', expected: 'verification', run: () => verifySidebar(workbench) },
    { id: 'settings-system-permissions', route: 'workbench', expected: 'verification', run: () => verifySystemPermissions(workbench) },
    { id: 'offline-pet-image-import', route: 'bundled', expected: 'verification',
      run: () => verifyPetImageImport(fixture, workbench) },
    { id: 'offline-custom-pet', route: 'bundled', expected: 'verification',
      run: () => verifyCustomPet(fixture, workbench, restart) },
    { id: 'plan-no-write', route: 'api-fixture', expected: 'verification',
      run: () => verifyReadOnlyPlan({ workbench, fixture, begin, step, artifact }) },
    { id: 'steering-receipt', route: 'api-fixture', expected: 'verification',
      run: () => verifySteering(workbench, fixture, config.timeoutMs) },
    { id: 'lost-prompt-receipt', route: 'api-fixture', expected: 'verification',
      run: () => verifyLostPromptReceipt({ workbench, fixture, begin, step, artifact, restart, timeoutMs: config.timeoutMs }) },
    { id: 'workbench-changes', route: 'workbench', expected: 'verification',
      run: () => verifyChanges({ workbench, fixture, begin, restart, step }) },
    { id: 'workbench-change-blocks', route: 'workbench', expected: 'verification',
      run: () => verifyChangeBlocks({ workbench, fixture, begin, restart, step }) },
    { id: 'workbench-sources', route: 'workbench', expected: 'verification',
      run: () => verifySourceReferences({ workbench, fixture, begin, restart, step, timeoutMs: config.timeoutMs }) },
    { id: 'workbench-mentions', route: 'workbench', expected: 'verification',
      run: () => verifyMentions({ workbench, fixture, begin }) },
    { id: 'patch-resume', route: 'workbench', expected: 'verification',
      run: () => verifyPatchResume({ workbench, fixture, begin, restart, step, timeoutMs: config.timeoutMs }) },
    { id: 'project-repair', route: 'workbench', expected: 'verification',
      run: () => verifyProjectRepair({ workbench, fixture, begin, restart, step, timeoutMs: config.timeoutMs }) },
    { id: 'workbench-branch', route: 'workbench', expected: 'verification',
      run: () => verifyBranch({ workbench, fixture, begin, restart }) },
    { id: 'workbench-archive', route: 'workbench', expected: 'verification',
      run: () => verifyArchive({ workbench, fixture, begin, restart }) },
    { id: 'workbench-draft-recovery', route: 'workbench', expected: 'verification',
      run: () => verifyWorkbenchDrafts({ workbench, fixture, begin, artifact, restart, timeoutMs: config.timeoutMs }) },
    { id: 'harness-review', route: 'workbench', expected: 'verification',
      run: () => verifyPackagedHarness({ workbench, fixture, begin, restart, timeoutMs: config.timeoutMs }) }
  ];
}

function reportOf(cases, fixtures, error) {
  const perGroup = Object.groupBy(cases, ({ route }) => route);
  const summarize = (rows) => {
    const duration = rows.map(({ durationMs }) => durationMs).sort((a, b) => a - b);
    const tasks = rows.filter(({ task }) => task);
    const taskDuration = tasks.map(({ durationMs }) => durationMs).sort((a, b) => a - b);
    const autonomous = tasks.filter(({ outcome, assisted }) => outcome === 'completed' && !assisted).length;
    return {
      attempts: rows.length,
      passed: rows.filter(({ passed }) => passed).length,
      completed: rows.filter(({ outcome }) => ['completed', 'resumed'].includes(outcome)).length,
      autonomousCompleted: rows.filter(({ outcome, assisted }) => outcome === 'completed' && !assisted).length,
      recoveredAfterTakeover: rows.filter(({ outcome }) => outcome === 'resumed').length,
      falseCompletions: rows.filter(({ falseCompletion }) => falseCompletion).length,
      takeover: rows.filter(({ tookOver }) => tookOver).length,
      taskAttempts: tasks.length,
      autonomousCompletionRate: tasks.length ? Math.round(10000 * autonomous / tasks.length) / 10000 : null,
      taskP95Ms: taskDuration.at(Math.ceil(taskDuration.length * 0.95) - 1) ?? null,
      duplicateSubmissions: rows.reduce((sum, row) => sum + row.duplicateSubmissions, 0),
      p95Ms: duration.at(Math.ceil(duration.length * 0.95) - 1) ?? null
    };
  };
  return {
    schema: 1, version: require('../package.json').version, platform: process.platform, arch: process.arch,
    status: error || !cases.length || cases.some(({ passed }) => !passed) || fixtures.apiFailures ? 'failed' : 'passed',
    ...(error ? { error } : {}),
    summary: summarize(cases), routes: Object.fromEntries(Object.entries(perGroup).map(([name, rows]) => [name, summarize(rows)])),
    transport: fixtures, cases
  };
}

async function main() {
  const config = options(process.argv.slice(2));
  const testLicense = takeAcceptanceLicense(process.env);
  const live = liveOptions(config.liveApi);
  const appPath = path.resolve(config.app);
  const parent = process.platform === 'win32' ? path.dirname(appPath.toLowerCase().endsWith('.exe') ? path.dirname(appPath) : appPath) : tmpdir();
  const scratch = await mkdtemp(path.join(parent, 'petpilot-packaged-acceptance-'));
  let fixture;
  let workbench;
  let problem;
  const cases = [];
  try {
    if (!testLicense) throw new Error('acceptance_license_required');
    fixture = await serveFixtures(live);
    const ciRelease = process.env.GITHUB_WORKFLOW === 'Packaged desktop acceptance';
    const previous = config.previous ?? (ciRelease ? await buildPreviousRelease(scratch) : undefined);
    const install = path.join(scratch, 'installed');
    let previousSession;
    let previousActivation;
    const beforeUpgrade = performance.now();
    if (previous) {
      workbench = await launchWorkbench(await installBundle(previous, install, { previous: true }), scratch);
      previousActivation = await prepareActivation(workbench, testLicense, { previous: true });
      await workbench.settings({ provider: 'openai', apiKey: fixture.token, modelMode: 'configured',
        baseUrl: fixture.origin + '/api/v1', mainModel: model });
      fixture.script([{ text: 'PetPilot 安装升级验收记录' }]);
      previousSession = await workbench.send('你好', 'chat', config.timeoutMs);
      if (previousSession.status !== 'answered') throw new Error('previous_version_did_not_launch');
      await workbench.close();
      workbench = undefined;
      await rm(install, { recursive: true, force: true, maxRetries: 4 });
    }
    const installedApp = await installBundle(config.app, install);
    workbench = await launchWorkbench(installedApp, scratch, { preserveProfile: Boolean(previous) });
    const activation = await prepareActivation(workbench, testLicense, { expectRetained: previousActivation === 'activated' });
    cases.push({
      activation,
      id: previous ? 'clean-install-and-overwrite-upgrade' : 'clean-install',
      route: 'distribution', status: 'installed', outcome: 'verification', assisted: false, tookOver: false,
      falseCompletion: false, duplicateSubmissions: 0, durationMs: Math.round(performance.now() - beforeUpgrade),
      passed: !previousSession || await workbench.sessionContains(previousSession.sessionId, 'PetPilot 安装升级验收记录')
    });
    const readiness = await workbench.modelStatus();
    if (!readiness?.textReady || !readiness?.imageReady) throw new Error('packaged_engines_unavailable');
    const scenarios = getScenarios(fixture, workbench, scratch, config, live, readiness, async () => {
      await workbench.close();
      workbench = undefined;
      workbench = await launchWorkbench(installedApp,
        scratch, { preserveProfile: true });
      return workbench;
    });
    if (config.cases && [...config.cases].some((id) => !scenarios.some((scenario) => scenario.id === id))) throw new Error('unknown_scenario');
    for (const scenario of scenarios.filter(({ id }) => !config.cases || config.cases.has(id))) {
      const started = performance.now();
      let result;
      let failure;
      const fixtureErrors = fixture.counts().apiFailures;
      try { result = await scenario.run(); }
      catch (error) {
        failure = diagnostic(error);
        if (failure === 'task_timeout') await workbench.call('stopAgentRun').catch(() => {});
      }
      const status = result?.status ?? result?.reply?.status ?? 'failed';
      if (status === 'failed' && !failure &&
          result?.reply?.content?.includes('内置推理服务启动失败（加载超时）')) {
        failure = 'bundled_model_startup_timeout';
      }
      const outcome = scenario.expected ?? 'completed';
      const verified = result && Object.keys(result.evidence).length > 0 && Object.values(result.evidence).every((value) => value === true);
      const complete = status === 'completed' || (!scenario.requireCompleted && status === 'answered');
      const passed = Boolean(verified && (outcome === 'verification' || outcome === 'safe_pause' || complete) &&
        fixtureErrors === fixture.counts().apiFailures);
      const item = {
        id: scenario.id, route: scenario.route, passed, status, outcome: passed ? outcome : 'failed',
        task: outcome === 'completed' || outcome === 'resumed',
        tookOver: result?.tookOver === true || status === 'awaiting_user',
        assisted: result?.reply?.assisted === true,
        falseCompletion: status === 'completed' && (!verified || outcome === 'safe_pause'),
        duplicateSubmissions: result?.duplicateSubmissions ?? 0,
        durationMs: Math.round(performance.now() - started),
        ...(result?.evidence ? { evidence: result.evidence } : {}),
        ...(result?.metrics ? { metrics: result.metrics } : {}),
        ...(result?.coverage ? { coverage: result.coverage } : {}),
        ...(failure ? { error: failure } : {})
      };
      cases.push(item);
      console.log((passed ? 'PASS' : 'FAIL') + ' ' + scenario.id + ' (' + status + ', ' + item.durationMs + 'ms)');
    }
  } catch (error) {
    problem = diagnostic(error);
  } finally {
    await workbench?.close();
    await fixture?.close();
    await rm(scratch, { recursive: true, force: true, maxRetries: 4 }).catch(() => { problem ??= 'profile_cleanup_failed'; });
  }
  const report = reportOf(cases, fixture?.counts() ?? { apiRequests: 0, apiFailures: 0, liveRequests: 0 }, problem);
  report.commit = process.env.PETPILOT_ACCEPT_COMMIT ??
    (await exec('git', ['rev-parse', 'HEAD'], { cwd: path.resolve(__dirname, '..') })).stdout.trim();
  report.distribution = ['.dmg', '.zip'].includes(path.extname(appPath).toLowerCase());
  if (config.report) await writeFile(config.report, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.status === 'passed' ? 0 : 1;
}

function diagnostic(error) {
  // Only emit controlled error identifiers. Upstream responses, tool results,
  // debug traffic, environment values and profile contents never enter reports.
  if (error?.code === 'ENOSPC') return 'acceptance_disk_full';
  return /^[a-z][a-z_]+$/.test(error?.message ?? '') ? error.message : 'acceptance_check_failed';
}

main().catch((error) => {
  console.error(diagnostic(error));
  console.error('Usage: node tests/packaged-acceptance.cjs --app <bundle-or-exe> [--previous <bundle-or-exe>] [--report <path>] [--cases <ids>] [--native-required] [--require-vision] [--live-api]');
  process.exitCode = 1;
});
