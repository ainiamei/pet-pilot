import { DOMParser, type Document, type Element } from '@xmldom/xmldom';
import path from 'node:path';
import JSZip from 'jszip';
import PptxGenJS from 'pptxgenjs';

const drawing = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const presentation = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const links = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const relationships = 'http://schemas.openxmlformats.org/package/2006/relationships';
const invalid = '演讲者备注与幻灯片的对应关系无法确认，未写入副本。';
const all = (doc: Document | Element, name: string) => Array.from(doc.getElementsByTagNameNS('*', name));
type Reader = (zip: JSZip, name: string, root: string) => Promise<Document>;

function relationPath(file: string) {
  return path.posix.join(path.posix.dirname(file), '_rels', path.posix.basename(file) + '.rels');
}

function destination(doc: Document, part: string, type: string) {
  const refs = all(doc, 'Relationship').filter((node) => node.getAttribute('Type')?.endsWith('/' + type));
  if (!refs.length) return;
  const raw = refs[0].getAttribute('Target');
  if (refs.length !== 1 || !raw || refs[0].getAttribute('TargetMode') || raw.includes('\\'))
    throw Error(invalid);
  return path.posix.normalize(
    raw.startsWith('/') ? raw.slice(1) : path.posix.join(path.posix.dirname(part), raw)
  );
}

function newRelations() {
  return new DOMParser().parseFromString('<Relationships xmlns="' + relationships + '"/>', 'application/xml');
}

function connect(doc: Document, type: string, target: string) {
  const ids = new Set(all(doc, 'Relationship').map((n) => n.getAttribute('Id')));
  let number = ids.size + 1;
  while (ids.has('rId' + number)) number++;
  const ref = doc.createElementNS(relationships, 'Relationship');
  ref.setAttribute('Id', 'rId' + number);
  ref.setAttribute('Type', links + '/' + type);
  ref.setAttribute('Target', target);
  doc.documentElement!.appendChild(ref);
  return 'rId' + number;
}

function register(types: Document, file: string, kind: string) {
  if (all(types, 'Override').some((n) => n.getAttribute('PartName') === '/' + file)) throw Error(invalid);
  const entry = types.createElementNS(types.documentElement!.namespaceURI, 'Override');
  entry.setAttribute('PartName', '/' + file);
  entry.setAttribute('ContentType', 'application/vnd.openxmlformats-officedocument.' + kind + '+xml');
  types.documentElement!.appendChild(entry);
}

// Create a donor only for files which have never had notes. Reuse standard
// PowerPoint placeholders without copying any other slide or user data.
async function donor() {
  const example = new PptxGenJS();
  example.addSlide();
  const bytes = await example.write({ outputType: 'nodebuffer' });
  if (!Buffer.isBuffer(bytes)) throw Error(invalid);
  return JSZip.loadAsync(bytes);
}

async function ensureMaster(
  zip: JSZip,
  doc: Document,
  types: Document,
  read: Reader,
  changes: Map<string, Document>,
  blank: JSZip
) {
  const file = 'ppt/presentation.xml';
  const relFile = relationPath(file);
  const rels = await read(zip, relFile, 'Relationships');
  const existing = destination(rels, file, 'notesMaster');
  if (existing) {
    if (!/^ppt\/notesMasters\/notesMaster\d+\.xml$/u.test(existing) || !zip.file(existing))
      throw Error(invalid);
    return existing;
  }
  const master = 'ppt/notesMasters/notesMaster1.xml';
  if (zip.file(master) || zip.file(relationPath(master)) || all(doc, 'notesMasterId').length)
    throw Error(invalid);
  const masterXml = await read(blank, master, 'notesMaster');
  const refs = newRelations();
  const theme = 'ppt/theme/theme1.xml';
  if (!zip.file(theme)) {
    register(types, theme, 'theme');
    changes.set(theme, await read(blank, theme, 'theme'));
  }
  connect(refs, 'theme', '../theme/theme1.xml');
  changes.set(master, masterXml);
  changes.set(relationPath(master), refs);
  register(types, master, 'presentationml.notesMaster');
  const id = connect(rels, 'notesMaster', master.slice(4));
  const list = all(doc, 'notesMasterIdLst')[0] ?? doc.createElementNS(presentation, 'p:notesMasterIdLst');
  if (!list.parentNode) {
    const before = all(doc, 'handoutMasterIdLst')[0] ?? all(doc, 'sldIdLst')[0];
    if (!before) throw Error(invalid);
    doc.documentElement!.insertBefore(list, before);
  }
  const entry = doc.createElementNS(presentation, 'p:notesMasterId');
  entry.setAttributeNS(links, 'r:id', id);
  list.appendChild(entry);
  changes.set(file, doc);
  changes.set(relFile, rels);
  return master;
}

