const JSZip = require('jszip');
const Presentation = require('pptxgenjs');

// Use the library's native multi-series output, without the Intovo exporter,
// layout, chart object names, slide metadata, or workbook replacements.
async function vendorDeck({ duplicate = false, fault, subtotal } = {}) {
  const ppt = new Presentation();
  ppt.addSlide().addText('区域交付复核', { x: 1, y: 1, w: 6, h: 1 });
  const labels = ['华东', '华北', subtotal ? '合计' : '西南'];
  const page = ppt.addSlide();
  page.addText('计划与实际', { x: 1, y: 0, w: 8, h: 1 });
  const bounds = { x: 1, y: 1, w: 8, h: 4, showLegend: true };
  page.addChart(
    ppt.ChartType.bar,
    [
      { name: '计划交付量（台）', labels, values: [125, 170, 130] },
      { name: '实际交付量（台）', labels, values: [117, 112, subtotal ?? 144] }
    ],
    bounds
  );
  ppt
    .addSlide()
    .addChart(ppt.ChartType.line, [{ name: '验收通过率', labels, values: [0.925, 0.878, 0.961] }], {
      ...bounds,
      catAxisLabelFontSize: 12,
      valAxisLabelFormatCode: '0.0%',
      dataLabelFormatCode: '0.0%'
    });
  if (duplicate)
    ppt
      .addSlide()
      .addChart(ppt.ChartType.bar, [{ name: '实际交付量（台）', labels, values: [69, 78, 56] }], bounds);
  const output = await ppt.write({ outputType: 'nodebuffer' });
  const zip = await JSZip.loadAsync(output);
  const chart = zip.file(/^ppt\/charts\/chart\d+\.xml$/u)[0];
  const book = zip.file(/^ppt\/embeddings\/.*\.xlsx$/u)[0];
  const rels = 'ppt/charts/_rels/' + chart.name.split('/').pop() + '.rels';
  const renamed = 'ppt/embeddings/RegionalSales.xlsx';
  const wb = await JSZip.loadAsync(await book.async('nodebuffer'));
  let link = (await zip.file(rels).async('string')).replace(book.name.split('/').pop(), 'RegionalSales.xlsx');
  let xml = (await chart.async('string')).replaceAll('Sheet1!', "'业务 明细'!");
  wb.file(
    'xl/workbook.xml',
    (await wb.file('xl/workbook.xml').async('string')).replace('name="Sheet1"', 'name="业务 明细"')
  );
  const sheet = 'xl/worksheets/sheet1.xml';
  const data = await wb.file(sheet).async('string');
  if (fault === 'cache') xml = xml.replace('<c:v>117</c:v>', '<c:v>171</c:v>');
  if (fault === 'hidden') wb.file(sheet, data.replace('<row r="2"', '<row hidden="1" r="2"'));
  if (fault === 'external')
    link = link.replace(
      'Target="../embeddings/RegionalSales.xlsx"',
      'TargetMode="External" Target="https://example.invalid/untrusted.xlsx"'
    );
  if (fault === 'address') xml = xml.replace('$C$2:$C$4', '$B$2:$B$4');
  if (fault === 'formula' || fault === 'staleFormula')
    wb.file(
      sheet,
      data.replace('<v>117</v>', (fault === 'formula' ? '<f>B2-8</f>' : '<f>B2+8</f>') + '<v>117</v>')
    );
  zip.file(chart.name, xml);
  zip.file(rels, link);
  zip.remove(book.name);
  zip.file(renamed, await wb.generateAsync({ type: 'nodebuffer' }));
  return zip.generateAsync({ type: 'nodebuffer' });
}

module.exports = { vendorDeck };
