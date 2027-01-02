import { report, tableRecords, tables, type Attachment, type Sheet } from './tables';

// No floating point addition or implicit conversion between units.
const scale = 1000000000n;
function quantity(raw: string) {
  if (!/^(?:\d{1,18}|\d{1,3}(?:,\d{3}){1,5})(?:\.\d{1,9})?$/.test(raw)) return;
  const [integer, fraction = ''] = raw.replaceAll(',', '').split('.');
  return BigInt(integer) * scale + BigInt(fraction.padEnd(9, '0'));
}
function decimal(value?: bigint): string {
  if (value === undefined) return '';
  if (value < 0n) return '-' + decimal(-value);
  const fraction = String(value % scale)
    .padStart(9, '0')
    .replace(/0+$/, '');
  return String(value / scale) + (fraction ? '.' + fraction : '');
}

function items(sheet: Sheet, side: string) {
  const { records, stock } = tableRecords(sheet);
  const data = records.map(({ ref, read }) => {
    const code = read('code'),
      name = read('name'),
      parent = read('parent'),
      unit = read('unit'),
      revision = read('revision'),
      spec = read('spec'),
      position = read('position');
    const raw = read(stock ? 'stock' : 'quantity');
    const qty = quantity(raw);
    const issues = new Set<string>();
    if (!code || /^(?:合计|小计|总计|物料编码|料号|subtotal|total)$/i.test(code))
      issues.add('编码缺失或非明细');
    if (qty === undefined) issues.add('数量缺失或无效');
    const positions = position.split(/[\s,，;；、]+/).filter(Boolean);
    return { side, ref, code, name, parent, unit, revision, spec, position, positions, raw, qty, issues };
  });
  const locations = new Map<string, (typeof data)[number]>();
  if (!stock)
    for (const item of data)
      for (const position of item.positions) {
        const key = JSON.stringify([item.parent, position]);
        const previous = locations.get(key);
        if (previous) {
          previous.issues.add('重复位号 ' + position);
          item.issues.add('重复位号 ' + position);
        }
        locations.set(key, item);
      }
  return { data, stock };
}
type Item = ReturnType<typeof items>['data'][number];
function group<T>(list: T[], key: (value: T) => string) {
  const result = new Map<string, T[]>();
  for (const item of list) {
    const id = key(item),
      entries = result.get(id) ?? [];
    entries.push(item);
    result.set(id, entries);
  }
  return result;
}
function sum(rows: Item[]) {
  if (!rows.length || rows.some((row) => row.issues.size)) return;
  return rows.reduce((n, item) => n + (item.qty ?? 0n), 0n);
}
function positions(rows: Item[]) {
  return rows
    .flatMap((r) => r.positions)
    .sort()
    .join('、');
}

