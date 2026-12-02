import { app, nativeImage } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function savePastedImage(bytes: Uint8Array): Promise<{ path: string; preview: string; label: string }> {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > 10 * 1024 * 1024) {
    throw new Error('剪贴板图像大小须在 10 MB 以内。');
  }
  const image = nativeImage.createFromBuffer(Buffer.from(bytes));
  if (image.isEmpty()) throw new Error('无法读取剪贴板图像。');
  const png = image.toPNG();
  if (png.byteLength > 10 * 1024 * 1024) throw new Error('剪贴板图像大小须在 10 MB 以内。');
  const directory = join(app.getPath('userData'), 'petpilot-data', 'attachments');
  await mkdir(directory, { recursive: true });
  const path = join(directory, `截图-${randomUUID()}.png`);
  await writeFile(path, png, { flag: 'wx', mode: 0o600 });
  const size = image.getSize();
  const preview = image.resize(size.width >= size.height
    ? { width: Math.min(96, size.width) }
    : { height: Math.min(96, size.height) }).toDataURL();
  return { path, preview, label: '剪贴板截图' };
}
