const assert = require('node:assert/strict');
const JSZip = require('jszip');
const Presentation = require('pptxgenjs');
const { DOMParser, XMLSerializer } = require('@xmldom/xmldom');

const prompt =
  '把附件 PPT 第 1 页表格里「华南」的「交付量」从 55 改为 68，第 1 页组合「华南进度」里的「待复核」改成「已验收」。';
const part = 'ppt/slides/slide1.xml';
const nodes = (el, name) => Array.from(el.getElementsByTagNameNS('*', name));
const parse = (xml) => new DOMParser().parseFromString(xml, 'application/xml');
async function structureFixture({
  duplicate = false,
  duplicateHeader = false,
  duplicateGroup = false,
  merged = false,
  second = false
} = {}) {
  const doc = new Presentation();
  doc.layout = 'LAYOUT_WIDE';
  const page = doc.addSlide();
  page.addText('区域项目交付进度', {
    objectName: 'Title 1',
    x: 0.75,
    y: 0.55,
    w: 10,
    h: 0.72,
    fontSize: 31,
    bold: true,
    color: '102C49'
  });
  const header = (text) => ({ text, options: { fill: '163D58', color: 'FFFFFF', bold: true } });
  const data = [
    ['区域', '交付量', duplicateHeader ? '交付量' : '说明'].map(header),
    ['华东', '55', '确认中'],
    [duplicate ? '华东' : '华南', '55', '']
  ];
  const options = {
    x: 0.8,
    y: 1.95,
    w: 7.5,
    h: 2.1,
    colW: [2.45, 2.45, 2.6],
    rowH: 0.7,
    fontSize: 17,
    align: 'center',
    valign: 'middle',
    border: { type: 'solid', pt: 0.65, color: 'D3E2ED' },
    color: '113650',
    fill: 'F0F6FC'
  };
  page.addTable(data, options);
  if (second) page.addTable(data, { ...options, y: 4.45 });
  for (const [i, name] of ['华东', '华南'].entries()) {
    const y = 1.95 + i * 1.54;
    page.addText(name + '进度', {
      x: 8.9,
      y,
      w: 3.4,
      h: 0.58,
      fill: { color: 'DCF1EB' },
      fontSize: 14,
      color: '0C5C53',
      align: 'center'
    });
    page.addText('待复核', {
      x: 8.9,
      y: y + 0.58,
      w: 3.4,
      h: 0.75,
      fill: { color: 'F1F9F6' },
      fontSize: 22,
      bold: true,
      color: '074B41',
      align: 'center'
    });
  }
  page.addNotes('各区域状态须单独复核。');
  const zip = await JSZip.loadAsync(await doc.write({ outputType: 'nodebuffer' }));
  let index = 0;
  let label = '';
  const block = (id, name, children) =>
    '<p:grpSp><p:nvGrpSpPr><p:cNvPr id="' +
    id +
    '" name="' +
    name +
    '"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="12192000" cy="6858000"/><a:chOff x="0" y="0"/><a:chExt cx="12192000" cy="6858000"/></a:xfrm></p:grpSpPr>' +
    children +
    '</p:grpSp>';
  let xml = (await zip.file(part).async('string')).replace(/<p:sp>[\s\S]*?<\/p:sp>/gu, (shape) => {
    const n = index++;
    if (n === 0) return shape;
    const group = n < 3 || duplicateGroup ? '华东进度' : '华南进度';
    if (n % 2 === 1) {
      label = shape;
      return '';
    }
    return block(100 + n, group, label + (n === 4 ? block(105, '验收状态', shape) : shape));
  });
  if (merged) {
    const slide = parse(xml);
    const cells = nodes(nodes(slide, 'tr')[2], 'tc');
    cells[0].setAttribute('gridSpan', '2');
    cells[1].setAttribute('hMerge', '1');
    xml = new XMLSerializer().serializeToString(slide);
  }
  zip.file(part, xml);
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function checkStructure(original, bytes) {
  const [before, after] = await Promise.all(
    [original, bytes].map((data) => JSZip.loadAsync(data, { checkCRC32: true }))
  );
  const listed = (zip) =>
    Object.keys(zip.files)
      .filter((k) => !zip.files[k].dir)
      .sort();
  assert.deepEqual(listed(before), listed(after));
  for (const key of listed(before)) {
    if (key === part) continue;
    assert(
      (await before.file(key).async('nodebuffer')).equals(await after.file(key).async('nodebuffer')),
      key
    );
  }
  const slide = parse(await after.file(part).async('string'));
  const text = (node) =>
    nodes(node, 't')
      .map((t) => t.textContent)
      .join('');
  return {
    tables: nodes(slide, 'tbl').map((table) => nodes(table, 'tr').map((row) => nodes(row, 'tc').map(text))),
    groups: nodes(slide, 'grpSp').map((group) => [
      nodes(group, 'cNvPr')[0].getAttribute('name'),
      text(group)
    ]),
    paragraphs: nodes(slide, 'p').map(text)
  };
}
module.exports = { structureFixture, checkStructure, prompt };
