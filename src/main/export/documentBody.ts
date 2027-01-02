import JSZip from 'jszip';
import { parseFragment, type DefaultTreeAdapterMap } from 'parse5';
import { readOfficeBody } from '../office/officeFile';
import { pdfBody } from '../office/pdfDelivery';

type Node = DefaultTreeAdapterMap['node'];
type Block =
  | { type: 'table'; rows: string[][] }
  | { type: 'text'; text: string; level: number; prefix: string };

function text(node: Node): string {
  if ('value' in node) return node.value;
  if (node.nodeName === 'br') return '\n';
  return 'childNodes' in node ? node.childNodes.map(text).join('') : '';
}

function collect(node: Node, name: string): Node[] {
  if (node.nodeName === name) return [node];
  return 'childNodes' in node ? node.childNodes.flatMap((child) => collect(child, name)) : [];
}

const compact = (value: string) => value.normalize('NFKC').replace(/[\s\u200b\u00ad]/gu, '');

/** The print renderer escapes raw HTML. Retain the same visible paragraphs,
 * list hierarchy and native table cells for Word and for independent readback. */
export function documentBody(html: string, title: string) {
  const blocks: Block[] = [];
  function visit(node: Node, prefix = '') {
    if (!('childNodes' in node)) return;
    const tag = node.nodeName;
    if (tag === 'table') {
      const rows = collect(node, 'tr').map((row) =>
        'childNodes' in row
          ? row.childNodes.filter((c) => /^(td|th)$/u.test(c.nodeName)).map((c) => text(c).trim())
          : []
      );
      if (rows.length) blocks.push({ type: 'table', rows });
    } else if (tag === 'ul' || tag === 'ol') {
      const start = 'attrs' in node ? Number(node.attrs.find((a) => a.name === 'start')?.value ?? 1) : 1;
      node.childNodes
        .filter((child) => child.nodeName === 'li')
        .forEach((li, i) => visit(li, tag === 'ul' ? '• ' : String(start + i) + '. '));
    } else if (/^(?:h[1-6]|p|li|pre)$/u.test(tag)) {
      const children = node.childNodes.filter((child) => !['ul', 'ol'].includes(child.nodeName));
      const body = children
        .map((child) => text(child))
        .join('')
        .trim();
      if (body)
        blocks.push({ type: 'text', text: body, prefix, level: tag.startsWith('h') ? Number(tag[1]) : 0 });
      for (const child of node.childNodes) if (['ul', 'ol'].includes(child.nodeName)) visit(child);
    } else {
      for (const child of node.childNodes) visit(child);
    }
  }
  visit(parseFragment(html));
  const lines = blocks
    .flatMap((block) => (block.type === 'table' ? block.rows.flat() : [block.text]))
    .map(compact)
    .filter(Boolean);
  if (
    !lines.length ||
    lines.every((line) => line === compact(title)) ||
    !blocks.some(
      (b) =>
        b.type === 'table' || (!b.level && /[\p{L}\p{N}]/u.test(b.text) && compact(b.text) !== compact(title))
    )
  ) {
    throw Error('缺少文档正文。请用 markdown 提交完整内容，不能只提交标题或小节名。');
  }
  return { blocks, lines };
}

function escape(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function paragraph(value: string, level = 0) {
  const heading = level ? '<w:keepNext/><w:outlineLvl w:val="' + (level - 1) + '"/>' : '';
  const size = [22, 36, 29, 25][Math.min(level, 3)];
  const runs = value
    .split(/\r?\n/u)
    .map((line) => '<w:t xml:space="preserve">' + escape(line) + '</w:t>')
    .join('<w:br/>');
  return (
    '<w:p><w:pPr><w:spacing w:after="140" w:line="340" w:lineRule="auto"/>' +
    heading +
    '</w:pPr>' +
    '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="Microsoft YaHei"/>' +
    (level ? '<w:b/>' : '') +
    '<w:color w:val="' +
    (level ? '163A72' : '18263C') +
    '"/><w:sz w:val="' +
    size +
    '"/></w:rPr>' +
    runs +
    '</w:r></w:p>'
  );
}

function table(rows: string[][]) {
  const n = Math.max(...rows.map((row) => row.length));
  if (!n || n > 63 || rows.some((row) => row.length !== n))
    throw Error('表格列数不匹配或超出 Word 支持范围。');
  const width = Math.floor(9300 / n);
  const edges = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
    .map((edge) => '<w:' + edge + ' w:val="single" w:sz="5" w:color="D2DFEC"/>')
    .join('');
  return (
    '<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>' +
    edges +
    '</w:tblBorders></w:tblPr>' +
    '<w:tblGrid>' +
    ('<w:gridCol w:w="' + width + '"/>').repeat(n) +
    '</w:tblGrid>' +
    rows
      .map(
        (row, i) =>
          '<w:tr>' +
          (i ? '' : '<w:trPr><w:tblHeader/></w:trPr>') +
          row
            .map(
              (cell) =>
                '<w:tc><w:tcPr><w:tcW w:w="' +
                width +
                '" w:type="dxa"/>' +
                (i ? '' : '<w:shd w:fill="E6EFFB"/>') +
                '</w:tcPr>' +
                paragraph(cell) +
                '</w:tc>'
            )
            .join('') +
          '</w:tr>'
      )
      .join('') +
    '</w:tbl>'
  );
}

export async function wordDocument(title: string, blocks: Block[]) {
  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const ns = 'http://schemas.openxmlformats.org/';
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    xml +
      '<Types xmlns="' +
      ns +
      'package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
  );
  zip.file(
    '_rels/.rels',
    xml +
      '<Relationships xmlns="' +
      ns +
      'package/2006/relationships">' +
      '<Relationship Id="rId1" Type="' +
      ns +
      'officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
  );
  const content = blocks.map((b) =>
    b.type === 'table' ? table(b.rows) : paragraph(b.prefix + b.text, b.level ? b.level + 1 : 0)
  );
  zip.file(
    'word/document.xml',
    xml +
      '<w:document xmlns:w="' +
      ns +
      'wordprocessingml/2006/main"><w:body>' +
      paragraph(title, 1) +
      content.join('') +
      '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
      '<w:pgMar w:top="1280" w:right="1280" w:bottom="1280" w:left="1280" w:header="650" w:footer="650" w:gutter="0"/>' +
      '</w:sectPr></w:body></w:document>'
  );
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

export async function verifyDraft(bytes: Buffer, format: 'pdf' | 'docx', title: string, lines: string[]) {
  const body =
    format === 'pdf'
      ? (await pdfBody(bytes)).join('\n')
      : await readOfficeBody('draft.docx', 8 * 1024 * 1024, bytes);
  const actual = compact(body);
  let pos = 0;
  for (const line of [compact(title), ...lines]) {
    const at = actual.indexOf(line, pos);
    if (at < 0) throw Error('回读' + format.toUpperCase() + '时发现缺少正文或次序改变，未发布文件。');
    pos = at + line.length;
  }
  return body;
}
