/**
 * Zero-LLM deterministic fast-lanes for everyday high-frequency queries
 * (safe arithmetic calculator, live weather intent detection, system status)
 * so local 4B models never hallucinate or suffer HTTP 400/500 on pure deterministic tasks.
 */

export interface SafeMathResult {
  matched: boolean;
  expression?: string;
  value?: number;
  formatted?: string;
}

type Token =
  | { type: 'num'; value: number }
  | { type: 'op'; value: '+' | '-' | '*' | '/' | '%' | '^' }
  | { type: 'lparen' }
  | { type: 'rparen' };

function tokenizeMath(expr: string): Token[] | null {
  const tokens: Token[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let numStr = '';
      while (i < expr.length && /[0-9.]/.test(expr[i])) {
        numStr += expr[i++];
      }
      const num = Number(numStr);
      if (!Number.isFinite(num)) return null;
      // Support trailing % as percentage (e.g. 85% -> 0.85) when not followed by digit
      if (expr[i] === '%' && (i + 1 >= expr.length || !/[0-9.(]/.test(expr[i + 1]))) {
        i++;
        tokens.push({ type: 'num', value: num / 100 });
      } else {
        tokens.push({ type: 'num', value: num });
      }
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%' || ch === '^') {
      tokens.push({ type: 'op', value: ch });
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen' });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen' });
      i++;
      continue;
    }
    return null;
  }
  return tokens;
}

/**
 * Pure recursive-descent arithmetic evaluator (NO eval/Function).
 */
export function evaluateSafeArithmetic(rawExpr: string): number | null {
  const normalized = rawExpr
    .replace(/[×xX]/g, '*')
    .replace(/[÷]/g, '/')
    .replace(/[（]/g, '(')
    .replace(/[）]/g, ')')
    .replace(/,/g, '')
    .trim();
  if (!normalized || normalized.length > 120) return null;
  const tokens = tokenizeMath(normalized);
  if (!tokens || tokens.length === 0) return null;

  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  const parseExpr = (): number => {
    let left = parseTerm();
    while (peek()?.type === 'op' && ((peek() as any).value === '+' || (peek() as any).value === '-')) {
      const op = (consume() as { type: 'op'; value: '+' | '-' }).value;
      const right = parseTerm();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  };

  const parseTerm = (): number => {
    let left = parsePower();
    while (
      peek()?.type === 'op' &&
      ((peek() as any).value === '*' || (peek() as any).value === '/' || (peek() as any).value === '%')
    ) {
      const op = (consume() as { type: 'op'; value: '*' | '/' | '%' }).value;
      const right = parsePower();
      if ((op === '/' || op === '%') && right === 0) throw new Error('division by zero');
      left = op === '*' ? left * right : op === '/' ? left / right : left % right;
    }
    return left;
  };

  const parsePower = (): number => {
    const base = parseUnary();
    if (peek()?.type === 'op' && (peek() as any).value === '^') {
      consume();
      const exp = parsePower();
      if (Math.abs(exp) > 1000) throw new Error('exponent too large');
      return Math.pow(base, exp);
    }
    return base;
  };

  const parseUnary = (): number => {
    if (peek()?.type === 'op' && ((peek() as any).value === '+' || (peek() as any).value === '-')) {
      const op = (consume() as { type: 'op'; value: '+' | '-' }).value;
      const val = parseUnary();
      return op === '-' ? -val : val;
    }
    return parsePrimary();
  };

  const parsePrimary = (): number => {
    const tok = peek();
    if (!tok) throw new Error('unexpected end');
    if (tok.type === 'num') {
      consume();
      return tok.value;
    }
    if (tok.type === 'lparen') {
      consume();
      const val = parseExpr();
      if (peek()?.type !== 'rparen') throw new Error('missing rparen');
      consume();
      return val;
    }
    throw new Error('unexpected token');
  };

  try {
    const result = parseExpr();
    if (pos !== tokens.length || !Number.isFinite(result)) return null;
    return Math.round(result * 1e10) / 1e10;
  } catch {
    return null;
  }
}

export function evaluateSafeMathFastLane(prompt: string): SafeMathResult {
  const text = String(prompt || '').trim();
  if (!text || text.length > 140) return { matched: false };
  // Must contain at least one arithmetic operator to avoid matching dates/phone numbers
  const stripped = text
    .replace(/^(?:请|帮我)?\s*(?:计算|算一下|算下|求|帮我算)\s*[:：]?\s*/u, '')
    .replace(/\s*(?:等于多少|是多少|等于几|=|\?|？|。)+$/u, '')
    .trim();
  if (!/[+\-*/×÷^%]/u.test(stripped) || !/\d/.test(stripped)) {
    return { matched: false };
  }
  // Reject code or shell-like syntax
  if (/[;`$\\"'{}[\]a-wyzA-WYZ]/.test(stripped)) {
    return { matched: false };
  }
  const value = evaluateSafeArithmetic(stripped);
  if (value === null) return { matched: false };
  return {
    matched: true,
    expression: stripped,
    value,
    formatted: `🧮 **计算结果**：\`${stripped}\` = **${value.toLocaleString('en-US', { maximumFractionDigits: 10 })}**`
  };
}
