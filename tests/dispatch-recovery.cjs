const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-im-recovery-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const bundle = path.join(scratch, 'recovery.cjs');
buildSync({
  stdin: {
    contents: `
      export * from './src/main/store/atomicPersistence';
      export * from './src/main/agent/contextRelay';
      export * from './src/main/agent/contactAlias';
      export { parseDeterministicFastLane } from './src/main/agent/localMicroRouter';
      export { parseWeChatMessage } from './src/main/agent/weChatMessage';
      export { captureTaskRequirements, assessTaskRequirements } from './src/main/agent/taskRequirements';
    `,
    resolveDir: root,
    loader: 'ts'
  },
  outfile: bundle,
  bundle: true,
  platform: 'node',
  alias: { electron: require.resolve('electron') },
  external: [require.resolve('electron')],
  logLevel: 'silent'
});
const {
  DebouncedJsonWriter,
  parseDeterministicFastLane,
  parseWeChatMessage,
  captureTaskRequirements,
  assessTaskRequirements,
  pickMatchingFileFromContext,
  resolveDeicticFilePlaceholder,
  resolveContactAlias,
  pendingContactChoice,
  buildContactDisambiguationActions
} = require(bundle);

test('a delayed session write cannot roll back an already durable dispatch', async () => {
  const file = path.join(scratch, 'sessions.json');
  const writer = new DebouncedJsonWriter(file, 1);
  writer.flushSync({ state: 'initial' });
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const write = fsp.writeFile;
  try {
    fsp.writeFile = async (...args) => {
      started.resolve();
      await resume.promise;
      return write(...args);
    };
    writer.schedule(() => ({ state: 'before dispatch' }));
    await started.promise;
    writer.flushSync({ state: 'sent' });
    resume.resolve();
    await writer.inFlight;
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).state, 'sent');
    assert.equal(JSON.parse(fs.readFileSync(file + '.bak', 'utf8')).state, 'initial');
  } finally {
    fsp.writeFile = write;
    resume.resolve();
  }
});

test('a missing or mismatched attachment never falls back to a different file', () => {
  const downloadsDir = path.join(scratch, 'downloads');
  fs.mkdirSync(downloadsDir);
  const other = path.join(downloadsDir, 'unrelated.txt');
  fs.writeFileSync(other, 'unrelated');
  const opts = { downloadsDir, workspaceDir: scratch, selectedFiles: [] };
  assert.equal(
    resolveDeicticFilePlaceholder('missing.pdf', '发给测试联系人', opts),
    path.join(scratch, 'missing.pdf')
  );
  assert.equal(resolveDeicticFilePlaceholder('@selected', '发给测试联系人', opts), '');
  assert.equal(resolveDeicticFilePlaceholder('@latest_download', '把最新下载的表格发过去', opts), '');
  assert.equal(resolveDeicticFilePlaceholder('@latest_download', '发最新文件', opts), other);
  const selected = path.join(scratch, 'invoice.pdf');
  fs.writeFileSync(selected, 'report');
  opts.selectedFiles = [selected];
  assert.equal(resolveDeicticFilePlaceholder('@selected', '发选中的 PDF', opts), selected);
  assert.equal(resolveDeicticFilePlaceholder('@latest_download', '发下载的 PDF', opts), '');
  assert.equal(resolveDeicticFilePlaceholder('@selected', '发选中的图片', opts), '');
  opts.selectedFiles.push(other);
  assert.equal(resolveDeicticFilePlaceholder('@selected', '发选中文件', opts), '');
});

test('a lossy alias key does not equate two different contacts', () => {
  const memories = [
    {
      category: 'contact',
      subjectKey: 'contact.wechat.A_B'.toLowerCase(),
      content: '微信联系人称呼「A B」对应真实备注「测试甲」'
    }
  ];
  assert.equal(resolveContactAlias(memories, 'wechat', 'A_B').resolvedRecipient, 'A_B');
  assert.equal(resolveContactAlias(memories, 'wechat', 'A B').resolvedRecipient, '测试甲');
});