/** Use the actual slide relationships after reordering. Insert a new paragraph
 * so existing speaker runs, links, source citations and fields are untouched. */
export async function addSlideNotes(
  zip: JSZip,
  doc: Document,
  members: readonly { file: string }[],
  scripts: ReadonlyMap<number, string>,
  read: Reader,
  changed: Map<string, Document>,
  signal?: AbortSignal
) {
  const seen = new Set<string>();
  let blank: JSZip | undefined;
  let master: string | undefined;
  let types: Document | undefined;
  if (!scripts.size || [...scripts.keys()].some((n) => !Number.isInteger(n) || n < 1 || n > members.length))
    throw Error(invalid);
  for (const [index, { file }] of members.entries()) {
    signal?.throwIfAborted();
    const number = index + 1;
    if (!/^ppt\/slides\/slide\d+\.xml$/u.test(file) || seen.has(file)) throw Error(invalid);
    seen.add(file);
    const relFile = relationPath(file);
    const refs = zip.file(relFile) ? await read(zip, relFile, 'Relationships') : newRelations();
    let name = destination(refs, file, 'notesSlide');
    if (name) {
      if (!/^ppt\/notesSlides\/notesSlide\d+\.xml$/u.test(name) || seen.has(name) || !zip.file(name))
        throw Error(invalid);
      seen.add(name);
    }
    if (!scripts.has(number)) continue;
    const script = scripts.get(number);
    if (!script?.trim() || script.length > 1000 || /\p{Cc}/u.test(script)) throw Error(invalid);
    let note: Document;
    if (name) {
      const reverse = await read(zip, relationPath(name), 'Relationships');
      if (destination(reverse, name, 'slide') !== file) throw Error(invalid);
      note = await read(zip, name, 'notes');
    } else {
      blank ??= await donor();
      types ??= await read(zip, '[Content_Types].xml', 'Types');
      master ??= await ensureMaster(zip, doc, types, read, changed, blank);
      let slot = number;
      do {
        name = 'ppt/notesSlides/notesSlide' + slot++ + '.xml';
      } while (zip.file(name) || zip.file(relationPath(name)) || seen.has(name));
      seen.add(name);
      register(types, name, 'presentationml.notesSlide');
      changed.set('[Content_Types].xml', types);
      connect(refs, 'notesSlide', '../notesSlides/' + path.posix.basename(name));
      changed.set(relFile, refs);
      const reverse = newRelations();
      connect(reverse, 'notesMaster', '../notesMasters/' + path.posix.basename(master));
      connect(reverse, 'slide', '../slides/' + path.posix.basename(file));
      changed.set(relationPath(name), reverse);
      note = await read(blank, 'ppt/notesSlides/notesSlide1.xml', 'notes');
      for (const field of all(note, 'fld')) {
        const cached = all(field, 't')[0];
        if (cached && field.getAttribute('type') === 'slidenum') cached.textContent = String(number);
      }
    }
    const bodies = all(note, 'sp').filter((s) => all(s, 'ph')[0]?.getAttribute('type') === 'body');
    const frame = bodies[0] && all(bodies[0], 'txBody')[0];
    if (bodies.length !== 1 || !frame) throw Error(invalid);
    const paragraph = note.createElementNS(drawing, 'a:p');
    const run = note.createElementNS(drawing, 'a:r');
    const text = note.createElementNS(drawing, 'a:t');
    text.textContent = script;
    run.appendChild(text);
    paragraph.appendChild(run);
    frame.insertBefore(paragraph, all(frame, 'p')[0] ?? null);
    changed.set(name, note);
  }
}
