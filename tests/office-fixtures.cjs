const fs = require('node:fs/promises');
const path = require('node:path');
const JSZip = require('jszip');
const PptxGenJS = require('pptxgenjs');

const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006/relationships';

async function packageFile(directory, name, main, type, contents, rels = {}) {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/${main}" ContentType="application/vnd.openxmlformats-officedocument.${type}.main+xml"/>${Object.entries(rels).map(([file, content]) => `<Override PartName="/${file}" ContentType="application/vnd.openxmlformats-officedocument.${content}+xml"/>`).join('')}</Types>`);
  zip.file('_rels/.rels', `<Relationships xmlns="${PACKAGE}"><Relationship Id="rId1" Type="${OFFICE}/officeDocument" Target="${main}"/></Relationships>`);
  for (const [part, bytes] of Object.entries(contents)) zip.file(part, bytes);
  const file = path.join(directory, name);
  await fs.writeFile(file, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  return file;
}

async function createOfficeFixtures(directory) {
  await fs.mkdir(directory, { recursive: true });
  const spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const xlsx = await packageFile(directory, 'catalog.xlsx', 'xl/workbook.xml', 'spreadsheetml.sheet', {
    'xl/workbook.xml': `<workbook xmlns="${spreadsheet}" xmlns:r="${OFFICE}"><sheets><sheet name="Inventory" sheetId="1" r:id="rId1"/><sheet name="Regional" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${PACKAGE}"><Relationship Id="rId1" Type="${OFFICE}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${OFFICE}/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="${OFFICE}/styles" Target="styles.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${spreadsheet}"><dimension ref="A1:C2"/><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Batch</t></is></c><c r="B1" t="inlineStr"><is><t>Units</t></is></c><c r="C1" t="inlineStr"><is><t>Value</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>北区</t></is></c><c r="B2" s="1"><v>7</v></c><c r="C2"><f>B2*3</f><v>21</v></c></row></sheetData></worksheet>`,
    'xl/worksheets/sheet2.xml': `<worksheet xmlns="${spreadsheet}"><sheetData><row r="1"><c r="A1"><f>Inventory!C2</f><v>21</v></c></row></sheetData></worksheet>`,
    'xl/styles.xml': `<styleSheet xmlns="${spreadsheet}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>`
  }, { 'xl/worksheets/sheet1.xml': 'spreadsheetml.worksheet', 'xl/worksheets/sheet2.xml': 'spreadsheetml.worksheet',
    'xl/styles.xml': 'spreadsheetml.styles' });
  const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const docx = await packageFile(directory, 'meeting.docx', 'word/document.xml', 'wordprocessingml.document', {
    'word/document.xml': `<w:document xmlns:w="${word}"><w:body><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Next </w:t></w:r><w:r><w:t>review</w:t></w:r></w:p><w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid><w:gridCol w:w="2200"/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>Team A</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>`
  });
  const pptx = path.join(directory, 'briefing.pptx');
  const deck = new PptxGenJS();
  deck.layout = 'LAYOUT_WIDE';
  deck.defineSlideMaster({ title: 'CORPORATE', background: { color: 'F5F7FA' }, objects: [] });
  const slide = deck.addSlide({ masterName: 'CORPORATE' });
  slide.addText('Planned capacity: {{capacity}}', { x: 1, y: 1, w: 9, h: 1, bold: true, fontSize: 28 });
  slide.addNotes('Original presentation notes');
  deck.addSlide({ masterName: 'CORPORATE' }).addText('Appendix', { x: 1, y: 1, w: 8, h: 1, fontSize: 28 });
  await deck.writeFile({ fileName: pptx });
  return { xlsx, docx, pptx };
}

module.exports = { createOfficeFixtures };
