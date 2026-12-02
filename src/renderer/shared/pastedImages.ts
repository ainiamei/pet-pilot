export interface PastedImage {
  path: string;
  preview: string;
  label: string;
}

export function clipboardImageFiles(clipboard: DataTransfer | null): File[] {
  return Array.from(clipboard?.files ?? [])
    .filter((file) => /^image\/(png|jpeg|webp|gif|bmp|tiff)$/.test(file.type));
}

export async function storePastedImage(file: File): Promise<PastedImage> {
  if (file.size > 10 * 1024 * 1024) throw new Error('剪贴板图像大小须在 10 MB 以内。');
  const result = await window.pilotAPI.savePastedImage(new Uint8Array(await file.arrayBuffer()));
  if (!result.ok) throw new Error(result.error);
  return result.image;
}
