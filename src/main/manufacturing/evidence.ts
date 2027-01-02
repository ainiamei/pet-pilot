import { nativeImage } from 'electron';
import { recognizeOfflineText } from '../models/offlineOcr';
import { decodeText, report, tables, tableRecords, type Attachment, type ReportSheet } from './tables';

interface Page {
  ref: string;
  text: string;
  ocr: boolean;
}
const review = '识读和匹配结果是待复核候选，请按来源核对原文。';
export async function pages({ name, bytes }: Attachment, signal: AbortSignal): Promise<Page[]> {
  if (/\.txt$/i.test(name)) return [{ ref: name, text: decodeText(bytes), ocr: false }];
  if (/\.(png|jpe?g|webp)$/i.test(name))
    return [{ ref: name, text: await recognizeOfflineText(bytes, false, signal), ocr: true }];
  if (!/\.pdf$/i.test(name) || !bytes.subarray(0, 5).equals(Buffer.from('%PDF-')))
    throw Error('请使用 PDF、TXT、PNG、JPEG 或 WebP。');

  // Ship the CJK character maps with the app. Rendering the composite page also
  // handles scans with separate image masks, rotations and overlapping tiles.
  const { PDFiumLibrary } = await import('@hyzyla/pdfium/inline');
  const library = await PDFiumLibrary.init({ disableBase64Warning: true });
  const result: Page[] = [];
  let scans = 0,
    chars = 0;
  try {
    const doc = await library.loadDocument(bytes);
    try {
      if (doc.getPageCount() < 1 || doc.getPageCount() > 150) throw Error('请提供 1 至 150 页的 PDF。');
      for (const page of doc.pages()) {
        signal.throwIfAborted();
        const ref = name + ' · 第 ' + (result.length + 1) + ' 页';
        try {
          let text = page.getText().trim();
          let ocr = false;
          if (
            !text ||
            text.includes('\ufffd') ||
            (text.length < 40 && Array.from(page.objects()).some((obj) => obj.type === 'image'))
          ) {
            if (++scans > 20) throw Error('每次最多识读 20 页扫描图，请拆分 PDF。');
            const { originalWidth, originalHeight } = page.getOriginalSize();
            const longest = Math.max(originalWidth, originalHeight);
            if (!(longest > 0 && longest < 100000 && Math.min(originalWidth, originalHeight) > longest / 100))
              throw Error(ref + ' 页面尺寸异常。');
            const { width, height, data } = await page.render({
              // Prefer an integer raster scale to avoid blurring thin printed glyphs.
              scale: longest > 2048 ? 2048 / longest : Math.min(4, Math.floor(2048 / longest)),
              colorSpace: 'RGBA',
              transparent: false
            });
            const pixels = Buffer.from(data);
            for (let i = 0; i < pixels.length; i += 4) {
              const red = pixels[i];
              pixels[i] = pixels[i + 2];
              pixels[i + 2] = red;
            }
            const png = nativeImage.createFromBitmap(pixels, { width, height }).toPNG();
            const scan = await recognizeOfflineText(png, false, signal);
            if (!scan || scan.length >= 12000)
              throw Error(ref + ' 没有可靠的完整识读结果，请提供清晰截图或带文字的 PDF。');
            text = scan;
            ocr = true;
          }
          chars += text.length;
          if (chars > 1000000) throw Error('PDF 文本过长，请只附相关章节。');
          result.push({ ref, text, ocr });
        } finally {
          page.close();
        }
      }
    } finally {
      doc.destroy();
    }
    return result;
  } finally {
    library.destroy();
  }
}

