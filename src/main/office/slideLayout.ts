import type { Document, Element } from '@xmldom/xmldom';
import path from 'node:path';
import type { SlideBlock, SlideContent, SlideSeries } from '../../shared/presentation';
import { slideGrid } from './slideGrid';

type XmlReader = (name: string, root: string) => Promise<Document>;
type BytesReader = (name: string) => Promise<Buffer>;
interface Part {
  name: string;
  doc: Document;
  relations: Element[];
}

function nodes(parent: Document | Element | undefined, name: string) {
  return Array.from(parent?.getElementsByTagNameNS('*', name) ?? []);
}
function children(node: Element | undefined) {
  return Array.from(node?.childNodes ?? []).filter((item): item is Element => item.nodeType === 1);
}
function child(node: Element | undefined, name: string) {
  return children(node).find((item) => item.localName === name);
}
function number(node: Element | undefined, key: string, fallback = 0) {
  const raw = node?.getAttribute(key);
  return raw && Number.isFinite(Number(raw)) ? Number(raw) : fallback;
}
function flag(node: Element | undefined, key: string) {
  return /^(?:true|1)$/.test(node?.getAttribute(key) ?? '');
}
function relation(part: Part, type: string, id?: string) {
  const refs = part.relations.filter(
    (rel) => rel.getAttribute('Type')?.endsWith('/' + type) && (!id || rel.getAttribute('Id') === id)
  );
  if (refs.length !== 1) return;
  const target = refs[0].getAttribute('Target');
  if (
    !target ||
    /[:\\#?\0]/.test(target) ||
    !['', 'Internal'].includes(refs[0].getAttribute('TargetMode') ?? '')
  )
    return;
  return path.posix.normalize(
    target.startsWith('/') ? target.slice(1) : path.posix.join(path.posix.dirname(part.name), target)
  );
}

function colors(theme?: Document) {
  const palette = new Map([
    ['dk1', '#000000'],
    ['lt1', '#ffffff'],
    ['dk2', '#1F497D'],
    ['lt2', '#EEECE1']
  ]);
  for (const entry of children(nodes(theme, 'clrScheme')[0])) {
    const value =
      child(entry, 'srgbClr')?.getAttribute('val') ?? child(entry, 'sysClr')?.getAttribute('lastClr');
    if (value && entry.localName && /^[0-9A-F]{6}$/i.test(value)) palette.set(entry.localName, '#' + value);
  }
  const aliases = new Map([
    ['tx1', 'dk1'],
    ['bg1', 'lt1'],
    ['tx2', 'dk2'],
    ['bg2', 'lt2']
  ]);
  return (parent: Element | undefined) => {
    const fill = child(parent, 'solidFill');
    const raw = child(fill, 'srgbClr')?.getAttribute('val');
    if (raw && /^[0-9A-F]{6}$/i.test(raw)) return '#' + raw;
    const scheme = child(fill, 'schemeClr')?.getAttribute('val');
    if (scheme) return palette.get(aliases.get(scheme) ?? scheme);
  };
}

// Only accept bounded embedded raster data. No SVG, HTML, network references,
// arbitrary ZIP paths or document-provided content types reach an image src.
function imageMime(data: Buffer) {
  let width = 0,
    height = 0;
  const png = data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (png && data.length >= 24 && data.toString('ascii', 12, 16) === 'IHDR') {
    width = data.readUInt32BE(16);
    height = data.readUInt32BE(20);
  } else if (data[0] === 255 && data[1] === 216) {
    for (let i = 2; i + 8 < data.length && data[i] === 255; ) {
      const tag = data[i + 1];
      if (tag === 255) {
        i++;
        continue;
      }
      const size = data.readUInt16BE(i + 2);
      if (size < 2 || i + 2 + size > data.length || tag === 218) break;
      if ([192, 193, 194].includes(tag) && size >= 8) {
        height = data.readUInt16BE(i + 5);
        width = data.readUInt16BE(i + 7);
        break;
      }
      i += 2 + size;
    }
  }
  if (width > 0 && height > 0 && width * height <= 16000000 && Math.max(width, height) <= 12000)
    return { mime: png ? 'image/png' : 'image/jpeg', pixels: width * height };
}

interface Transform {
  x: number;
  y: number;
  sx: number;
  sy: number;
}
function bounds(transform: Element | undefined, space: Transform) {
  const off = child(transform, 'off'),
    ext = child(transform, 'ext');
  if (!off || !ext) return;
  const x = space.x + number(off, 'x') * space.sx,
    y = space.y + number(off, 'y') * space.sy;
  const width = number(ext, 'cx') * space.sx,
    height = number(ext, 'cy') * space.sy;
  if (
    !(
      width > 0 &&
      height > 0 &&
      width <= 5 &&
      height <= 5 &&
      x < 1 &&
      y < 1 &&
      x + width > 0 &&
      y + height > 0
    )
  )
    return;
  return { x, y, width, height };
}

function paragraphLines(body: Element | undefined) {
  return nodes(body, 'p')
    .map((p) =>
      children(p)
        .map((run) =>
          run.localName === 'br'
            ? '\n'
            : nodes(run, 't')
                .map((t) => t.textContent ?? '')
                .join('')
        )
        .join('')
    )
    .join('\n');
}

/** Render ordinary, unmerged PowerPoint tables without changing the stricter export
 * reader. Omit a grid when rows or coordinates are ambiguous. */
function previewTable(
  table: Element,
  box: NonNullable<ReturnType<typeof bounds>>,
  scale: number,
  fill: ReturnType<typeof colors>
): SlideBlock[] | undefined {
  const rows = nodes(table, 'tr');
  const columns = nodes(table, 'gridCol');
  if (!rows.length || !columns.length || columns.length > 30 || rows.length * columns.length > 240) return;
  const widths = columns.map((column) => number(column, 'w'));
  const heights = rows.map((row) => number(row, 'h'));
  if ([...widths, ...heights].some((n) => n <= 0 || !Number.isSafeInteger(n))) return;
  const totalWidth = widths.reduce((a, b) => a + b, 0);
  const totalHeight = heights.reduce((a, b) => a + b, 0);
  const blocks: SlideBlock[] = [];
  let y = box.y;
  for (const [i, row] of rows.entries()) {
    const cells = nodes(row, 'tc');
    if (cells.length !== columns.length) return;
    const height = (box.height * heights[i]) / totalHeight;
    let x = box.x;
    for (const [j, cell] of cells.entries()) {
      if (
        flag(cell, 'hMerge') ||
        flag(cell, 'vMerge') ||
        number(cell, 'rowSpan', 1) !== 1 ||
        number(cell, 'gridSpan', 1) !== 1 ||
        nodes(cell, 'blip').length
      )
        return;
      const width = (box.width * widths[j]) / totalWidth;
      const body = child(cell, 'txBody');
      const properties = child(cell, 'tcPr');
      const run = nodes(body, 'rPr')[0] ?? nodes(body, 'defRPr')[0];
      const align = nodes(body, 'pPr')[0]?.getAttribute('algn');
      const font = number(run, 'sz', 1400) * 127 * scale;
      blocks.push({
        x,
        y,
        width,
        height,
        text: paragraphLines(body),
        size: font > 0 && font < 0.3 ? font : 0.015,
        color: fill(run) ?? '#162839',
        background: fill(properties) ?? (i ? '#FFFFFF' : '#E6EDF5'),
        bold: flag(run, 'b'),
        vertical: 'center',
        align: align === 'ctr' ? 'center' : align === 'r' ? 'right' : 'left',
        padding: [0, 0.005, 0, 0.005],
        border: { color: '#C3CEDA', width: 0.0006 },
        clipText: true
      });
      x += width;
    }
    y += height;
  }
  return blocks;
}

/** A display-only interpretation of the current slide, never used for
 * document verification, editing coordinates, or PDF export. */
export async function slideLayout(
  name: string,
  doc: Document,
  width: number,
  height: number,
  readXml: XmlReader,
  readBytes: BytesReader,
  chartData: () => Promise<SlideSeries[][]>
) {
  let incomplete = false;
  async function part(name: string, doc: Document): Promise<Part> {
    const rel = path.posix.join(path.posix.dirname(name), '_rels', path.posix.basename(name) + '.rels');
    const relations = await readXml(rel, 'Relationships').then(
      (xml) => nodes(xml, 'Relationship'),
      () => []
    );
    return { name, doc, relations };
  }
  async function parent(
    source: Part | undefined,
    type: 'slideLayout' | 'slideMaster' | 'theme',
    root: string
  ) {
    if (!source) return;
    const target = relation(source, type);
    if (
      !target ||
      !target.startsWith('ppt/' + (type === 'theme' ? 'theme' : type + 's') + '/') ||
      !target.endsWith('.xml')
    )
      return;
    return part(target, await readXml(target, root));
  }
  const slide = await part(name, doc);
  const layout = await parent(slide, 'slideLayout', 'sldLayout');
  const master = await parent(layout, 'slideMaster', 'sldMaster');
  const theme = await parent(master, 'theme', 'theme');
  const fill = colors(theme?.doc);
  const inherited = [layout, master].filter((item): item is Part => !!item);
  const blocks: SlideBlock[] = [];
  const space = { x: 0, y: 0, sx: 1 / width, sy: 1 / height };
  const blank = {
    text: '',
    size: 0,
    color: '#162839',
    bold: false,
    align: 'left',
    vertical: 'start'
  } as const;
  const result: SlideContent = { blocks, paragraphs: [], notes: '', background: '#fff', textOnly: false };
  let imageBytes = 0;
  let imagePixels = 0;
  async function picture(source: Part, element: Element) {
    const blip = nodes(element, 'blip')[0];
    const id = Array.from(blip?.attributes ?? []).find((attr) => attr.localName === 'embed')?.value;
    const target = id && relation(source, 'image', id);
    if (!target || !/^ppt\/media\/[^/]+\.(png|jpe?g)$/i.test(target)) return;
    const data = await readBytes(target);
    imageBytes += data.length;
    if (imageBytes > 10 * 1024 * 1024) return;
    const metadata = imageMime(data);
    if (!metadata) return;
    imagePixels += metadata.pixels;
    if (imagePixels > 24000000) return;
    const { mime } = metadata;
    const src = nodes(element, 'srcRect')[0];
    const [l, t, r, b] = ['l', 't', 'r', 'b'].map((key) => number(src, key) / 100000);
    const w = 1 - l - r,
      h = 1 - t - b;
    if (w < 0.05 || h < 0.05 || [l, t, r, b].some((n) => Math.abs(n) > 1)) return;
    return {
      alt: nodes(element, 'cNvPr')[0]?.getAttribute('descr')?.slice(0, 300) ?? '',
      url: 'data:' + mime + ';base64,' + data.toString('base64'),
      crop: { x: -l / w, y: -t / h, width: 1 / w, height: 1 / h }
    };
  }
  for (const source of [slide, ...inherited]) {
    const bg = nodes(source.doc, 'bg')[0];
    if (!bg) continue;
    const props = child(bg, 'bgPr');
    result.background = fill(props) ?? '#ffffff';
    if (nodes(bg, 'blip').length) {
      const image = await picture(source, bg);
      if (image) blocks.push({ ...blank, x: 0, y: 0, width: 1, height: 1, picture: image });
      else incomplete = true;
    }
    if (nodes(bg, 'gradFill').length || child(bg, 'bgRef')) incomplete = true;
    break;
  }
  const placeholders = inherited.flatMap((source) =>
    nodes(source.doc, 'sp').filter((sp) => nodes(sp, 'ph').length)
  );
  let visited = 0;
  async function draw(source: Part, tree: Element, space: Transform, depth = 0) {
    if (depth > 8) throw Error('幻灯片组合层级过深。');
    for (const shape of children(tree)) {
      const kind = shape.localName ?? '';
      if (['nvGrpSpPr', 'grpSpPr', 'extLst'].includes(kind)) continue;
      if (++visited > 300) throw Error('幻灯片对象过多。');
      if (flag(nodes(shape, 'cNvPr')[0], 'hidden')) continue;
      const ph = kind === 'sp' ? nodes(shape, 'ph')[0] : undefined;
      if (ph && source !== slide) continue;
      const inheritedShape =
        ph &&
        placeholders.find((sp) => {
          const other = nodes(sp, 'ph')[0];
          return (
            (ph.getAttribute('idx') ?? '0') === (other.getAttribute('idx') ?? '0') &&
            (ph.getAttribute('idx') || ph.getAttribute('type') === other.getAttribute('type'))
          );
        });
      const props = child(shape, kind === 'grpSp' ? 'grpSpPr' : 'spPr');
      const tr = child(props, 'xfrm') ?? child(shape, 'xfrm') ?? nodes(inheritedShape, 'xfrm')[0];
      const box = bounds(tr, space);
      if (!box) {
        incomplete = true;
        continue;
      }
      const rotation = (number(tr, 'rot') / 60000) % 360;
      if (kind === 'grpSp') {
        const off = child(tr, 'chOff'),
          ext = child(tr, 'chExt');
        const sx = box.width / number(ext, 'cx'),
          sy = box.height / number(ext, 'cy');
        if (
          rotation ||
          flag(tr, 'flipH') ||
          flag(tr, 'flipV') ||
          !(sx > 0 && sy > 0 && Number.isFinite(sx + sy))
        ) {
          incomplete = true;
          continue;
        }
        await draw(
          source,
          shape,
          { sx, sy, x: box.x - number(off, 'x') * sx, y: box.y - number(off, 'y') * sy },
          depth + 1
        );
        continue;
      }
      if (kind === 'graphicFrame' && source === slide) {
        const grid = slideGrid(doc, width, height);
        if (grid) {
          blocks.push(...grid.blocks);
          continue;
        }
        const table = nodes(shape, 'tbl')[0];
        if (table && !rotation) {
          const cells = previewTable(table, box, space.sx, fill);
          if (cells) {
            blocks.push(...cells);
            continue;
          }
        }
        if (!result.chart && nodes(shape, 'chart').length && nodes(doc, 'chart').length === 1) {
          const series = await chartData().catch(() => []);
          const chart = series[0]?.[0];
          if (
            series.length === 1 &&
            series[0].length === 1 &&
            chart &&
            chart.labels.length >= 2 &&
            chart.labels.length <= 12 &&
            (chart.kind !== 'pie' ||
              (chart.values.length <= 8 &&
                chart.values.every((n) => n >= 0) &&
                chart.values.some((n) => n > 0)))
          ) {
            result.chart = { ...box, ...chart, beforeBlock: blocks.length };
            continue;
          }
        }
        incomplete = true;
        continue;
      }
      if (kind === 'pic' || child(props, 'blipFill')) {
        const image = await picture(source, shape);
        if (image) blocks.push({ ...blank, ...box, rotation, picture: image });
        else incomplete = true;
        continue;
      }
      if (kind !== 'sp') {
        incomplete = true;
        continue;
      }
      const body = child(shape, 'txBody'),
        bodyProps = child(body, 'bodyPr');
      const text = paragraphLines(body);
      const run = nodes(body, 'rPr')[0],
        defaults = nodes(body, 'defRPr')[0] ?? nodes(inheritedShape, 'defRPr')[0];
      const align = nodes(body, 'pPr')[0]?.getAttribute('algn');
      const anchor = bodyProps?.getAttribute('anchor');
      const size = number(run, 'sz', number(defaults, 'sz', 1800)) * 127 * space.sx;
      const geometry = child(props, 'prstGeom')?.getAttribute('prst') ?? 'rect';
      const line = child(props, 'ln');
      const borderColor = fill(line);
      const background = fill(props);
      if (
        !['ellipse', 'rect', 'roundRect', 'chevron'].includes(geometry) ||
        child(props, 'gradFill') ||
        child(props, 'custGeom') ||
        bodyProps?.hasAttribute('vert')
      )
        incomplete = true;
      if (!text && !background && !borderColor) continue;
      const inset = (key: string, value: number) =>
        Math.max(0, Math.min(0.1, number(bodyProps, key, value) * space.sx));
      blocks.push({
        ...box,
        rotation,
        text,
        background,
        geometry:
          geometry === 'roundRect' || geometry === 'ellipse' || geometry === 'chevron' ? geometry : 'rect',
        size: size > 0 && size < 0.3 ? size : (1800 * 127) / width,
        padding: text
          ? [inset('tIns', 45720), inset('rIns', 91440), inset('bIns', 45720), inset('lIns', 91440)]
          : undefined,
        color: fill(run) ?? fill(defaults) ?? '#162839',
        bold: flag(run, 'b'),
        italic: flag(run, 'i'),
        border: borderColor
          ? { color: borderColor, width: Math.min(0.05, number(line, 'w', 12700) * space.sx) }
          : undefined,
        align: align === 'ctr' ? 'center' : align === 'r' ? 'right' : 'left',
        vertical: anchor === 'ctr' ? 'center' : anchor === 'b' ? 'end' : 'start'
      });
    }
  }
  const hideMaster = (part: Part) =>
    /^(0|false)$/.test(part.doc.documentElement?.getAttribute('showMasterSp') ?? '');
  const layers = hideMaster(slide)
    ? [slide]
    : [master && layout && !hideMaster(layout) ? master : undefined, layout, slide];
  for (const source of layers) {
    if (!source) continue;
    const tree = nodes(source.doc, 'spTree')[0];
    if (tree) await draw(source, tree, space);
  }
  result.textOnly = !blocks.length && !result.chart;
  return { layout: result, incomplete: incomplete || result.textOnly };
}
