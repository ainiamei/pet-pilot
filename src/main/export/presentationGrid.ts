import type PptxGenJS from 'pptxgenjs';
import type { Palette } from './presentationDesign';
import { recordText } from '../office/documentGrids';

const width = 11.66;
const margin = 0.08;

function units(cell: string) {
  return Array.from(cell).reduce(
    (sum, c) => sum + (/[a-z\d ]/iu.test(c) ? 0.64 : /[-.,/:%]/u.test(c) ? 0.44 : 1.04),
    0
  );
}

/** Allocate width to content rather than giving a name and a long condition
 * the same space. When no readable size fits, preserve labelled excerpts. */
export function gridLayout(rows: string[][]) {
  if (rows.length < 2 || rows.length > 10 || rows[0].length > 10) return;
  const columns = rows[0].map((header, i) => ({
    longest: Math.max(...rows.map((row) => units(row[i]))),
    single: Math.max(
      units(header),
      ...rows.map((row) => (/^\d[\d.,/:%-]*$/u.test(row[i]) ? units(row[i]) : 0))
    )
  }));
  const rowH = Math.min(1.25, 4.32 / rows.length);
  let best: { rowH: number; size: number; colW: number[] } | undefined;
  let score = -Infinity;
  for (let size = 21; size >= 14; size--) {
    const limit = Math.floor(((rowH - margin * 2) * 72) / (size * 1.38));
    // Prefer slightly smaller type over wrapping a single trailing character.
    for (let lines = 1; lines <= limit; lines++) {
      const rank = size - 2.5 * (lines - 1);
      if (rank <= score) break;
      const weights = columns.map(({ longest, single }) => {
        const span = lines === 1 ? longest : Math.max(single, Math.ceil(longest / lines));
        return Math.max(0.86, ((span + 0.5) * size) / 72 + margin * 2);
      });
      const total = weights.reduce((a, b) => a + b, 0);
      if (total > width) continue;
      best = { rowH, size, colW: weights.map((n) => (n * width) / total) };
      score = rank;
    }
  }
  return best;
}

/** A table is an alternate rendering of the exact reviewed passages. */
export function checkedGrid(input: unknown, bullets: string[]) {
  if (input === undefined) return;
  const invalid = () => Error('表格与已核对的原文不一致，请核对表头、数据行和列数。');
  if (!Array.isArray(input) || input.length !== bullets.length + 1) throw invalid();
  const rows = input.map((row: unknown): string[] => {
    if (
      !Array.isArray(row) ||
      !row.length ||
      row.some((cell: unknown) => typeof cell !== 'string' || /[\r\n]/u.test(cell))
    )
      throw invalid();
    return row;
  });
  const [headers, ...records] = rows;
  if (
    records.some(
      (cells, i) => cells.length !== headers.length || recordText({ headers, cells }).trim() !== bullets[i]
    )
  )
    throw invalid();
  if (gridLayout(rows)) return rows;
}

export function addGrid(
  slide: PptxGenJS.Slide,
  rows: string[][],
  fontFace: string,
  palette: Palette,
  part?: string
) {
  const plan = gridLayout(rows);
  if (!plan) throw Error('表格内容超出版面，请拆分后重试。');
  const { ink, paper, accent, tint, body } = palette;
  const { rowH, colW, size } = plan;
  const h = rowH * rows.length;
  slide.addTable(
    rows.map((row, i) =>
      row.map((text, j) => ({
        text,
        options: {
          bold: !i || !j,
          color: !i ? 'FFFFFF' : !j ? accent : body,
          fill: { color: !i ? ink : i % 2 ? tint : paper }
        }
      }))
    ),
    {
      objectName: 'Intovo Table v1' + (part ? ' ' + part : ''),
      autoPage: false,
      x: 0.83,
      y: 2.06 + (4.32 - h) / 2,
      w: width,
      h,
      rowH,
      colW,
      fontFace,
      fontSize: size,
      margin,
      align: 'left',
      valign: 'middle',
      border: { type: 'none' }
    }
  );
}
