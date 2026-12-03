type Color = [number, number, number];

function distance(a: Color, b: Color): number {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}

function dominantMatte(bitmap: Buffer, border: number[]): Color | undefined {
  const buckets = new Map<number, { color: Color; count: number }>();
  for (const pixel of border) {
    const i = pixel * 4;
    if (bitmap[i + 3] < 240) continue;
    const color: Color = [bitmap[i], bitmap[i + 1], bitmap[i + 2]];
    const key = (color[0] >> 4) * 256 + (color[1] >> 4) * 16 + (color[2] >> 4);
    const bucket = buckets.get(key);
    if (bucket) bucket.count++;
    else buckets.set(key, { count: 1, color });
  }
  const modes = [...buckets.values()].sort((a, b) => b.count - a.count).slice(0, 4);
  for (const { color } of modes) {
    const close = border.filter((pixel) => {
      const i = pixel * 4;
      return bitmap[i + 3] >= 240 && distance([bitmap[i], bitmap[i + 1], bitmap[i + 2]], color) <= 24;
    });
    if (close.length < border.length * 0.52) continue;
    const mean: Color = [0, 0, 0];
    for (const pixel of close) {
      for (let channel = 0; channel < 3; channel++) mean[channel] += bitmap[pixel * 4 + channel];
    }
    return [mean[0] / close.length, mean[1] / close.length, mean[2] / close.length];
  }
}

export function cutOutPet(source: Buffer, width: number, height: number) {
  const total = width * height;
  if (!width || !height || source.length !== total * 4) return;
  const border: number[] = [];
  for (let x = 0; x < width; x++) border.push(x, (height - 1) * width + x);
  for (let y = 1; y < height - 1; y++) border.push(y * width, y * width + width - 1);
  const matte = dominantMatte(source, border);
  const mattePeak = matte ? Math.max(...matte) : 0;
  const hasChroma = matte && mattePeak - Math.min(...matte) >= 36;
  const similarToMatte = (pixel: number): boolean => {
    if (!matte) return false;
    const i = pixel * 4;
    const color: Color = [source[i], source[i + 1], source[i + 2]];
    if (distance(color, matte) <= 26) return true;
    if (!hasChroma) return false;
    const ratio = Math.max(...color) / mattePeak;
    if (ratio < 0.47 || ratio > 1.28) return false;
    return distance(color, [matte[0] * ratio, matte[1] * ratio, matte[2] * ratio]) <= 15;
  };
  const queue = new Int32Array(total);
  // 0 is untested, 1 is foreground, and 2 is connected to the backdrop.
  const mask = new Uint8Array(total);
  let end = 0;
  const visit = (pixel: number) => {
    if (mask[pixel]) return;
    if (source[pixel * 4 + 3] <= 8 || similarToMatte(pixel)) {
      mask[pixel] = 2;
      queue[end++] = pixel;
    } else {
      mask[pixel] = 1;
    }
  };
  for (const pixel of border) visit(pixel);
  for (let i = 0; i < end; i++) {
    const pixel = queue[i];
    if (pixel % width > 0) visit(pixel - 1);
    if (pixel % width < width - 1) visit(pixel + 1);
    if (pixel >= width) visit(pixel - width);
    if (pixel < total - width) visit(pixel + width);
  }
  if (border.filter((pixel) => mask[pixel] === 2).length < border.length * 0.92 ||
      end < total * 0.15 || end > total * 0.975) return;

  const pixels = Buffer.from(source);
  for (let pixel = 0; pixel < total; pixel++) {
    const i = pixel * 4;
    const color: Color = [source[i], source[i + 1], source[i + 2]];
    // Leaf gaps, spaces between limbs, and other holes may not reach the frame.
    if (mask[pixel] === 2 || (hasChroma && matte && distance(color, matte) <= 12)) {
      pixels.fill(0, i, i + 4);
    }
  }
  return cropPetAlpha(pixels, width, height);
}

export function cropPetAlpha(pixels: Buffer, width: number, height: number) {
  const total = width * height;
  let occupied = 0, edgeOccupied = 0;
  let left = width, right = 0, top = height, bottom = 0;
  for (let pixel = 0; pixel < total; pixel++) {
    if (pixels[pixel * 4 + 3] <= 8) continue;
    occupied++;
    const x = pixel % width, y = Math.floor(pixel / width);
    if (x === 0 || x === width - 1 || y === 0 || y === height - 1) edgeOccupied++;
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  const cropWidth = right - left + 1, cropHeight = bottom - top + 1;
  // Retain an actual silhouette, with clear space within its bounding box.
  if (occupied < total * 0.025 || occupied > cropWidth * cropHeight * 0.9 ||
      edgeOccupied > 0.12 * (width + height) * 2) return;
  return { pixels, crop: { x: left, y: top, width: cropWidth, height: cropHeight } };
}
