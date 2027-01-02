import { lines, pages, parameters } from './evidence';
import { readStep } from './step';
import { report, tables, type Attachment, type ReportSheet } from './tables';

const aliases = {
  material: '材料|材质|材料牌号',
  density: '密度|材料密度',
  price: '材料价|材料单价|材料价格',
  hourly: '机时费|机时费率|加工费率|设备费率',
  cycle: '单件工时|单件时间|单件加工时间|单件加工工时',
  setup: '调机时间|调机分钟|调机工时|准备时间',
  count: '数量|批量|订单数量',
  stock: '毛坯|毛坯尺寸|毛坯规格',
  allowance: '每边余量|单边余量',
  margin: '加价率|成本加价率',
  tax: '税率|增值税率'
};
type Key = keyof typeof aliases;
const labels: Record<Key, string> = {
  material: '材料',
  density: '密度 g/cm³',
  price: '材料单价 元/kg',
  hourly: '机时费 元/小时',
  cycle: '单件工时 分钟',
  setup: '调机时间 分钟/批',
  count: '数量 件',
  stock: '长方体毛坯 mm',
  allowance: '每边余量 mm',
  margin: '成本加价率 %',
  tax: '税率 %'
};
const keys = Object.keys(aliases) as Key[];
const scale = 1000000n;
function number(raw: string, unit: RegExp, zero = false) {
  const [, whole, fraction = '', suffix = ''] = raw.match(/^(\d{1,9})(?:\.(\d{1,6}))?(.*)$/) ?? [];
  if (!whole || !unit.test(suffix)) throw Error('数值或单位不符合要求，请核对「' + raw + '」。');
  const n = BigInt(whole) * scale + BigInt(fraction.padEnd(6, '0'));
  if (!zero && !n) throw Error('数量、毛坯尺寸、密度及费率必须大于零。');
  return n;
}
function rounded(n: bigint, divisor: bigint) {
  return (n + divisor / 2n) / divisor;
}
function amount(cents: bigint) {
  return String(cents / 100n) + '.' + String(cents % 100n).padStart(2, '0');
}

interface Fact {
  value: string;
  source: string;
}
const clean = (v: string) => v.normalize('NFKC').replace(/\s+/g, '');
function readNotes(prompt: string, inputs: Map<Key, Fact>) {
  const names = keys.flatMap((key) => aliases[key].split('|')).sort((a, b) => b.length - a.length);
  const pattern = new RegExp('(' + names.join('|') + ')\\s*(?:[:=为是]\\s*|(?=\\d))([^,。;\\n]+)', 'gu');
  for (const match of prompt.normalize('NFKC').matchAll(pattern)) {
    const key = keys.find((k) => aliases[k].split('|').includes(match[1]));
    if (!key) continue;
    const value = match[2].trim();
    if (inputs.has(key)) throw Error(labels[key] + ' 出现多次，请明确一个值。');
    inputs.set(key, { value: clean(value), source: '本次指令' });
  }
}
async function loadRates(file: Attachment, inputs: Map<Key, Fact>) {
  const sheets = await tables(file);
  if (sheets.length !== 1 || sheets[0].rows.length < 2) throw Error('请附一份首行为字段名的单工作表费率表。');
  const { name, rows } = sheets[0];
  const columns = new Map<Key, number>();
  const units = new Map<Key, string>();
  rows[0].values.forEach((text, i) => {
    const header = clean(text);
    const label = header.split('(')[0];
    const key = keys.find((k) => aliases[k].split('|').includes(label));
    if (!key) return;
    if (columns.has(key)) throw Error('费率表中有多个' + labels[key] + '列。');
    columns.set(key, i);
    units.set(key, header.slice(label.length).replace(/^\((.*)\)$/, '$1'));
  });
  const material = inputs.get('material')?.value;
  const choices = rows
    .slice(1)
    .filter(
      (r) =>
        !material || !columns.has('material') || clean(r.values[columns.get('material')!] ?? '') === material
    );
  if (choices.length !== 1) throw Error('未匹配唯一费率行，请注明材料牌号并只保留该材料的一套计价参数。');
  const row = choices[0];
  for (const [k, i] of columns) {
    const value = clean(row.values[i] ?? '');
    if (!value) continue;
    const unit = units.get(k) ?? '';
    const combined = value + (unit && !value.endsWith(unit) ? unit : '');
    const existing = inputs.get(k);
    if (existing && existing.value !== combined)
      throw Error('指令和费率表的' + labels[k] + '不一致，请只保留一个来源。');
    inputs.set(k, { value: combined, source: name + ' · ' + row.line + ' 行' });
  }
}

