/** Only numeric inputs from the immutable workbook can enter this interpreter.
 * Formula caches, names, external links and executable extensions are never inputs.
 */
export interface NumericInput {
  value?: number;
  formula?: string;
  offset?: Position;
}

export interface CalculatedCell {
  value: number;
  format: string;
}

export function calculatedCell(value: number, style: number, code: string): CalculatedCell {
  const percentage = style === 9 || style === 10 || code.endsWith('%');
  const currency = /^"[¥￥$]"/u.exec(code)?.[0] ?? '';
  const scaled = Math.abs(value) * (percentage ? 100 : 1);
  const decimals = Number(scaled.toPrecision(15)).toString().split('.')[1]?.length ?? 0;
  const places =
    style === 10
      ? 2
      : style === 9
        ? 0
        : (/\.(0+)/.exec(code)?.[1].length ??
          (style === 2 || style === 4 ? 2 : Math.min(6, scaled > 0 && scaled < 1e-6 ? 6 : decimals)));
  if (places > 6 || (value !== 0 && Number(scaled.toFixed(places)) === 0))
    throw Error('公式结果的显示精度不足，请调整单位或增加小数位。');
  return {
    value,
    format: currency + '0' + (places ? '.' + '0'.repeat(places) : '') + (percentage ? '%' : '')
  };
}

export type NumericSheets = Map<string, Map<string, NumericInput>>;

const reference = /^(?:'((?:[^']|'')+)'!|([\p{L}_][\p{L}\d_.]*)!)?(\$?)([a-z])(\$?)([1-9]\d*)/iu;
const literal = /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/iu;
const aggregate = new Set(['SUM', 'AVERAGE', 'COUNT', 'MIN', 'MAX']);
const invalid = () => Error('公式含暂不支持的运算或引用，请在副本中核算后粘贴为值。');

interface Position {
  col: number;
  row: number;
}

/** Shared formulas are anchored at the top left. Shift only relative references
 * during parsing so quoted worksheet names and absolute references stay intact. */
export class SharedFormulas {
  private readonly groups = new Map<string, { start: Position; end: Position; formula: string }>();

  input(position: Position, id: string, formula: string, range: string): NumericInput {
    if (!/^\d+$/.test(id)) throw invalid();
    if (formula) {
      const match = /^([A-Z])([1-9]\d*):([A-Z])([1-9]\d*)$/u.exec(range);
      if (
        !match ||
        this.groups.has(id) ||
        position.col !== match[1].charCodeAt(0) - 64 ||
        position.row !== Number(match[2])
      )
        throw invalid();
      const end = { col: match[3].charCodeAt(0) - 64, row: Number(match[4]) };
      if (end.row > 501 || end.col < position.col || end.row < position.row) throw invalid();
      this.groups.set(id, { start: position, end, formula });
      return { formula };
    }
    const group = this.groups.get(id);
    if (
      !group ||
      range ||
      position.col < group.start.col ||
      position.row < group.start.row ||
      position.col > group.end.col ||
      position.row > group.end.row
    )
      throw invalid();
    return {
      formula: group.formula,
      offset: { row: position.row - group.start.row, col: position.col - group.start.col }
    };
  }
}

function checked(n: number) {
  if (!Number.isFinite(n) || Math.abs(n) > 1e100 || (n !== 0 && Math.abs(n) < 1e-100))
    throw Error('公式结果超出支持的数值范围。');
  return n;
}

function rounded(value: number, digits: number) {
  if (!Number.isInteger(digits) || Math.abs(digits) > 12) throw invalid();
  // Decimal shifting avoids rounding 1.005 down to 1.00 at two places.
  const shift = (v: number, places: number) => {
    const [mantissa, exponent = '0'] = v.toString().split('e');
    return Number(mantissa + 'e' + (Number(exponent) + places));
  };
  return Math.sign(value) * shift(Math.round(shift(Math.abs(value), digits)), -digits);
}

type Lookup = (sheet: string, key: string) => number;

/** Small, fail-closed subset of Excel's numeric grammar. IF evaluates one branch,
 * but syntax and function allowlists are checked on both branches. */
class Expression {
  private position = 0;
  private nesting = 0;

  constructor(
    private readonly source: string,
    private readonly sheet: string,
    private readonly lookup: Lookup,
    private readonly offset: Position = { row: 0, col: 0 }
  ) {}

  evaluate() {
    if (!this.source || this.source.length > 1024) throw invalid();
    const value = this.expression(true);
    if (this.remaining()) throw invalid();
    return checked(value);
  }

  private remaining() {
    while (this.position < this.source.length && /\s/u.test(this.source[this.position])) this.position++;
    return this.source.slice(this.position);
  }

  private take(token: string) {
    if (!this.remaining().startsWith(token)) return false;
    this.position += token.length;
    return true;
  }

  private require(token: string) {
    if (!this.take(token)) throw invalid();
  }

  private expression(active: boolean) {
    if (++this.nesting > 24) throw invalid();
    let n = this.product(active);
    while (true) {
      if (this.take('+')) n = checked(n + this.product(active));
      else if (this.take('-')) n = checked(n - this.product(active));
      else break;
    }
    this.nesting--;
    return n;
  }

  private product(active: boolean) {
    let n = this.factor(active);
    while (true) {
      if (this.take('*')) n = checked(n * this.factor(active));
      else if (this.take('/')) {
        const d = this.factor(active);
        if (active && d === 0) throw Error('公式的除数为零，请核对分母。');
        n = active ? checked(n / d) : 0;
      } else break;
    }
    return n;
  }

