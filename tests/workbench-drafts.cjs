const assert = require('node:assert/strict');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-drafts-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));

// Exercise the desktop's own authorization and deletion handlers without starting
// a window, touching the real profile, or requesting access to the OS keychain.
const source = fs.readFileSync(path.join(root, 'src/main/index.ts'), 'utf8');
function section(start, end) {
  const offset = source.indexOf(start);
  const stop = source.indexOf(end, offset);
  assert.ok(offset >= 0 && stop > offset, start);
  return source.slice(offset, stop);
}
const stub = path.join(scratch, 'electron.cjs');
// Isolate both userData and the legacy config lookup under the home directory.
fs.writeFileSync(
  stub,
  [
    'exports.ipcMain = {};',
    'Object.defineProperty(exports,"safeStorage",{get:()=>exports.app.storage});',
    'exports.app = {isPackaged: true, getPath: () => exports.app.profile};',
    'exports.homedir = () => exports.app.profile;'
  ].join('\n')
);
const bundle = path.join(scratch, 'drafts.cjs');
buildSync({
  stdin: {
    contents: [
      "import {pathToFileURL} from 'node:url'; import path from 'node:path';",
      "import {ipcMain,app} from 'electron'; import {registerSessionIpc} from './src/main/ipc/sessionIpc';",
      "import {AppStore} from './src/main/store/appStore';",
      'export function openStore(profile, storage) { app.profile = profile; app.storage = storage; return new AppStore(); }',
      "export * from './src/shared/modelProfiles';",
      "export {buildFailoverCandidates} from './src/main/agent/costAndFailover';",
      "export { terminalQuoteProof } from './src/shared/terminalQuote';",
      "export { checkRequestProblem } from './src/main/agent/checkFollowUpGuard';",
      "export { sourceQuoteContext } from './src/main/agent/sourceReferences';",
      "export { parseSourceQuotes } from './src/shared/sourceQuote';",
      "export {applyProposedPatch} from './src/main/agent/applyProposedPatch';",
      "export {ReviewComments} from './src/main/agent/reviewComments';",
      "export {reviewLines} from './src/main/store/reviewLines';",
      "export {captureFileVersion} from './src/main/store/fileVersionGuard';",
      "export {isFileReview} from './src/shared/fileReview';",
      "export {TurnSources} from './src/main/agent/sourceReferences';",
      "export {WorkbenchDrafts} from './src/main/store/workbenchDrafts';",
      "export {consumeSubmission, matchesSubmission} from './src/renderer/workbench/useDraftArchive';",
      'export function register(workbenchDrafts, store, busy = () => false) {',
      'const handlers = new Map(); ipcMain.handle = (channel, fn) => handlers.set(channel, fn);',
      'const orchestrator = {isBusy: () => false}, durableTasks = {ownsSession: busy};',
      'const broadcastToAll = () => {}, readGeneratedImage = () => null, isQuitting = false;',
      'const workbenchWindow = {webContents: {mainFrame: {}}};',
      section('registerSessionIpc({', "ipcMain.handle('pilot:remote-channels'"),
      section('const fromWorkbench =', "ipcMain.handle('pilot:get-live-command'"),
      'const sender = workbenchWindow.webContents; sender.mainFrame.url = workbenchPage;',
      'return {handlers, sender}; }'
    ].join('\n'),
    resolveDir: root,
    loader: 'ts'
  },
  outfile: bundle,
  bundle: true,
  alias: { electron: stub, os: stub },
  platform: 'node'
});
const { WorkbenchDrafts, openStore, register, applyProposedPatch, reviewLines } = require(bundle);
const empty = { activeId: '', drafts: {} };
const saved = { ok: true, persistent: true };
const memory = { ok: true, persistent: false };
const compose = (prompt) => ({ prompt, attachments: [], images: [], mode: 'auto' });
const one = (prompt, id = 'draft-0') => ({ activeId: id, drafts: { [id]: compose(prompt) } });

function profile() {
  const dir = fs.mkdtempSync(path.join(scratch, 'profile-'));
  const secrets = new Map();
  const storage = {
    available: true,
    backend: 'gnome_libsecret',
    isEncryptionAvailable() {
      return this.available;
    },
    getSelectedStorageBackend() {
      return this.backend;
    },
    encryptString(plain) {
      const opaque = randomBytes(32);
      secrets.set(opaque.toString('hex'), plain);
      return opaque;
    },
    decryptString(bytes) {
      const plain = secrets.get(bytes.toString('hex'));
      if (plain === undefined) throw new Error('unknown ciphertext');
      return plain;
    }
  };
  return { dir, storage, secrets };
}

test('model settings keep encrypted fallback profiles after save, switch, restart and deletion', () => {
  const { dir, storage } = profile();
  const {
    upsertModelProfile,
    modelSettingsPatch,
    profileSwitch,
    buildFailoverCandidates,
    deleteModelProfile
  } = require(bundle);
  const open = () => openStore(dir, storage);
  const store = open();
  const primary = {
    ...store.getSettings().ai,
    apiKey: 'primary-test-credential',
    provider: 'openai',
    mainModel: 'writer',
    baseUrl: 'https://primary.example/v1',
    visionModel: 'eyes',
    workspaceId: 'work',
    modelMode: 'auto'
  };
  const first = upsertModelProfile({ ...store.getSettings(), ai: primary }, { ...primary, name: 'primary' });
  const next = {
    name: 'backup',
    provider: 'openai',
    baseUrl: 'https://secondary.example/v1',
    apiKey: 'backup-test-credential',
    mainModel: 'spare'
  };
  const fallback = upsertModelProfile(first.settings, next);
  const revised = upsertModelProfile(fallback.settings, { ...next, baseUrl: next.baseUrl + '/' });
  assert.equal(fallback.profile.id, revised.profile.id);
  const patch = profileSwitch(revised.settings, first.profile.id);
  patch.ai.failoverProfileIds = [fallback.profile.id];
  store.updateSettings(patch);
  const saved = fs.readFileSync(path.join(dir, 'petpilot-data', 'settings.json'), 'utf8');
  assert.doesNotMatch(saved, /test-credential/);
  assert.match(saved, /__KEYCHAIN_ENC__/);
  const current = open().getSettings();
  assert.equal(current.activeModelProfileId, first.profile.id);
  const candidates = buildFailoverCandidates(current.ai, current.modelProfiles);
  assert.deepEqual(
    candidates.map((c) => c.config.mainModel),
    ['writer', 'spare']
  );
  assert.equal(candidates[1].config.workspaceId, undefined);
  assert.equal(candidates[1].config.apiKey, next.apiKey);
  const switched = open().updateSettings(profileSwitch(current, fallback.profile.id));
  assert.equal(switched.ai.visionModel, 'spare');
  assert.equal(switched.ai.modelMode, 'auto');
  assert.equal(open().getSettings().activeModelProfileId, fallback.profile.id);
  open().updateSettings(modelSettingsPatch(deleteModelProfile(switched, fallback.profile.id)));
  const afterDelete = open().getSettings();
  assert.equal(afterDelete.activeModelProfileId, undefined);
  assert.deepEqual(afterDelete.ai.failoverProfileIds, []);
  assert.equal(afterDelete.modelProfiles.length, 1);
  storage.available = false;
  assert.throws(() => open().updateSettings(patch), /钥匙串/);
  assert.doesNotMatch(
    fs.readFileSync(path.join(dir, 'petpilot-data', 'settings.json'), 'utf8'),
    /test-credential/
  );
});

function fixture(platform = process.platform) {
  const { dir, storage, secrets } = profile();
  const file = path.join(dir, 'workbench-drafts.json');
  const sessions = new Set(['sess_1', 'sess_2']);
  const open = () => new WorkbenchDrafts(file, storage, (id) => sessions.has(id), platform);
  const drafts = open();
  const ipc = register(drafts, { deleteSession: (id) => sessions.delete(id) });
  const frame = { sender: ipc.sender, senderFrame: ipc.sender.mainFrame };
  const load = (event = frame) => ipc.handlers.get('pilot:load-workbench-drafts')(event);
  const save = (archive, flush, event = frame) =>
    ipc.handlers.get('pilot:save-workbench-drafts')(event, archive, flush);
  const remove = (id) => ipc.handlers.get('pilot:delete-session')(frame, id);
  return { dir, file, sessions, storage, secrets, open, drafts, frame, load, save, remove };
}

test('only the workbench page in its main frame may read or replace an archive', async () => {
  const { frame, load, save } = fixture();
  const archive = one('保密草稿');
  assert.deepEqual(await save(archive, true), saved);
  const sender = { mainFrame: { ...frame.senderFrame } };
  const events = [
    { sender, senderFrame: sender.mainFrame },
    { sender: frame.sender, senderFrame: { ...frame.senderFrame } },
    { sender: frame.sender, senderFrame: null }
  ];
  for (const event of events) {
    assert.equal(load(event).ok, false);
    assert.equal((await save(empty, true, event)).ok, false);
  }
  const original = frame.senderFrame.url;
  frame.senderFrame.url = 'https://example.invalid/workbench/index.html';
  assert.equal(load().ok, false);
  assert.equal((await save(empty, true)).ok, false);
  frame.senderFrame.url = original + '#tasks';
  assert.deepEqual(load(), { ...saved, archive });
});

test('coalesces rapid edits and persists only ciphertext, never the last draft as backup', async () => {
  const { dir, file, secrets, open, save } = fixture();
  const archive = one('第三版秘密内容 ☁️', 'sess_1');
  const entry = archive.drafts.sess_1;
  entry.attachments = ['/private/秘密资料.pdf'];
  entry.images = [{ label: '截图', path: '/private/shot.png', preview: 'data:image/png;base64,YWJj' }];
  entry.unconfirmed = {
    key: 'workbench:sess_1:composer',
    requestId: randomUUID(),
    input: {
      sessionId: 'sess_1',
      prompt: '发送前的正文',
      attachments: [...entry.attachments, entry.images[0].path],
      mode: 'auto'
    },
    draft: { attachments: entry.attachments, images: entry.images, mode: 'auto' }
  };
  const replies = await Promise.all([save(one('第一版')), save(one('第二版')), save(archive)]);
  assert.deepEqual(replies, [saved, saved, saved]);
  assert.equal(secrets.size, 1);
  assert.deepEqual(fs.readdirSync(dir), [path.basename(file)]);
  const data = fs.readFileSync(file, 'utf8');
  for (const value of [
    entry.prompt,
    entry.unconfirmed.requestId,
    entry.attachments[0],
    entry.images[0].preview,
    'sess_1'
  ]) {
    assert.equal(data.includes(value), false);
  }
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(open().load(), { ...saved, archive });
  assert.deepEqual(await save(one('替换内容'), true), saved);
  assert.deepEqual(fs.readdirSync(dir), [path.basename(file)]);
  assert.deepEqual(await save(empty), saved);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.deepEqual(open().load(), saved);
});

