import path from 'node:path';
import { readFileSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';

interface Kernel {
  ReadStepFile(bytes: Uint8Array, options: Record<string, string | number>): unknown;
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

// Bound the whole part in its supplied orientation. Nodes for drawing
// annotations, unreferenced construction points and assembly transforms are
// not a substitute for vertices read from the tessellated solid.
async function inspect(bytes: unknown) {
  if (!(bytes instanceof Uint8Array)) throw Error('无效的 STEP 输入。');
  const init: (options: { wasmBinary: Buffer }) => Promise<Kernel> = require(
    path.join(__dirname, 'step', 'occt-import-js.js')
  );
  const kernel = await init({
    wasmBinary: readFileSync(path.join(__dirname, 'step', 'occt-import-js.wasm'))
  });
  const result = kernel.ReadStepFile(bytes, {
    linearUnit: 'millimeter',
    linearDeflectionType: 'bounding_box_ratio',
    linearDeflection: 0.0001,
    angularDeflection: 0.15
  });
  if (
    !object(result) ||
    result.success !== true ||
    !Array.isArray(result.meshes) ||
    result.meshes.length !== 1
  )
    throw Error('请提供仅含一个可读取实体的 STEP 零件，装配体请拆分后再报价。');
  const mesh = result.meshes[0];
  const values: unknown = mesh?.attributes?.position?.array;
  const indices: unknown = mesh?.index?.array;
  if (
    !Array.isArray(values) ||
    !Array.isArray(indices) ||
    indices.length < 12 ||
    indices.length % 3 ||
    indices.length > 3000000 ||
    values.length % 3
  )
    throw Error('零件网格不完整或过于复杂。');
  const min = [Infinity, Infinity, Infinity],
    max = [-Infinity, -Infinity, -Infinity];
  for (const index of indices) {
    if (!Number.isSafeInteger(index) || index < 0 || index * 3 + 2 >= values.length)
      throw Error('STEP 网格索引无效。');
    for (let axis = 0; axis < 3; axis++) {
      const value = values[index * 3 + axis];
      if (!Number.isFinite(value) || Math.abs(value) > 1e8) throw Error('STEP 坐标超出范围。');
      min[axis] = Math.min(min[axis], value);
      max[axis] = Math.max(max[axis], value);
    }
  }
  const dimensions = max.map((v, i) => Math.round((v - min[i]) * 1000) / 1000);
  if (dimensions.some((n) => n <= 0)) throw Error('请提供三维零件。');
  return dimensions;
}
void inspect(workerData).then(
  (dimensions) => parentPort?.postMessage({ dimensions }),
  (err) => parentPort?.postMessage({ error: err instanceof Error ? err.message : '无法读取 STEP 文件。' })
);
