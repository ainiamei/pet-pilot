const assert = require('node:assert/strict');
const path = require('node:path');
const JSZip = require('jszip');
const Presentation = require('pptxgenjs');
const { DOMParser } = require('@xmldom/xmldom');

const request = '把附件 PPT 第 2 页的标题改成「三季度交付复盘」，保留原稿。';
const edit = '第2页，把「试运行」改成「已验收」。';

/** A third-party deck whose first text shape is not its title. */
async function authoredDeck() {
  const doc = new Presentation();
  doc.layout = 'LAYOUT_WIDE';
  doc.defineSlideMaster({
    title: 'REVIEW',
    objects: [
      {
        placeholder: {
          options: { name: 'heading', type: 'title', x: 0.7, y: 0.4, w: 11.9, h: 0.8, fontSize: 30 },
          text: ''
        }
      }
    ]
  });
  for (const [i, heading] of ['交付计划', '区域交付进度', '后续安排'].entries()) {
    const page = doc.addSlide({ masterName: 'REVIEW' });
    page.addText(
      [
        { text: '华东区域 · ', options: { bold: true, color: '002233' } },
        { text: '试运行', options: { color: 'B04C21', italic: true } },
        { text: ' · 8 月', options: { color: '006633' } }
      ],
      { x: 0.7, y: 1.7, w: 10, h: 0.7, fontSize: 20 }
    );
    page.addText(heading, { placeholder: 'heading' });
    if (i === 1) {
      page.addImage({
        path: path.join(__dirname, '../build/trayTemplate.png'),
        x: 11.6,
        y: 0.45,
        w: 0.65,
        h: 0.65
      });
      page.addChart(doc.ChartType.bar, [{ name: '数量', labels: ['一组', '二组'], values: [55, 32] }], {
        x: 0.8,
        y: 3,
        w: 6,
        h: 3
      });
      page.addTable(
        [
          ['项目', '数量'],
          ['一组', '55'],
          ['二组', '32']
        ],
        { x: 7.6, y: 3, w: 4, h: 2 }
      );
    }
    page.addNotes('第 ' + (i + 1) + ' 页备注 · 原有数据保持不变');
  }
  return doc.write({ outputType: 'nodebuffer' });
}

/** Compare all untouched package parts, including embedded workbooks, media, links and notes. */
async function checkRevision(before, after, pages) {
  const [source, copy] = await Promise.all(
    [before, after].map((bytes) => JSZip.loadAsync(bytes, { checkCRC32: true }))
  );
  const keys = (zip) =>
    Object.keys(zip.files)
      .filter((key) => !zip.files[key].dir)
      .sort();
  assert.deepEqual(keys(source), keys(copy));
  const slides = new Set(pages.map((page) => 'ppt/slides/slide' + page + '.xml'));
  for (const key of keys(source)) {
    if (slides.has(key)) continue;
    const old = await source.file(key).async('nodebuffer');
    assert(old.equals(await copy.file(key).async('nodebuffer')), key);
  }
  const xml = await copy.file('ppt/slides/slide2.xml').async('string');
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const nodes = (el, tag) => Array.from(el.getElementsByTagNameNS('*', tag));
  const shapes = nodes(doc, 'sp');
  const title = shapes.find((sp) => nodes(sp, 'ph')[0]?.getAttribute('type') === 'title');
  const body = nodes(shapes[0], 'r').map((run) => [
    nodes(run, 't')[0].textContent,
    nodes(run, 'srgbClr')[0]?.getAttribute('val')
  ]);
  return {
    title: nodes(title, 't')
      .map((el) => el.textContent)
      .join(''),
    body
  };
}
module.exports = { authoredDeck, checkRevision, request, edit };
