import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { assertTaskPath } from '../agent/taskPath';
import { parseStreamingMarkdown } from '../../shared/chatMarkdown';
import type { AgentSession } from '../../shared/types';
import { nativeImage } from 'electron';
import { decodeText, tables } from '../manufacturing/tables';
import { inspectOfficeFile, readSlidePreview } from '../office/officeFile';
import type { ChatPreview, PreviewRequest } from '../../shared/chatPreview';

/** A name in prose can request a reveal, but must never grant a file read. */
export async function locateDelivery(session: AgentSession, messageId: string, file: string) {
  const message = session.messages.find((item) => item.id === messageId && item.role === 'assistant');
  if (
    !message ||
    !parseStreamingMarkdown(
      message.content,
      message.sourceReferences,
      false,
      message.artifacts ?? []
    ).links.some((link) => link.action === 'locate' && link.path === file)
  )
    return;
  const roots = new Set([
    session.currentCwd || session.workspaceDir,
    session.workspaceDir,
    ...(message.artifacts ?? []).map((item) => path.dirname(item))
  ]);
  const matches = new Set<string>();
  for (const root of roots) {
    try {
      const candidate = path.resolve(root, file);
      assertTaskPath(session.workspaceDir, candidate);
      if ((await lstat(candidate)).isFile()) matches.add(candidate);
    } catch {
      continue;
    }
  }
  if (matches.size === 1) return [...matches][0];
}

type Document = Exclude<ChatPreview, { kind: 'error' }>;
type Page = Omit<Document, 'bytes'>;
const formats = new Map(
  Object.entries({
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    svg: 'image/svg+xml',
    bmp: 'image/bmp',
    avif: 'image/avif',
    ico: 'image/x-icon',
    wav: 'audio/wav',
    mp3: 'audio/mpeg',
    ogg: 'audio/ogg',
    flac: 'audio/flac',
    m4a: 'audio/mp4',
    mp4: 'video/mp4',
    mov: 'video/quicktime',
    webm: 'video/webm'
  })
);
const mb = 1024 * 1024;
const rowsPerPage = 50;

class PreviewError extends Error {}

function checkPage(page: number, count: number) {
  if (page >= count) throw new PreviewError('页码已失效，请重新打开文件。');
}

async function pdfPage(data: Buffer, index: number): Promise<Page> {
  const { PDFiumLibrary } = await import('@hyzyla/pdfium/inline');
  const library = await PDFiumLibrary.init({ disableBase64Warning: true });
  try {
    const doc = await library.loadDocument(data);
    try {
      const pages = doc.getPageCount();
      checkPage(index, pages);
      const page = doc.getPage(index);
      try {
        const { originalWidth, originalHeight } = page.getOriginalSize();
        const edge = Math.max(originalWidth, originalHeight);
        if (!(edge > 0 && edge < 100000 && Math.min(originalWidth, originalHeight) > edge / 100))
          throw new PreviewError('页面尺寸异常。');
        const raster = await page.render({
          scale: Math.min(4, 1680 / edge),
          colorSpace: 'RGBA',
          transparent: false
        });
        const pixels = Buffer.from(raster.data);
        for (let i = 0; i < pixels.length; i += 4) {
          const red = pixels[i];
          pixels[i] = pixels[i + 2];
          pixels[i + 2] = red;
        }
        const url = nativeImage
          .createFromBitmap(pixels, { width: raster.width, height: raster.height })
          .toDataURL();
        return { pages, content: { kind: 'pdf', url } };
      } finally {
        page.close();
      }
    } finally {
      doc.destroy();
    }
  } finally {
    library.destroy();
  }
}

async function office(name: string, data: Buffer, page: number, sheet: number): Promise<Page> {
  const overview = await inspectOfficeFile(name, { start: page * 100 + 1, limit: 100 }, data);
  if ('sheets' in overview && overview.sheets) {
    const sheets = overview.sheets;
    if (!sheets[sheet]) throw new PreviewError('没有可查看的工作表。');
    const result = await inspectOfficeFile(
      name,
      { sheet: sheets[sheet], start: page * 150 + 1, limit: 150 },
      data
    );
    if (!result.cells) throw new PreviewError('工作表读取失败。');
    const pages = Math.max(1, Math.ceil(result.total / 150));
    checkPage(page, pages);
    const columns = new Set<string>();
    const rows = new Map<string, Map<string, string>>();
    for (const item of result.cells) {
      const parts = /^([A-Z]+)(\d+)$/.exec(item.cell);
      if (!parts) continue;
      columns.add(parts[1]);
      const row = rows.get(parts[2]) ?? new Map<string, string>();
      const value = String(item.value ?? '');
      row.set(
        parts[1],
        (item.formula ? (value ? value + '  ·  ' : '') + '=' + item.formula : value).slice(0, 2048)
      );
      rows.set(parts[2], row);
    }
    const headers = [...columns].sort((a, b) => a.length - b.length || a.localeCompare(b));
    return {
      pages,
      content: {
        kind: 'table',
        sheets,
        label: result.total + ' 个单元格',
        rows: [['', ...headers], ...[...rows].map(([n, row]) => [n, ...headers.map((c) => row.get(c) ?? '')])]
      }
    };
  }
  const pages = Math.max(1, Math.ceil((overview.total ?? 0) / 100));
  checkPage(page, pages);
  const part = overview;
  const text = part.paragraphs
    ?.map((p) => p.text)
    .join('\n\n')
    .trim();
  const label = 'Word 正文';
  return {
    pages,
    content: { kind: 'text', label, text: text || '这一页没有可提取的文字，请用原应用查看图表或图片。' }
  };
}