test('unacknowledged steering keeps the encrypted original request when later typing clears the editor', async () => {
  const { file, open, save } = fixture();
  const archive = one('', 'sess_1');
  const request = {
    requestId: randomUUID(),
    sessionId: 'sess_1',
    assistantMessageId: 'reply',
    instruction: '保留项目原始编号'
  };
  const note = { request, promptRevision: 1 };
  const draft = archive.drafts.sess_1;
  draft.pendingSteering = [note];
  assert.deepEqual(await save(archive, true), saved);
  const raw = fs.readFileSync(file, 'utf8');
  for (const value of Object.values(request)) assert.ok(!raw.includes(value));
  assert.deepEqual(open().load(), { ...saved, archive });
  for (const entries of [
    [note, note],
    [{ ...note, promptRevision: -1 }],
    [{ ...note, request: { ...request, sessionId: 'sess_2' } }],
    [{ ...note, request: { ...request, requestId: 'not-a-receipt' } }],
    [{ ...note, request: { ...request, instruction: ' ' } }]
  ]) {
    const invalid = one('', 'sess_1');
    invalid.drafts.sess_1.pendingSteering = entries;
    assert.equal((await save(invalid, true)).ok, false);
  }
  assert.deepEqual(open().load(), { ...saved, archive });
});

function quote(sessionId = 'sess_1') {
  return {
    id: randomUUID(),
    sessionId,
    messageId: randomUUID(),
    referenceId: randomUUID(),
    path: 'src/中文 入口.ts',
    line: 12,
    endLine: 13,
    startColumn: 3,
    endColumn: 4
  };
}

function quotedSubmission(item) {
  const { sessionId } = item;
  const draft = {
    mode: 'auto',
    attachments: [],
    images: [],
    promptRevision: 3,
    sourceQuotes: [structuredClone(item)]
  };
  const input = {
    sessionId,
    prompt: '解释这里的代码',
    mode: 'auto',
    attachments: [],
    sourceQuotes: [structuredClone(item)]
  };
  const unconfirmed = { key: 'workbench:' + sessionId + ':composer', requestId: randomUUID(), input, draft };
  return { ...structuredClone(draft), prompt: input.prompt, unconfirmed };
}

test('keeps unsent source positions and original receipt metadata across a restart', async () => {
  const { save, open, file } = fixture();
  const { matchesSubmission, consumeSubmission } = require(bundle);
  const first = quote();
  const entry = quotedSubmission(first);
  const archive = {
    activeId: 'sess_1',
    drafts: { sess_1: entry, sess_2: { ...compose(''), sourceQuotes: [quote('sess_2')] } }
  };
  assert.deepEqual(await save(archive, true), saved);
  assert.equal(fs.readFileSync(file, 'utf8').includes(first.path), false);
  const restored = open().load().archive;
  assert.deepEqual(restored, archive);
  const submitted = restored.drafts.sess_1;
  const pending = submitted.unconfirmed;
  assert.equal(matchesSubmission(submitted, pending), true);
  const consumed = consumeSubmission(submitted, pending);
  assert.equal(consumed.prompt, '');
  assert.equal(consumed.sourceQuotes, undefined);

  // Reselecting the very same text is a new attachment, even if the old
  // submission was not confirmed before quitting the workbench.
  const again = { ...first, id: randomUUID() };
  const extra = { ...quote(), line: 14, endLine: 15 };
  for (const selections of [
    [],
    [again],
    [first, extra],
    [{ ...first, endColumn: 8 }],
    [{ ...first, path: 'src/index.ts' }]
  ]) {
    assert.equal(matchesSubmission({ ...entry, sourceQuotes: selections }, pending), false);
  }
  entry.sourceQuotes = [again, extra];
  entry.prompt = '解释另一处';
  entry.promptRevision++;
  assert.deepEqual(await save(archive, true), saved);
  const changed = open().load().archive.drafts.sess_1;
  assert.deepEqual(changed.unconfirmed, pending);
  const remaining = consumeSubmission(changed, changed.unconfirmed);
  assert.deepEqual(remaining.sourceQuotes, [again, extra]);
  assert.equal(remaining.prompt, entry.prompt);
  assert.deepEqual(consumeSubmission({ ...submitted, sourceQuotes: [first, extra] }, pending).sourceQuotes, [
    extra
  ]);
});

test('rejects injected source content, cross-session drafts and altered quote receipts without overwriting a valid draft', async () => {
  const { save, open } = fixture();
  const original = one('原草稿', 'sess_1');
  assert.deepEqual(await save(original, true), saved);
  const first = quote();
  const invalid = async (change) => {
    const entry = quotedSubmission(first);
    change(entry, entry.unconfirmed);
    assert.equal((await save({ activeId: 'sess_1', drafts: { sess_1: entry } }, true)).ok, false);
  };
  await invalid((entry) => {
    entry.sourceQuotes[0].text = 'untrusted body';
  });
  await invalid((entry) => {
    entry.sourceQuotes[0].sessionId = 'sess_2';
  });
  await invalid((_, pending) => {
    pending.draft.sourceQuotes[0].messageId = randomUUID();
  });
  await invalid((_, pending) => {
    pending.input.sourceQuotes[0].startColumn++;
  });
  await invalid((_, pending) => {
    pending.input.sourceQuotes[0].path = 'src/equal.ts';
  });
  await invalid((_, pending) => {
    delete pending.input.sourceQuotes;
  });
  await invalid((_, pending) => {
    delete pending.draft;
    pending.key = 'workbench:sess_1:action';
  });
  for (const mode of ['deep_research', 'background'])
    await invalid((_, pending) => {
      pending.input.mode = mode;
    });
  for (const prompt of ['/image picture', '/search query', '/compact'])
    await invalid((_, pending) => {
      pending.input.prompt = prompt;
    });
  const blank = one('');
  blank.drafts['draft-0'].sourceQuotes = [first];
  assert.equal((await save(blank, true)).ok, false);
  assert.deepEqual(open().load(), { ...saved, archive: original });
});

test('immediate save, reload, exit and empty reset settle all queued edits with no later replay', async () => {
  const { drafts, save, open, secrets, file } = fixture();
  const first = save(one('早期输入'));
  const latest = one('立即保存');
  const flush = save(latest, true);
  assert.deepEqual(open().load(), { ...saved, archive: latest });
  assert.deepEqual(await Promise.all([first, flush]), [saved, saved]);
  const typing = one('刷新时的草稿');
  const beforeReload = save(typing);
  const expected = structuredClone(typing);
  typing.drafts['draft-0'].prompt = '调用后篡改';
  const loaded = drafts.load();
  assert.deepEqual(loaded, { ...saved, archive: expected });
  loaded.archive.drafts['draft-0'].prompt = '读取后篡改';
  assert.deepEqual(drafts.load(), { ...saved, archive: expected });
  assert.deepEqual(await beforeReload, saved);
  const beforeQuit = save(one('退出前'));
  assert.deepEqual(drafts.flushSync(), saved);
  assert.deepEqual(await beforeQuit, saved);
  assert.deepEqual(open().load(), { ...saved, archive: one('退出前') });
  const stale = save(one('旧消息'));
  assert.deepEqual(await save(empty, true), saved);
  assert.deepEqual(await stale, saved);
  assert.equal(secrets.size, 3);
  assert.equal(fs.existsSync(file), false);
});

test('deletion prunes pending, stored and later stale copies without removing other drafts', async () => {
  const { load, save, open, remove, sessions, file } = fixture();
  const archive = one('会话草稿', 'sess_1');
  archive.drafts['draft-2'] = compose('未发送');
  archive.drafts.sess_2 = compose('保留的会话');
  await save(archive, true);
  const typing = save(archive);
  assert.equal(remove('sess_1'), true);
  assert.deepEqual(await typing, saved);
  const remaining = structuredClone(archive);
  delete remaining.drafts.sess_1;
  remaining.activeId = '';
  assert.deepEqual(open().load(), { ...saved, archive: remaining });
  await save(archive, true);
  assert.deepEqual(load(), { ...saved, archive: remaining });
  sessions.delete('sess_2');
  const afterRestart = open().load();
  assert.deepEqual(afterRestart.archive.drafts, { 'draft-2': compose('未发送') });
  const newProcess = open();
  assert.deepEqual(newProcess.load(), afterRestart);
  await newProcess.save(one('已删除', 'sess_2'), true);
  assert.equal(fs.existsSync(file), false);
});

test('malformed requests never displace a pending valid edit or persist non-composer state', async () => {
  const { save, drafts, open, secrets } = fixture();
  const archive = one('真实草稿');
  const pending = save({ ...archive, apiKey: 'ignored', history: [1] });
  for (const value of [
    null,
    {},
    one('无效', 'constructor'),
    one('无效', 'draft-x'),
    { activeId: 'draft-1', drafts: {} },
    one('a'.repeat(512001))
  ]) {
    assert.equal((await save(value, true)).ok, false);
  }
  assert.equal((await save(empty, 'true')).ok, false);
  drafts.flushSync();
  assert.deepEqual(await pending, saved);
  assert.equal(secrets.size, 1);
  assert.deepEqual(JSON.parse([...secrets.values()][0]), archive);
  assert.deepEqual(open().load(), { ...saved, archive });
});

for (const reason of ['unavailable', 'basic_text', 'unknown', 'keychain-denied']) {
  test('keeps drafts only in memory for ' + reason, async () => {
    const { storage, save, load, open, secrets, file } = fixture('linux');
    if (reason === 'unavailable') storage.available = false;
    else if (reason === 'keychain-denied')
      storage.encryptString = () => {
        throw new Error('secret credentials');
      };
    else storage.backend = reason;
    const archive = one('仅运行时');
    assert.deepEqual(await save(archive, true), memory);
    assert.deepEqual(load(), { ...memory, archive });
    assert.equal(secrets.size, 0);
    assert.equal(fs.existsSync(file), false);
    assert.equal(open().load().archive, undefined);
  });
}

test('temporary keychain unavailability does not overwrite an inaccessible archive', async () => {
  const { storage, save, open, file } = fixture();
  await save(one('原始内容'), true);
  const bytes = fs.readFileSync(file);
  storage.available = false;
  const locked = open();
  assert.deepEqual(locked.load(), memory);
  assert.deepEqual(await locked.save(one('内存修改'), true), memory);
  storage.available = true;
  assert.deepEqual(await locked.save(empty, true), memory);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.deepEqual(open().load(), { ...saved, archive: one('原始内容') });
});

