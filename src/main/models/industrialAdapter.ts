import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, open, readFile } from 'node:fs/promises';
import path from 'node:path';

type Adapter = { file: string; version: string; sha256: string };
const checksum = /^[0-9a-f]{64}$/u;

function fields(value: unknown, allowed: string[]): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === allowed.length &&
    allowed.every((key) => Object.hasOwn(value, key))
  );
}

function qualified(data: unknown) {
  if (
    !fields(data, ['schema', 'version', 'baseSha256', 'adapterSha256', 'metrics']) ||
    data.schema !== 1 ||
    typeof data.version !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(data.version) ||
    typeof data.baseSha256 !== 'string' ||
    !checksum.test(data.baseSha256) ||
    typeof data.adapterSha256 !== 'string' ||
    !checksum.test(data.adapterSha256) ||
    !fields(data.metrics, ['cases', 'baseline', 'candidate', 'regressions', 'promoted', 'accuracy'])
  )
    return;
  const { cases, baseline, candidate, regressions, promoted, accuracy } = data.metrics;
  if (
    typeof cases !== 'number' ||
    typeof baseline !== 'number' ||
    typeof candidate !== 'number' ||
    ![cases, baseline, candidate].every(Number.isSafeInteger) ||
    cases < 20 ||
    baseline < 0 ||
    candidate <= baseline ||
    candidate > cases ||
    accuracy !== candidate / cases ||
    accuracy < 0.9 ||
    promoted !== true ||
    regressions !== 0
  )
    return;
  return { version: data.version, base: data.baseSha256, adapter: data.adapterSha256 };
}

async function sha256(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// llama.cpp's pinned exporter puts these three strings first. Never interpret
// placement hints, paths or commands supplied by arbitrary GGUF metadata.
async function checkHeader(file: string, base: boolean) {
  const handle = await open(file, 'r');
  try {
    const prefix = Buffer.alloc(1024);
    const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
    if (
      bytesRead < 32 ||
      prefix.toString('ascii', 0, 4) !== 'GGUF' ||
      prefix.readUInt32LE(4) !== 3 ||
      prefix.readBigUInt64LE(8) === 0n ||
      prefix.readBigUInt64LE(16) < 3n
    )
      throw Error('无效的 GGUF 文件。');
    let cursor = 24;
    function field() {
      const len = Number(prefix.readBigUInt64LE(cursor));
      cursor += 8;
      if (len < 1 || len > 256 || cursor + len > bytesRead) throw Error('GGUF 元数据超出限制。');
      const s = prefix.toString('utf8', cursor, cursor + len);
      cursor += len;
      return s;
    }
    function string(key: string) {
      if (field() !== key || prefix.readUInt32LE(cursor) !== 8) throw Error('未识别的 GGUF 元数据。');
      cursor += 4;
      return field();
    }
    const arch = string('general.architecture');
    if (!base && (string('general.type') !== 'adapter' || string('adapter.type') !== 'lora'))
      throw Error('需要 LoRA 适配器。');
    return arch;
  } finally {
    await handle.close();
  }
}

export async function verifyAdapter(folder: string, base: string): Promise<Adapter> {
  const file = path.join(folder, 'adapter.gguf');
  const manifest = path.join(folder, 'manifest.json');
  const [dir, info, weight, model] = await Promise.all([folder, manifest, file, base].map((f) => lstat(f)));
  if (
    !dir.isDirectory() ||
    !info.isFile() ||
    info.size > 4096 ||
    !weight.isFile() ||
    weight.size > 1024 ** 3 ||
    !model.isFile()
  ) {
    throw Error('离线适配器文件无效。');
  }
  const expected = qualified(JSON.parse(await readFile(manifest, 'utf8')));
  if (
    !expected ||
    (await checkHeader(file, false)) !== (await checkHeader(base, true)) ||
    (await sha256(file)) !== expected.adapter ||
    (await sha256(base)) !== expected.base
  )
    throw Error('适配器未通过独立验收或与底模不匹配。');
  return { file, version: expected.version, sha256: expected.adapter };
}

export class BundledAdapter {
  private checked?: { key: string; result: Promise<Adapter> };
  private failed?: string;

  async resolve(base: string) {
    const folder = path.resolve(base, '../../industrial');
    const files = [base, folder, path.join(folder, 'manifest.json'), path.join(folder, 'adapter.gguf')];
    try {
      const key = JSON.stringify(
        await Promise.all(
          files.map(async (f) => {
            const info = await lstat(f);
            return [f, info.ino, info.size, info.ctimeMs, info.mtimeMs];
          })
        )
      );
      if (this.checked?.key !== key) this.checked = { key, result: verifyAdapter(folder, base) };
      const value = await this.checked.result;
      if (value.sha256 !== this.failed) return value;
    } catch {
      // Lite installations and releases without an accepted adapter use the base.
    }
  }

  disable(adapter: Adapter) {
    this.failed = adapter.sha256;
  }
}