async function previewBytes(name: string, data: Buffer, page: number, sheet: number): Promise<Page> {
  const ext = path.extname(name).slice(1).toLowerCase();
  if (ext === 'pdf') return pdfPage(data, page);
  if (ext === 'pptx') {
    const result = await readSlidePreview(name, data, page);
    const { pages, text } = result;
    if ('layout' in result && result.layout) {
      const { aspect, layout, incomplete } = result;
      return { pages, content: { kind: 'slide', text, aspect, layout, incomplete } };
    }
    return {
      pages,
      content: {
        kind: 'text',
        label: result.truncated ? '内容过长，仅显示部分文字' : '仅显示幻灯片文字',
        text: text || '当前页没有可预览的文字，请在文件夹中查看原件。'
      }
    };
  }
  if (['docx', 'xlsx'].includes(ext)) return office(name, data, page, sheet);
  const mime = formats.get(ext);
  if (mime) {
    const kind = mime.startsWith('video') ? 'video' : mime.startsWith('audio') ? 'audio' : 'image';
    return { pages: 1, content: { kind, url: 'data:' + mime + ';base64,' + data.toString('base64') } };
  }
  if (['csv', 'tsv'].includes(ext)) {
    const [table] = await tables({ name, bytes: data });
    const rows = table.rows;
    const pages = Math.max(1, Math.ceil((rows.length - 1) / rowsPerPage));
    checkPage(page, pages);
    const offset = page * rowsPerPage + 1;
    const shown = [rows[0], ...rows.slice(offset, offset + rowsPerPage)].filter(Boolean);
    const clipped = shown.some(
      (row) => row.values.length > 100 || row.values.some((value) => value.length > 2048)
    );
    return {
      pages,
      content: {
        kind: 'table',
        label: rows.length + ' 行' + (clipped ? ' · 部分内容已截断' : ''),
        rows: shown.map((row) => row.values.slice(0, 100).map((cell) => cell.slice(0, 2048)))
      }
    };
  }
  if (/^(zip|doc|ppt|xls|rar|7z|exe|dll|dwg)$/.test(ext) || data.includes(0))
    throw new PreviewError('暂不支持内嵌预览，请在文件夹中查看。');
  const text = decodeText(data);
  const pageSize = 30000;
  const pages = Math.max(1, Math.ceil(text.length / pageSize));
  checkPage(page, pages);
  return {
    pages,
    content: {
      kind: 'text',
      text: text.slice(page * pageSize, (page + 1) * pageSize),
      label: ext === 'html' ? 'HTML 源码' : undefined
    }
  };
}

export async function chatPreview(
  { file, page = 0, sheet = 0, revision }: PreviewRequest,
  deliveredDigest?: string
): Promise<ChatPreview> {
  try {
    const stat = await lstat(file);
    if (!stat.isFile()) throw new PreviewError('请选择普通文件，暂不支持文件夹或快捷方式。');
    const size = stat.size;
    const limit = /\.(?:docx|xlsx|pptx|pdf|mp4|mov|webm)$/i.test(file)
      ? 32
      : formats.has(path.extname(file).slice(1).toLowerCase())
        ? 12
        : 4;
    if (!size) throw new PreviewError('这是一个空文件。');
    if (size > limit * mb) throw new PreviewError('文件大于 ' + limit + ' MB，请在文件夹中查看。');
    const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const data = Buffer.alloc(size);
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.dev !== stat.dev || before.ino !== stat.ino || before.size !== size)
        throw new PreviewError('文件已变化，请重新打开。');
      let offset = 0;
      while (offset < size) {
        const { bytesRead } = await handle.read(data, offset, size - offset, offset);
        if (!bytesRead) throw new PreviewError('读取中断，请重新打开文件。');
        offset += bytesRead;
      }
      const after = await handle.stat();
      if (after.size !== size || after.mtimeMs !== before.mtimeMs)
        throw new PreviewError('文件已变化，请重新打开。');
    } finally {
      await handle.close();
    }
    const digest = createHash('sha256').update(data).digest('hex');
    if (deliveredDigest && deliveredDigest !== digest)
      throw new PreviewError('文件已被修改，当前内容与交付版本不一致。请在文件夹中核对原件。');
    if (revision && revision !== digest)
      throw new PreviewError('文件在预览时发生了变化。请关闭预览后重新打开。');
    return { bytes: size, revision: digest, ...(await previewBytes(path.basename(file), data, page, sheet)) };
  } catch (error) {
    return {
      kind: 'error',
      message:
        error instanceof PreviewError
          ? error.message
          : error instanceof Error && 'code' in error && error.code === 'ENOENT'
            ? '找不到该文件，可能已被移走或删除。'
            : '无法预览此文件，请检查权限、文件格式或加密状态。'
    };
  }
}
