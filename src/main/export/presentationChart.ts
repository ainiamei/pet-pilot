import { writeFile } from 'node:fs/promises';
import JSZip from 'jszip';
import type PptxGenJS from 'pptxgenjs';

import type { SlideSeries } from '../../shared/presentation';
import type { Palette } from './presentationDesign';
import { chartDomain, chartValue, pieColors } from '../../shared/slideSeries';
import { prepareChartWorkbooks } from '../office/officeFile';
import { buildWorkbook } from './spreadsheetWorkbook';

/** Use a native PowerPoint chart and separate, editable comparison labels. */
export function addChartPage(
  deck: PptxGenJS,
  slide: PptxGenJS.Slide,
  chart: SlideSeries,
  callouts: string[],
  fontFace: string,
  palette: Palette
) {
  const pie = chart.kind === 'pie';
  const line = chart.kind === 'line';
  const { min, max, unit } = chartDomain(chart);
  const color = palette.accent;
  const percent = chart.format.endsWith('%');
  const fraction = (unit * (percent ? 100 : 1)).toFixed(9).split('.')[1].replace(/0+$/u, '').length;
  const axisFormat = '0' + (fraction ? '.' + '0'.repeat(fraction) : '') + (percent ? '%' : '');
  slide.addChart(
    pie ? deck.ChartType.pie : line ? deck.ChartType.line : deck.ChartType.bar,
    [{ name: chart.name, labels: [...chart.labels], values: [...chart.values] }],
    {
      objectName: 'Intovo Data',
      x: 0.72,
      y: 1.94,
      w: 8.17,
      h: 4.46,
      showLegend: pie,
      legendPos: 'b',
      legendFontFace: fontFace,
      legendFontSize: 13,
      barDir: 'col',
      showValue: true,
      showPercent: false,
      showLabel: false,
      showTitle: false,
      chartColors: pie ? pieColors.slice(0, chart.values.length) : [color],
      invertedColors: ['365CAD'],
      lineDataSymbol: 'circle',
      lineDataSymbolSize: 7,
      lineSize: 3,
      catAxisLabelFontFace: fontFace,
      catAxisLabelFontSize: chart.labels.length > 7 ? 11 : 13,
      catAxisLabelColor: '344B64',
      catAxisLabelPos: 'low',
      catAxisLineColor: 'B6C9D1',
      catAxisLabelRotate: Math.max(...chart.labels.map((l) => l.length)) > 6 ? 35 : 0,
      valAxisLabelFontFace: fontFace,
      valAxisLabelFontSize: 11,
      valAxisLabelColor: '485D72',
      valGridLine: { color: 'DDE6EC', size: 0.75 },
      valAxisLineShow: false,
      valAxisMinVal: min,
      valAxisMaxVal: max,
      valAxisMajorUnit: unit,
      valAxisLabelFormatCode: axisFormat,
      dataLabelColor: '102235',
      dataLabelFontFace: fontFace,
      dataLabelFontSize: chart.labels.length > 7 ? 11 : 14,
      dataLabelPosition: pie ? 'bestFit' : line ? 't' : 'outEnd',
      dataLabelFontBold: true,
      dataLabelFormatCode: chart.format
    }
  );
  for (let i = 0; i < 2; i++) {
    const y = 2.05 + i * 2.2;
    const value = callouts[2 * i + 1];
    slide.addShape(deck.ShapeType.rect, {
      x: 9.18,
      y,
      w: 3.32,
      h: 1.95,
      fill: { color: i ? palette.alternate : palette.tint },
      line: { transparency: 100 }
    });
    slide.addText(callouts[2 * i], {
      x: 9.46,
      y: y + 0.21,
      w: 2.78,
      h: 0.54,
      fontSize: 16,
      fontFace,
      color: palette.body,
      margin: 0,
      fit: 'shrink'
    });
    slide.addText(value, {
      x: 9.45,
      y: y + 0.79,
      w: 2.8,
      h: 0.82,
      fontSize: Math.min(37, Math.floor(290 / value.length)),
      fontFace,
      color: i ? palette.ink : palette.strong,
      bold: true,
      margin: 0,
      fit: 'shrink'
    });
  }
}

/** The chart library serializes some zeroes as blank cells. Write typed Sheet1 data from the same source. */
export async function writeChartFile(
  deck: PptxGenJS,
  file: string,
  charts: SlideSeries[],
  pageOrder?: readonly number[]
) {
  const raw = await deck.write({ outputType: 'nodebuffer' });
  if (!Buffer.isBuffer(raw)) throw Error('无法写入图表文件。');
  const zip = await JSZip.loadAsync(raw);
  const sheets = await prepareChartWorkbooks(zip, pageOrder);
  if (sheets.length !== charts.length || new Set(sheets).size !== charts.length)
    throw Error('未找到独立可编辑的图表数据。');
  for (const [i, chart] of charts.entries()) {
    const entry = sheets[i];
    const rows = [
      ['分类', chart.name],
      ...chart.labels.map((label, index) => [label, chartValue(chart.values[index], chart.format)])
    ];
    zip.file(
      entry,
      await buildWorkbook([{ name: 'Sheet1', rows }], { textFirstColumn: true, chartSeries: chart })
    );
  }
  await writeFile(file, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }), {
    flag: 'wx',
    mode: 0o600
  });
}
