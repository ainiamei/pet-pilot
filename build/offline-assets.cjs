const { spawn } = require('node:child_process');
const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const path = require('node:path');

const platforms = {
  'darwin-arm64': {
    llama: ['llama-b12939-bin-macos-arm64.tar.gz', '040040768b96fb282c6529b8df45d4b09e63bfb94e895d550c2ef1bf3143a917'],
    diffusion: ['sd-master-95bb623-bin-Darwin-macOS-26.7.2-arm64.zip', 'b259563b225bdc04ee441d3111818e4d56a38ff283ffa1c9c3269a505e76099c']
  },
  'win32-x64': {
    llama: ['llama-b12939-bin-win-cpu-x64.zip', '68a6b1fa1c3ed2ee6e0944fb2b377b6f751c6f6942d45d12ba186773332978be'],
    diffusion: ['sd-master-95bb623-bin-win-cpu-x64.zip', 'e0cabf6defd59998c0a630158b194e84baf2609eb87e087e54e1f3bebc5a0ba5']
  }
};
const sources = {
  llama: 'https://github.com/ggml-org/llama.cpp/releases/download/b12939/',
  diffusion: 'https://github.com/leejet/stable-diffusion.cpp/releases/download/master-1173-95bb623/',
  text: 'https://huggingface.co/ggml-org/Qwen3.5-4B-GGUF/resolve/8d43d974efc48399cb58957ad49c8b26bf5a109c/',
  textLicense: 'https://huggingface.co/Qwen/Qwen3.5-4B/resolve/851bf6e806efd8d0a36b00ddf55e13ccb7b8cd0a/',
  image: 'https://huggingface.co/stable-diffusion-v1-5/stable-diffusion-v1-5/resolve/451f4fe16113bff5a5d2269ed5ad43b0592e9a14/',
  ocr: 'https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/87416418657359cb625c412a48b6e1d6d41c29bd/'
};
const weights = [
  ['models/text.gguf', sources.text + 'Qwen3.5-4B-Q4_K_M.gguf', '217002fa8008ef4fc6d548353a3aebef055a96e6ff8e0e2c0953ef8254a89c14'],
  ['models/image.safetensors', sources.image + 'v1-5-pruned-emaonly.safetensors', '6ce0161689b3853acaa03779ec93eafe75a02f4ced659bee03f50797806fa2fa'],
  ['licenses/Qwen3.5-4B.txt', sources.textLicense + 'LICENSE', 'bbedc3fda3305820b977265f01b8619d87570a6739de3a5582c3464840f1e57a'],
  ['licenses/Stable-Diffusion-1.5.txt', 'https://raw.githubusercontent.com/CompVis/stable-diffusion/69ae4b35e0a0f6ee1af8bb9a5d0016ccb27e36dc/LICENSE',
    'be351ebe7ac01bcdbb018639aadcfd38f136b7dc3f2a3d4d3a24db51d1b210ef'],
  ['models/embedding.gguf', 'https://huggingface.co/CompendiumLabs/bge-small-zh-v1.5-gguf/resolve/5bf683e6a1bd454bbb60ba051088c50731d63fcb/bge-small-zh-v1.5-q8_0.gguf',
    '5a88d266870fbd27c6f329df60de80e2d4cf3bbd5e6f080bd5c1b2e5abb12039'],
  ['licenses/BGE.txt', 'https://raw.githubusercontent.com/FlagOpen/FlagEmbedding/897baa67c0ffddbfccf4e6776ff55310d67809d4/LICENSE',
    '587a673933425dbc36ec61268d3b954051b2d3ef3c9b322ede357976055ffdd5'],
  ['segmentation/u2netp.onnx', 'https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx',
    '309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8'],
  ['licenses/U-2-Net.txt', 'https://raw.githubusercontent.com/xuebinqin/U-2-Net/ac7e1c817ecab7c7dff5ce6b1abba61cd213ff29/LICENSE',
    'c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4'],
  ['ocr/eng.traineddata', sources.ocr + 'eng.traineddata', '7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2'],
  ['ocr/chi_sim.traineddata', sources.ocr + 'chi_sim.traineddata', 'a5fcb6f0db1e1d6d8522f39db4e848f05984669172e584e8d76b6b3141e1f730'],
  ['ocr/chi_tra.traineddata', sources.ocr + 'chi_tra.traineddata', '529c5b5797d64b126065cd55f2bb4c7fd7b15790798091b1ff259941a829330b'],
  ['licenses/Tesseract-data.txt', sources.ocr + 'LICENSE', 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30'],
  ...require('./offline-vision-assets.cjs')
];
const nativePlatform = `${process.platform}-${process.arch}`;
const assetsRoot = path.resolve(__dirname, '../offline-assets');

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: 'inherit', windowsHide: true });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} 退出状态 ${code}`));
    });
  });
}

async function checksum(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function matches(file, expected) {
  return (await checksum(file).catch((error) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  })) === expected;
}

async function download(file, url, sha) {
  if (await matches(file, sha)) return;
  await fs.mkdir(path.dirname(file), { recursive: true });
  const partial = file + '.part';
  if (!await matches(partial, sha)) {
    console.log('下载 ' + path.basename(file));
    await run('curl', ['--fail', '--location', '--silent', '--show-error', '--retry', '2',
      '--connect-timeout', '20', '--max-time', '1800', '--continue-at', '-', '--output', partial, url]);
    if (!await matches(partial, sha)) {
      await fs.rm(partial, { force: true });
      throw new Error('SHA-256 校验失败 ' + file);
    }
  }
  await fs.rename(partial, file);
}

async function prepareEngine(root, platform, name, executable) {
  const [archive, digest] = platforms[platform][name];
  const archiveFile = path.join(assetsRoot, '.downloads', archive);
  const target = path.join(root, name);
  const marker = path.join(target, '.archive-sha256');
  if (await fs.readFile(marker, 'utf8').catch(() => '') === digest &&
      await fs.stat(path.join(target, executable)).then((file) => file.isFile(), () => false)) return;
  await download(archiveFile, sources[name] + archive, digest);
  const temp = await fs.mkdtemp(path.join(root, '.engine-'));
  try {
    await run('tar', ['-xf', archiveFile, '-C', temp]);
    const entries = await fs.readdir(temp, { withFileTypes: true });
    const source = entries.length === 1 && entries[0].isDirectory() ? path.join(temp, entries[0].name) : temp;
    const staged = path.join(temp, '.runtime');
    await fs.mkdir(staged);
    for (const name of await fs.readdir(source)) {
      if (name === executable || /\.(?:dylib|dll|metallib|txt)$/i.test(name) || /^LICENSE(?:\.|$)/i.test(name)) {
        await fs.rename(path.join(source, name), path.join(staged, name));
      }
    }
    await fs.stat(path.join(staged, executable));
    await fs.writeFile(path.join(staged, '.archive-sha256'), digest);
    await fs.rm(target, { recursive: true, force: true });
    await fs.rename(staged, target);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

async function offlineResources(platform = nativePlatform) {
  const spec = platforms[platform];
  if (!spec) throw new Error('离线版支持 Apple Silicon 和 Windows x64。');
  const root = path.join(assetsRoot, platform);
  const exe = platform.startsWith('win') ? '.exe' : '';
  for (const [folder, binary] of [['llama', 'llama-server'], ['diffusion', 'sd-cli']]) {
    const marker = await fs.readFile(path.join(root, folder, '.archive-sha256'), 'utf8').catch(() => '');
    const file = await fs.stat(path.join(root, folder, binary + exe)).catch(() => undefined);
    if (marker !== spec[folder][1] || !file?.isFile()) throw new Error('请先运行 npm run prepare:offline。缺少 ' + binary);
  }
  await verifyOfflineWeights(root);
  return { from: root, to: 'offline', filter: ['llama/**/*', 'diffusion/**/*', 'models/**/*', 'segmentation/**/*', 'ocr/**/*', 'licenses/**/*', '!**/.archive-sha256'] };
}

async function verifyOfflineWeights(root) {
  for (const [file, , sha] of weights) {
    if (!await matches(path.join(root, file), sha)) throw new Error('离线资源缺失或损坏 ' + file + '。请运行 npm run prepare:offline。');
  }
}

async function prepare(platform) {
  if (!platforms[platform]) throw new Error('支持的平台为 darwin-arm64 和 win32-x64。');
  const root = path.join(assetsRoot, platform);
  await fs.mkdir(root, { recursive: true });
  const exe = platform.startsWith('win') ? '.exe' : '';
  // Prefix each resource independently so an interrupted download can resume.
  const results = await Promise.allSettled([
    prepareEngine(root, platform, 'llama', 'llama-server' + exe),
    prepareEngine(root, platform, 'diffusion', 'sd-cli' + exe),
    ...weights.map(([file, url, sha]) => download(path.join(root, file), url, sha))
  ]);
  const failed = results.filter((result) => result.status === 'rejected');
  if (failed.length) throw new Error(failed.map((result) => result.reason.message).join('\n'));
  await offlineResources(platform);
  console.log('离线资源已通过校验 ' + root);
}

if (require.main === module) {
  prepare(process.argv[2] || nativePlatform).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

async function offlineMacBinaries(source, destination) {
  const binaries = [];
  for (const [folder, executable] of [['llama', 'llama-server'], ['diffusion', 'sd-cli']]) {
    const entries = await fs.readdir(path.join(source, folder), { withFileTypes: true }).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries) {
      if (entry.isFile() && (entry.name === executable || entry.name.endsWith('.dylib'))) {
        binaries.push(path.join(destination, folder, entry.name));
      }
    }
  }
  return binaries;
}

module.exports = { offlineMacBinaries, offlineResources, run, verifyOfflineWeights };
