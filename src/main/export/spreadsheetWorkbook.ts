import JSZip from 'jszip';

/** The first row contains column labels. All values are original cell text. */
export interface WorkbookSheet {
  name: string;
  rows: string[][];
  /** Zero-based indices. An explicit allowlist keeps codes and evidence as text. */
  numericColumns?: readonly number[];
  highlights?: ReadonlyMap<number, 'yellow' | 'red'>;
}

type WorkbookCell = { type: 'text'; value: string } | { type: 'number'; value: number; format: string };

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const SPREADSHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006';
const MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
// Keep generated sheets readable by the Office inspector.
const MAX_XML_BYTES = 16 * 1024 * 1024;
const MAX_WORKBOOK_BYTES = 80 * 1024 * 1024;
const INVALID_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/u;
const IDENTIFIER =
  /(?:^|[^a-z])(?:id|sku|isbn|upc|ean|code|no\.?|zip(?:[ _-]?code)?|post(?:al)?[ _-]?code|(?:phone|mobile|tel|serial|order|account|tracking)(?:[ _-]?(?:no\.?|number))?)$/i;
const NUMBER = /^(-?)(?:([¥￥$])(-?))?(0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)(?:\.(\d+))?(%?)$/;

/** Only unambiguous decimals that fit Excel's 15-digit precision become numbers. */
export function classifyWorkbookCell(value: string, header = ''): WorkbookCell {
  const text = { type: 'text', value } as const;
  const match = NUMBER.exec(value);
  if (!match) return text;
  const label = header
    .trim()
    .replace(/[(（][^()（）]*[)）]$/, '')
    .trimEnd();
  if (
    IDENTIFIER.test(label) ||
    /(?:编码|代码|号码?|手机|电话|邮编|身份证|条形?码|[a-z](?:Id|ID|Code))$/.test(label)
  ) {
    return text;
  }
  const [, minus, currency, trailingMinus, whole, fraction = '', percent] = match;
  const integer = whole.replaceAll(',', '');
  const digits = (integer + fraction).replace(/^0+/, '');
  if ((minus && trailingMinus) || (currency && percent) || digits.length > 15 || fraction.length > 15) {
    return text;
  }

  // Parse percentages in one step so a second floating-point rounding cannot change the value.
  const number = Number(`${minus || trailingMinus || ''}${integer}.${fraction}${percent ? 'e-2' : ''}`);
  const prefix = currency ? `"${currency}"` : '';
  const grouping = currency || whole.includes(',') ? '#,##0' : '0';
  const places = fraction ? `.${'0'.repeat(fraction.length)}` : '';
  return { type: 'number', value: number, format: prefix + grouping + places + percent };
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replace(/[\r\u0085\u2028]/g, (char) => `&#${char.charCodeAt(0)};`);
}

function inlineText(value: string): string {
  const text = escapeXml(value);
  // Split literal OOXML escape sequences across runs so Excel keeps "_x0041_" as written.
  const runs = text.split(/(?<=_)(?=x[\da-f]{4}_)/i);
  if (runs.length === 1) return `<t xml:space="preserve">${text}</t>`;
  return runs.map((part) => `<r><t xml:space="preserve">${part}</t></r>`).join('');
}

function validateSheets(sheets: readonly WorkbookSheet[]): void {
  let cells = 0;
  const names = new Set<string>();
  for (const sheet of sheets) {
    const name = sheet?.name;
    if (
      typeof name !== 'string' ||
      name.length > 31 ||
      !name.trim() ||
      INVALID_XML.test(name) ||
      /[\\/:?*[\]\r\n\t]|^'|'$|^history$/i.test(name) ||
      names.has(name.normalize().toUpperCase())
    ) {
      throw new Error('Excel 工作表名称无效或重复。');
    }
    names.add(name.normalize().toUpperCase());
    const { rows } = sheet;
    if (!Array.isArray(rows) || rows.length < 2 || !Array.isArray(rows[0]) || !rows[0].length) {
      throw new Error(`工作表「${name}」需要表头和数据行。`);
    }
    const columns = rows[0].length;
    cells += rows.length * columns;
    if (columns > 128 || cells > 50000) {
      throw new Error('每个工作表最多 128 列，工作簿合计最多 50000 个单元格。');
    }
    let hasData = false;
    for (const [index, row] of rows.entries()) {
      if (!Array.isArray(row) || row.length !== columns) {
        throw new Error(`工作表「${name}」第 ${index + 1} 行的列数与表头不符。`);
      }
      for (const value of row) {
        if (
          typeof value !== 'string' ||
          value.length > 32767 ||
          INVALID_XML.test(value) ||
          value.split('\n', 255).length > 254
        ) {
          throw new Error(`工作表「${name}」第 ${index + 1} 行的单元格包含无效字符或内容过长。`);
        }
        if (index > 0 && value.trim()) hasData = true;
      }
    }
    if (!rows[0].some((value) => value.trim()) || !hasData) {
      throw new Error(`工作表「${name}」缺少表头或有效数据。`);
    }
  }
}

