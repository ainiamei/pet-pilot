const JSZip = require('jszip');

// Independent Excel source. Old cached formula values are deliberately incorrect.
async function formulaWorkbook({ cached = true, firstFormula, februarySales = 54 } = {}) {
  const zip = new JSZip();
  const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const pkg = 'http://schemas.openxmlformats.org/package/2006';
  const parts = ['styles', 'worksheets/sheet1', 'worksheets/sheet2'];
  zip.file(
    '[Content_Types].xml',
    '<Types xmlns="' +
      pkg +
      '/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      ['workbook', ...parts]
        .map(
          (name, i) =>
            '<Override PartName="/xl/' +
            name +
            '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.' +
            (i === 0 ? 'sheet.main' : i === 1 ? 'styles' : 'worksheet') +
            '+xml"/>'
        )
        .join('') +
      '</Types>'
  );
  const relationships = (items) =>
    '<Relationships xmlns="' +
    pkg +
    '/relationships">' +
    items
      .map(
        ([type, target], i) =>
          '<Relationship Id="r' + i + '" Type="' + rel + '/' + type + '" Target="' + target + '.xml"/>'
      )
      .join('') +
    '</Relationships>';
  zip.file('_rels/.rels', relationships([['officeDocument', 'xl/workbook']]));
  zip.file(
    'xl/_rels/workbook.xml.rels',
    relationships(parts.map((name, i) => [i ? 'worksheet' : 'styles', name]))
  );
  zip.file(
    'xl/workbook.xml',
    '<workbook xmlns="' +
      ns +
      '" xmlns:r="' +
      rel +
      '"><sheets><sheet name="业务 明细" sheetId="1" r:id="r1"/><sheet name="经营概览" sheetId="2" r:id="r2"/></sheets></workbook>'
  );
  zip.file(
    'xl/styles.xml',
    '<styleSheet xmlns="' +
      ns +
      '"><fonts count="1"><font><sz val="11"/><name val="Arial"/></font></fonts><fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" xfId="0"/><xf numFmtId="10" applyNumberFormat="1" xfId="0"/></cellXfs></styleSheet>'
  );
  const formula = (text, percent = false) => ({ text, percent });
  const sheet = (index, rows) =>
    zip.file(
      'xl/worksheets/sheet' + index + '.xml',
      '<worksheet xmlns="' +
        ns +
        '"><sheetData>' +
        rows
          .map(
            (row, i) =>
              '<row r="' +
              (i + 1) +
              '">' +
              row
                .map((cell, col) => {
                  const start = '<c r="' + String.fromCharCode(65 + col) + (i + 1) + '"';
                  if (typeof cell === 'string')
                    return start + ' t="inlineStr"><is><t>' + cell + '</t></is></c>';
                  if (typeof cell === 'number') return start + '><v>' + cell + '</v></c>';
                  return (
                    start +
                    (cell.percent ? ' s="1"' : '') +
                    '><f>' +
                    cell.text.replaceAll('&', '&amp;').replaceAll('<', '&lt;') +
                    '</f>' +
                    (cached ? '<v>99999</v>' : '') +
                    '</c>'
                  );
                })
                .join('') +
              '</row>'
          )
          .join('') +
        '</sheetData></worksheet>'
    );
  const data = [
    [80, 120, 20, 240],
    [februarySales, 76, 30, 150],
    [0, 0, 30, 0],
    [195, 235, 10, 400]
  ];
  sheet(1, [
    ['月份', '渠道一', '渠道二', '成本', '目标', '收入'],
    ...data.map((row, i) => [i + 1 + '月', ...row, formula('SUM(B' + (i + 2) + ':C' + (i + 2) + ')')])
  ]);
  sheet(2, [
    ['月份', '净收入（万元）', '完成率'],
    ...data.map((_, i) => {
      const n = i + 2;
      const source = "'业务 明细'!";
      const target = source + '$E' + n;
      return [
        i + 1 + '月',
        formula(!i && firstFormula !== undefined ? firstFormula : source + 'F' + n + '-' + source + '$D' + n),
        formula('IF(' + target + '=0,0,B' + n + '/' + target + ')', true)
      ];
    })
  ]);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

const formulaPrompt =
  '把附件 Excel 的「经营概览」工作表做成 4 页可编辑 PPT，标题为「经营数据回顾」，用折线图，不联网。';
module.exports = { formulaWorkbook, formulaPrompt };
