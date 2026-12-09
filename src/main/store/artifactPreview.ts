import * as fs from 'node:fs';
import * as path from 'node:path';

export type InlineArtifactPreviewPayload =
  | { kind: 'svg'; fileName: string; dataUrl: string; sizeBytes: number }
  | { kind: 'csv'; fileName: string; headers: string[]; rows: string[][]; totalRows: number; sizeBytes: number }
  | { kind: 'interactive_html'; fileName: string; title: string; html: string; sizeBytes: number };

function parseCsvLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

/**
 * Safely generates a read-only inline preview payload for SVG charts and CSV/TSV tables.
 * SVG is encoded as a base64 `data:image/svg+xml` image so <img> rendering never executes scripts.
 */
export function buildInlineArtifactPreview(filePath: string): InlineArtifactPreviewPayload | null {
  const lowerName = path.basename(filePath).toLowerCase();
  const isInteractiveCanvas = lowerName.endsWith('.petpilot-app.html');
  const ext = path.extname(filePath).toLowerCase();
  if (!isInteractiveCanvas && !['.svg', '.csv', '.tsv'].includes(ext)) return null;
  if (!fs.existsSync(filePath)) return null;
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size === 0 || stat.size > 256 * 1024) return null;

  const fileName = path.basename(filePath);
  if (isInteractiveCanvas) {
    const html = fs.readFileSync(filePath, 'utf-8');
    const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/i);
    return {
      kind: 'interactive_html',
      fileName,
      title: (titleMatch?.[1] || fileName.replace(/\.petpilot-app\.html$/i, '')).trim(),
      html,
      sizeBytes: stat.size
    };
  }
  if (ext === '.svg') {
    const raw = fs.readFileSync(filePath);
    return {
      kind: 'svg',
      fileName,
      dataUrl: `data:image/svg+xml;base64,${raw.toString('base64')}`,
      sizeBytes: stat.size
    };
  }

  const text = fs.readFileSync(filePath, 'utf-8').replace(/^\uFEFF/, '');
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  const delimiter = ext === '.tsv' ? '\t' : ',';
  const headers = parseCsvLine(lines[0], delimiter).slice(0, 8);
  const dataLines = lines.slice(1);
  const rows = dataLines.slice(0, 8).map((l) => parseCsvLine(l, delimiter).slice(0, 8));
  return {
    kind: 'csv',
    fileName,
    headers,
    rows,
    totalRows: dataLines.length,
    sizeBytes: stat.size
  };
}
