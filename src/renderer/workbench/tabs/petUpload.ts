const sizeLimit = 16 * 1024 * 1024;

export async function preparePetUpload(file: File) {
  if (!file.size || file.size > sizeLimit) throw new Error('请选择 16 MB 以内的图片。');
  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const png = header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47;
  const jpeg = header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
  const webp = String.fromCharCode(...header.slice(0, 4)) === 'RIFF' && String.fromCharCode(...header.slice(8, 12)) === 'WEBP';
  if (!png && !jpeg && !webp) throw new Error('请选择 PNG、JPG 或 WebP 图片。');
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error('这张图片无法读取，请尝试另存为 PNG 或 JPG。');
  });
  try {
    const equivalent = Math.min(1, 1024 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * equivalent);
    canvas.height = Math.round(bitmap.height * equivalent);
    if (canvas.width < 32 || canvas.height < 32) throw new Error('请选择长宽均不少于 32 像素的图片。');
    const context = canvas.getContext('2d');
    if (!context) throw new Error('无法处理这张图片，请重试。');
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const encoded = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!encoded) throw new Error('图片转换失败，请重试。');
    return new Uint8Array(await encoded.arrayBuffer());
  } finally {
    bitmap.close();
  }
}
