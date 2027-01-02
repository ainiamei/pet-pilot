import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import { nativeImage } from 'electron';
import JSZip from 'jszip';
import { readOfficeBody } from '../office/officeFile';
import type { Attachment } from './tables';

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const drawing = 'http://schemas.openxmlformats.org/drawingml/2006/';
const rels = 'word/_rels/document.xml.rels';
const document = 'word/document.xml';
const types = '[Content_Types].xml';
const parse = (source: string) => new DOMParser().parseFromString(source, 'application/xml');
async function xml(zip: JSZip, key: string) {
  const data = await zip.file(key)?.async('string');
  if (!data || /<!DOCTYPE/i.test(data)) throw Error('缺少可读取的 Word 部件 ' + key);
  return parse(data);
}

async function applyTemplate(source: JSZip, template: Attachment) {
  await readOfficeBody(template.name, 200000, template.bytes);
  const zip = await JSZip.loadAsync(template.bytes);
  for (const key of Object.keys(zip.files)) {
    if (/vbaProject|activeX|embeddings|customUI|altChunk/i.test(key))
      throw Error('请使用不含宏或嵌入对象的模板。');
    if (key.endsWith('.rels')) {
      const links = await xml(zip, key);
      if (
        [...links.getElementsByTagNameNS('*', 'Relationship')].some(
          (link) => link.getAttribute('TargetMode') === 'External'
        )
      )
        throw Error('请使用不含外部引用的模板。');
    }
  }
  const original = await xml(zip, document),
    generated = await xml(source, document);
  const body = original.getElementsByTagNameNS(word, 'body')[0];
  const markers = [...original.getElementsByTagNameNS(word, 'p')].filter(
    (p) => p.parentNode === body && p.textContent?.trim() === '{{正文}}'
  );
  if (markers.length !== 1 || !body) throw Error('请在 Word 模板正文中单独放置一段 {{正文}}。');
  const content = generated.getElementsByTagNameNS(word, 'body')[0];
  for (const child of [...content.childNodes])
    if (child.nodeName !== 'w:sectPr') body.insertBefore(original.importNode(child, true), markers[0]);
  body.removeChild(markers[0]);
  zip.file(document, new XMLSerializer().serializeToString(original));
  return zip;
}

/** Put photos at explicit, verified captions. Preserve the template's headers and page settings. */
export async function illustrate(bytes: Buffer, photos: Attachment[], template?: Attachment) {
  if (!photos.length && !template) return bytes;
  const source = await JSZip.loadAsync(bytes);
  const zip = template ? await applyTemplate(source, template) : source;
  const doc = await xml(zip, document);
  const links = zip.file(rels)
    ? await xml(zip, rels)
    : parse('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>');
  const kinds = await xml(zip, types);
  const media: Buffer[] = [];
  const write = (key: string, data: typeof doc) => zip.file(key, new XMLSerializer().serializeToString(data));
  for (const [index, file] of photos.entries()) {
    const image = nativeImage.createFromBuffer(file.bytes);
    if (image.isEmpty()) throw Error('无法读取照片 ' + file.name);
    const size = image.getSize();
    const photo =
      Math.max(size.width, size.height) > 1600
        ? image.resize(size.width > size.height ? { width: 1600 } : { height: 1600 })
        : image;
    const png = photo.toPNG();
    const scale = Math.min(5400000 / size.width, 3400000 / size.height, 9525);
    const w = Math.round(size.width * scale),
      h = Math.round(size.height * scale);
    const id = 'intovoPhoto' + (index + 1),
      target = 'media/' + id + '.png';
    if (
      zip.file('word/' + target) ||
      [...links.getElementsByTagNameNS('*', 'Relationship')].some((el) => el.getAttribute('Id') === id)
    )
      throw Error('模板与新图片重名。');
    const captions = [...doc.getElementsByTagNameNS(word, 'p')].filter(
      (p) => p.textContent === '图 ' + (index + 1) + ' · ' + file.name
    );
    if (captions.length !== 1) throw Error('照片题注不唯一，请更换文件名。');
    const picture = parse(
      '<w:p xmlns:w="' +
        word +
        '" xmlns:wp="' +
        drawing +
        'wordprocessingDrawing" xmlns:a="' +
        drawing +
        'main" xmlns:pic="' +
        drawing +
        'picture" xmlns:r="' +
        office +
        '">' +
        '<w:r><w:drawing><wp:inline><wp:extent cx="' +
        w +
        '" cy="' +
        h +
        '"/><wp:docPr id="' +
        (90000 + index) +
        '" name="' +
        id +
        '"/>' +
        '<a:graphic><a:graphicData uri="' +
        drawing +
        'picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="' +
        id +
        '"/><pic:cNvPicPr/></pic:nvPicPr>' +
        '<pic:blipFill><a:blip r:embed="' +
        id +
        '"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="' +
        w +
        '" cy="' +
        h +
        '"/>' +
        '</a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>'
    );
    captions[0].parentNode?.insertBefore(
      doc.importNode(picture.documentElement!, true),
      captions[0].nextSibling
    );
    const link = links.createElementNS(links.documentElement!.namespaceURI, 'Relationship');
    link.setAttribute('Id', id);
    link.setAttribute('Target', target);
    link.setAttribute('Type', office + '/image');
    links.documentElement!.appendChild(link);
    const type = kinds.createElementNS(kinds.documentElement!.namespaceURI, 'Override');
    type.setAttribute('PartName', '/word/' + target);
    type.setAttribute('ContentType', 'image/png');
    kinds.documentElement!.appendChild(type);
    zip.file('word/' + target, png);
    media.push(png);
  }
  write(document, doc);
  write(types, kinds);
  write(rels, links);
  const output = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  const check = await JSZip.loadAsync(output);
  const rendered = await xml(check, document),
    relationships = await xml(check, rels);
  for (const [index, png] of media.entries()) {
    const id = 'intovoPhoto' + (index + 1),
      target = 'media/' + id + '.png';
    if (
      ![...rendered.getElementsByTagNameNS('*', 'blip')].some(
        (b) => b.getAttributeNS(office, 'embed') === id
      ) ||
      ![...relationships.getElementsByTagNameNS('*', 'Relationship')].some(
        (r) => r.getAttribute('Id') === id && r.getAttribute('Target') === target
      ) ||
      !(await check.file('word/' + target)?.async('nodebuffer'))?.equals(png)
    )
      throw Error('照片回读失败。');
  }
  return output;
}