function columnName(index: number): string {
  let name = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  }
  return name;
}

function cellSize(value: string, header: boolean) {
  // Leave space for filter buttons and grouping separators added to currency values.
  const padding = header ? 6 : /^-?[¥￥$]/.test(value) ? 7 : 3;
  let width = 0;
  let lines = 0;
  for (const line of value.split('\n')) {
    let length = 0;
    for (const char of line) length += char.charCodeAt(0) > 127 ? 2 : 1;
    width = Math.max(width, length + padding);
    lines += Math.max(1, Math.ceil(length / (52 - padding)));
  }
  return { width: Math.min(52, width), lines };
}

interface WorkbookOptions {
  textFirstColumn?: boolean;
  /** Preserve chart point precision independently from the displayed label. */
  chartSeries?: { values: readonly number[]; format: string };
}

function worksheetXml(
  { rows, numericColumns, highlights }: WorkbookSheet,
  formats: Map<string, number>,
  { textFirstColumn, chartSeries }: WorkbookOptions
): string {
  const columns = rows[0].map((_, index) => columnName(index));
  const range = `A1:${columns.at(-1)}${rows.length}`;
  const widths = columns.map(() => 12);
  const data: string[] = [];
  let bytes = 0;
  for (const [index, row] of rows.entries()) {
    let height = index === 0 ? 30 : 21;
    const cells = row.map((value, col) => {
      const address = columns[col] + (index + 1);
      const size = cellSize(value, index === 0);
      widths[col] = Math.max(widths[col], size.width);
      height = Math.max(height, Math.min(409, 17 * size.lines + 4));
      const cell =
        index === 0 || (textFirstColumn && col === 0) || (numericColumns && !numericColumns.includes(col))
          ? undefined
          : chartSeries && col === 1
            ? { type: 'number' as const, value: chartSeries.values[index - 1], format: chartSeries.format }
            : classifyWorkbookCell(value, rows[0][col]);
      const focus = highlights?.get(index);
      const stripe = focus === 'red' ? 3 : focus === 'yellow' ? 2 : (index + 1) % 2;
      if (cell?.type === 'number') {
        const id = formats.get(cell.format) ?? formats.size;
        formats.set(cell.format, id);
        return `<c r="${address}" s="${6 + 4 * id + stripe}" t="n"><v>${cell.value}</v></c>`;
      }
      const style = index === 0 ? 1 : 2 + stripe;
      return `<c r="${address}" s="${style}" t="inlineStr"><is>${inlineText(value)}</is></c>`;
    });
    const customHeight = height > 21 ? ` ht="${height}" customHeight="1"` : '';
    const xml = `<row r="${index + 1}"${customHeight}>${cells.join('')}</row>`;
    bytes += Buffer.byteLength(xml);
    if (bytes > MAX_XML_BYTES) throw new Error('Excel 工作表内容过大。');
    data.push(xml);
  }
  const cols = widths.map(
    (width, i) => `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`
  );
  return `${XML}<worksheet xmlns="${SPREADSHEET}">
    <dimension ref="${range}"/>
    <sheetViews><sheetView workbookViewId="0" showGridLines="0">
      <pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>
      <selection pane="bottomLeft" activeCell="A2" sqref="A2"/>
    </sheetView></sheetViews>
    <sheetFormatPr defaultRowHeight="21"/>
    <cols>${cols.join('')}</cols>
    <sheetData>${data.join('')}</sheetData>
    <autoFilter ref="${range}"/>
  </worksheet>`;
}