test('clearing a previously readable draft removes stale ciphertext after loss of keychain access', async () => {
  const { storage, save, open, file, drafts } = fixture();
  await save(one('已保存', 'sess_1'), true);
  storage.available = false;
  assert.deepEqual(await save(one('新输入', 'sess_2'), true), memory);
  assert.ok(drafts.preservesSession('sess_1'));
  assert.ok(drafts.preservesSession('sess_2'));
  assert.deepEqual(await save(empty, true), memory);
  assert.equal(drafts.preservesSession('sess_1'), false);
  assert.equal(drafts.preservesSession('sess_2'), false);
  assert.equal(fs.existsSync(file), false);
  storage.available = true;
  assert.deepEqual(open().load(), saved);
});

test('noncanonical ciphertext and invalid decrypted data are not silently recovered as empty', async () => {
  const { file, storage, open } = fixture();
  await open().save(one('旧草稿'), true);
  const encoded = JSON.parse(fs.readFileSync(file, 'utf8'));
  const invalid = storage.encryptString(JSON.stringify({ drafts: null })).toString('base64');
  for (const ciphertext of [encoded.ciphertext + '#', invalid]) {
    const data = JSON.stringify({ version: 1, ciphertext });
    fs.writeFileSync(file, data);
    const drafts = open();
    assert.equal(drafts.load().ok, false);
    assert.equal((await drafts.save(one('新草稿'), true)).ok, false);
    assert.equal(fs.readFileSync(file, 'utf8'), data);
  }
});