test('contact choice binds the last assistant reply, including the original attachment and caption', () => {
  const quickActions = buildContactDisambiguationActions({
    app: 'wechat',
    alias: '李',
    candidates: ['李甲', '李乙'],
    pendingAction: 'send_file',
    filePath: 'attachment.txt',
    text: '请查收'
  });
  const session = {
    messages: [{ id: 'm1', role: 'assistant', runStatus: 'needs_verification', quickActions }]
  };
  const input = structuredClone(quickActions[0].contactChoice);
  assert.equal(pendingContactChoice(session, input).choice, quickActions[0].contactChoice);
  for (const field of ['text', 'filePath', 'alias', 'resolvedName', 'pendingAction', 'requestId', 'app']) {
    assert.equal(pendingContactChoice(session, { ...input, [field]: 'changed' }), undefined);
  }
  assert.equal(
    pendingContactChoice({ ...session, checkpoint: { imDispatches: [{ verified: false }] } }, input),
    undefined
  );
  session.messages.push({ role: 'user', content: '新问题' });
  assert.equal(pendingContactChoice(session, input), undefined);
});

test('direct messages take their app from the instruction and never from the content', () => {
  assert.deepEqual(parseDeterministicFastLane('飞书给小张发：明天记得开企微'), {
    kind: 'im_send_text',
    app: 'lark',
    recipient: '小张',
    text: '明天记得开企微'
  });
  assert.equal(parseDeterministicFastLane('钉钉给王五发：你会用飞书吗').app, 'dingtalk');
  assert.equal(parseWeChatMessage('微信给小张发送 我的工资单.pdf'), undefined);
  assert.equal(parseWeChatMessage('微信给小张发：收到，再用飞书给小李发：谢谢'), undefined);
  assert.equal(parseDeterministicFastLane('飞书给小李发：收到，再用钉钉给小张发：谢谢'), undefined);
  assert.equal(parseWeChatMessage('微信给小张发：你好，先别发送'), undefined);
  assert.equal(parseWeChatMessage('微信给小张发「我的工资单.pdf」').text, '我的工资单.pdf');
});

test('file shortcuts require an unambiguous sending verb, file source and destination app', () => {
  for (const prompt of [
    '把当前选中的文件不要发给微信上的静静',
    '把当前选中的文件复制到桌面',
    '把当前选中的文件发给小张',
    '把当前选中的文件用飞书发给钉钉上的小张',
    '把刚才下载的合同.pdf发给微信上的张三'
  ])
    assert.equal(parseDeterministicFastLane(prompt), undefined, prompt);
  const intent = parseDeterministicFastLane('把当前选中的文件用飞书发给研发群');
  assert.equal(intent.app, 'lark');
  assert.equal(intent.recipient, '研发群');
});

test('each requested delivery must have its own matching recipient, channel and attachment receipt', async () => {
  const requirements = await captureTaskRequirements(
    '用微信给小张发送文件“合同.pdf”，再用飞书给小李发送消息',
    scratch,
    scratch
  );
  const file = {
    id: 'a',
    verified: true,
    target: {
      app: 'wechat',
      action: 'send_file',
      recipient: '小张',
      filePath: path.join(scratch, '合同.pdf'),
      text: ''
    }
  };
  const text = {
    id: 'b',
    verified: true,
    target: { app: 'lark', action: 'send_text', recipient: '小李', text: '回执' }
  };
  const assess = async (records) =>
    (await assessTaskRequirements(requirements, [], [], [], scratch, records)).map((row) => row.passed);
  assert.deepEqual(await assess([file, file]), [true, false]);
  assert.deepEqual(await assess([file, text]), [true, true]);
  for (const change of [
    { recipient: '小李' },
    { app: 'lark' },
    { action: 'send_text' },
    { filePath: path.join(scratch, '另一份合同.pdf') }
  ]) {
    assert.deepEqual(await assess([{ ...file, target: { ...file.target, ...change } }, text]), [false, true]);
  }
  const repeated = await captureTaskRequirements(
    '飞书给小李发送消息，再用飞书给小李发送消息',
    scratch,
    scratch
  );
  const rows = await assessTaskRequirements(repeated, [], [], [], scratch, [text, text]);
  assert.deepEqual(
    rows.map((row) => row.passed),
    [true, false]
  );
});

test('a named download never resolves to the most recent document of the same type', () => {
  const items = ['工资单.pdf', '合同.pdf'].map((name) => ({ filePath: path.join(scratch, name) }));
  const prompt = '把刚才下载的合同.pdf发给微信上的静静';
  assert.equal(pickMatchingFileFromContext(prompt, [], items), items[1].filePath);
  assert.equal(pickMatchingFileFromContext(prompt, [], items.slice(0, 1)), undefined);
});
