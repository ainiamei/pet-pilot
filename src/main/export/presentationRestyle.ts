import { DOMParser, XMLSerializer, type Document } from '@xmldom/xmldom';
import JSZip from 'jszip';
import type { PresentationDesign, SlideContent, SlideDeck } from '../../shared/presentation';
import { composePresentation, type PresentationPage } from './presentationExporter';
import { designNames, paletteFor } from './presentationDesign';
import { savedArtwork, sheetArea, type Artwork } from './presentationArtwork';
import { updateFolio } from '../office/slideSequence';

const unsupported = '这份文件包含无法无损重排的版式或对象。请使用 Intovo 生成的可编辑原稿，原文件未修改。';

export interface SlideArtwork {
  slide: Document;
  chart?: Document;
}

function content(page: SlideContent, position: number): PresentationPage {
  // Match the folio by position, not by text. A body point can itself be a
  // two-digit number or start with “来源”.
  const blocks = page.blocks.filter((block) => block.text);
  if (page.table) blocks.splice(blocks.length - page.table.flat().filter(Boolean).length);
  const number = blocks.pop();
  if (number?.text !== String(position).padStart(2, '0') || number.x < 0.85) throw Error(unsupported);
  const footer = blocks.at(-1);
  const source = footer && footer.y > 0.9 ? blocks.pop()?.text : undefined;
  const title = blocks.shift()?.text;
  if (title && page.table && !blocks.length && !page.chart)
    return { title, points: [], source, table: page.table, tablePart: page.tablePart };
  const points = blocks.map((block) => block.text.split('\n'));
  if (!title || !points.length || points.flat().length > 9 || (page.chart && points.length !== 4))
    throw Error(unsupported);
  return { title, points, source, chart: page.chart };
}

/** Compare the actual drawing trees before replacing anything. Text edits
 * add xml:space, but an extra object, link, animation or custom style must
 * prevent regeneration even if the slide has a native title marker. */
function signature(slide: Document) {
  // These documents are disposable, never serialized back into the source.
  for (const node of Array.from(slide.getElementsByTagNameNS('*', 't'))) {
    node.removeAttributeNS('http://www.w3.org/XML/1998/namespace', 'space');
  }
  return new XMLSerializer().serializeToString(slide.documentElement!);
}

function designOf(cover: SlideContent) {
  const candidates: PresentationDesign[] = ['night', 'guide', 'minimal', 'report'];
  return candidates.find((key) => {
    const palette = paletteFor(key);
    return cover.background === '#' + (key === 'night' ? palette.ink : palette.paper);
  });
}

function artworkOf(slide: Document) {
  return savedArtwork(
    Array.from(slide.getElementsByTagNameNS('*', 'cNvPr'), (node) => node.getAttribute('name') ?? '')
  );
}

function fontOf(slide: Document) {
  const font = slide.getElementsByTagNameNS('*', 'latin').item(0)?.getAttribute('typeface');
  if (!font || !['Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans CJK SC'].includes(font))
    throw Error(unsupported);
  return font;
}

// The cover is always the first part generated, but can be displayed anywhere.
// Read the folio in display order and reconstruct layout neighbours in creation order.
function layout(deck: SlideDeck, layoutOrder?: number[]) {
  const order = layoutOrder ?? deck.slides.map((_, i) => i + 1);
  const logical = order.map((_, i) => order.indexOf(i + 1));
  const cover = logical[0];
  const [title, subtitle] = deck.slides[cover].paragraphs;
  const pages = logical.slice(1).map((i) => content(deck.slides[i], i + 1));
  return { title, subtitle, pages, cover, logical, order };
}

async function render(
  source: ReturnType<typeof layout>,
  key: PresentationDesign,
  font: string,
  artwork: (Artwork | undefined)[],
  onlySlide?: number
) {
  const { title, subtitle, pages, logical, order } = source;
  const presentation = composePresentation(
    title,
    subtitle,
    pages,
    key,
    font,
    logical.map((i) => artwork[i]),
    onlySlide === undefined ? undefined : order[onlySlide] - 1
  );
  const data = await presentation.write({ outputType: 'nodebuffer' });
  if (!Buffer.isBuffer(data)) throw Error(unsupported);
  const zip = await JSZip.loadAsync(data);
  return async (index: number) => {
    const original = order[index];
    const position = onlySlide === undefined ? original : 1;
    const xml = await zip.file('ppt/slides/slide' + position + '.xml')?.async('string');
    if (!xml) throw Error(unsupported);
    const slide = new DOMParser().parseFromString(xml, 'application/xml');
    // PptxGenJS numbers a one-page render from 1. Restore its real ordinal
    // before the exact comparison so custom slide names still fail closed.
    if (onlySlide !== undefined)
      slide
        .getElementsByTagNameNS('*', 'cSld')
        .item(0)
        ?.setAttribute('name', 'Slide ' + original);
    if (original !== index + 1) updateFolio(slide, original, index + 1, order.length);
    return slide;
  };
}