export function lines(sources: Page[]) {
  const data: { ref: string; text: string; normalized: string }[] = [];
  for (const page of sources) {
    if (page.ocr && page.text.length >= 12000) throw Error(page.ref + ' 识读内容较长，请分区截图。');
    if (!page.text.trim()) throw Error(page.ref + ' 没有可靠识读结果，请改用清晰截图或可选中文本的 PDF。');
    for (const [i, line] of page.text.split(/\r?\n/).entries()) {
      if (!line.trim()) continue;
      const ref = page.ref + (page.ocr ? ' · OCR' : '') + ' · 行 ' + (i + 1);
      data.push({
        ref,
        text: line.trim(),
        normalized: line
          .normalize('NFKC')
          .trim()
          .replace(/(?<=[\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/gu, '')
      });
      if (line.length > 4096) throw Error(page.ref + ' 的单行文字过长，请将内容分段。');
      if (data.length > 12000) throw Error('请缩小识读范围至 12000 行以内。');
    }
  }
  return data;
}
type Line = ReturnType<typeof lines>[number];
function evidence(data: Line[]): ReportSheet {
  return {
    name: '识读原文',
    numericColumns: [],
    rows: [['来源', '原文'], ...data.map((l) => [l.ref, l.text])]
  };
}
const fields: [string, RegExp][] = [
  [
    '尺寸',
    /(?:[⌀ΦφØ∅RrMm]|直径|半径|尺寸|长度|宽度|厚度)\s*[:=]?\s*\d+(?:\.\d+)?(?:\s*[×xX*]\s*\d+(?:\.\d+)?)*(?:\s*(?:mm|cm|毫米))?|\d+(?:\.\d+)?(?:\s*[×xX*]\s*\d+(?:\.\d+)?)+(?:\s*mm)?|\d+(?:\.\d+)?\s*(?:mm|毫米)/gi
  ],
  [
    '公差',
    /(?:\d+(?:\.\d+)?\s*)?(?:±|\+\s*\/\s*-)\s*\d*\.?\d+|[+-]\s*\d*\.?\d+\s*\/\s*[+-]?\s*\d*\.?\d+|(?:公差|上偏差|下偏差)\s*[:=]?\s*[+-]?\d*\.?\d+|\d+\s*[HhGgFf]\d{1,2}\b/g
  ],
  ['粗糙度', /(?:Ra|Rz|粗糙度)\s*[:≤=]?\s*\d+(?:\.\d+)?\s*(?:[µμu]m)?/gi],
  [
    '材料或型号',
    /(?:材料|材质|牌号|型号|图号|零件号|Model|Material)\s*[:=]?\s*[A-Za-z0-9\u3400-\u9fff#./_-]+/gi
  ],
  [
    '铭牌参数',
    /(?:电压|功率|电流|频率|转速|压力|Voltage|Power|Speed)?\s*[:=]?\s*\d+(?:\.\d+)?\s*(?:k?V|m?A|k?W|Hz|r\/min|rpm|MPa|bar|°C|伏|瓦|安培)(?![a-z])/gi
  ],
  ['技术要求', /(?:技术要求|热处理|表面处理|去毛刺|硬度|未注公差|不得|禁止|倒角).+/g]
];
export function parameters(data: Line[]): ReportSheet {
  const rows = [['类别', '提取候选', '来源', '原文', '状态']];
  for (const line of data)
    for (const [label, pattern] of fields) {
      if (rows.length > 10000) throw Error('候选参数过多，请分批处理。');
      for (const match of line.normalized.matchAll(pattern)) {
        // The tolerance's magnitude with a trailing unit is not a second dimension.
        if (label === '尺寸' && /(?:±|\+\s*\/\s*-)\s*$/.test(line.normalized.slice(0, match.index))) continue;
        rows.push([label, match[0].trim(), line.ref, line.text, '待复核']);
      }
    }
  if (rows.length === 1)
    throw Error('未找到可核对的尺寸、公差、材料或铭牌参数。请裁剪至标注区域并保留单位。');
  return { name: '图纸参数', numericColumns: [], rows };
}

function differences(a: Line[], b: Line[]): ReportSheet {
  const topics = /质保期|保修期|验收标准|验收|交付|交货|违约|保密|付款|赔偿|责任|公差|检验|包装/;
  const group = (data: Line[]) => {
    const map = new Map<string, Line[]>();
    for (const line of data) {
      const key =
        line.normalized.match(/^(?:第[\d一二三四五六七八九十]+条|\d+(?:\.\d+)*(?=[.、\s]))/)?.[0] ??
        line.normalized.match(topics)?.[0] ??
        line.normalized.split(':')[0];
      const items = map.get(key) ?? [];
      items.push(line);
      map.set(key, items);
    }
    return map;
  };
  const left = group(a),
    right = group(b),
    highlights = new Map<number, 'red'>();
  const rows = [['状态', '定位词或编号', 'A 原文', 'B 原文', 'A 来源', 'B 来源']];
  for (const k of new Set([...left.keys(), ...right.keys()])) {
    const x = left.get(k) ?? [],
      y = right.get(k) ?? [];
    const strings = (items: Line[]) => items.map((l) => l.text).join('\n');
    const refs = (items: Line[]) => items.map((l) => l.ref).join('\n');
    const before = strings(x),
      after = strings(y);
    if (before !== after) highlights.set(rows.length, 'red');
    rows.push([
      before === after ? '相同' : !before ? '仅 B 有' : !after ? '仅 A 有' : '有差异',
      k,
      before,
      after,
      refs(x),
      refs(y)
    ]);
  }
  return { name: '条款差异', rows, highlights, numericColumns: [] };
}

export async function inspectEvidence(files: Attachment[], compare: boolean, signal: AbortSignal) {
  if (compare && files.length !== 2) throw Error('请按 A、B 顺序附上两份待比对的协议。');
  const sources: Line[][] = [];
  for (const file of files) sources.push(lines(await pages(file, signal)));
  const data = sources.flat();
  const main = compare ? differences(sources[0], sources[1]) : parameters(data);
  return report(
    [main, evidence(data)],
    (compare
      ? '按编号、主题词或行文比对，标红 ' + main.highlights?.size + ' 处文本差异，未判定法律风险。'
      : '提取 ' + (main.rows.length - 1) + ' 条参数候选。') + review,
    signal
  );
}

export async function quotes(files: Attachment[], signal: AbortSignal) {
  const rows = [
    [
      '料号',
      '名称',
      '规格',
      '单位',
      '供应商或来源',
      '单价',
      '价格口径',
      '币种',
      '税率',
      '交期',
      '来源',
      '状态'
    ]
  ];
  const original: Line[] = [];
  for (const file of files) {
    if (/\.(csv|tsv|xlsx)$/i.test(file.name)) {
      for (const sheet of await tables(file)) {
        const { records, priceTitle } = tableRecords(sheet, true);
        for (const { ref, read } of records) {
          rows.push([
            read('code'),
            read('name'),
            read('spec'),
            read('unit'),
            read('supplier') || file.name,
            read('price'),
            priceTitle,
            read('currency'),
            read('tax'),
            read('lead'),
            ref,
            '待核对'
          ]);
        }
      }
    } else {
      const data = lines(await pages(file, signal));
      original.push(...data);
      const before = rows.length;
      for (const { ref, normalized } of data) {
        const find = (key: string) =>
          normalized.match(new RegExp('(?:' + key + ')\\s*[:=]\\s*([^\\s,;]+)', 'i'))?.[1] ?? '';
        const price = normalized.match(
          /(不含税单价|未税单价|含税单价|单价|报价)\s*[:=]\s*([¥￥$]?\s*\d+(?:\.\d+)?)(?=[\s,;元]|$)/
        );
        if (price)
          rows.push([
            find('料号|物料编码'),
            find('名称|品名'),
            find('规格|型号'),
            find('单位'),
            find('供应商') || file.name,
            price[2],
            price[1],
            find('币种'),
            find('税率'),
            find('交期'),
            ref,
            '文本候选，待复核'
          ]);
      }
      if (rows.length === before)
        throw Error(file.name + ' 未识别到带标签的单价，请使用每行含“单价=数值”的文本或表格。');
    }
  }
  if (rows.slice(1).some((r) => !r[5] || !(r[0] || r[1])))
    throw Error('每一行都需要可核对的料号或名称及单价。');
  const sorted = rows.slice(1).sort((a, b) => (a[0] || a[1]).localeCompare(b[0] || b[1]));
  return report(
    [
      { name: '供应商比价', rows: [rows[0], ...sorted], numericColumns: [] },
      ...(original.length ? [evidence(original)] : [])
    ],
    '按料号或名称并排归集 ' + sorted.length + ' 条报价。未换算币种或税率，未自动定标。' + review,
    signal
  );
}