  private factor(active: boolean) {
    let sign = 1;
    while (this.take('+') || this.take('-')) if (this.source[this.position - 1] === '-') sign = -sign;
    let n: number;
    const number = literal.exec(this.remaining());
    const fn = /^([a-z]+)\s*\(/iu.exec(this.remaining());
    if (number) {
      this.position += number[0].length;
      n = checked(Number(number[0]));
    } else if (fn) {
      this.position += fn[0].length;
      n = this.call(fn[1].toUpperCase(), active);
      this.require(')');
    } else if (this.take('(')) {
      n = this.expression(active);
      this.require(')');
    } else {
      const ref = this.cell();
      if (!ref) throw invalid();
      n = active ? this.lookup(ref.name, ref.col + ref.row) : 0;
    }
    if (this.take('%')) n = checked(n / 100);
    return active ? sign * n : 0;
  }

  private cell() {
    const match = reference.exec(this.remaining());
    if (!match) return;
    this.position += match[0].length;
    const row = Number(match[6]) + (match[5] ? 0 : this.offset.row);
    const col = match[4].toUpperCase().charCodeAt(0) + (match[3] ? 0 : this.offset.col);
    const name = match[1]?.replaceAll("''", "'") ?? match[2] ?? this.sheet;
    if (row > 501 || col < 65 || col > 90 || name.length > 31 || /[\\/:?*[\]\p{Cc}]/u.test(name))
      throw invalid();
    return {
      name,
      col: String.fromCharCode(col),
      row,
      qualified: Boolean(match[1] || match[2])
    };
  }

  private condition(active: boolean) {
    const a = Number(this.expression(active).toPrecision(15));
    const op = /^(?:<>|<=|>=|=|<|>)/u.exec(this.remaining())?.[0];
    if (!op) return a !== 0;
    this.position += op.length;
    const b = Number(this.expression(active).toPrecision(15));
    switch (op) {
      case '<>':
        return a !== b;
      case '<=':
        return a <= b;
      case '>=':
        return a >= b;
      case '<':
        return a < b;
      case '>':
        return a > b;
      default:
        return a === b;
    }
  }

  private call(fn: string, active: boolean) {
    if (fn === 'IF') {
      const test = this.condition(active);
      this.require(',');
      const yes = this.expression(active && test);
      this.require(',');
      const no = this.expression(active && !test);
      return test ? yes : no;
    }
    if (fn === 'ROUND') {
      const n = this.expression(active);
      this.require(',');
      return rounded(n, this.expression(active));
    }
    if (fn === 'ABS') return Math.abs(this.expression(active));
    if (!aggregate.has(fn)) throw invalid();
    let count = 0,
      sum = 0,
      min = Infinity,
      max = -Infinity;
    const include = (n: number) => {
      count++;
      if (fn === 'SUM' || fn === 'AVERAGE') sum = checked(sum + n);
      min = Math.min(min, n);
      max = Math.max(max, n);
    };
    do {
      const start = this.position;
      const a = this.cell();
      if (a && this.take(':')) {
        const b = this.cell();
        if (!b || b.qualified || b.row < a.row || b.col < a.col) throw invalid();
        if (!active) continue;
        for (let row = a.row; row <= b.row; row++) {
          for (let col = a.col.charCodeAt(0); col <= b.col.charCodeAt(0); col++)
            include(this.lookup(a.name, String.fromCharCode(col) + row));
        }
      } else {
        this.position = start;
        include(this.expression(active));
      }
    } while (this.take(','));
    if (!active) return 0;
    switch (fn) {
      case 'COUNT':
        return count;
      case 'AVERAGE':
        return checked(sum / count);
      case 'MIN':
        return min;
      case 'MAX':
        return max;
      default:
        return sum;
    }
  }
}

/** Rebuild the formula cache against a private projection of edited, numeric input cells. */
export function chartRecalculation(
  sheets: NumericSheets,
  sheet: string,
  styles: Map<string, { style: number; code: string }>
) {
  if (!styles.size) return;
  return (overrides: ReadonlyMap<string, number>) => {
    const original = sheets.get(sheet.toUpperCase());
    const cells = new Map(original);
    for (const [key, value] of overrides) {
      if (original?.get(key)?.value === undefined || !Number.isFinite(value))
        throw Error('请更正普通数值单元格，不能直接替换公式或文本。');
      cells.set(key, { value });
    }
    const read = numericReader(new Map(sheets).set(sheet.toUpperCase(), cells));
    const result = new Map<string, CalculatedCell>();
    for (const [key, { style, code }] of styles)
      result.set(key, calculatedCell(read(sheet, key), style, code));
    return result;
  };
}

/** Scope the cache and work limits to a single immutable workbook. */
export function numericReader(sheets: NumericSheets): Lookup {
  const visiting = new Set<NumericInput>();
  const results = new Map<NumericInput, number>();
  let reads = 0;
  let characters = 0;
  const read: Lookup = (sheet, key) => {
    if (++reads > 120000 || visiting.size >= 48) throw Error('公式引用过多或层级过深，请缩小数据范围。');
    const cell = sheets.get(sheet.toUpperCase())?.get(key);
    if (!cell) throw Error('公式引用的 ' + sheet + '!' + key + ' 缺失或不是普通数值。');
    if (cell.formula === undefined) {
      if (cell.value === undefined) throw invalid();
      return checked(cell.value);
    }
    const known = results.get(cell);
    if (known !== undefined) return known;
    if (visiting.has(cell)) throw Error('公式存在循环引用，请检查 ' + sheet + '!' + key + '。');
    characters += cell.formula.length;
    if (characters > 250000) throw Error('公式总长度超限，请减少计算范围。');
    visiting.add(cell);
    try {
      const n = new Expression(cell.formula, sheet, read, cell.offset).evaluate();
      results.set(cell, n);
      return n;
    } finally {
      visiting.delete(cell);
    }
  };
  return read;
}
