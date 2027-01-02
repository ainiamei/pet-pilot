import path from 'node:path';
import { Worker } from 'node:worker_threads';

export function readStep(bytes: Buffer, signal: AbortSignal): Promise<number[]> {
  signal.throwIfAborted();
  if (!/^\s*ISO-10303-21;/i.test(bytes.subarray(0, 90).toString('ascii')))
    throw Error('请提供有效的 STEP 或 STP 文件。');
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'stepWorker.js'), {
      workerData: bytes,
      execArgv: [],
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: 256 }
    });
    const stop = () => {
      reject(Error('STEP 解析已取消或超时。'));
      void worker.terminate();
    };
    const timer = setTimeout(stop, 45000);
    signal.addEventListener('abort', stop, { once: true });
    worker.once('error', reject);
    worker.once('exit', () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      reject(Error('STEP 解析中断。'));
    });
    worker.once('message', (data: unknown) => {
      void worker.terminate();
      if (
        data &&
        typeof data === 'object' &&
        'dimensions' in data &&
        Array.isArray(data.dimensions) &&
        data.dimensions.length === 3 &&
        data.dimensions.every((n) => Number.isFinite(n) && n > 0)
      )
        resolve(data.dimensions);
      else
        reject(
          Error(
            data && typeof data === 'object' && 'error' in data && typeof data.error === 'string'
              ? data.error
              : '无法核对 STEP 尺寸。'
          )
        );
    });
  });
}
