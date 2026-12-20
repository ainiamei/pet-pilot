const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { buildSync } = require('esbuild');

// Exercise the real worker parsing + platform routing without system permissions,
// model weights, a window or a child process.
const source = buildSync({
  entryPoints: [path.resolve(__dirname, '../src/main/drivers/osDriver.ts')],
  write: false,
  bundle: true,
  platform: 'node',
  external: ['electron', 'tesseract.js']
}).outputFiles[0].text;

function page(
  text,
  confidence = 96,
  words = text
    .trim()
    .split(/\s+/)
    .map((value) => ({ text: value, confidence: 96 }))
) {
  return { text, confidence, blocks: [{ paragraphs: [{ lines: [{ words }] }] }] };
}
const block = (text, confidence = 0.96) => ({ text, confidence });

function fixture(platform, recognition, native = {}) {
  const requests = [];
  const module = { exports: {} };
  const worker = {
    async setParameters(options) {
      requests.push(options.tessedit_pageseg_mode);
    },
    async recognize(_image, _options, output) {
      if (requests.at(-1) === 'sparse' && !output?.blocks) return { data: { ...recognition, blocks: null } };
      return { data: recognition };
    },
    async terminate() {}
  };
  const load = (id) => {
    if (id === 'electron')
      return {
        app: { isPackaged: false, getAppPath: () => '/fixture' },
        nativeImage: {
          createFromPath: () => ({
            isEmpty: () => false,
            getSize: () => ({ width: 125, height: 64 }),
            toPNG: () => Buffer.alloc(0)
          })
        }
      };
    if (id === 'node:fs/promises') return { access: async () => {} };
    if (id === 'tesseract.js')
      return {
        PSM: { SPARSE_TEXT: 'sparse', AUTO: 'auto', SINGLE_BLOCK: 'block' },
        OEM: { LSTM_ONLY: 1 },
        createWorker: async () => worker
      };
    return require(id);
  };
  load.resolve = require.resolve;
  runInNewContext(source, {
    module,
    require: load,
    process: { platform, arch: 'x64', env: {} },
    Symbol,
    Buffer,
    AbortSignal
  });
  const driver = new module.exports.OSDriver();
  driver.runNativeOneShot = async (args) => {
    const mode = args.at(-1);
    requests.push(mode);
    return JSON.stringify({ ocr: native[mode] ?? [] });
  };
  return { requests, read: (digits) => driver.recognizeImageText('synthetic.png', digits) };
}

test('reliable offline identifiers preserve leading zeros and full-width characters', async () => {
  for (const platform of ['win32', 'darwin']) {
    const f = fixture(platform, page('CODE ０７４５\n'));
    assert.equal(await f.read(4), 'CODE ０７４５');
    assert.deepEqual(f.requests, ['sparse']);
  }
});

test('a weak digit word, poor page confidence, missing word data, or text clipping cannot certify a number', async () => {
  for (const item of [
    page('CODE 7249', 98, [block('CODE', 99), block('7249', 37)]),
    page('7249', 52),
    page('7249', 96, [
      { ...block('7249', 96), symbols: [block('7', 97), block('2', 39), block('4', 98), block('9', 99)] }
    ]),
    { ...page('7249'), blocks: null },
    page('A'.repeat(11995) + ' 72490'),
    page('7249', 99, [block('72', 96), block('49', 95)]),
    page('72 49\n日期 2026-04-08'),
    page('AB7249CD')
  ]) {
    const f = fixture('win32', item);
    assert.equal(await f.read(4), '');
  }
});

test('offline candidate conflicts are never erased by a single Apple reading', async () => {
  for (const confidence of [95, 45]) {
    const f = fixture('darwin', page('CODE 7249\nCODE 0756', confidence), { digits: [block('7249')] });
    const text = await f.read(4);
    assert.match(text, /7249/);
    assert.match(text, /0756/);
    assert.deepEqual(f.requests, ['sparse']);
  }
});

test('both native OCR modes reject low confidence and either native truncation boundary', async () => {
  for (const results of [
    [block('7249', 0.36)],
    [block('7249', 1.1)],
    [{ text: '7249' }],
    [block('X'.repeat(70) + ' CODE 7249')],
    [block('7249'), ...Array(89).fill(block('text'))],
    [block('7249'), block('0756', 0.4)]
  ]) {
    const f = fixture('darwin', page(''), { digits: results, cpu: results });
    assert.equal(await f.read(4), '');
    assert.deepEqual(f.requests, ['sparse', 'digits', 'cpu']);
  }
});

test('an ambiguous native reading stops fallback while an unreliable one can be re-read', async () => {
  const cpu = [block('CODE 0756')];
  const conflict = fixture('darwin', page(''), { digits: [block('CODE 7249'), block('CODE 0756')], cpu });
  assert.equal(await conflict.read(4), 'CODE 7249\nCODE 0756');
  assert.deepEqual(conflict.requests, ['sparse', 'digits']);
  const retry = fixture('darwin', page(''), { digits: [block('7249', 0.39)], cpu });
  assert.equal(await retry.read(4), 'CODE 0756');
  assert.deepEqual(retry.requests, ['sparse', 'digits', 'cpu']);
});

test('ordinary text OCR keeps the existing native and offline fallback paths', async () => {
  const native = fixture('darwin', page(''), { cpu: [block('普通文字', 0.4), block('第二行')] });
  assert.equal(await native.read(), '普通文字\n第二行');
  assert.deepEqual(native.requests, ['cpu']);
  for (const platform of ['darwin', 'win32']) {
    const offline = fixture(platform, page('正常识别'.repeat(4000), 43));
    assert.equal((await offline.read()).length, 12000);
    assert.deepEqual(offline.requests, platform === 'darwin' ? ['cpu', 'auto', 'block'] : ['auto', 'block']);
  }
});

test('long OCR pages keep conflicting candidates without slicing a longer identifier', async () => {
  const f = fixture('darwin', page('7249 '.repeat(2500) + '0756'), { digits: [block('7249')] });
  const report = await f.read(4);
  assert.equal(report, '7249\n0756');
  assert.deepEqual(f.requests, ['sparse']);
});
