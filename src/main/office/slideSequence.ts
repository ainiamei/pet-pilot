import type { Document, Element } from '@xmldom/xmldom';
import path from 'node:path';
import type JSZip from 'jszip';

type Reader = (zip: JSZip, file: string, root: string) => Promise<Document>;
const invalid = '演示文稿的页序、页面标识或链接无法核对，未写入副本。';
const all = (node: Document | Element, tag: string) => Array.from(node.getElementsByTagNameNS('*', tag));

function at(shape: Element, x: number, y: number) {
  const point = all(shape, 'off')[0];
  return point?.getAttribute('x') === String(x) && point.getAttribute('y') === String(y);
}

/** A body paragraph, table cell or custom slide name may also look like
 * a page number. Touch only the footer produced by addFolio. */
export function updateFolio(doc: Document, before: number, after: number, total: number) {
  const shapes = all(doc, 'sp');
  const folio = shapes.find(
    (shape) =>
      all(shape, 'cNvPr')[0]?.getAttribute('name') === 'Intovo Text 13' && at(shape, 10661904, 6208776)
  );
  if (!folio) return false;
  const label = all(folio, 't');
  if (label.length !== 1 || label[0].textContent !== String(before).padStart(2, '0')) throw Error(invalid);
  label[0].textContent = String(after).padStart(2, '0');
  const root = all(doc, 'cSld')[0];
  if (root?.getAttribute('name') === 'Slide ' + before) root.setAttribute('name', 'Slide ' + after);

  // Generated decks without a source line have a progress track and a
  // second, variable-length rectangle on top of it. Match both shapes.
  const bars = shapes.filter((shape) => at(shape, 758952, 6377026)).map((shape) => all(shape, 'ext')[0]);
  if (
    bars.length === 2 &&
    bars.every((ext) => ext?.getAttribute('cy') === '31090') &&
    bars[0].getAttribute('cx') === '1901952' &&
    bars[1].getAttribute('cx') === String(Math.round((1901952 * before) / total))
  ) {
    bars[1].setAttribute('cx', String(Math.round((1901952 * after) / total)));
  }
  return true;
}

/** The exporter chooses layouts in creation order. Reordering an existing
 * deck preserves every part name. Use only a complete native numbering. */
export function layoutSequence(members: { file: string }[]) {
  const order = members.map(({ file }) => Number(/^ppt\/slides\/slide(\d+)\.xml$/u.exec(file)?.[1]));
  if (
    order[0] === 1 &&
    new Set(order).size === members.length &&
    order.every((n) => Number.isInteger(n) && n >= 1 && n <= members.length) &&
    order.some((n, i) => n !== i + 1)
  )
    return order;
}

function pageNumbers(doc: Document | Element, before: number) {
  return all(doc, 'fld').flatMap((field) => {
    if (field.getAttribute('type')?.toLowerCase() !== 'slidenum') return [];
    const values = all(field, 't');
    return values.length === 1 && values[0].textContent === String(before) ? values : [];
  });
}

function numberFields(doc: Document, before: number, after: number) {
  const fields = pageNumbers(doc, before);
  for (const value of fields) value.textContent = String(after);
  return fields.length > 0;
}

/** Retain the literal text on either side of an actual slide-number field.
 * Two equal-looking numbers can refer to a page and to business data. */
export function slideNumberText(rows: Element[], number: number) {
  return rows.flatMap((row, index) => {
    const fields = pageNumbers(row, number);
    if (!fields.length) return [];
    const numbers = new Set(fields);
    const segments = [''];
    for (const part of all(row, 't')) {
      if (part.namespaceURI !== row.namespaceURI) continue;
      if (numbers.has(part)) {
        segments.push('');
      } else segments[segments.length - 1] += part.textContent ?? '';
    }
    return segments.length > 1 ? [{ index, segments }] : [];
  });
}

/** Move the existing IDs, not their payloads. All notes, charts, hyperlinks,
 * media and embedded workbooks stay attached to their original part. */
export async function reorderSlides(
  zip: JSZip,
  doc: Document,
  members: { file: string }[],
  order: readonly number[],
  read: Reader,
  changed: Map<string, Document>,
  signal?: AbortSignal
) {
  const ids = all(doc, 'sldId');
  const parent = all(doc, 'sldIdLst')[0];
  const total = members.length;
  if (
    !parent ||
    parent.parentNode !== doc.documentElement ||
    ids.length !== total ||
    ids.some((id) => id.parentNode !== parent || !id.getAttribute('id')) ||
    new Set(ids.map((id) => id.getAttribute('id'))).size !== total ||
    new Set(members.map((item) => item.file)).size !== total ||
    order.length !== total ||
    new Set(order).size !== total ||
    order.some((n) => !Number.isInteger(n) || n < 1 || n > total)
  )
    throw Error(invalid);
  for (const id of ids) parent.removeChild(id);
  for (const page of order) parent.appendChild(ids[page - 1]);
  changed.set('ppt/presentation.xml', doc);
  const notes = new Set<string>();
  for (const [i, before] of order.entries()) {
    signal?.throwIfAborted();
    const after = i + 1;
    const { file } = members[before - 1];
    if (before !== after) {
      const slide = await read(zip, file, 'sld');
      const folio = updateFolio(slide, before, after, total);
      if (numberFields(slide, before, after) || folio) changed.set(file, slide);
    }
    const dir = path.posix.dirname(file);
    const rel = path.posix.join(dir, '_rels', path.posix.basename(file) + '.rels');
    if (!zip.file(rel)) continue;
    const refs = all(await read(zip, rel, 'Relationships'), 'Relationship').filter((ref) =>
      ref.getAttribute('Type')?.endsWith('/notesSlide')
    );
    if (!refs.length) continue;
    const target = refs[0].getAttribute('Target');
    if (refs.length !== 1 || !target || refs[0].getAttribute('TargetMode')) throw Error(invalid);
    const note = path.posix.normalize(
      target.startsWith('/') ? target.slice(1) : path.posix.join(dir, target)
    );
    if (!/^ppt\/notesSlides\/notesSlide\d+\.xml$/u.test(note) || notes.has(note)) throw Error(invalid);
    notes.add(note);
    if (before !== after) {
      const data = await read(zip, note, 'notes');
      if (numberFields(data, before, after)) changed.set(note, data);
    }
  }
}
