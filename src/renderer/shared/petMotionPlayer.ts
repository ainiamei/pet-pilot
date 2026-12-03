import type { PetMotionPart } from '../../shared/petMotion';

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
  const sleep = pose.mode === 'sleep' && pose.motion !== 'drag';
  if (kind === 'eye') {
    if (sleep) return 5;
    const closing = Math.max(0, Math.min(1, (pose.blinkDuration || 0) / 0.14));
    return Math.sin(closing * Math.PI) * 5;
  }
  if (pose.reducedMotion) return 0;
  const time = pose.time;
  if (sleep) return Math.sin(time * 1.6 + index * 0.2) * 0.07;
  if (kind === 'tail' || kind === 'leaf' || kind === 'ear') {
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

export class PetMotionPlayer {
  readonly canvas = document.createElement('canvas');
  private readonly context: CanvasRenderingContext2D;
  private readonly original: ImageData;
  private readonly frame: ImageData;
  private readonly influences: Influence[];
  private readonly xOffsets: Float32Array;
  private readonly yOffsets: Float32Array;
  private readonly movingPixels: Uint32Array;
  private lastTime = -1;

  constructor(image: HTMLImageElement, parts: PetMotionPart[]) {
    const scale = Math.min(1, 180 / Math.max(image.naturalWidth, image.naturalHeight));
    const width = this.canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = this.canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    this.context = this.canvas.getContext('2d', { willReadFrequently: true })!;
    this.context.drawImage(image, 0, 0, width, height);
    this.original = this.context.getImageData(0, 0, width, height);
    this.frame = this.context.createImageData(width, height);
    this.frame.data.set(this.original.data);
    this.influences = parts.map((part) => partInfluence(part, width, height));
    this.movingPixels = Uint32Array.from(new Set(this.influences.flatMap((effect) => Array.from(effect.pixels))));
    this.xOffsets = new Float32Array(width * height);
    this.yOffsets = new Float32Array(width * height);
  }

  render(pose: PetMotionPose) {
    const frameNumber = Math.floor(pose.time * 24);
    if (frameNumber === this.lastTime) return this.canvas;
    this.lastTime = frameNumber;
    this.xOffsets.fill(0);
    this.yOffsets.fill(0);
    for (let index = 0; index < this.influences.length; index++) {
      const influence = this.influences[index];
      const amount = motionAmount(influence, pose, index);
      if (!amount) continue;
      for (let point = 0; point < influence.pixels.length; point++) {
        const pixel = influence.pixels[point];
        this.xOffsets[pixel] += influence.x[point] * amount;
        this.yOffsets[pixel] += influence.y[point] * amount;
      }
    }
    for (const pixel of this.movingPixels) this.sample(pixel, this.xOffsets[pixel], this.yOffsets[pixel]);
    this.context.putImageData(this.frame, 0, 0);
    return this.canvas;
  }

  private sample(pixel: number, dx: number, dy: number) {
    const { width, height, data: source } = this.original;
    const target = this.frame.data;
    const offset = pixel * 4;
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
    target[offset + 3] = alpha;
  }
}