export async function estimate(prompt: string, files: Attachment[], signal: AbortSignal) {
  const drawings = files.filter((f) => /\.(pdf|png|jpe?g|webp|stp|step)$/i.test(f.name));
  const rates = files.filter((f) => /\.(xlsx|csv|tsv)$/i.test(f.name));
  if (drawings.length !== 1 || rates.length > 1 || files.length !== drawings.length + rates.length)
    throw Error('请附一件零件的 PDF、截图或 STEP 图纸，可另附一张 XLSX 或 CSV 费率表。');
  const file = drawings[0];
  const inputs = new Map<Key, Fact>();
  readNotes(prompt, inputs);
  const sheets: ReportSheet[] = [];
  let dimensions: number[] | undefined;
  if (/\.st(ep|p)$/i.test(file.name)) {
    dimensions = await readStep(file.bytes, signal);
    sheets.push({
      name: 'STEP 外形',
      numericColumns: [1],
      rows: [
        ['原坐标轴', '外包尺寸 mm', '来源与限制'],
        ...dimensions.map((n, i) => ['XYZ'[i], String(n), file.name + ' · 三角网格近似外包尺寸，非净体积'])
      ]
    });
  } else {
    const data = lines(await pages(file, signal));
    const params = parameters(data);
    sheets.push(params);
    // OCR evidence stays unconfirmed. A labelled digital PDF may supply
    // unambiguous material and stock, never arbitrary prices or instructions.
    const facts = new Map<Key, Map<string, string>>();
    for (const line of data) {
      for (const [key, pattern] of [
        ['material', /(?:材料|材质)(?:牌号)?\s*[:=]\s*([a-z0-9#_-]+)(?=$|\s|,|;)/i],
        [
          'stock',
          /毛坯(?:尺寸|规格)?\s*[:=]\s*(\d+(?:\.\d+)?\s*[x×*]\s*\d+(?:\.\d+)?\s*[x×*]\s*\d+(?:\.\d+)?\s*mm)(?=$|\s|,|;)/i
        ]
      ] as const) {
        const match = line.normalized.match(pattern);
        if (!match || line.ref.includes(' · OCR')) continue;
        const values = facts.get(key) ?? new Map<string, string>();
        values.set(clean(match[1]), line.ref);
        facts.set(key, values);
      }
    }
    for (const [key, values] of facts) {
      if (values.size !== 1) throw Error('图纸含多个' + labels[key] + '，请拆成单件图纸。');
      const [[value, source]] = [...values];
      if (inputs.has(key) && inputs.get(key)?.value !== value)
        throw Error('图纸与指令中的' + labels[key] + '不一致。');
      inputs.set(key, { value, source });
    }
  }
  if (rates[0]) await loadRates(rates[0], inputs);
  const get = (key: Key) => inputs.get(key)?.value ?? '';
  const missing = keys.filter((k) => !get(k) && k !== 'tax' && k !== 'allowance' && k !== 'stock');
  let stock: bigint[] | undefined;
  if (get('stock') && get('allowance')) throw Error('请指定毛坯尺寸或每边余量，不能重复计入。');
  if (get('stock')) {
    const axes = get('stock').replace(/mm$/i, '').split(/[×*x]/i);
    if (axes.length !== 3) throw Error('请按长×宽×高指定长方体毛坯，单位 mm。');
    stock = axes.map((axis) => number(axis, /^$/));
    if (dimensions && dimensions.some((n, i) => n > Number(stock?.[i]) / 1e6))
      throw Error('毛坯小于 STEP 原坐标轴外形，请核对尺寸和方向。');
  } else if (dimensions && get('allowance')) {
    const allowance = number(get('allowance'), /^(mm|毫米)?$/i, true);
    stock = dimensions.map((n) => BigInt(Math.round(n * 1e6)) + 2n * allowance);
    inputs.set('stock', {
      value: stock.map((v) => Number(v) / 1e6).join('×') + 'mm',
      source: 'STEP 外包尺寸加双侧余量，需复核'
    });
  } else missing.push('stock');
  const parameterRows = [
    ['成本参数与单位', '值', '来源'],
    ...keys
      .filter((k) => get(k) || missing.includes(k))
      .map((k) => [labels[k], get(k) || '待补充', inputs.get(k)?.source ?? '未提供'])
  ];
  const highlights = new Map<number, 'yellow'>();
  parameterRows.forEach((r, i) => {
    if (r[1] === '待补充') highlights.set(i, 'yellow');
  });
  const basis: ReportSheet = { name: '计价依据', rows: parameterRows, numericColumns: [], highlights };
  if (!stock || missing.length) {
    const detail = '缺少' + missing.map((k) => labels[k]).join('、') + '。请补充后再计算，未给出报价。';
    const result = await report([basis, ...sheets], detail, signal);
    return { ...result, incomplete: detail };
  }
  const count = number(get('count'), /^(件|个|pcs)?$/i);
  if (count % scale !== 0n) throw Error('数量必须是整数件。');
  const qty = count / scale;
  const density = number(get('density'), /^(g\/cm3)?$/i);
  const price = number(get('price'), /^(元\/(?:kg|公斤|千克))?$/i);
  const hourly = number(get('hourly'), /^(元\/(?:小时|h))?$/i);
  const cycle = number(get('cycle'), /^(?:min|分钟|分)?(?:\/件)?$/i);
  const setup = number(get('setup'), /^(?:min|分钟|分)?(?:\/批)?$/i, true);
  const margin = number(get('margin'), /^%$/, true);
  const tax = get('tax') ? number(get('tax'), /^%$/, true) : undefined;
  // Input scale is 10^6. mm³ × g/cm³ ÷ 10^6 = kg. Round batch costs to fen.
  const mass = stock[0] * stock[1] * stock[2] * density;
  const kgDivisor = scale ** 4n * 1000000n;
  const material = rounded(mass * price * qty * 100n, kgDivisor * scale);
  const machine = rounded((cycle * qty + setup) * hourly * 100n, 60n * scale ** 2n);
  const cost = material + machine;
  const unit = rounded(cost * (100n * scale + margin), qty * 100n * scale);
  const subtotal = unit * qty;
  if (unit === 0n || subtotal > 999999999999999n || (tax !== undefined && tax > 100n * scale))
    throw Error('金额超出可表示范围，请核对费率和单位。');
  const rows = [
    ['项目', '金额或数量', '口径'],
    ['数量', String(qty), '件'],
    ['单件毛坯质量', String(Number(rounded(mass * scale, kgDivisor)) / 1e6), 'kg，长×宽×高×密度 ÷ 1000000'],
    ['批次材料费', amount(material), '元，毛坯质量 × 材料单价 × 数量'],
    ['批次机加工费', amount(machine), '元，（单件分钟 × 数量 + 调机分钟）× 机时费 ÷ 60'],
    ['批次成本', amount(cost), '元，材料费 + 机加工费'],
    ['未税单价', amount(unit), '元/件，批次成本 ×（1 + 加价率）÷ 数量'],
    ['未税合计', amount(subtotal), '元，单价按分取整后 × 数量']
  ];
  if (tax !== undefined)
    rows.push([
      '含税合计',
      amount(subtotal + rounded(subtotal * tax, 100n * scale)),
      '元，未税合计 ×（1 + 税率）'
    ]);
  rows.push(['图纸', file.name, '内部估算，未含其他工序、管理费、运输及损耗。发出前请工程师复核。']);
  return report(
    [{ name: '机加工估价', numericColumns: [1], rows }, basis, ...sheets],
    get('material') +
      '，' +
      qty +
      ' 件，未税单价 ' +
      amount(unit) +
      ' 元，未税合计 ' +
      amount(subtotal) +
      ' 元。仅计长方体毛坯和机时成本及加价，请核对工艺与参数后再对外报价。',
    signal
  );
}
