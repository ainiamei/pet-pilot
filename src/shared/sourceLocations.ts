export interface SourceLocation {
  path: string;
  line: number;
  endLine: number;
  column?: number;
}

export interface DiagnosticLocation extends SourceLocation {
  target: string;
}

const MAX_TARGET = 4096;
const MAX_LOG_LENGTH = 128 * 1024;
const MAX_DIAGNOSTICS = 32;
const SUFFIX = [
  /:(?<line>\d+)(?::(?<column>\d+)|-(?<end>\d+))?/,
  /#L(?<anchor>\d+)(?:-L(?<last>\d+))?/,
  /\((?<tsLine>\d+), *(?<tsColumn>\d+)\)/
]
  .map((pattern) => pattern.source)
  .join('|');
const LOCATION = new RegExp('^(.+?)(?:' + SUFFIX + ')$', 'i');
const DIAGNOSTIC = new RegExp('^(.+?(?:' + SUFFIX + '))(?=$|:(?:\\s|$)|\\s+-\\s+)', 'i');
const PYTHON = /^File "([^"]+)", line (\d+)(?=,|$)/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

function localPath(raw: string): string | undefined {
  // Check the original segments before any URL/path normalization can erase traversal.
  const file = /^file:\/\/(?:localhost)?(?=\/)/i.exec(raw);
  let path: string;
  try {
    path = decodeURIComponent(raw.slice(file?.[0].length ?? 0));
  } catch {
    return undefined;
  }
  if (file && /^\/[a-z]:\//i.test(path)) path = path.slice(1);
  if (
    !path ||
    path.trim() !== path ||
    CONTROL.test(path) ||
    /%[\da-f]{2}|[?#<>"|*]|^[\\/]{2}|^\\|[\\/]$/i.test(path) ||
    path.replace(/^[a-z]:(?=[\\/](?![\\/]))/i, '').includes(':') ||
    /^\d+$|\( *[-+\d,][^()/\\]*\)$/.test(path) ||
    path.split(/[\\/]/).some((part) => part.trimEnd() === '..') ||
    /(?:^|[\\/])\.$/.test(path)
  ) {
    return undefined;
  }
  return path;
}

/** Parse a whole reference, without inferring workspace access or resolving paths. */
export function parseSourceLocation(value: string): SourceLocation | undefined {
  if (typeof value !== 'string' || !value || value.length > MAX_TARGET || CONTROL.test(value)) return;
  const target = value.trim();
  const python = PYTHON.exec(target);
  const match = LOCATION.exec(target);
  if (python && python[0] !== target) return;
  const path = localPath(python?.[1] ?? match?.[1] ?? target);
  if (!path) return;
  const position = match?.groups;
  const line = Number(python?.[2] ?? position?.line ?? position?.anchor ?? position?.tsLine ?? 1);
  const endLine = Number(position?.end ?? position?.last ?? line);
  const columnText = position?.column ?? position?.tsColumn;
  const column = Number(columnText ?? 1);
  if (![line, endLine, column].every((n) => Number.isSafeInteger(n) && n > 0) || endLine < line) return;
  return columnText ? { path, line, endLine, column } : { path, line, endLine };
}

function diagnosticTarget(line: string): string | undefined {
  const python = PYTHON.exec(line);
  if (python) return python[0];
  // Only unwrap known prefixes. Scanning for a shorter suffix can turn a URL
  // or a rejected absolute path into an unrelated relative file.
  let body = line.replace(/^(?:-->|#)\s+/, '');
  if (body.startsWith('at ')) {
    body = body.replace(/^at\s+(?:async\s+)?/, '');
    const start = body.indexOf(' (');
    if (start >= 0 && body.endsWith(')')) {
      if (/[:/\\%]|\.\./.test(body.slice(0, start))) return;
      body = body.slice(start + 2, -1);
    }
  }
  return DIAGNOSTIC.exec(body)?.[1];
}

/** Extract bounded, distinct positions from compiler diagnostics and stack frames. */
export function findDiagnosticLocations(output: string): DiagnosticLocation[] {
  if (typeof output !== 'string') return [];
  const locations: DiagnosticLocation[] = [];
  const seen = new Set<string>();
  // Ignore a partial first line when truncating, even if its tail looks like a path.
  const log = output.slice(-MAX_LOG_LENGTH);
  const lines = log.split('\n');
  if (log.length !== output.length && output.at(-MAX_LOG_LENGTH - 1) !== '\n') lines.shift();
  for (const raw of lines) {
    if (raw.length > MAX_TARGET * 2) continue;
    const target = diagnosticTarget(raw.replace(/\x1b\[[\d;]*m/g, '').trim());
    if (!target) continue;
    const location = parseSourceLocation(target);
    if (!location || !/\.[\w-]+$/.test(location.path)) continue;
    const key = JSON.stringify(location);
    if (seen.has(key)) continue;
    seen.add(key);
    locations.push({ target, ...location });
    if (locations.length >= MAX_DIAGNOSTICS) break;
  }
  return locations;
}