/** Retarget a native cell outline before applying a text patch. Compare the
 * whole slide, including IDs, fills and coordinates, before regenerating it.
 * Text edits still go through the normal per-paragraph checks afterwards. */
export async function prepareDiagram(
  deck: SlideDeck,
  index: number,
  xml: Document,
  expected: string[],
  layoutOrder?: number[]
) {
  const slide = deck.slides[index];
  const original = layoutOrder?.[index] ?? index + 1;
  if (original === 1 || !slide?.editing?.native || slide.textOnly || artworkOf(xml) !== 'selection')
    return xml;
  const page = content(slide, index + 1);
  const text = [page.title, ...page.points.flat()].join('\n');
  const diagramText = expected.slice(0, page.points.length + 1).join('\n');
  if (JSON.stringify(sheetArea(text)) === JSON.stringify(sheetArea(diagramText))) return xml;
  const source = layout(deck, layoutOrder);
  const key = designOf(deck.slides[source.cover]);
  if (!key || deck.aspect !== 16 / 9 || deck.slides.length > 49 || slide.chart) throw Error(unsupported);
  const font = fontOf(xml);
  const artwork = deck.slides.map((_, i) => (i === index ? ('selection' as const) : undefined));
  const reference = await render(source, key, font, artwork, index);
  if (signature(await reference(index)) !== signature(xml)) throw Error(unsupported);
  source.pages[original - 2].diagramText = diagramText;
  const next = await render(source, key, font, artwork, index);
  return next(index);
}

/** Render only a layout reference and the new drawing parts. The original
 * package retains its notes, relationships, native charts and workbooks. */
export function planRestyle(deck: SlideDeck, design: PresentationDesign) {
  if (
    deck.slides.length < 2 ||
    deck.slides.length > 49 ||
    deck.aspect !== 16 / 9 ||
    deck.slides.some((s) => s.textOnly || !s.editing?.native)
  )
    throw Error(unsupported);
  let cover: number | undefined;
  const to = paletteFor(design);
  return {
    design,
    async apply(parts: SlideArtwork[], signal?: AbortSignal, layoutOrder?: number[]) {
      const source = layout(deck, layoutOrder);
      cover = source.cover;
      const original = designOf(deck.slides[cover]);
      if (!original) throw Error(unsupported);
      const from = paletteFor(original);
      const font = fontOf(parts[cover].slide);
      // A title edit does not redraw the page. Reconstruct the original art
      // independently of the current wording, then compare every XML node.
      const artwork = parts.map(({ slide }) => artworkOf(slide));
      const draw = async (key: PresentationDesign) => {
        signal?.throwIfAborted();
        const page = await render(source, key, font, artwork);
        return Promise.all(parts.map((_, i) => page(i)));
      };
      const reference = await draw(original);
      for (const [i, { slide }] of parts.entries()) {
        if (signature(reference[i]) !== signature(slide))
          throw Error('第 ' + (i + 1) + ' 页无法与原版式核对。' + unsupported);
      }
      if (original === design) throw Error('原稿已是' + designNames[design] + '风格，没有重复写入副本。');
      const updated = await draw(design);
      for (const [i, { chart }] of parts.entries()) {
        if (!chart || deck.slides[i].chart?.kind === 'pie') continue;
        for (const color of Array.from(chart.getElementsByTagNameNS('*', 'srgbClr'))) {
          if (color.getAttribute('val') === from.accent) color.setAttribute('val', to.accent);
        }
      }
      return updated;
    },
    verify(copy: SlideDeck) {
      const paper = '#' + to.paper;
      const ink = '#' + to.ink;
      if (
        copy.aspect !== deck.aspect ||
        cover === undefined ||
        designOf(copy.slides[cover]) !== design ||
        copy.slides.some(
          (page, index) =>
            page.textOnly ||
            !page.editing?.native ||
            (page.background !== paper && page.background !== ink) ||
            page.background === deck.slides[index].background ||
            (page.chart && page.chart.kind !== 'pie' && page.chart.primary !== '#' + to.accent)
        )
      )
        throw Error('未能核对所有页面的新版式，未交付副本。');
    }
  };
}
