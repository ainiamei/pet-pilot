import type { PetMotionPart } from './petMotion';

export interface PetMotionPose {
  time: number;
  motion?: string;
  mode?: string;
  blinkDuration?: number;
  walkPhase?: number;
  happyTimer?: number;
  leftPawTap?: number;
  rightPawTap?: number;
  reducedMotion?: boolean;
  partPose?: Partial<Record<PetMotionPart['kind'], number>>;
}

interface Influence {
  part: PetMotionPart;
  pixels: Uint32Array;
  x: Float32Array;
  y: Float32Array;
  side: number;
}

function partInfluence(part: PetMotionPart, width: number, height: number): Influence {
  const [left, top, right, bottom] = part.box;
  const centerX = (left + right) * width / 2000;
  const centerY = (top + bottom) * height / 2000;
  // A soft margin keeps the moving pixels attached to the original outline.
  const eye = part.kind === 'eye';
  const radiusX = (right - left) * width / 2000 * (eye ? 1.42 : 1.35) + 1;
  const radiusY = (bottom - top) * height / 2000 * (eye ? 1.42 : 1.35) + 1;
  const side = centerX < width / 2 ? -1 : 1;
  const upright = part.kind === 'leg' || part.kind === 'ear';
  const anchorX = upright ? centerX : centerX - side * radiusX * 0.53;
  const anchorY = centerY + radiusY * (part.kind === 'leg' ? -0.62 : part.kind === 'ear' ? 0.67 : 0.34);
  const pixels: number[] = [];
  const horizontal: number[] = [];
  const vertical: number[] = [];
  for (let y = Math.max(0, Math.floor(centerY - radiusY)); y < Math.min(height, Math.ceil(centerY + radiusY)); y++) {
    for (let x = Math.max(0, Math.floor(centerX - radiusX)); x < Math.min(width, Math.ceil(centerX + radiusX)); x++) {
      const falloff = 1 - ((x - centerX) / radiusX) ** 2 - ((y - centerY) / radiusY) ** 2;
      if (falloff <= 0) continue;
      const blend = falloff * falloff;
      pixels.push(y * width + x);
      horizontal.push(eye ? 0 : (y - anchorY) * blend);
      vertical.push(eye ? (y - centerY) * blend : (anchorX - x) * blend);
    }
  }
  return { part, pixels: Uint32Array.from(pixels), x: Float32Array.from(horizontal), y: Float32Array.from(vertical), side };
}

function motionAmount(influence: Influence, pose: PetMotionPose, index: number): number {
  const { kind } = influence.part;
  const authored = pose.partPose?.[kind];
  if (kind !== 'eye' && authored !== undefined && !pose.reducedMotion) return authored * influence.side;
  const sleep = pose.mode === 'sleep' && pose.motion !== 'drag';
  if (kind === 'eye') {
    if (sleep) return 5;
    const closing = Math.max(0, Math.min(1, (pose.blinkDuration || 0) / 0.14));
    return Math.sin(closing * Math.PI) * 5;
  }
  if (pose.reducedMotion) return 0;
  const time = pose.time;
  if (sleep) return Math.sin(time * 1.6 + index * 0.2) * 0.07;
  if (kind === 'tail' || kind === 'leaf' || kind === 'ear' || kind === 'wing') {
    return Math.sin(time * (kind === 'tail' ? 4.2 : 2.8) + index * 0.48) * (kind === 'ear' ? 0.2 : 0.56);
  }
  const tap = influence.side < 0 ? pose.leftPawTap : pose.rightPawTap;
  if (kind === 'arm' && tap) return influence.side * tap * 0.65;
  if (pose.motion === 'walk') return Math.sin(pose.walkPhase ?? time * 11) * influence.side * (kind === 'leg' ? 0.95 : -0.75);
  if (pose.motion === 'drag' || (pose.happyTimer || 0) > 0) {
    return Math.sin(time * 9 + index * 0.8) * 0.62;
  }
  return Math.sin(time * 2.2 + index * 0.65) * (kind === 'arm' ? 0.24 : 0.11);
}

export class PetDeformation {
  private readonly frame: Uint8ClampedArray;
  private readonly influences: Influence[];
  private readonly xOffsets: Float32Array;
  private readonly yOffsets: Float32Array;
  private readonly blinkOffsets: Float32Array;
  private readonly movingPixels: Uint32Array;

