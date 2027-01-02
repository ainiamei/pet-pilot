import { addAbortListener } from 'node:events';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { app, nativeImage } from 'electron';
import type { Worker } from 'tesseract.js';
import { offlineDigitEvidence } from './ocrEvidence';

export async function recognizeOfflineText(
  file: string | Buffer,
  digits: boolean | number,
  signal?: AbortSignal,
  languageHint = ''
): Promise<string> {
  const deadline = AbortSignal.any([AbortSignal.timeout(25000), ...(signal ? [signal] : [])]);
  const wsRoot = process.env.PETPILOT_WORKSPACE_ROOT;
  const root =
    app.isPackaged && !wsRoot
      ? path.join(process.resourcesPath, 'offline')
      : path.join(wsRoot || app.getAppPath(), 'offline-assets', `${process.platform}-${process.arch}`);
  const langPath = path.join(root, 'ocr');
  const chinese = /繁[体體]|正體|[這讀識圖擷]|traditional chinese/i.test(languageHint)
    ? 'chi_tra'
    : 'chi_sim';
  const languages = digits ? ['eng'] : [chinese, 'eng'];
  let worker: Worker | undefined;
  let listener: ReturnType<typeof addAbortListener> | undefined;
  let abandoned = false;
  try {
    await Promise.all(languages.map((code) => access(path.join(langPath, code + '.traineddata'))));
    deadline.throwIfAborted();
    const source =
      typeof file === 'string' ? nativeImage.createFromPath(file) : nativeImage.createFromBuffer(file);
    if (source.isEmpty()) return '';
    const { width, height } = source.getSize();
    const limit = 2048;
    const image =
      Math.max(width, height) > limit
        ? source.resize(width >= height ? { width: limit } : { height: limit })
        : source;
    const { createWorker, OEM, PSM } = require('tesseract.js') as typeof import('tesseract.js');
    const entry = require.resolve('tesseract.js/src/worker-script/node/index.js');
    const workerPath = app.isPackaged ? entry.replace(/([/\\]app\.asar)(?=[/\\])/, '$1.unpacked') : entry;
    const finished = new Promise<never>((_, reject) => {
      listener = addAbortListener(deadline, () => reject(deadline.reason));
    });
    let failWorker: (error: Error) => void = () => {};
    const workerFailure = new Promise<never>((_, reject) => {
      failWorker = reject;
    });
    const reading = (async () => {
      const active = await createWorker(languages, OEM.LSTM_ONLY, {
        workerPath,
        langPath,
        gzip: false,
        cacheMethod: 'none',
        errorHandler: () => failWorker(new Error('离线 OCR 初始化或识读失败。'))
      });
      if (abandoned) {
        await active.terminate();
        return '';
      }
      worker = active;
      const png = image.toPNG();
      await active.setParameters({ tessedit_pageseg_mode: digits ? PSM.SPARSE_TEXT : PSM.AUTO });
      if (digits) {
        const { data } = await active.recognize(png, {}, { text: true, blocks: true });
        return offlineDigitEvidence(data, typeof digits === 'number' ? digits : undefined);
      }
      let { data } = await active.recognize(png);
      if (data.confidence < 88) {
        deadline.throwIfAborted();
        await active.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK });
        const block = await active.recognize(png);
        if (block.data.confidence > data.confidence) data = block.data;
      }
      return data.confidence >= 38 ? data.text.trim().slice(0, 12000) : '';
    })();
    return await Promise.race([reading, finished, workerFailure]);
  } catch {
    signal?.throwIfAborted();
    return '';
  } finally {
    abandoned = true;
    listener?.[Symbol.dispose]();
    await worker?.terminate().catch(() => {});
  }
}
