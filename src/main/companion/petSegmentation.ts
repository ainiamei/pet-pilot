import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { app, type NativeImage } from 'electron';
import { cropPetAlpha } from './petCutout';

const size = 320;
const channelSize = size * size;

export async function segmentPet(source: NativeImage, signal?: AbortSignal, variant: 'segment' | 'tight' = 'segment') {
  const wsRoot = process.env.PETPILOT_WORKSPACE_ROOT;
  const root = app.isPackaged && !wsRoot ? path.join(process.resourcesPath, 'offline')
    : path.join(wsRoot || app.getAppPath(), 'offline-assets', `${process.platform}-${process.arch}`);
  const weights = await readFile(path.join(root, 'segmentation', 'u2netp.onnx'));
  const ort = require('onnxruntime-web/wasm') as typeof import('onnxruntime-web/wasm');
  ort.env.wasm.numThreads = 1;
  const session = await ort.InferenceSession.create(weights, { executionProviders: ['wasm'] });
  try {
    signal?.throwIfAborted();
    const bitmap = source.resize({ width: size, height: size, quality: 'good' }).toBitmap();
    const tensor = new Float32Array(channelSize * 3);
    const means = [0.485, 0.456, 0.406];
    const deviations = [0.229, 0.224, 0.225];
    for (let i = 0; i < channelSize; i++) {
      for (let channel = 0; channel < 3; channel++) {
        const value = bitmap[4 * i + 2 - channel] / 255;
        tensor[channel * channelSize + i] = (value - means[channel]) / deviations[channel];
      }
    }
    const [output] = session.outputNames;
    const results = await session.run({
      [session.inputNames[0]]: new ort.Tensor('float32', tensor, [1, 3, size, size])
    }, [output]);
    const probabilities = results[output].data;
    if (!(probabilities instanceof Float32Array) || probabilities.length !== channelSize) return;
    let low = 1, high = 0;
    for (const value of probabilities) {
      low = Math.min(low, value);
      high = Math.max(high, value);
    }
    if (high - low < 0.2) return;
    signal?.throwIfAborted();
    const threshold = variant === 'tight' ? 0.54 : 0.43;
    const { width, height } = source.getSize();
    const pixels = source.toBitmap();
    for (let y = 0; y < height; y++) {
      const py = y * (size - 1) / Math.max(1, height - 1);
      const y0 = Math.floor(py);
      const y1 = Math.min(y0 + 1, size - 1);
      for (let x = 0; x < width; x++) {
        const px = x * (size - 1) / Math.max(1, width - 1);
        const x0 = Math.floor(px);
        const x1 = Math.min(x0 + 1, size - 1);
        const top = probabilities[y0 * size + x0] * (1 - px + x0) + probabilities[y0 * size + x1] * (px - x0);
        const bottom = probabilities[y1 * size + x0] * (1 - px + x0) + probabilities[y1 * size + x1] * (px - x0);
        const confidence = (top * (1 - py + y0) + bottom * (py - y0) - low) / (high - low);
        const alpha = Math.max(0, Math.min(1, (confidence - threshold) / (0.86 - threshold)));
        const offset = (y * width + x) * 4;
        for (let channel = 0; channel < 4; channel++) pixels[offset + channel] = Math.round(pixels[offset + channel] * alpha);
      }
    }
    return cropPetAlpha(pixels, width, height);
  } finally {
    await session.release();
  }
}