test('a corrupt archive requires a reported read error followed by an explicit empty flush', async () => {
  const { file, save, load, open, storage } = fixture();
  const broken = 'not valid JSON';
  fs.writeFileSync(file, broken);
  assert.equal((await save(empty, true)).ok, false);
  assert.equal(load().ok, false);
  assert.equal((await save(one('不应覆盖'), true)).ok, false);
  assert.equal((await save(empty, false)).ok, false);
  assert.equal((await save(one(' '), true)).ok, false);
  assert.equal(fs.readFileSync(file, 'utf8'), broken);
  assert.deepEqual(await save(empty, true), saved);
  assert.equal(fs.existsSync(file), false);
  await save(one('恢复后'), true);
  storage.decryptString = () => {
    throw new Error('private-path-or-key');
  };
  const another = open();
  const bytes = fs.readFileSync(file);
  const failure = another.load();
  assert.equal(failure.ok, false);
  assert.doesNotMatch(failure.error, /private-path-or-key/);
  assert.equal((await another.save(one('覆盖'), true)).ok, false);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test('a pending writer cannot replace a more recent disk revision', async () => {
  const { save, open, file, drafts } = fixture();
  await save(one('初始值'), true);
  const stale = save(one('延迟更新'));
  const fresh = open();
  await fresh.save(one('较新的档案'), true);
  const bytes = fs.readFileSync(file);
  assert.equal(drafts.flushSync().ok, false);
  assert.equal((await stale).ok, false);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.deepEqual(open().load(), { ...saved, archive: one('较新的档案') });
});

test('failed atomic replace preserves the old encrypted archive and permits retry', async () => {
  const { save, open, file, drafts } = fixture();
  await save(one('原始值'), true);
  const bytes = fs.readFileSync(file);
  const blocker = file + '.tmp.' + process.pid;
  fs.mkdirSync(blocker);
  try {
    const pending = save(one('新值'));
    assert.equal((await save(one('最新值'), true)).ok, false);
    assert.equal((await pending).ok, false);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.deepEqual(drafts.load(), { ...memory, archive: one('最新值') });
  } finally {
    fs.rmdirSync(blocker);
  }
  assert.deepEqual(drafts.flushSync(), saved);
  assert.deepEqual(open().load(), { ...saved, archive: one('最新值') });
});

// Start a new instance of both stores each time, with the same encrypted profile.
// Session creation and forks can precede the renderer's first load request.
function sessionHistory(withEncryptedLogs = false) {
  const { dir, storage } = profile();
  const file = path.join(dir, 'petpilot-data', 'workbench-drafts.json');
  const jobs = new Set();
  const restart = () => {
    const store = openStore(dir, withEncryptedLogs ? storage : undefined);
    assert.equal(store.getSettings().workspaceDir, dir);
    const drafts = new WorkbenchDrafts(file, storage, (id) => Boolean(store.getSession(id)));
    store.preserveTaskSessions((id) => jobs.has(id) || drafts.preservesSession(id));
    return { store, drafts };
  };
  return { restart, storage, jobs, file };
}

test('new sessions and forks retain both pending drafts and unconfirmed submissions past the history limit', async () => {
  const { restart, jobs, storage } = sessionHistory();
  const { store, drafts } = restart();
  const ordinary = store.createSession('可清理').id;
  const running = store.createSession('任务执行中').id;
  jobs.add(running);
  const writing = store.createSession('保留输入').id;
  const pending = store.createSession('等待回执').id;
  const archive = one('继续撰写', writing);
  archive.drafts[pending] = {
    ...compose(''),
    unconfirmed: {
      key: 'workbench:' + pending + ':action',
      requestId: randomUUID(),
      input: { sessionId: pending, prompt: '保存报告', attachments: [], mode: 'auto' }
    }
  };
  const edit = drafts.save(archive);
  for (let i = 0; i < 42; i++) store.createSession();
  assert.equal(store.getSession(ordinary), undefined);
  assert.ok(store.getSession(running));
  assert.ok(store.getSession(writing));
  assert.ok(store.getSession(pending));
  assert.equal(store.getSessions().length, 43);
  assert.deepEqual(drafts.load(), { ...saved, archive });
  assert.deepEqual(await edit, saved);

  jobs.clear();
  let decryptions = 0;
  const decrypt = storage.decryptString;
  storage.decryptString = (bytes) => {
    decryptions++;
    return decrypt(bytes);
  };
  const cold = restart();
  const fork = () => cold.store.forkSession(writing, { saveGitCheckpoint: false });
  assert.ok(fork());
  assert.equal(decryptions, 0, 'History trimming must not request the keychain');
  assert.deepEqual(cold.drafts.load(), { ...saved, archive });
  for (let i = 0; i < 42; i++) assert.ok(fork());
  assert.equal(cold.store.getSessions().length, 42);
  assert.equal(cold.store.getSession(running), undefined);
  assert.equal(decryptions, 1);
  assert.ok(cold.store.getSession(pending));
  assert.deepEqual(restart().drafts.load(), { ...saved, archive });

  const { handlers, sender } = register(cold.drafts, cold.store);
  assert.equal(handlers.get('pilot:delete-session')({}, writing), false);
  assert.equal(
    handlers.get('pilot:delete-session')({ sender, senderFrame: sender.mainFrame }, writing),
    true
  );
  assert.equal(cold.drafts.preservesSession(writing), false);
  assert.ok(cold.drafts.preservesSession(pending));
  assert.deepEqual(await cold.drafts.save(empty, true), saved);
  cold.store.createSession();
  const cleared = restart();
  assert.equal(cleared.store.getSessions().length, 40);
  assert.equal(cleared.store.getSession(writing), undefined);
  assert.equal(cleared.store.getSession(pending), undefined);
  assert.deepEqual(cleared.drafts.load(), saved);
});

for (const reason of ['locked', 'unreadable']) {
  test('history trimming protects the old encrypted session while drafts are ' + reason, async () => {
    const { restart, storage, file } = sessionHistory();
    const first = restart();
    const id = first.store.createSession().id;
    const archive = one('旧的加密草稿', id);
    assert.deepEqual(await first.drafts.save(archive, true), saved);
    const original = fs.readFileSync(file);
    const decrypt = storage.decryptString;
    if (reason === 'locked') {
      storage.available = false;
    } else {
      storage.decryptString = () => {
        throw new Error('not accessible');
      };
    }
    const next = restart();
    if (reason === 'locked') {
      assert.deepEqual(next.drafts.load(), memory);
      assert.deepEqual(await next.drafts.save(one('仅内存'), true), memory);
      assert.deepEqual(await next.drafts.save(empty, true), memory);
    } else assert.equal(next.drafts.load().ok, false);
    for (let i = 0; i < 43; i++) next.store.createSession();
    assert.deepEqual(fs.readFileSync(file), original);
    storage.available = true;
    storage.decryptString = decrypt;
    const unlocked = restart();
    assert.deepEqual(unlocked.drafts.load(), { ...saved, archive });
    unlocked.store.createSession();
    assert.equal(unlocked.store.getSessions().length, 41);
    assert.ok(unlocked.store.getSession(id));
  });
}

test('without an existing archive, cold and in-memory history still trim ordinary sessions', async () => {
  const { restart, storage } = sessionHistory();
  storage.available = false;
  const { store, drafts } = restart();
  for (let i = 0; i < 43; i++) store.createSession();
  assert.equal(store.getSessions().length, 40);
  const oldest = store.getSessions().at(-1).id;
  assert.deepEqual(await drafts.save(one('未保存', oldest), true), memory);
  store.createSession();
  assert.equal(store.getSessions().length, 41);
  assert.ok(store.getSession(oldest));
  assert.deepEqual(await drafts.save(empty, true), memory);
  store.createSession();
  assert.equal(store.getSession(oldest), undefined);
  assert.equal(store.getSessions().length, 40);
});

function historyApi({ store, drafts }) {
  const { handlers, sender } = register(drafts, store);
  const frame = { sender, senderFrame: sender.mainFrame };
  const invoke = (name, value, event = frame) => handlers.get('pilot:' + name)(event, value);
  return {
    frame,
    select: (id) => invoke('select-session', id),
    manage: (value, event) => invoke('manage-session', value, event),
    page: (cursor, event) => invoke('archived-sessions', cursor, event)
  };
}

test('the 41st chat preserves the exact first conversation and searchable text through restore and restart', async () => {
  const { restart, file } = sessionHistory();
  const first = restart();
  const api = historyApi(first);
  const session = first.store.createSession('第一条');
  const id = session.id;
  session.goal = '旧项目的目标';
  session.rollingSummary = '最早的约束条件';
  session.checkpoint = {
    assistantMessageId: 'a1',
    userMessageId: 'u1',
    checks: [],
    recentActions: [],
    actionAttempted: false
  };
  session.messages.push(
    { id: 'u1', role: 'user', content: '帮我检查表格', createdAt: 1, attachments: ['temp.xlsx'] },
    {
      id: 'a1',
      role: 'assistant',
      content: '请核对 **应收账款**',
      createdAt: 2,
      steeringNotes: [{ id: 'n1', text: '用中文', createdAt: 1 }],
      artifacts: ['final.xlsx'],
      toolCalls: [{ id: 'c', name: 'read', result: 'PRIVATE_ARCHIVE_FIXTURE:tool' }]
    }
  );
  session.terminalLogs = [{ text: 'PRIVATE_ARCHIVE_FIXTURE:terminal' }];
  session.fileDiffs = [{ id: 'f', snapshotId: 'old' }];
  first.store.upsertSession(session, true);
  const evictions = [];
  first.store.watchArchivedSessions((ids) => evictions.push(...ids));
  for (let i = 2; i <= 40; i++) first.store.createSession('第 ' + i + ' 条');
  assert.deepEqual(evictions, []);
  first.store.createSession('第 41 条');
  assert.deepEqual(evictions, [id]);
  assert.equal(first.store.getSessions().length, 40);
  assert.equal(first.store.getSession(id), undefined);
  // The workspace path may legitimately start with /private/tmp on macOS.
  const archived = await api.page();
  assert.doesNotMatch(JSON.stringify(archived), /PRIVATE_ARCHIVE_FIXTURE/);
  assert.equal(archived.sessions[0].terminalLogs?.length ?? 0, 0);
  assert.equal(archived.sessions[0].messages[1].toolCalls?.length ?? 0, 0);
  const cold = restart();
  const history = historyApi(cold);
  const {
    sessions: [found],
    next
  } = await history.page();
  assert.equal(next, undefined);
  assert.equal(found.id, id);
  assert.equal(found.goal, session.goal);
  assert.equal(found.rollingSummary, session.rollingSummary);
  assert.deepEqual(found.messages[1].steeringNotes, session.messages[1].steeringNotes);
  assert.equal(found.messages[1].content, session.messages[1].content);
  assert.equal(found.messages[0].attachments, undefined);
  assert.equal(found.messages[1].artifacts, undefined);
  assert.equal(found.checkpoint, undefined);
  assert.deepEqual(found.fileDiffs, []);
  const result = history.manage({ action: 'restore', id });
  assert.equal(result.ok, true);
  assert.equal(cold.store.getSessions().length, 40);
  assert.equal(history.manage({ action: 'restore', id }).ok, false);
  assert.equal(history.manage({ action: 'deleteArchived', id }).ok, false);
  const after = restart();
  assert.deepEqual({ ...after.store.getSession(id), updatedAt: session.updatedAt }, session);
  assert.ok(!(await after.store.archivedSessions()).sessions.some((s) => s.id === id));
  assert.equal(historyApi(after).manage({ action: 'delete', id }).ok, true);
  fs.writeFileSync(path.join(path.dirname(file), 'sessions.json'), 'partial');
  const recovered = restart();
  assert.equal(recovered.store.getSessions().length, 39);
  assert.equal(recovered.store.getSession(id), undefined);
  assert.ok(!(await recovered.store.archivedSessions()).sessions.some((s) => s.id === id));
});

test('pinning, current selection, task ownership and new drafts protect old conversations even during forks', async () => {
  const { restart, jobs } = sessionHistory();
  const initial = restart();
  const { store, drafts } = initial;
  const api = historyApi(initial);
  const pinned = store.createSession('置顶');
  const current = store.createSession('正在阅读');
  const running = store.createSession('执行中');
  const draft = store.createSession('写作中');
  jobs.add(running.id);
  assert.equal(api.manage({ action: 'pin', id: pinned.id, pinned: true }).ok, true);
  assert.equal(api.manage({ action: 'rename', id: pinned.id, title: '  手动标题  ' }).ok, true);
  assert.equal(pinned.title, '手动标题');
  assert.equal(pinned.customTitle, true);
  api.select(current.id);
  await drafts.save(one('输入待发', draft.id), true);
  for (let i = 0; i < 43; i++) assert.ok(store.forkSession(pinned.id, { saveGitCheckpoint: false }));
  assert.equal(store.getSessions().length, 44);
  assert.equal(store.getSessions().filter((s) => s.pinned).length, 1);
  for (const id of [running.id, draft.id]) assert.equal(api.manage({ action: 'archive', id }).ok, false);
  for (const id of [running.id, draft.id, current.id, pinned.id]) assert.ok(store.getSession(id));
  api.select('');
  store.createSession();
  assert.equal(store.getSession(current.id), undefined);
  const cold = restart();
  cold.drafts.load();
  assert.equal(cold.store.getSession(pinned.id).pinned, true);
  assert.equal(cold.store.getSession(pinned.id).title, '手动标题');
  assert.equal(historyApi(cold).manage({ action: 'pin', id: pinned.id, pinned: false }).ok, true);
  cold.store.createSession();
  assert.ok((await cold.store.archivedSessions()).sessions.some((s) => s.id === pinned.id));
});

test('a failed archive or live snapshot never discards a chat, even on restart', async () => {
  const { restart, file } = sessionHistory();
  const dir = path.dirname(file);
  const archiveDir = path.join(dir, 'session-archive');
  const first = restart();
  const id = first.store.createSession('先保留原会话').id;
  fs.writeFileSync(archiveDir, 'unavailable');
  for (let i = 0; i < 40; i++) first.store.createSession();
  assert.equal(first.store.getSessions().length, 41);
  assert.equal(historyApi(first).manage({ action: 'archive', id }).ok, false);
  const cold = restart();
  assert.ok(cold.store.getSession(id));
  fs.unlinkSync(archiveDir);
  const blocker = path.join(dir, 'sessions.json.tmp.' + process.pid);
  fs.mkdirSync(blocker);
  const api = historyApi(cold);
  assert.equal(api.manage({ action: 'archive', id }).ok, false);
  assert.equal(api.manage({ action: 'rename', id, title: '未写入' }).ok, false);
  assert.equal(cold.store.getSession(id).title, '先保留原会话');
  const after = restart();
  const retry = historyApi(after);
  assert.ok(after.store.getSession(id));
  assert.deepEqual((await retry.page()).sessions, [], 'overlapping copies have exactly one owner');
  fs.rmdirSync(blocker);
  assert.equal(retry.manage({ action: 'archive', id }).ok, true);
  fs.mkdirSync(blocker);
  assert.equal(retry.manage({ action: 'restore', id }).ok, false);
  assert.equal(after.store.getSession(id), undefined);
  fs.rmdirSync(blocker);
  const final = restart();
  assert.equal((await historyApi(final).page()).sessions[0].id, id);
  assert.equal(historyApi(final).manage({ action: 'restore', id }).ok, true);
  assert.equal(final.store.getSession(id).title, '先保留原会话');
});

test('archive pages survive deletion of the cursor and report individual corrupt records', async () => {
  const { restart, file } = sessionHistory();
  const first = restart();
  const api = historyApi(first);
  const ids = [];
  for (let i = 0; i < 46; i++) {
    const id = first.store.createSession('同名会话').id;
    assert.equal(api.manage({ action: 'archive', id }).ok, true);
    ids.unshift(id);
  }
  const reader = historyApi(restart());
  const start = await reader.page();
  assert.deepEqual(
    start.sessions.map((item) => item.id),
    ids.slice(0, 20)
  );
  assert.ok(start.next);
  const last = start.sessions.at(-1).id;
  assert.equal(reader.manage({ action: 'deleteArchived', id: last }).ok, true);
  const next = await reader.page(start.next);
  assert.deepEqual(
    next.sessions.map((item) => item.id),
    ids.slice(20, 40)
  );
  const dir = path.join(path.dirname(file), 'session-archive');
  const pathFor = (id) =>
    path.join(
      dir,
      fs.readdirSync(dir).find((name) => name.endsWith('-' + Buffer.from(id).toString('hex') + '.json'))
    );
  const corrupted = pathFor(ids[41]);
  const mismatched = pathFor(ids[42]);
  fs.writeFileSync(corrupted, '{oops');
  fs.copyFileSync(pathFor(ids[40]), mismatched);
  const end = await reader.page(next.next);
  assert.equal(end.next, undefined);
  assert.equal(end.unreadable, 2);
  assert.deepEqual(
    end.sessions.map((item) => item.id),
    [ids[40], ...ids.slice(43)]
  );
  for (const id of ids.slice(41, 43)) assert.equal(reader.manage({ action: 'restore', id }).ok, false);
  assert.ok(fs.existsSync(corrupted));
  assert.ok(fs.existsSync(mismatched));
  assert.equal(
    (await historyApi(restart()).page()).sessions.some((item) => item.id === last),
    false
  );
});

test('only the local workbench may page, change or restore history and unsafe inputs leave the record intact', async () => {
  const { restart } = sessionHistory();
  const live = restart();
  const id = live.store.createSession('私人会话').id;
  const api = historyApi(live);
  const { sender, senderFrame } = api.frame;
  const other = { mainFrame: { ...senderFrame } };
  for (const fake of [
    { sender: other, senderFrame: other.mainFrame },
    { sender, senderFrame: { ...senderFrame } }
  ]) {
    assert.equal(api.manage({ action: 'delete', id }, fake).ok, false);
    await assert.rejects(api.page(undefined, fake));
  }
  for (const bad of [
    undefined,
    [],
    { action: 'pin', id, pinned: 1 },
    { action: 'restore', id: '../sessions.json' },
    { action: 'rename', id, title: '  ' },
    { action: 'rename', id, title: 'a\nb' },
    { action: 'rename', id, title: 'x'.repeat(81) },
    { action: 'archive', id: '__proto__' },
    { action: 'unknown', id }
  ])
    assert.equal(api.manage(bad).ok, false);
  for (const cursor of ['../../sessions.json', {}, true, 'x'.repeat(500)])
    await assert.rejects(api.page(cursor));
  assert.equal(live.store.getSession(id).title, '私人会话');
  assert.equal(api.manage({ action: 'archive', id }).ok, true);
  const page = api.page();
  senderFrame.url = 'https://example.invalid/workbench/index.html';
  await assert.rejects(page);
  await assert.rejects(api.page());
  assert.equal(api.manage({ action: 'restore', id }).ok, false);
  assert.equal(api.manage({ action: 'deleteArchived', id }).ok, false);
  assert.equal((await historyApi(restart()).page()).sessions[0].id, id);
});

test('an old writer cannot bring back deleted chats or overwrite a restored conversation with the same id', () => {
  const live = sessionHistory().restart();
  const api = historyApi(live);
  const old = live.store.createSession('聊天 A');
  const id = old.id;
  assert.ok(api.manage({ action: 'archive', id }).ok);
  assert.throws(() => live.store.upsertSession(old, true), /会话已变更/);
  const restored = api.manage({ action: 'restore', id }).session;
  assert.ok(api.manage({ action: 'rename', id, title: '现在的标题' }).ok);
  assert.throws(() => live.store.upsertSession(old, true), /会话已变更/);
  assert.equal(live.store.getSession(id).title, '现在的标题');
  assert.ok(api.manage({ action: 'delete', id }).ok);
  assert.throws(() => live.store.upsertSession(restored, true), /会话已变更/);
  assert.equal(live.store.getSession(id), undefined);
});

test('workbench forks inherit only the selected dialogue and original constraints across restart', async () => {
  const { restart } = sessionHistory();
  const { store, drafts } = restart();
  const parent = store.createSession('库存');
  const sessionId = parent.id;
  const { handlers, sender } = register(drafts, store);
  const fork = (kind, upToMessageId) =>
    handlers.get('pilot:fork-session')(
      { sender, senderFrame: sender.mainFrame },
      { sessionId, kind, upToMessageId }
    );
  Object.assign(parent, {
    goal: '后续目标',
    rollingSummary: '后来压缩的摘要',
    compactedThroughMessageId: 'reply',
    currentCwd: path.join(parent.workspaceDir, 'later'),
    checkpoint: { assistantMessageId: 'last' },
    plan: [{ title: '后续计划', status: 'pending' }],
    tokenStats: { total: 900 },
    tabHandoffOrigin: 'https://later.invalid',
    messages: [
      {
        role: 'user',
        id: 'first',
        createdAt: 1,
        content: '展开后的正文',
        originalPrompt: '统计 @记录',
        inputContext: { mode: 'chat', goal: '原要求' },
        attachments: ['记录'],
        executionId: 'job'
      },
      {
        role: 'assistant',
        id: 'reply',
        createdAt: 2,
        content: '请核对',
        executionId: 'job',
        runStatus: 'answered',
        toolCalls: [{ id: 'written' }],
        artifacts: ['清单'],
        quickActions: [{ kind: 'approve_plan' }],
        usage: { total: 100 }
      },
      {
        role: 'user',
        id: 'second',
        createdAt: 3,
        content: '价格',
        inputContext: { mode: 'plan', goal: '当时的要求' }
      },
      { role: 'assistant', id: 'last', createdAt: 4, content: '稍后的结论' }
    ]
  });
  store.upsertSession(parent, true);
  await drafts.save(one('未发送的内容', sessionId), true);
  const initial = structuredClone(parent);
  const emptyBranch = fork('edit', 'first');
  assert.equal(emptyBranch.messages.length, 0);
  assert.equal(emptyBranch.goal, '原要求');
  const edit = fork('edit', 'second');
  assert.equal(edit.goal, '当时的要求');
  const reply = fork('reply', 'reply');
  assert.equal(reply.goal, '原要求');
  assert.deepEqual(parent, initial);
  const cold = restart();
  for (const result of [edit, reply]) {
    const child = cold.store.getSession(result.id);
    assert.equal(child.forkedFrom.sessionId, sessionId);
    assert.equal(child.currentCwd, parent.workspaceDir);
    assert.equal(child.messages.length, 2);
    assert.equal(child.messages[0].originalPrompt, '统计 @记录');
    assert.deepEqual(child.messages[0].attachments, ['记录']);
    assert.deepEqual(child.messages[1].artifacts, ['清单']);
    for (const [index, message] of child.messages.entries()) {
      assert.equal(message.inherited, true);
      assert.notEqual(message.id, parent.messages[index].id);
      for (const key of ['executionId', 'quickActions', 'toolCalls', 'usage'])
        assert.equal(message[key], undefined);
    }
    for (const key of [
      'checkpoint',
      'plan',
      'tabHandoffOrigin',
      'tokenStats',
      'rollingSummary',
      'compactedThroughMessageId'
    ])
      assert.equal(child[key], undefined);
  }
  assert.equal(cold.drafts.load().archive.drafts[sessionId].prompt, '未发送的内容');
  assert.equal(cold.store.getSession(sessionId).messages[1].quickActions[0].kind, 'approve_plan');
});

test('a branch requires a trusted frame, an unambiguous anchor, and the right message kind', () => {
  const { store, drafts } = sessionHistory().restart();
  const { handlers, sender } = register(drafts, store);
  const parent = store.createSession('分支校验');
  const sessionId = parent.id;
  parent.messages = [
    { role: 'user', id: 'user', content: '请解释', createdAt: 1 },
    { role: 'assistant', id: 'live', content: '回复中', runStatus: 'running', createdAt: 2 },
    { role: 'user', id: 'auto', content: '系统事件', sourceContext: '事件', createdAt: 3 }
  ];
  const frame = { sender, senderFrame: sender.mainFrame };
  const fork = (options, event = frame) =>
    handlers.get('pilot:fork-session')(event, { sessionId, kind: 'edit', upToMessageId: 'user', ...options });
  assert.throws(() => fork({}, { ...frame, senderFrame: { ...sender.mainFrame } }));
  for (const options of [
    { sessionId: 'missing' },
    { sessionId: '__proto__' },
    { kind: 'unexpected' },
    { kind: 'reply' },
    { upToMessageId: undefined },
    { upToMessageId: 'deleted' },
    { upToMessageId: 'auto' },
    { upToMessageId: 'live', kind: 'reply' },
    { saveGitCheckpoint: true }
  ])
    assert.throws(() => fork(options));
  parent.messages.push({ ...parent.messages[0] });
  assert.throws(() => fork({}));
  assert.equal(store.getSessions().length, 1);
});

test('review comments bind each saved file, session and assistant turn and reject replaced files', () => {
  const { isFileReview } = require(bundle);
  const { restart } = sessionHistory();
  const { store } = restart();
  const session = store.createSession('核对任务');
  const filePath = path.join(session.workspaceDir, '代码', '入口 文件.ts');
  fs.mkdirSync(path.dirname(filePath));
  const snapshot = store.createFileSnapshot(filePath);
  const code = 'export const value = 1;\n';
  fs.writeFileSync(filePath, code);
  const change = store.finishFileSnapshot(snapshot, { filePath, operation: 'write' });
  session.fileDiffs.push(change);
  const review = () => store.reviewFileChange(session.id, change.id);
  assert.equal(review().commentRevision, undefined);
  const owner = { id: randomUUID(), role: 'assistant', content: '已修改', createdAt: Date.now() };
  change.messageId = owner.id;
  const invalid = [[], [owner, { ...owner }], [{ ...owner, inherited: true }], [{ ...owner, role: 'user' }]];
  for (const messages of invalid) {
    session.messages = messages;
    assert.equal(review().commentRevision, undefined);
  }
  session.messages = [owner];
  session.fileDiffs.push({ ...change });
  assert.throws(review);
  session.fileDiffs.pop();

  const first = review();
  assert.ok(isFileReview(first));
  assert.equal(first.commentPath, '代码/入口 文件.ts');
  assert.match(first.commentRevision, /^[a-f0-9]{64}$/);
  assert.equal(first.blocks, undefined);
  for (const fields of [
    { commentPath: undefined },
    { commentPath: '../other.ts' },
    { commentRevision: undefined },
    { commentRevision: 'bogus' },
    { truncated: true }
  ])
    assert.equal(isFileReview({ ...first, ...fields }), false);
  store.upsertSession(session, true);
  assert.equal(
    restart().store.reviewFileChange(session.id, change.id).commentRevision,
    first.commentRevision
  );
  const other = store.createSession();
  other.messages = [owner];
  other.fileDiffs = [change];
  assert.notEqual(store.reviewFileChange(other.id, change.id).commentRevision, first.commentRevision);
  const past = new Date(2001, 0, 1);
  fs.utimesSync(filePath, past, past);
  assert.notEqual(review().commentRevision, first.commentRevision);
  fs.renameSync(filePath, filePath + '.old');
  fs.writeFileSync(filePath, code);
  assert.equal(review().commentRevision, undefined);
  assert.deepEqual(review().lines, first.lines);
});

function fileTimes(filePath) {
  const { mtimeNs, ctimeNs } = fs.statSync(filePath, { bigint: true });
  return { mtimeNs: String(mtimeNs), ctimeNs: String(ctimeNs) };
}

function savedReviewWrites({ newFile = false } = {}) {
  const { ReviewComments } = require(bundle);
  const { restart } = sessionHistory();
  const { store } = restart();
  const session = store.createSession('批注续跑');
  const filePath = path.join(session.workspaceDir, '稿件.txt');
  const original = '初稿\r\n保留末行';
  const current = '终稿\r\n保留末行';
  if (!newFile) fs.writeFileSync(filePath, '旧稿\r\n保留末行');
  function write(messageId, content) {
    const snapshot = store.createFileSnapshot(filePath);
    fs.writeFileSync(filePath, content);
    const operation = snapshot.existedBefore ? 'edit' : 'write';
    const diff = store.finishFileSnapshot(snapshot, { filePath, operation });
    diff.messageId = messageId;
    session.fileDiffs.unshift(diff);
    return diff;
  }
  const owner = { id: randomUUID(), role: 'assistant', content: '已起草', createdAt: Date.now() };
  session.messages.push(owner);
  const source = write(owner.id, original);
  const sourceStamp = fileTimes(filePath);
  const preview = store.reviewFileChange(session.id, source.id);
  const lineIndex = preview.lines.findIndex((row) => row.kind === 'add');
  const quote = {
    kind: 'review',
    id: randomUUID(),
    sessionId: session.id,
    messageId: owner.id,
    diffId: source.id,
    revision: preview.commentRevision,
    path: preview.commentPath,
    side: 'add',
    lineIndex,
    line: preview.lines[lineIndex].newLine,
    comment: '改成终稿'
  };
  const executionId = randomUUID();
  const user = {
    id: randomUUID(),
    role: 'user',
    content: '请按批注修改',
    createdAt: Date.now(),
    executionId,
    sourceQuotes: [quote]
  };
  const reply = {
    id: randomUUID(),
    role: 'assistant',
    content: '已修改',
    createdAt: Date.now(),
    executionId
  };
  session.messages.push(user, reply);
  const comments = new ReviewComments(store, user.content);
  comments.bind(session, user);
  assert.equal(comments.excerpt(session, quote).text, '初稿');
  for (const content of ['二稿\r\n保留末行', current]) {
    comments.prepare([{ path: filePath, content }]);
    comments.record(write(reply.id, content));
  }
  session.checkpoint = {
    userMessageId: user.id,
    assistantMessageId: reply.id,
    checks: [],
    actionAttempted: true,
    recentActions: [],
    reviewProgress: comments.progress
  };
  store.upsertSession(session, true);
  function reopen() {
    const cold = restart().store;
    const saved = cold.getSession(session.id);
    const { userMessageId, reviewProgress } = saved.checkpoint;
    const [receipt] = reviewProgress.files;
    const restore = () => cold.restoreReviewFile(saved.id, userMessageId, receipt);
    return { cold, saved, receipt, restore };
  }
  return { filePath, original, current, sourceStamp, preview, quote, reopen };
}

test('review recovery reads the original preview and exact before and after bytes across two writes and restart', () => {
  const { captureFileVersion } = require(bundle);
  const { filePath, original, current, sourceStamp, preview, quote, reopen } = savedReviewWrites();
  const { cold, saved, receipt, restore } = reopen();
  const [last, first, source] = saved.fileDiffs;
  assert.deepEqual(saved.messages[1].sourceQuotes, [quote]);
  assert.deepEqual(receipt, {
    diffId: source.id,
    revision: preview.commentRevision,
    sourceStamp,
    writes: [first.id, last.id],
    resultStamp: fileTimes(filePath)
  });
  const result = restore();
  assert.deepEqual(result.review.lines, preview.lines);
  assert.equal(result.review.commentPath, preview.commentPath);
  assert.equal(result.review.commentRevision, preview.commentRevision);
  assert.deepEqual(result.original, Buffer.from(original));
  assert.deepEqual(result.current, Buffer.from(current));
  assert.deepEqual(result.version, captureFileVersion(filePath));
  assert.equal(cold.reviewFileChange(saved.id, source.id).commentRevision, undefined);
  assert.equal(fs.readFileSync(filePath, 'utf8'), current);
});

test('review recovery rejects changed receipts, broken history and a persisted undo', () => {
  const { reopen, filePath } = savedReviewWrites({ newFile: true });
  const { cold, saved, receipt, restore } = reopen();
  const [first, last] = receipt.writes;
  assert.deepEqual(restore().current, fs.readFileSync(filePath));
  for (const fields of [
    { revision: '0'.repeat(64) },
    { sourceStamp: { ...receipt.sourceStamp, mtimeNs: '0' } },
    { resultStamp: { ...receipt.resultStamp, ctimeNs: '0' } },
    { resultStamp: { ...receipt.resultStamp, mtimeNs: '0' } },
    { writes: [first] },
    { writes: [last] },
    { writes: [last, first] },
    { writes: [first, first, last] }
  ]) {
    const invalid = { ...receipt, ...fields };
    assert.throws(
      () => cold.restoreReviewFile(saved.id, saved.checkpoint.userMessageId, invalid),
      /批注/,
      JSON.stringify(fields)
    );
  }
  const [secondWrite, firstWrite, source] = saved.fileDiffs;
  const broken = structuredClone(firstWrite);
  broken.review.result.digest = secondWrite.review.result.digest;
  const histories = {
    reordered: [firstWrite, secondWrite, source],
    discontinuous: [secondWrite, broken, source],
    reverted: [secondWrite, { ...firstWrite, reverted: true }, source],
    partialUndo: [{ ...secondWrite, revertedBlocks: ['block'] }, firstWrite, source],
    changedSelection: [secondWrite, firstWrite, { ...source, selectionVersion: 1 }]
  };
  for (const [reason, diffs] of Object.entries(histories)) {
    saved.fileDiffs = diffs;
    assert.throws(restore, /批注/, reason);
  }
  saved.fileDiffs = [secondWrite, firstWrite, source];
  assert.equal(cold.revertFileSnapshot(saved.id, last).ok, true);
  assert.throws(reopen().restore, /批注/);
  assert.equal(fs.readFileSync(filePath, 'utf8'), '二稿\r\n保留末行');
});

test('review recovery requires the original local user, matching quote and task for each write', () => {
  const { reopen, filePath, current, quote } = savedReviewWrites();
  const { cold, saved, receipt, restore } = reopen();
  const [owner, user, reply] = saved.messages;
  const turns = {
    duplicate: [owner, user, reply, user],
    inherited: [owner, { ...user, inherited: true }, reply],
    missingQuote: [owner, { ...user, sourceQuotes: [] }, reply],
    anotherDiff: [owner, { ...user, sourceQuotes: [{ ...quote, diffId: randomUUID() }] }, reply],
    wrongAuthor: [owner, { ...user, sourceQuotes: [{ ...quote, messageId: reply.id }] }, reply],
    wrongLine: [owner, { ...user, sourceQuotes: [{ ...quote, line: quote.line + 1 }] }, reply],
    staleQuote: [owner, { ...user, sourceQuotes: [{ ...quote, revision: '0'.repeat(64) }] }, reply],
    wrongRole: [owner, user, { ...reply, role: 'user' }],
    anotherExecution: [owner, user, { ...reply, executionId: randomUUID() }],
    anotherOrigin: [owner, user, { ...reply, taskOriginId: randomUUID() }]
  };
  for (const [reason, messages] of Object.entries(turns)) {
    saved.messages = messages;
    assert.throws(restore, /批注/, reason);
  }
  const otherUser = { ...user, id: randomUUID(), executionId: randomUUID() };
  const otherReply = { ...reply, id: randomUUID(), executionId: otherUser.executionId };
  saved.messages = [owner, user, reply, otherUser, otherReply];
  assert.throws(() => cold.restoreReviewFile(saved.id, otherUser.id, receipt), /批注/);
  saved.fileDiffs.splice(1, 0, { ...saved.fileDiffs[1], id: randomUUID(), messageId: otherReply.id });
  assert.throws(restore, /批注/);
  saved.fileDiffs.splice(1, 1);
  saved.fileDiffs[0].messageId = otherReply.id;
  assert.throws(restore, /批注/);
  otherReply.taskOriginId = user.id;
  assert.deepEqual(restore().current, Buffer.from(current));
  assert.equal(fs.readFileSync(filePath, 'utf8'), current);
});

test('review recovery detects modified snapshots, touched files and replacements with identical bytes', () => {
  const { filePath, current, reopen } = savedReviewWrites();
  const { saved, receipt, restore } = reopen();
  for (const { review } of saved.fileDiffs) {
    for (const { realPath } of [review.backup, review.preview]) {
      const bytes = fs.readFileSync(realPath);
      fs.appendFileSync(realPath, ' ');
      assert.throws(restore, Error, realPath);
      fs.writeFileSync(realPath, bytes);
      assert.deepEqual(restore().current, Buffer.from(current));
    }
  }
  const future = new Date(Date.now() + 60_000);
  fs.utimesSync(filePath, future, future);
  assert.throws(restore, /批注/);
  // Supply the new times to isolate the digest and file identity checks.
  fs.writeFileSync(filePath, '手稿\r\n保留末行');
  receipt.resultStamp = fileTimes(filePath);
  assert.throws(restore);
  assert.equal(fs.readFileSync(filePath, 'utf8'), '手稿\r\n保留末行');
  fs.writeFileSync(filePath, current);
  receipt.resultStamp = fileTimes(filePath);
  assert.deepEqual(restore().current, Buffer.from(current));
  fs.renameSync(filePath, filePath + '.old');
  fs.writeFileSync(filePath, current);
  receipt.resultStamp = fileTimes(filePath);
  assert.throws(restore);
  assert.equal(fs.readFileSync(filePath, 'utf8'), current);
});

test('review comments exclude private, incomplete, aliased and untrusted previews', () => {
  const { captureFileVersion } = require(bundle);
  const { store } = sessionHistory().restart();
  const session = store.createSession('工作区范围');
  const root = session.workspaceDir;
  const owner = { id: randomUUID(), role: 'assistant', content: '已生成', createdAt: Date.now() };
  session.messages.push(owner);
  const create = (filePath, text = 'ok\n') => {
    const snapshot = store.createFileSnapshot(filePath);
    fs.writeFileSync(filePath, text);
    const change = store.finishFileSnapshot(snapshot, { filePath, operation: 'write' });
    change.messageId = owner.id;
    session.fileDiffs.push(change);
    return change;
  };
  const review = (change) => store.reviewFileChange(session.id, change.id);
  const other = profile().dir;
  const link = path.join(root, 'link');
  fs.symlinkSync(other, link, process.platform === 'win32' ? 'junction' : 'dir');
  for (const change of [
    create(path.join(other, 'outside.ts')),
    create(path.join(link, 'alias.ts')),
    create(path.join(root, '.env')),
    create(path.join(root, 'secrets.txt')),
    create(path.join(root, 'private.key')),
    create(path.join(root, 'binary.txt'), Buffer.from([0xff])),
    create(path.join(root, 'long.ts'), 'x'.repeat(5000))
  ]) {
    const value = review(change);
    assert.ok(value.canRevert, change.filePath);
    assert.equal(value.commentRevision, undefined, change.filePath);
    assert.equal(value.commentPath, undefined, change.filePath);
  }

  const change = create(path.join(root, 'entry.ts'));
  const preview = change.review.preview.realPath;
  const injected = { ...review(change), commentRevision: 'a'.repeat(64) };
  fs.writeFileSync(preview, JSON.stringify(injected));
  change.review.preview = captureFileVersion(preview);
  assert.equal(review(change).commentRevision, undefined);
  assert.deepEqual(review(change).lines, []);
});

test('review is tied to one session, detects changes after confirmation and survives archive and restart', () => {
  const { restart } = sessionHistory();
  const { store } = restart();
  const parent = store.createSession('编辑');
  const sessionId = parent.id;
  const other = store.createSession('无关');
  const filePath = path.join(parent.workspaceDir, '稿件.txt');
  const prefix = '内容原样保留\r\n'.repeat(350);
  fs.writeFileSync(filePath, prefix + '旧内容');
  const snap = store.createFileSnapshot(filePath);
  fs.writeFileSync(filePath, prefix + '新内容');
  const change = store.finishFileSnapshot(snap, { filePath, operation: 'edit' });
  change.messageId = 'edit';
  parent.messages.push({ id: 'edit', role: 'assistant', content: '已编辑', createdAt: Date.now() });
  const query = { sessionId, diffId: change.id };
  parent.fileDiffs.push(change);
  store.upsertSession(parent, true);
  store.manageSession({ action: 'archive', id: sessionId });
  const cold = restart();
  cold.store.manageSession({ action: 'restore', id: sessionId });
  let busy = false;
  const { handlers, sender } = register(cold.drafts, cold.store, () => busy);
  const frame = { sender, senderFrame: sender.mainFrame };
  const review = handlers.get('pilot:review-file-change');
  const revert = handlers.get('pilot:revert-snapshot');
  const invalid = { sender, senderFrame: { ...sender.mainFrame } };
  assert.throws(() => review(invalid, query));
  assert.throws(() => revert(invalid, query));
  assert.throws(() => review(frame, { ...query, diffId: '../x' }));
  assert.throws(() => review(frame, { ...query, sessionId: other.id }));
  assert.equal(revert(frame, { ...query, sessionId: other.id }).ok, false);
  const before = review(frame, query);
  assert.equal(before.canRevert, true);
  assert.equal(before.commentPath, '稿件.txt');
  assert.match(before.commentRevision, /^[a-f0-9]{64}$/);
  assert.deepEqual(
    before.lines.find((l) => l.kind === 'add'),
    { kind: 'add', newLine: 351, text: '新内容' }
  );
  assert.equal(before.additions, 1);
  assert.equal(before.deletions, 1);
  busy = true;
  assert.equal(review(frame, query).canRevert, false);
  assert.equal(review(frame, query).commentRevision, before.commentRevision);
  assert.equal(revert(frame, query).ok, false);
  busy = false;
  fs.appendFileSync(filePath, '人工修改');
  assert.equal(revert(frame, query).ok, false);
  assert.equal(fs.readFileSync(filePath, 'utf8'), prefix + '新内容人工修改');
  const stale = review(frame, query);
  assert.deepEqual(stale.lines, before.lines);
  assert.equal(stale.canRevert, false);
  assert.equal(stale.commentRevision, undefined);
  fs.writeFileSync(filePath, prefix + '新内容');
  assert.equal(revert(frame, query).ok, true);
  assert.equal(review(frame, query).commentRevision, undefined);
  assert.equal(fs.readFileSync(filePath, 'utf8'), prefix + '旧内容');
  assert.equal(revert(frame, query).ok, false);
  assert.equal(restart().store.getSession(sessionId).fileDiffs[0].reverted, true);
  const preview = change.review.preview.realPath;
  assert.ok(fs.existsSync(preview));
  cold.store.deleteSession(sessionId);
  assert.equal(fs.existsSync(preview), false);
});

test('partial undo only accepts current workbench selections and survives archive, restart and a second view', () => {
  const { restart } = sessionHistory();
  const { store, drafts } = restart();
  const session = store.createSession('审阅');
  const sessionId = session.id;
  const filePath = path.join(session.workspaceDir, '选择.txt');
  const before = '开头\n原始\n之间\n原文\n末尾\n';
  const after = '开头\n修改\n之间\n新版\n末尾\n';
  fs.writeFileSync(filePath, before);
  const snapshot = store.createFileSnapshot(filePath);
  fs.writeFileSync(filePath, after);
  const change = store.finishFileSnapshot(snapshot, { filePath, operation: 'edit' });
  change.messageId = 'partial';
  session.messages.push({ id: 'partial', role: 'assistant', content: '已修改', createdAt: Date.now() });
  session.fileDiffs.push(change);
  store.upsertSession(session, true);
  const target = { sessionId, diffId: change.id };
  let busy = false;
  const { handlers, sender } = register(drafts, store, () => busy);
  const frame = { sender, senderFrame: sender.mainFrame };
  const preview = () => handlers.get('pilot:review-file-change')(frame, target);
  const edit = handlers.get('pilot:apply-change-selection');
  const revert = handlers.get('pilot:revert-snapshot');
  const first = preview();
  assert.ok(first.commentRevision);
  assert.equal(first.blocks.length, 2);
  assert.equal('edits' in first, false);
  const choose = (review, direction) => ({
    ...target,
    selection: {
      revision: review.revision,
      blockIds: [review.blocks[1].id],
      direction
    }
  });
  const request = choose(first, 'undo');
  assert.throws(() => edit({ ...frame, senderFrame: {} }, request));
  assert.throws(() => edit(frame, target));
  assert.throws(() => revert(frame, request));
  assert.equal(edit(frame, { ...request, sessionId: store.createSession('其他').id }).ok, false);
  busy = true;
  assert.equal(preview().revision, undefined);
  assert.equal(edit(frame, request).ok, false);
  assert.equal(fs.readFileSync(filePath, 'utf8'), after);
  busy = false;
  assert.ok(edit(frame, request).ok);
  assert.equal(edit(frame, request).ok, false);
  assert.equal(revert(frame, target).ok, false);
  assert.equal(fs.readFileSync(filePath, 'utf8'), after.replace('新版', '原文'));
  store.manageSession({ action: 'archive', id: sessionId });
  const cold = restart();
  cold.store.manageSession({ action: 'restore', id: sessionId });
  const other = register(cold.drafts, cold.store);
  const tab = { sender: other.sender, senderFrame: other.sender.mainFrame };
  const review = () => other.handlers.get('pilot:review-file-change')(tab, target);
  const partial = review();
  assert.equal(partial.commentRevision, undefined);
  assert.deepEqual(
    partial.blocks.map((row) => row.state),
    ['active', 'reverted']
  );
  assert.ok(other.handlers.get('pilot:apply-change-selection')(tab, choose(partial, 'redo')).ok);
  assert.equal(review().commentRevision, undefined);
  assert.equal(fs.readFileSync(filePath, 'utf8'), after);
  assert.equal(other.handlers.get('pilot:apply-change-selection')(tab, request).ok, false);
  assert.ok(other.handlers.get('pilot:revert-snapshot')(tab, target).ok);
  assert.equal(fs.readFileSync(filePath, 'utf8'), before);
  const whole = review();
  assert.ok(whole.blocks.every((row) => row.state === 'reverted'));
  assert.ok(other.handlers.get('pilot:apply-change-selection')(tab, choose(whole, 'redo')).ok);
  assert.equal(fs.readFileSync(filePath, 'utf8'), before.replace('原文', '新版'));
});

test('deletion and move recovery never overwrite a recreated path, and legacy or corrupt backups fail closed', () => {
  const { store } = sessionHistory().restart();
  const session = store.createSession();
  const file = path.join(session.workspaceDir, '原稿');
  const moved = path.join(session.workspaceDir, '新版');
  const undo = (record) => store.revertFileSnapshot(session.id, record.id).ok;
  fs.writeFileSync(file, 'original');
  const snap = store.createFileSnapshot(file);
  fs.renameSync(file, moved);
  fs.writeFileSync(moved, 'revised');
  const move = store.finishFileSnapshot(snap, { operation: 'move', filePath: moved, previousPath: file });
  session.fileDiffs.push(move);
  fs.writeFileSync(file, 'another');
  assert.equal(undo(move), false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'another');
  assert.equal(fs.readFileSync(moved, 'utf8'), 'revised');
  fs.unlinkSync(file);
  assert.equal(undo(move), true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  assert.equal(fs.existsSync(moved), false);
  const removed = store.createFileSnapshot(file);
  fs.unlinkSync(file);
  const deletion = store.finishFileSnapshot(removed, { operation: 'delete', filePath: file });
  session.fileDiffs.push(deletion);
  fs.writeFileSync(file, 'preserve');
  assert.equal(undo(deletion), false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'preserve');
  fs.unlinkSync(file);
  assert.equal(undo(deletion), true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  const edited = store.createFileSnapshot(file);
  fs.writeFileSync(file, 'changed');
  const change = store.finishFileSnapshot(edited, { operation: 'edit', filePath: file });
  session.fileDiffs.push(change, { id: 'legacy', snapshotId: 'old', existedBefore: false, filePath: file });
  fs.writeFileSync(change.review.backup.realPath, 'unexpected');
  assert.equal(undo(change), false);
  assert.equal(undo({ id: 'legacy' }), false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'changed');
});

test('manual patch review binds the exact proposed text and directory, and cannot apply twice', () => {
  const { store } = sessionHistory().restart();
  const session = store.createSession();
  const patchText =
    '*** Begin Patch\n*** Add File: added.txt\n+created\n*** Add File: skip.txt\n+skipped\n*** End Patch';
  session.messages.push({
    id: 'proposal',
    createdAt: 1,
    role: 'assistant',
    content: '建议如下\n' + patchText,
    runStatus: 'answered'
  });
  const input = {
    patchText,
    cwd: session.workspaceDir,
    sessionId: session.id,
    messageId: 'proposal',
    decisions: { 'hunk-1': { action: 'accept' }, 'hunk-2': { action: 'reject' } }
  };
  const apply = (changes = {}, busy = false) =>
    applyProposedPatch(
      store,
      { ...input, ...changes },
      () => busy,
      () => {}
    );
  assert.throws(() => apply({}, true));
  assert.throws(() => apply({ cwd: path.dirname(input.cwd) }));
  assert.throws(() => apply({ messageId: 'absent' }));
  assert.throws(() => apply({ patchText: patchText.replace('added', 'another') }));
  assert.throws(() => apply({ decisions: { 'hunk-1': { action: 'anything' } } }));
  assert.equal(apply({ dryRun: true }).ok, true);
  const file = path.join(input.cwd, 'added.txt');
  assert.equal(fs.existsSync(file), false);
  assert.equal(session.fileDiffs.length, 0);
  const result = apply();
  assert.equal(result.ok, true, result.summary);
  assert.equal(session.fileDiffs.length, 1);
  assert.equal(session.fileDiffs[0].messageId, 'proposal');
  assert.equal(store.reviewFileChange(session.id, session.fileDiffs[0].id).commentPath, 'added.txt');
  assert.ok(fs.existsSync(file));
  assert.equal(fs.existsSync(path.join(input.cwd, 'skip.txt')), false);
  assert.throws(() => apply());
  assert.ok(store.revertFileSnapshot(session.id, session.fileDiffs[0].id).ok);
  assert.equal(fs.existsSync(file), false);
  assert.throws(() => apply());
});

test('preview bounds affect display only and report omitted content', () => {
  const added = reviewLines(Buffer.alloc(0), Buffer.from('line\n'.repeat(1100)));
  assert.equal(added.truncated, true);
  assert.equal(added.additions, 1100);
  assert.ok(added.lines.length <= 1000);
  const binary = reviewLines(Buffer.from([0xff]), Buffer.alloc(0));
  assert.equal(binary.truncated, true);
  assert.equal(binary.lines.length, 0);
  const long = reviewLines(Buffer.alloc(0), Buffer.from('a'.repeat(9000)));
  assert.ok(long.truncated && long.lines[0].text.length < 9000);
});

test('the live approval preview is bound to the pending patch, is read only and cannot submit', () => {
  const { store } = sessionHistory().restart();
  const session = store.createSession();
  const patchText = '*** Begin Patch\n*** Add File: test.txt\n+hello\n*** End Patch';
  const pending = { id: 'original', sessionId: session.id, patchText, toolName: 'apply_patch' };
  const preview = (options = {}) =>
    applyProposedPatch(
      store,
      {
        approvalId: 'original',
        patchText,
        cwd: session.workspaceDir,
        dryRun: true,
        decisions: { 'hunk-1': { action: 'accept' } },
        ...options
      },
      () => true,
      () => assert.fail('unexpected write'),
      pending
    );
  assert.equal(preview().ok, true);
  assert.throws(() => preview({ dryRun: false }));
  assert.throws(() => preview({ approvalId: 'changed' }));
  assert.throws(() => preview({ patchText: patchText.replace('hello', 'changed') }));
  assert.throws(() => preview({ cwd: path.dirname(session.workspaceDir) }));
  assert.equal(session.fileDiffs.length, 0);
  assert.equal(fs.existsSync(path.join(session.workspaceDir, 'test.txt')), false);
});

test('source preview resolves a saved turn only in the trusted workbench frame without taking paths', () => {
  const { store, drafts } = sessionHistory().restart();
  const session = store.createSession('只读文件位置');
  const sources = new (require(bundle).TurnSources)(session.workspaceDir);
  const file = path.join(session.workspaceDir, 'example.ts');
  fs.writeFileSync(file, 'export const n = 1;');
  sources.read(file);
  const content = '`example.ts:1`';
  const refs = sources.references(content, session.workspaceDir);
  const messageId = randomUUID();
  session.messages.push({
    role: 'assistant',
    id: messageId,
    content,
    createdAt: Date.now(),
    sourceReferences: refs
  });
  store.upsertSession(session);
  const { handlers, sender } = register(drafts, store);
  const frame = { sender, senderFrame: sender.mainFrame };
  const request = { sessionId: session.id, messageId, referenceId: refs[0].id };
  const preview = handlers.get('pilot:preview-source');
  const reveal = handlers.get('pilot:reveal-source');
  assert.deepEqual(preview(frame, request).lines, ['export const n = 1;']);
  for (const fn of [preview, reveal]) {
    assert.equal(fn({ ...frame, senderFrame: { ...sender.mainFrame } }, request).ok, false);
    assert.equal(fn(frame, { ...request, path: file }).ok, false);
    assert.equal(fn(frame, { ...request, referenceId: randomUUID() }).ok, false);
    assert.equal(fn(frame, { ...request, line: 0 }).ok, false);
  }
  fs.writeFileSync(file, 'export const n = 2;');
  assert.equal(preview(frame, request).ok, false);
  assert.equal(reveal(frame, request).ok, false);
});

function detailedFixture(store, id = randomUUID()) {
  const session = store.createSession('保留输出');
  const messageId = randomUUID();
  session.messages.push({
    role: 'assistant',
    id: messageId,
    createdAt: 1,
    content: 'done',
    toolCalls: [{ id: 'step', name: 'run_shell', status: 'done' }]
  });
  const log = {
    id,
    messageId,
    toolId: 'step',
    toolIndex: 0,
    command: 'node report.cjs',
    timestamp: 120,
    cwd: session.workspaceDir,
    exitCode: 13,
    output: 'BEGIN\n…\nEND',
    durationMs: 13
  };
  session.terminalLogs = [log];
  const target = { sessionId: session.id, messageId, logId: id };
  const middle = '第 2 条 🎯 记录';
  const detail =
    'BEGIN\n' + '🧭'.repeat(5400) + '\nDO_NOT_FORWARD\n' + middle + '\npassword=never_written_here\nEND\n';
  store.terminalDetails.retain(session, log, { text: detail, truncated: false });
  assert.ok(log.detail);
  store.upsertSession(session, true);
  const read = () => store.terminalDetails.read(session, target);
  return { session, log, target, read, middle };
}

test('only the original workbench may load retained output, including across reload and archival', () => {
  const { restart, file } = sessionHistory(true);
  const { store } = restart();
  const { session, log, target, middle, read } = detailedFixture(store);
  assert.equal(log.detail.temporary, undefined);
  assert.ok(read().text.includes(middle));
  assert.match(read().text, /password=\[REDACTED\]/);
  assert.doesNotMatch(read().text, /never_written_here/);
  assert.doesNotMatch(JSON.stringify(session), /DO_NOT_FORWARD|never_written_here/);
  const dir = path.dirname(file);
  const area = path.join(dir, 'terminal-details');
  const [name] = fs.readdirSync(area);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'sessions.json'), 'utf8'), /DO_NOT_FORWARD/);
  assert.doesNotMatch(fs.readFileSync(path.join(area, name), 'utf8'), /DO_NOT_FORWARD|never_written_here/);
  const cold = restart();
  const { handlers, sender } = register(cold.drafts, cold.store);
  const frame = { sender, senderFrame: sender.mainFrame };
  const preview = handlers.get('pilot:read-terminal-detail');
  assert.deepEqual(preview(frame, target), { ok: true, ...read() });
  assert.equal(preview({ ...frame, senderFrame: { ...sender.mainFrame } }, target).ok, false);
  for (const patch of [
    { sessionId: randomUUID() },
    { logId: randomUUID() },
    { messageId: randomUUID() },
    { file: name },
    { text: middle },
    { logId: '../sessions.json' }
  ]) {
    assert.equal(preview(frame, { ...target, ...patch }).ok, false);
  }
  cold.store.manageSession({ action: 'archive', id: session.id });
  assert.equal(preview(frame, target).ok, false);
  cold.store.manageSession({ action: 'restore', id: session.id });
  assert.deepEqual(preview(frame, target), { ok: true, ...read() });
  cold.store.manageSession({ action: 'archive', id: session.id });
  cold.store.manageSession({ action: 'deleteArchived', id: session.id });
  assert.deepEqual(fs.readdirSync(area), []);
});

test('detail references bind to the exact session and receipt, never substituted by shorter output or other ciphertext', () => {
  const { sourceQuoteContext, terminalQuoteProof, checkRequestProblem, parseSourceQuotes } = require(bundle);
  const { restart, file } = sessionHistory(true);
  const { store } = restart();
  const { session, log, target, read, middle } = detailedFixture(store);
  const value = read().text;
  const start = value.indexOf(middle);
  const range = { ...target, start, end: start + middle.length, detail: true };
  const proof = terminalQuoteProof(session, range, value);
  const quote = {
    ...range,
    id: randomUUID(),
    kind: 'terminal',
    digest: createHash('sha256').update(proof.payload).digest('hex')
  };
  const request = { mode: 'chat', prompt: '解释这条输出', sourceQuotes: [quote] };
  const context = () => sourceQuoteContext(session, [quote], undefined, store.terminalDetails);
  assert.equal(checkRequestProblem(session, request, store.terminalDetails), undefined);
  assert.ok(context().includes(middle));
  assert.doesNotMatch(context(), /DO_NOT_FORWARD|never_written_here|BEGIN|password/);
  assert.throws(() => sourceQuoteContext(session, [quote]));
  const forged = parseSourceQuotes([{ ...quote, followUp: true }], session.id);
  assert.ok(checkRequestProblem(session, { ...request, sourceQuotes: forged }, store.terminalDetails));
  assert.throws(() => sourceQuoteContext(session, forged, undefined, store.terminalDetails));
  assert.throws(() => parseSourceQuotes([{ ...quote, followUp: true, end: start + 3201 }], session.id));
  assert.throws(() => parseSourceQuotes([{ ...quote, followUp: true, start: 0, end: 0 }], session.id));
  assert.throws(() => parseSourceQuotes([{ ...quote, text: middle }], session.id));
  assert.throws(() => parseSourceQuotes([{ ...quote, start: 262143, end: 262145 }], session.id));
  assert.throws(() =>
    sourceQuoteContext(session, [{ ...quote, start: start - 1 }], undefined, store.terminalDetails)
  );
  const other = detailedFixture(store, log.id);
  const original = log.output;
  log.output = original.replace('END', 'end');
  assert.throws(read);
  assert.throws(context);
  log.output = original;
  assert.equal(read().text, value);
  const area = path.join(path.dirname(file), 'terminal-details');
  const [a, b] = fs.readdirSync(area).map((name) => path.join(area, name));
  const ciphertext = fs.readFileSync(a);
  fs.copyFileSync(b, a);
  fs.writeFileSync(b, ciphertext);
  assert.throws(read);
  assert.throws(other.read);
  assert.throws(context);
  assert.ok(checkRequestProblem(session, request, store.terminalDetails));
  store.deleteSession(session.id);
  assert.equal(fs.readdirSync(area).length, 1);
  store.deleteSession(other.session.id);
  assert.deepEqual(fs.readdirSync(area), []);
});

test('retention evicts older encrypted outputs without losing the summary or touching unrelated files', () => {
  const { restart, file, storage } = sessionHistory(true);
  const { store } = restart();
  const first = detailedFixture(store);
  const area = path.join(path.dirname(file), 'terminal-details');
  const [name] = fs.readdirSync(area);
  fs.utimesSync(path.join(area, name), 100, 100);
  for (let i = 0; i < 127; i++) {
    const other = '0'.repeat(64) + '-' + i.toString(16).padStart(64, '0') + '.log';
    fs.writeFileSync(path.join(area, other), 'opaque');
  }
  fs.writeFileSync(path.join(area, 'unrelated.log'), 'keep');
  const newest = detailedFixture(store);
  assert.equal(fs.readdirSync(area).length, 129);
  assert.equal(fs.readFileSync(path.join(area, 'unrelated.log'), 'utf8'), 'keep');
  assert.throws(first.read);
  assert.equal(first.log.output, 'BEGIN\n…\nEND');
  assert.ok(newest.read().text.includes(newest.middle));
  storage.encryptString = () => {
    throw new Error('locked');
  };
  const locked = detailedFixture(store);
  assert.equal(locked.log.detail.temporary, true);
  assert.ok(locked.read().text.includes(locked.middle));
  assert.equal(fs.readdirSync(area).length, 129);
});

test('unavailable OS storage keeps only a bounded temporary log and never persists plaintext', () => {
  const { storage, restart, file } = sessionHistory(true);
  storage.available = false;
  const { store } = restart();
  const { session, log, target, read, middle } = detailedFixture(store);
  assert.equal(log.detail.temporary, true);
  assert.ok(read().text.includes(middle));
  const dir = path.dirname(file);
  assert.equal(fs.existsSync(path.join(dir, 'terminal-details')), false);
  const cold = restart();
  assert.throws(() => cold.store.terminalDetails.read(cold.store.getSession(session.id), target));
  for (let i = 0; i < 16; i++) detailedFixture(store);
  assert.throws(read);
  const latest = detailedFixture(store);
  assert.ok(latest.read().text.includes(middle));
  store.deleteSession(latest.session.id);
  assert.throws(latest.read);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'sessions.json'), 'utf8'), /DO_NOT_FORWARD/);
});
