// Coordinates describe the cropped image, scaled from 0 to 1000 on each axis.
export const PET_PART_KINDS = ['eye', 'arm', 'leg', 'tail', 'leaf', 'ear', 'wing'] as const;
export type PetPartKind = typeof PET_PART_KINDS[number];
export type PetPartBox = [number, number, number, number];
export interface PetMotionPart {
  kind: PetPartKind;
  box: PetPartBox;
  strength?: number;
}
export const MAX_PET_PARTS = 12;

export function parsePetMotion(value: unknown): PetMotionPart[] {
  if (!Array.isArray(value)) return [];
  const parts: PetMotionPart[] = [];
  for (const item of value) {
    if (!item || !PET_PART_KINDS.includes(item.kind) || !Array.isArray(item.box) || item.box.length !== 4 ||
        !item.box.every((coordinate: unknown) => typeof coordinate === 'number' && Number.isFinite(coordinate) &&
          coordinate >= 0 && coordinate <= 1000)) continue;
    const box = item.box.map(Math.round) as PetPartBox;
    const [left, top, right, bottom] = box;
    if (right - left < 12 || bottom - top < 12 || right - left > 720 || bottom - top > 720 ||
        (item.kind === 'eye' && (right - left > 250 || bottom - top > 250))) continue;
    if (parts.some((part) => part.kind === item.kind &&
        part.box.every((coordinate, index) => Math.abs(coordinate - box[index]) < 24))) continue;
    const strength = typeof item.strength === 'number' && Number.isFinite(item.strength)
      ? Math.max(0.25, Math.min(1, item.strength)) : undefined;
    parts.push({ kind: item.kind, box, ...(strength !== undefined ? { strength } : {}) });
    if (parts.length === MAX_PET_PARTS) break;
  }
  return parts;
}