function stylesXml(formats: Map<string, number>): string {
  const codes = [...formats.keys()].map(
    (code, i) => `<numFmt numFmtId="${164 + i}" formatCode="${escapeXml(code)}"/>`
  );
  // Styles 0/1 are Normal and the header. Text (49) and each number format have two normal and two review fills.
  const normal = '<xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>';
  const body = [49, ...codes.map((_, i) => 164 + i)].flatMap((id) =>
    [0, 3, 4, 5].map(
      (fill) =>
        `<xf numFmtId="${id}" fontId="0" fillId="${fill}" borderId="0" xfId="0" applyNumberFormat="1" applyFill="1" applyAlignment="1">
       <alignment vertical="center" wrapText="1"/>
     </xf>`
    )
  );
  return `${XML}<styleSheet xmlns="${SPREADSHEET}">
    <numFmts count="${codes.length}">${codes.join('')}</numFmts>
    <fonts count="2">
      <font><name val="Calibri"/><sz val="11"/><color rgb="FF203549"/></font>
      <font><name val="Calibri"/><b/><sz val="11"/><color rgb="FFFFFFFF"/></font>
    </fonts>
    <fills count="6">
      <fill><patternFill patternType="none"/></fill>
      <fill><patternFill patternType="gray125"/></fill>
      <fill><patternFill patternType="solid"><fgColor rgb="FF153E63"/></patternFill></fill>
      <fill><patternFill patternType="solid"><fgColor rgb="FFEDF5FC"/></patternFill></fill>
      <fill><patternFill patternType="solid"><fgColor rgb="FFFFED99"/></patternFill></fill>
      <fill><patternFill patternType="solid"><fgColor rgb="FFFFC8C8"/></patternFill></fill>
    </fills>
    <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
    <cellStyleXfs count="1">${normal}</cellStyleXfs>
    <cellXfs count="${body.length + 2}">${normal}
      <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1">
        <alignment horizontal="center" vertical="center" wrapText="1"/>
      </xf>${body.join('')}
    </cellXfs>
    <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
  </styleSheet>`;
}

/** Build an editable .xlsx package in memory. Invalid or oversized sheets are rejected. */
export async function buildWorkbook(
  sheets: readonly WorkbookSheet[],
  options: WorkbookOptions = {}
): Promise<Buffer> {
  if (!Array.isArray(sheets) || sheets.length < 1 || sheets.length > 20) {
    throw new Error('Excel 工作簿需要 1 至 20 个工作表。');
  }
  validateSheets(sheets);
  const series = options.chartSeries;
  if (
    series &&
    (sheets.length !== 1 ||
      sheets[0].rows[0].length !== 2 ||
      series.values.length !== sheets[0].rows.length - 1 ||
      series.values.some((v) => !Number.isFinite(v)) ||
      !/^(?:"[¥￥$]")?0(?:\.0{1,6})?%?$/u.test(series.format))
  )
    throw Error('图表数据格式不匹配。');
  const zip = new JSZip();
  const formats = new Map<string, number>();
  const types = [
    `<Override PartName="/xl/workbook.xml" ContentType="${MIME}.sheet.main+xml"/>`,
    `<Override PartName="/xl/styles.xml" ContentType="${MIME}.styles+xml"/>`
  ];
  const relationships = [`<Relationship Id="styles" Type="${REL}/styles" Target="styles.xml"/>`];
  const tabs: string[] = [];
  let bytes = 0;
  for (const [index, sheet] of sheets.entries()) {
    const id = index + 1;
    const file = `worksheets/sheet${id}.xml`;
    const xml = worksheetXml(sheet, formats, options);
    const sheetBytes = Buffer.byteLength(xml);
    bytes += sheetBytes;
    if (sheetBytes > MAX_XML_BYTES || bytes > MAX_WORKBOOK_BYTES) throw new Error('Excel 工作簿内容过大。');
    zip.file('xl/' + file, xml);
    types.push(`<Override PartName="/xl/${file}" ContentType="${MIME}.worksheet+xml"/>`);
    relationships.push(`<Relationship Id="rId${id}" Type="${REL}/worksheet" Target="${file}"/>`);
    tabs.push(`<sheet name="${escapeXml(sheet.name)}" sheetId="${id}" r:id="rId${id}"/>`);
  }
  zip.file(
    '[Content_Types].xml',
    `${XML}<Types xmlns="${PACKAGE}/content-types">
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
    <Default Extension="xml" ContentType="application/xml"/>
    ${types.join('')}
  </Types>`
  );
  zip.file(
    '_rels/.rels',
    `${XML}<Relationships xmlns="${PACKAGE}/relationships">
    <Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/>
  </Relationships>`
  );
  zip.file(
    'xl/workbook.xml',
    `${XML}<workbook xmlns="${SPREADSHEET}" xmlns:r="${REL}">
    <bookViews><workbookView activeTab="0"/></bookViews>
    <sheets>${tabs.join('')}</sheets>
  </workbook>`
  );
  zip.file(
    'xl/_rels/workbook.xml.rels',
    `${XML}<Relationships xmlns="${PACKAGE}/relationships">${relationships.join('')}</Relationships>`
  );
  zip.file('xl/styles.xml', stylesXml(formats));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