export async function materials(files: Attachment[], shortage: boolean, signal: AbortSignal) {
  const sheets: Sheet[] = [];
  for (const file of files) sheets.push(...(await tables(file)));
  if (sheets.reduce((n, s) => n + s.rows.length, 0) > 4550)
    throw Error('明细过多，请按父项分批核对，每次约 4000 行以内。');
  if (sheets.length !== 2 || files.length > 2)
    throw Error('请按 A、B 顺序附上两份单表文件，或一份含两张工作表的文件。');
  const a = items(sheets[0], 'A'),
    b = items(sheets[1], 'B');
  if (shortage ? a.stock || !b.stock : a.stock || b.stock)
    throw Error(
      shortage
        ? '第一张表应为实际需求量，第二张表需有可用库存列。'
        : 'BOM 比对需要两张用量表。库存核算请改用“计算缺料”。'
    );
  const all = [...a.data, ...b.data];
  const aliases = group(
    all.filter((r) => r.name && r.spec && r.code),
    (i) => JSON.stringify([i.name, i.spec, i.unit])
  );
  const candidates = new Map<Item, string>();
  for (const list of aliases.values()) {
    const codes = new Set(list.map((r) => r.code));
    if (codes.size > 1) {
      const note = '疑似一物多码 ' + [...codes].slice(0, 8).join('、') + (codes.size > 8 ? ' 等' : '');
      for (const row of list) candidates.set(row, note);
    }
  }
  // A shared stock pool is consumed once across parents. Never treat an absent inventory row as zero.
  const groups = group(all, (i) => JSON.stringify([shortage ? '' : i.parent, i.code || [i.side, i.ref]]));
  const highlights = new Map<number, 'yellow' | 'red'>();
  const rows = [
    [
      '核对结果',
      '父项',
      '物料编码',
      '名称',
      '版本',
      '规格',
      '单位',
      shortage ? '需求量' : 'A 用量',
      shortage ? '可用库存' : 'B 用量',
      shortage ? '缺料量' : '差值 B−A',
      'A 位号',
      'B 位号',
      'A 来源',
      'B 来源'
    ]
  ];
  let attention = 0;
  for (const entries of groups.values()) {
    const variants = group(entries, (r) => JSON.stringify([r.revision, r.spec, r.unit]));
    for (const list of variants.values()) {
      const first = list[0];
      const left = list.filter((i) => i.side === 'A'),
        right = list.filter((i) => i.side === 'B');
      const problems = new Set(list.flatMap((i) => [...i.issues]));
      if (variants.size > 1) problems.add('版本、规格或单位不同，分列复核');
      const notes = [...problems];
      if (!left.length) notes.push(shortage ? '无需求记录' : '仅 B 有');
      if (!right.length) notes.push(shortage ? '缺库存记录' : '仅 A 有');
      const x = sum(left),
        y = sum(right);
      let delta: bigint | undefined;
      if (!problems.size && x !== undefined && y !== undefined) {
        delta = shortage ? (x > y ? x - y : 0n) : y - x;
        if (delta !== 0n) notes.push(shortage ? '缺料' : '用量变化');
        if (!shortage && positions(left) !== positions(right)) notes.push('位号变化');
      }
      const names = [...new Set(list.map((i) => i.name))];
      if (names.length > 1) notes.push('名称有差异');
      for (const row of list) {
        const candidate = candidates.get(row);
        if (candidate && !notes.includes(candidate)) notes.push(candidate);
      }
      if (!first.unit) notes.push('未注明单位');
      if (notes.length) highlights.set(rows.length, problems.size ? 'red' : 'yellow');
      if (problems.size) attention++;
      rows.push([
        notes.join('；') || '一致',
        [...new Set(list.map((i) => i.parent))].join('、'),
        first.code,
        names.join(' / '),
        first.revision,
        first.spec,
        first.unit,
        decimal(x),
        decimal(y),
        decimal(delta),
        positions(left),
        positions(right),
        left.map((i) => i.ref).join('\n'),
        right.map((i) => i.ref).join('\n')
      ]);
    }
  }
  const trace = [
    ['来源表', '来源行', '父项', '编码', '名称', '版本', '规格', '单位', '原始数量', '原始位号', '行级检查'],
    ...all.map((i) => [
      i.side,
      i.ref,
      i.parent,
      i.code,
      i.name,
      i.revision,
      i.spec,
      i.unit,
      i.raw,
      i.position,
      [...i.issues].join('；')
    ])
  ];
  return report(
    [
      { name: shortage ? '缺料核对' : 'BOM 比对', rows, numericColumns: [7, 8, 9], highlights },
      { name: '来源明细', rows: trace, numericColumns: [] }
    ],
    'A 为 ' +
      sheets[0].name +
      '，B 为 ' +
      sheets[1].name +
      '。共 ' +
      all.length +
      ' 行，核对 ' +
      (rows.length - 1) +
      ' 组。' +
      (highlights.size
        ? '标黄 ' +
          (highlights.size - attention) +
          ' 组需关注，标红 ' +
          attention +
          ' 组有冲突，未计算冲突组差值。'
        : '未发现差异。') +
      (shortage
        ? '按实际需求合并父项，库存只抵扣一次。未展开多级 BOM，未计在途。'
        : '相同父项、编码、版本、规格和单位才汇总。差值按 B 减 A，空白表示无法直接比较。'),
    signal
  );
}
