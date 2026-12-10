import * as os from 'node:os';
import * as path from 'node:path';

function pickFirstString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

function expandTildeIfNeeded(value: unknown, homeDir: string): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/')) return path.join(homeDir, trimmed.slice(2));
  return value;
}

const BOOL_FIELDS = new Set([
  'dryRun',
  'syncTodos',
  'includePageText',
  'clickWhenFound',
  'addDatePrefix',
  'enableOcr',
  'calendar',
  'reminders',
  'notes'
]);

const NUMBER_FIELDS = new Set([
  'limit',
  'maxLines',
  'topK',
  'volume',
  'intervalMinutes',
  'chunkSeconds',
  'maxMinutes',
  'dueInMinutes',
  'timeoutMs',
  'days'
]);

const PATH_FIELDS = [
  'path',
  'filePath',
  'outputPath',
  'templatePath',
  'dir',
  'sourceDir'
];

/**
 * Self-healing argument normalizer for local 4B & cloud LLM tool calls:
 * - Maps common hallucinated alias names ONLY when the canonical field is missing (`undefined`)
 * - Expands leading `~/` on path fields
 * - Coerces stringified booleans/numbers ("true" -> true, "10" -> 10) for known typed fields
 * Never invents missing required arguments or overrides already-present canonical fields.
 */
export function normalizeCommonToolArgs(
  toolName: string,
  rawArgs: Record<string, unknown> | undefined,
  homeDir = os.homedir()
): Record<string, unknown> {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return {};
  }
  const args: Record<string, unknown> = { ...rawArgs };

  // 1. Canonical alias healing (strictly when canonical key is undefined)
  if (['read_file', 'write_file', 'edit_file', 'office_file'].includes(toolName)) {
    if (args.path === undefined) {
      const alias = pickFirstString(args, ['filePath', 'file_path', 'file', 'filepath']);
      if (alias) args.path = alias;
    }
  } else if (toolName === 'media_transcribe_and_summarize') {
    if (args.filePath === undefined) {
      const alias = pickFirstString(args, ['path', 'file', 'file_path', 'audioPath', 'mediaPath']);
      if (alias) args.filePath = alias;
    }
  } else if (toolName === 'universal_file_pipeline') {
    if (args.dir === undefined) {
      const alias = pickFirstString(args, ['directory', 'folder', 'folderPath', 'dirPath', 'path']);
      if (alias) args.dir = alias;
    }
  } else if (toolName === 'document_template_engine') {
    if (args.action === 'extract_structured_table') {
      if (args.sourceDir === undefined) {
        const alias = pickFirstString(args, ['dir', 'directory', 'folder', 'path']);
        if (alias) args.sourceDir = alias;
      }
    } else if (args.templatePath === undefined) {
      const alias = pickFirstString(args, ['path', 'filePath', 'file_path', 'template', 'file']);
      if (alias) args.templatePath = alias;
    }
  } else if (toolName === 'im_messenger') {
    if (args.recipient === undefined) {
      const alias = pickFirstString(args, ['target', 'contact', 'to', 'name']);
      if (alias) args.recipient = alias;
    }
    if (args.text === undefined) {
      const alias = pickFirstString(args, ['message', 'content', 'msg']);
      if (alias) args.text = alias;
    }
    if (args.filePath === undefined) {
      const alias = pickFirstString(args, ['path', 'file', 'file_path', 'attachment']);
      if (alias) args.filePath = alias;
    }
  } else if (toolName === 'web_search_and_read') {
    if (args.query === undefined) {
      const alias = pickFirstString(args, ['q', 'keyword', 'keywords', 'search']);
      if (alias) args.query = alias;
    }
    if (args.url === undefined) {
      const alias = pickFirstString(args, ['link', 'href', 'uri']);
      if (alias) args.url = alias;
    }
  } else if (toolName === 'knowledge_base_search') {
    if (args.query === undefined) {
      const alias = pickFirstString(args, ['q', 'keyword', 'keywords', 'text']);
      if (alias) args.query = alias;
    }
  } else if (toolName === 'schedule_automation') {
    if (args.naturalText === undefined && args.action === 'create_from_nl') {
      const alias = pickFirstString(args, ['text', 'rule', 'description', 'prompt']);
      if (alias) args.naturalText = alias;
    }
  }

  // 2. Expand leading `~/` on known path fields (and path arrays like inputPaths/files)
  for (const field of PATH_FIELDS) {
    if (field in args) {
      args[field] = expandTildeIfNeeded(args[field], homeDir);
    }
  }
  for (const arrField of ['inputPaths', 'files']) {
    if (Array.isArray(args[arrField])) {
      args[arrField] = (args[arrField] as unknown[]).map((item) =>
        expandTildeIfNeeded(item, homeDir)
      );
    }
  }

  // 3. Coerce stringified booleans/numbers on known typed fields
  for (const [k, v] of Object.entries(args)) {
    if (BOOL_FIELDS.has(k) && typeof v === 'string') {
      const lower = v.trim().toLowerCase();
      if (lower === 'true') args[k] = true;
      else if (lower === 'false') args[k] = false;
    } else if (NUMBER_FIELDS.has(k) && typeof v === 'string' && /^-?\d+(?:\.\d+)?$/.test(v.trim())) {
      args[k] = Number(v.trim());
    }
  }

  return args;
}

/**
 * Smart Head+Tail Truncation:
 * Instead of naively `.slice(0, maxChars)` (which destroys error stack traces, exit codes,
 * and final totals at the bottom of long shell/file outputs), retains ~62% head + ~34% tail
 * and inserts a clear folded middle summary showing omitted chars & lines.
 */
export function smartHeadTailTruncate(
  text: string,
  maxChars = 10_000,
  headRatio = 0.62
): string {
  const str = String(text ?? '');
  if (str.length <= maxChars || maxChars < 400) {
    return str;
  }

  const ratio = Math.max(0.3, Math.min(0.8, headRatio));
  const markerReserve = 120;
  const usable = Math.max(200, maxChars - markerReserve);
  const headChars = Math.floor(usable * ratio);
  const tailChars = Math.max(80, usable - headChars);

  const head = str.slice(0, headChars);
  const tail = str.slice(str.length - tailChars);
  const omitted = str.slice(headChars, str.length - tailChars);
  const omittedLines = (omitted.match(/\n/g) || []).length;

  return `${head}\n\n... [✂️ 智能头尾折叠：已省略中间 ${omitted.length} 字符（约 ${omittedLines} 行），已完整保留开头与结尾关键信息] ...\n\n${tail}`;
}