  constructor(private readonly source: Uint8ClampedArray, private readonly width: number, private readonly height: number,
    parts: PetMotionPart[]) {
    this.frame = new Uint8ClampedArray(source);
    this.influences = parts.map((part) => partInfluence(part, width, height));
    this.movingPixels = Uint32Array.from(new Set(this.influences.flatMap((effect) => Array.from(effect.pixels))));
    this.xOffsets = new Float32Array(width * height);
    this.yOffsets = new Float32Array(width * height);
    this.blinkOffsets = new Float32Array(width * height);
  }

  render(pose: PetMotionPose) {
    this.xOffsets.fill(0);
    this.yOffsets.fill(0);
    this.blinkOffsets.fill(0);
    for (let index = 0; index < this.influences.length; index++) {
      const influence = this.influences[index];
      const amount = motionAmount(influence, pose, index) * (influence.part.strength ?? 1);
      if (!amount) continue;
      for (let point = 0; point < influence.pixels.length; point++) {
        const pixel = influence.pixels[point];
        if (influence.part.kind === 'eye') {
          this.blinkOffsets[pixel] += influence.y[point] * amount;
        } else {
          this.xOffsets[pixel] += influence.x[point] * amount;
          this.yOffsets[pixel] += influence.y[point] * amount;
        }
      }
    }
    const maxShift = Math.max(1.2, Math.max(this.width, this.height) * 0.022);
    for (const pixel of this.movingPixels) {
      const dx = this.xOffsets[pixel];
      const dy = this.yOffsets[pixel];
      const shift = Math.max(Math.abs(dx), Math.abs(dy));
      const limit = shift > maxShift ? maxShift / shift : 1;
      this.sample(pixel, dx * limit, dy * limit);
    }
    return this.frame;
  }

  private sample(pixel: number, dx: number, dy: number) {
    const { width, height, source, frame: target } = this;
    const offset = pixel * 4;
    const blink = this.blinkOffsets[pixel];
    const sourceY = Math.floor(pixel / width) + dy;
    const sourceX = pixel % width + dx;
    const opaqueAt = (x: number, y: number) => {
      if (x < 1 || y < 1 || x >= width - 1 || y >= height - 1) return false;
      const first = (Math.floor(y) * width + Math.floor(x)) * 4 + 3;
      return source[first] === 255 && source[first + 4] === 255 &&
        source[first + width * 4] === 255 && source[first + width * 4 + 4] === 255;
    };
    // Blinking samples opaque face pixels only. Silhouette alpha always comes from the body pose.
    const closeEye = Math.abs(blink) > 0.025 && source[offset + 3] === 255 &&
      opaqueAt(sourceX - 1, sourceY) && opaqueAt(sourceX + 1, sourceY) &&
      opaqueAt(sourceX - 1, sourceY + blink) && opaqueAt(sourceX + 1, sourceY + blink);
    if (closeEye) dy += blink;
    if (Math.abs(dx) + Math.abs(dy) < 0.025) {
      for (let channel = 0; channel < 4; channel++) target[offset + channel] = source[offset + channel];
      return;
    }
    const x = Math.max(0, Math.min(width - 1, pixel % width + dx));
    const y = Math.max(0, Math.min(height - 1, Math.floor(pixel / width) + dy));
    const left = Math.floor(x);
    const top = Math.floor(y);
    const a = (top * width + left) * 4;
    const b = left < width - 1 ? a + 4 : a;
    const c = top < height - 1 ? a + width * 4 : a;
    const d = left < width - 1 ? c + 4 : c;
    const fx = x - left;
    const fy = y - top;
    const wa = (1 - fx) * (1 - fy) * source[a + 3];
    const wb = fx * (1 - fy) * source[b + 3];
    const wc = (1 - fx) * fy * source[c + 3];
    const wd = fx * fy * source[d + 3];
    const alpha = wa + wb + wc + wd;
    for (let channel = 0; channel < 3; channel++) {
      target[offset + channel] = alpha ? (source[a + channel] * wa + source[b + channel] * wb +
        source[c + channel] * wc + source[d + channel] * wd) / alpha : 0;
    }
    target[offset + 3] = closeEye ? 255 : alpha;
  }
}
