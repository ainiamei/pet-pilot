import { nativeImage, type NativeImage } from 'electron';

export type PreviewMask = { left: number; top: number; right: number; bottom: number };

interface PreviewGeometry {
  width: number;
  height: number;
  masks: PreviewMask[];
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function dimension(value: unknown): value is number {
  return finite(value) && Number.isSafeInteger(value) && value > 0;
}

function validMask(mask: unknown): mask is PreviewMask {
  if (!mask || typeof mask !== 'object') return false;
  const { left, top, right, bottom }: Partial<Record<keyof PreviewMask, unknown>> = mask;
  return finite(left) && finite(top) && finite(right) && finite(bottom) && left < right && top < bottom;
}

export function validPreviewGeometry(value: unknown): value is PreviewGeometry {
  if (!value || typeof value !== 'object') return false;
  const { width, height, masks }: Partial<Record<keyof PreviewGeometry, unknown>> = value;
  return (
    dimension(width) &&
    dimension(height) &&
    Array.isArray(masks) &&
    masks.length <= 4000 &&
    masks.every(validMask)
  );
}

export function encodeRemotePreview(
  image: NativeImage,
  viewport: { width: number; height: number },
  masks: PreviewMask[]
): Buffer | undefined {
  const original = image.getSize(1);
  if (!original.width || !original.height || !viewport.width || !viewport.height) return;
  const scaled = original.width > 900 ? image.resize({ width: 900 }) : image;
  const { width, height } = scaled.getSize(1);
  if (!width || !height) return;
  const bitmap = scaled.toBitmap({ scaleFactor: 1 });
  if (bitmap.length !== width * height * 4) return;
  const fill = Buffer.from([28, 34, 46, 255]);
  for (const mask of masks) {
    const left = Math.max(0, Math.floor((mask.left * width) / viewport.width) - 2);
    const right = Math.min(width, Math.ceil((mask.right * width) / viewport.width) + 2);
    const top = Math.max(0, Math.floor((mask.top * height) / viewport.height) - 2);
    const bottom = Math.min(height, Math.ceil((mask.bottom * height) / viewport.height) + 2);
    if (left >= right || top >= bottom) continue;
    for (let y = top; y < bottom; y++) {
      bitmap.fill(fill, (y * width + left) * 4, (y * width + right) * 4);
    }
  }
  const redacted = nativeImage.createFromBitmap(bitmap, { width, height });
  for (const quality of [76, 58, 40, 25]) {
    const jpeg = redacted.toJPEG(quality);
    if (jpeg.length && jpeg.length <= 250_000) return jpeg;
  }
}
