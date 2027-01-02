import type { ImagePlan } from './imageReview';

export function frameSubject(plan: ImagePlan, request: string) {
  return (
    plan.checks.some((check) => /\bof\b/i.test(check.target)) &&
    !/特写|局部|半身|近景|近拍|肖像|微距|裁切|\b(?:close[ -]?up|portrait|macro|cropped|detail shot)\b/i.test(
      request
    )
  );
}

// Conservative hue ranges. Low saturation, highlights and shadows cannot
// identify a part by color, so ignore them rather than infer an outline.
function dominantHue(bytes: Uint8Array, offset: number) {
  const b = bytes[offset],
    g = bytes[offset + 1],
    r = bytes[offset + 2];
  const max = Math.max(r, g, b);
  const chroma = max - Math.min(r, g, b);
  if (bytes[offset + 3] < 240 || max < 90 || chroma < max * 0.55) return;
  const hue =
    (360 + 60 * (max === r ? (g - b) / chroma : max === g ? 2 + (b - r) / chroma : 4 + (r - g) / chroma)) %
    360;
  if (hue < 14 || hue > 345) return 'red';
  if (hue < 40) return 'orange';
  if (hue < 68) return 'yellow';
  if (hue < 165) return 'green';
  if (hue > 193 && hue < 255) return 'blue';
  if (hue >= 255 && hue < 300) return 'purple';
  if (hue >= 300 && hue < 338) return 'pink';
}

/**
 * A localized stripe of a requested color continuing through the frame
 * warrants inspection. It is not proof of clipping or of the part's identity.
 * The caller supplies an opaque 512px PNG as a native BGRA bitmap.
 */
export function boundaryColors(bytes: Uint8Array): Set<string> {
  const side = 512;
  const found = new Set<string>();
  if (bytes.length !== 4 * side * side) return found;
  for (const [origin, along, inward] of [
    [0, 1, side],
    [(side - 1) * side, 1, -side],
    [0, side, 1],
    [side - 1, side, -1]
  ]) {
    const spans = new Map<string, number[]>();
    for (let position = 0; position < side; position++) {
      const pixel = 4 * (origin + along * position);
      const color = dominantHue(bytes, pixel);
      if (
        !color ||
        dominantHue(bytes, pixel + inward * 4 * 4) !== color ||
        dominantHue(bytes, pixel + inward * 4 * 8) !== color
      )
        continue;
      const hits = spans.get(color) ?? [];
      hits.push(position);
      spans.set(color, hits);
    }
    for (const [color, hits] of spans) {
      const width = hits[hits.length - 1] - hits[0] + 1;
      // Exclude isolated tips, scattered noise and broad background bands.
      if (hits.length >= side / 20 && width <= side / 3 && hits.length >= width / 2) found.add(color);
    }
  }
  return found;
}
