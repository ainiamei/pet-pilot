import { nativeImage } from 'electron';
import { MAX_PET_PARTS, PET_PART_KINDS, parsePetMotion, type PetMotionPart, type PetPartBox, type PetPartKind } from '../../shared/petMotion';
import { askBundledVision } from '../models/offlineVision';

const schema = {
  type: 'array', maxItems: MAX_PET_PARTS,
  items: {
    type: 'object', required: ['kind', 'box'], additionalProperties: false,
    properties: {
      kind: { type: 'string', enum: PET_PART_KINDS },
      box: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 1000 }, minItems: 4, maxItems: 4 }
    }
  }
};

function refineEyeBoxes(parts: PetMotionPart[], bitmap: Buffer, width: number, height: number) {
  const located: Array<[number, number]> = [];
  const luminance = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return undefined;
    const i = (y * width + x) * 4;
    if (bitmap[i + 3] < 220) return undefined;
    return bitmap[i] * 0.11 + bitmap[i + 1] * 0.59 + bitmap[i + 2] * 0.3;
  };
  return parts.map((part) => {
    if (part.kind !== 'eye') return part;
    const [left, top, right, bottom] = part.box;
    const cx = Math.round((left + right) * width / 2000);
    const cy = Math.round((top + bottom) * height / 2000);
    const rx = Math.max(2, Math.round((right - left) * width / 2000));
    const ry = Math.max(2, Math.round((bottom - top) * height / 2000));
    const spanX = Math.min(width * 0.1, rx * 2.1);
    const spanY = Math.min(height * 0.11, ry * 2.4);
    let best = 22;
    let center: [number, number] = [cx, cy];
    for (let y = Math.round(cy - spanY); y <= cy + spanY; y += 2) {
      for (let x = Math.round(cx - spanX); x <= cx + spanX; x += 2) {
        if (located.some(([otherX, otherY]) => Math.abs(otherX - x) < rx * 1.6 && Math.abs(otherY - y) < ry)) continue;
        const core = luminance(x, y);
        if (core === undefined) continue;
        const ring = [
          luminance(x - rx, y), luminance(x + rx, y), luminance(x, y - ry), luminance(x, y + ry)
        ];
        if (ring.some((value) => value === undefined)) continue;
        const sides = Math.min((ring[0]! + ring[1]!) / 2, (ring[2]! + ring[3]!) / 2);
        const score = sides - core - 22 * Math.hypot((x - cx) / spanX, (y - cy) / spanY);
        if (score > best) {
          best = score;
          center = [x, y];
        }
      }
    }
    located.push(center);
    const dx = (center[0] - cx) * 1000 / width;
    const dy = (center[1] - cy) * 1000 / height;
    const clamp = (coordinate: number) => Math.max(0, Math.min(1000, Math.round(coordinate)));
    const box: PetPartBox = [clamp(left + dx), clamp(top + dy), clamp(right + dx), clamp(bottom + dy)];
    return { ...part, box };
  });
}

export async function detectPetMotion(png: Buffer, signal?: AbortSignal, focus: PetPartKind[] = []): Promise<PetMotionPart[]> {
  const data = 'data:image/png;base64,' + png.toString('base64');
  const prompt = [
    'Locate the visible moving parts of this single character. Output JSON only.',
    'For each visible eye, arm or front paw, leg or hind paw, tail, separate plant leaf, flexible stem or petal group, ear, and wing, return one tight box.',
    'Use labels eye, arm, leg, tail, leaf, ear, wing. Include each visible eye separately. Include a tail only if you see one. A plain plant has no eyes or limbs.',
    'Boxes are [left, top, right, bottom] on a 0–1000 normalized coordinate grid across the entire image. Exclude the torso, face as a whole, background, and anything hidden.',
    focus.length ? 'For this second pass return only these visible part labels. Pay attention to thin tails next to or behind the legs and small visible paws. Report each matching part separately: ' + focus.join(', ') : ''
  ].join(' ');
  let result: PetMotionPart[];
  try {
    const answer = await askBundledVision([data], prompt, { signal, schema, maxTokens: 450 });
    result = parsePetMotion(JSON.parse(answer.content)).filter((part) => !focus.length || focus.includes(part.kind));
  } catch (error) {
    signal?.throwIfAborted();
    console.warn('Pet animation landmark detection:', (error as Error).message);
    return [];
  }

  const image = nativeImage.createFromBuffer(png);
  const { width, height } = image.getSize();
  const bitmap = image.toBitmap();
  return refineEyeBoxes(result, bitmap, width, height).filter(({ box }) => {
    const [left, top, right, bottom] = box;
    let foreground = 0;
    for (let row = 1; row <= 8; row++) {
      const y = Math.floor((top + (bottom - top) * row / 9) * height / 1000);
      for (let col = 1; col <= 8; col++) {
        const x = Math.floor((left + (right - left) * col / 9) * width / 1000);
        if (bitmap[(y * width + x) * 4 + 3] >= 120) foreground++;
      }
    }
    return foreground >= (box[2] - box[0] < 200 ? 12 : 8);
  });
}
