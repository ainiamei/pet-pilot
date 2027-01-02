import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

const maxBytes = 80 * 1024 * 1024;

/** Parse actual pages, including on Windows without a system PDF utility.
 * An image-only PDF can be a valid download, but cannot prove a text requirement. */
export async function pdfBody(bytes: Buffer, limit = 8 * 1024 * 1024) {
  if (
    bytes.length > maxBytes ||
    !bytes.subarray(0, 8).toString('latin1').startsWith('%PDF-') ||
    !/startxref\s+\d+\s+%%EOF\s*$/u.test(bytes.subarray(-1024).toString('latin1'))
  )
    throw Error('PDF 文件结构无效、未写完或超过 80 MB。');
  const { getDocument } = await import('unpdf/pdfjs');
  const task = getDocument({
    data: new Uint8Array(bytes),
    stopAtErrors: true,
    disableFontFace: true,
    useSystemFonts: false,
    useWasm: false,
    verbosity: 0
  });
  try {
    const document = await task.promise;
    if (!document.numPages || document.numPages > 1000) throw Error('无法完整核对 PDF 页数。');
    const pages: string[] = [];
    let size = 0;
    for (let i = 1; i <= document.numPages; i++) {
      const page = await document.getPage(i);
      const { items } = await page.getTextContent();
      const text = items.map((item) => ('str' in item ? item.str + (item.hasEOL ? '\n' : '') : '')).join('');
      size += text.length + 1;
      if (size > limit) throw Error('PDF 正文过长，无法完整核对。');
      pages.push(text.normalize('NFKC'));
      page.cleanup();
    }
    return pages;
  } finally {
    await task.destroy();
  }
}

export async function readPdfBody(file: string, limit?: number) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw Error('无法核对指定的 PDF 文件。');
    const bytes = Buffer.alloc(stat.size);
    if ((await handle.read(bytes, 0, bytes.length, 0)).bytesRead !== stat.size)
      throw Error('未能完整读取 PDF。');
    return (await pdfBody(bytes, limit)).join('\n');
  } finally {
    await handle.close();
  }
}
