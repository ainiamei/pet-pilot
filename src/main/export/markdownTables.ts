import { marked, Parser, Tokenizer, type Token, type Tokens } from 'marked';
import { parseFragment } from 'parse5';
import { markdownBody } from '../../shared/markdownBody';
import type { WorkbookSheet } from './spreadsheetWorkbook';

const MAX_CHARACTERS = 2 * 1024 * 1024;
const MAX_TABLES = 20;
const MAX_COLUMNS = 128;
const MAX_CELLS = 50_000;

// Mask escape pairs first so only pipes preceded by an even number of slashes divide cells.
function columnCount(line: string): number {
  const row = line.trim().replace(/\\./g, 'x');
  let count = 1;
  for (const char of row) {
    if (char === '|') count++;
  }
  if (row.startsWith('|')) count--;
  if (row.endsWith('|')) count--;
  return count;
}

// Marked silently truncates wide rows and pads short ones. Check the original GFM
// block before that step, including the cost of all padded cells.
class TableTokenizer extends Tokenizer {
  private tables = 0;
  private cells = 0;

  override table(source: string): Tokens.Table | undefined {
    const header = this.rules.other.tableHeader.exec(source);
    if (!header || !this.rules.other.tableDelimiter.test(header[2])) return;
    const columns = columnCount(header[2]);
    if (columns !== columnCount(header[1])) throw new Error('表头与分隔行的列数不一致。');
    if (columns > MAX_COLUMNS) throw new Error(`每张表最多可导出 ${MAX_COLUMNS} 列。`);
    const block = this.rules.block.table.exec(source);
    if (!block) return;
    this.tables++;
    if (this.tables > MAX_TABLES) throw new Error(`一次最多可导出 ${MAX_TABLES} 张表格。`);

    const body = block[3]?.replace(this.rules.other.tableRowBlankLine, '');
    const rows = body?.trim() ? body.split('\n', MAX_CELLS + 1) : [];
    this.cells += columns * (rows.length + 1);
    if (this.cells > MAX_CELLS) throw new Error(`一次最多可导出 ${MAX_CELLS} 个单元格（含表头）。`);

    // Keep the full block boundary so table indices match the chat renderer.
    // GFM absorbs trailing prose as one-cell rows when there is no blank line.
    const piped = columns > 1 || header[1].replace(/\\./g, 'x').includes('|');
    while (piped && rows.length && !rows[rows.length - 1].includes('|')) rows.pop();
    for (const line of rows) {
      if (piped && !line.includes('|')) throw new Error(`第 ${this.tables} 张表的行缺少分隔符。`);
      if (columnCount(line) > columns) throw new Error(`第 ${this.tables} 张表的数据行超出表头列数。`);
    }
    const table = super.table(source);
    if (table) table.rows.splice(rows.length);
    return table;
  }
}

function inlineText() {
  const parser = new Parser({});
  const renderer = parser.textRenderer;
  const plain = (tokens: Token[]) => parser.parseInline(tokens, renderer);
  renderer.link = ({ autolink, text, tokens }) => (autolink ? text : plain(tokens));
  renderer.text = (token) => {
    if (token.type !== 'text' || token.escaped || !/&[a-z]\w*;/i.test(token.text)) return token.text;
    // Decode entities only in regular text. Escapes, code and raw HTML stay literal.
    const escaped = token.text.replace(/&(?![a-z]\w*;)/gi, '&amp;').replaceAll('<', '&lt;');
    const [node] = parseFragment(escaped).childNodes;
    return node && 'value' in node ? node.value : token.text;
  };
  return plain;
}

function sheetName(heading: string, used: Set<string>): string {
  const base =
    heading.replace(/[\p{Cc}\p{Cs}\uFFFE\uFFFF\\/:*?[\]\s]+/gu, ' ').replace(/^[ ']+/, '') ||
    `表格 ${used.size + 1}`;
  for (let index = 1; ; index++) {
    const suffix = index === 1 ? '' : ` (${index})`;
    // Truncation can split a surrogate pair or expose a trailing apostrophe.
    const name =
      base
        .slice(0, 31 - suffix.length)
        .replace(/\p{Cs}$/u, '')
        .replace(/[ ']+$/, '') + suffix;
    const key = name.normalize().toLowerCase();
    if (key === 'history' || used.has(key)) continue;
    used.add(key);
    return name;
  }
}

/** Returns all GFM tables or the table at a zero-based index, counting empty tables. */
export function markdownTables(markdown: string, tableIndex?: number): WorkbookSheet[] {
  if (typeof markdown !== 'string' || markdown.length > MAX_CHARACTERS) {
    throw new Error(`导出内容必须是 ${MAX_CHARACTERS} 个字符以内的 Markdown 文本。`);
  }
  if (tableIndex !== undefined && (!Number.isSafeInteger(tableIndex) || tableIndex < 0)) {
    throw new Error('表格序号无效。');
  }
  const { body } = markdownBody(markdown);
  const tokens = marked.lexer(body, { gfm: true, breaks: true, tokenizer: new TableTokenizer() });
  const plain = inlineText();
  const names = new Set<string>();
  const sheets: WorkbookSheet[] = [];
  let heading = '';
  marked.walkTokens(tokens, (token) => {
    if (token.type === 'heading' && token.tokens) heading = plain(token.tokens);
    if (token.type !== 'table') return;
    const index = names.size;
    const name = sheetName(heading, names);
    if (tableIndex !== undefined && index !== tableIndex) return;
    const cells: Tokens.TableCell[][] = [token.header, ...token.rows];
    const rows = cells.map((row) => row.map((cell) => plain(cell.tokens)));
    if (!rows[0].some((value) => value.trim())) throw new Error(`第 ${index + 1} 张表的表头为空。`);
    if (!rows.some((row, i) => i > 0 && row.some((value) => value.trim()))) {
      throw new Error(`第 ${index + 1} 张表没有数据行。`);
    }
    sheets.push({ name, rows });
  });
  if (tableIndex !== undefined && !sheets.length) throw new Error('未找到指定序号的表格。');
  if (!sheets.length) throw new Error('未找到可导出的 Markdown 表格。');
  return sheets;
}
