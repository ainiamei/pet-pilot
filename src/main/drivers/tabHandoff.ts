import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

import { MAX_TABLE_PAGES, MAX_TABLE_ROWS } from '../../shared/tableRead';

export type TabEdit =
  | { ref: string; text: string }
  | { ref: string; option: string }
  | { ref: string; checked: boolean };
type FieldTarget = { ref: string; label: string } & (
  | { kind?: 'text' }
  | { kind: 'manual' }
  | { kind: 'select'; options: string[] }
  | { kind: 'checkbox'; checked: boolean }
);

export interface PageTable {
  start: number;
  count: number;
  headers: string[];
  complete: boolean;
}

interface PagePosition {
  index: number;
  total: number;
}

export interface RowRange {
  start: number;
  end: number;
  total: number;
}

type Command = {
  action:
    | 'snapshot'
    | 'inspect'
    | 'inspect_fields'
    | 'fill_fields'
    | 'click_ref'
    | 'next_page'
    | 'scroll_rows';
  scrollRows?: true;
  pagination?: true;
  advanceId?: string;
  readOnly?: true;
  followId?: string;
  readId?: string;
  ref?: string;
  fields?: TabEdit[];
  fillId?: string;
  proof?: string;
  receipt?: string;
  receiptId?: string;
};
type Reply = {
  text: string;
  readId?: string;
  readLines?: string[];
  readTables?: PageTable[];
  readSources?: string[];
  page?: PagePosition;
  range?: RowRange;
  advanceId?: string;
  followId?: string;
  upgradeRequired?: boolean;
  tableIssue?: string;
  fieldTargets?: FieldTarget[];
  supportsChoices?: boolean;
  labels?: string[];
  fillId?: string;
  fieldChecks?: boolean[];
  proof?: string;
  receiptId?: string;
  effect?: 'submit' | 'navigate' | 'click';
  blocked?: boolean;
  login?: boolean;
  notExecuted?: boolean;
};
type Pending = { id: string; command: Command; sent: boolean; finish: (value?: Reply) => void };
type Grant = {
  token: string;
  extension: string;
  origin: string;
  tab: number;
  touched: number;
  pending?: Pending;
};
const port = 43782;
const secret = () => randomBytes(32).toString('hex');
const extensionOrigin = /^chrome-extension:\/\/[a-p]{32}$/;
const limit = 192 * 1024;
const isId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
const isLabel = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 100 && !/[\r\n]/.test(value);

// Never render an untrusted page or extension error as an instruction.
const tableIssues = new Map([
  [
    'rowBounds',
    '网页没有提供可核对的总行数、连续行号或独立滚动区域。请展开完整表格，或使用网站自带的导出功能。'
  ],
  ['pager', '请确认只有一张完整表格，分页栏能显示当前页和总页数，且总页数不超过 20 页。'],
  ['notAtStart', '请回到第一页或滚动至表格顶部，再重新导出。'],
  ['changed', '表格、控件或账号发生变化。请核对原标签页，回到列表开头重新导出。'],
  ['noProgress', '页面未能加载连续且稳定的新记录。请检查列表是否已加载完毕，然后从头重新导出。']
]);

// Only rows identified by the extension can participate in a table query.
// A prose line containing pipes is not evidence that a table exists.
function validateTables(input: unknown, lines: readonly string[]): PageTable[] | undefined {
  if (!Array.isArray(input) || input.length > 24) return;
  const result: PageTable[] = [];
  let end = 0;
  let size = 0;
  for (const raw of input) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const { start, count, headers, complete }: Record<string, unknown> = raw;
    if (
      typeof start !== 'number' ||
      !Number.isInteger(start) ||
      start < end ||
      typeof count !== 'number' ||
      !Number.isInteger(count) ||
      count < 1 ||
      start + count > lines.length ||
      typeof complete !== 'boolean' ||
      !Array.isArray(headers) ||
      !headers.length ||
      headers.length > 40
    )
      return;
    const names: string[] = [];
    const seen = new Set<string>();
    for (const header of headers) {
      if (
        !isLabel(header) ||
        header.length > 80 ||
        /[:：|\p{Cc}\p{Cf}]/u.test(header) ||
        header !== header.normalize('NFC').trim().replace(/\s+/g, ' ') ||
        seen.has(header.toLowerCase())
      )
        return;
      size += header.length;
      if (size > 6000) return;
      seen.add(header.toLowerCase());
      names.push(header);
    }
    end = start + count;
    for (const line of lines.slice(start, end)) {
      let column = -1;
      for (const segment of line.split(' | ')) {
        const pair = /^([^：:]+)[:：]\s*(.+)$/.exec(segment);
        if (!pair || pair[2].includes('|')) return;
        const index = names.indexOf(pair[1], column + 1);
        if (index < 0) return;
        column = index;
      }
    }
    result.push({ start, count, headers: names, complete });
  }
  return result;
}

// Tables belong to exactly one DOM source each. A detail line cannot
// borrow a table's source, even if it repeats a visible record identifier.
function sourceLabels(
  input: unknown,
  lines: readonly string[],
  tables: PageTable[],
  readId: string,
  followId?: string
) {
  if (!Array.isArray(input) || input.length !== lines.length) return;
  const ids: string[] = [];
  const owners = new Map<string, PageTable | undefined>();
  for (const [line, id] of input.entries()) {
    if (!isId(id) || id === readId || id === followId) return;
    const table = tables.find((t) => line >= t.start && line < t.start + t.count);
    if (table && line !== table.start && ids[table.start] !== id) return;
    if (owners.has(id) && owners.get(id) !== table) return;
    ids.push(id);
    owners.set(id, table);
  }
  return ids;
}

function pagePosition(input: unknown): PagePosition | undefined {
  if (!input || typeof input !== 'object' || !('index' in input) || !('total' in input)) return;
  const { index, total } = input;
  if (
    typeof index !== 'number' ||
    typeof total !== 'number' ||
    !Number.isInteger(index) ||
    !Number.isInteger(total) ||
    index < 1 ||
    index > total ||
    total > MAX_TABLE_PAGES
  )
    return;
  return { index, total };
}

function rowRange(input: unknown, count: number): RowRange | undefined {
  if (!input || typeof input !== 'object' || !('start' in input) || !('end' in input) || !('total' in input))
    return;
  const { start, end, total } = input;
  if (
    typeof start !== 'number' ||
    typeof end !== 'number' ||
    typeof total !== 'number' ||
    ![start, end, total].every(Number.isInteger) ||
    start < 1 ||
    end - start + 1 !== count ||
    end > total ||
    total > MAX_TABLE_ROWS
  )
    return;
  return { start, end, total };
}

// A read can never mint an action proof, a field reference or a submission receipt.
// Do not fall back to parsing the ordinary snapshot from older extensions.
export function pageObservation(
  input: Record<string, unknown>,
  expectedId?: string,
  mode?: 'page' | 'scroll'
) {
  const { readId, readLines, followId } = input;
  if (
    input.blocked ||
    input.notExecuted ||
    input.login ||
    !isId(readId) ||
    (followId !== undefined && (!isId(followId) || followId === readId)) ||
    (expectedId !== undefined && readId !== expectedId) ||
    !Array.isArray(readLines) ||
    !readLines.length ||
    readLines.length > 120
  )
    return;
  const lines: string[] = [];
  for (const line of readLines) {
    if (
      typeof line !== 'string' ||
      !line ||
      line.length > 500 ||
      line !== line.normalize('NFC').trim().replace(/\s+/g, ' ') ||
      /@[tb]\d+\b|[\u200b\u202a-\u202e\u2066-\u2069]/iu.test(line)
    )
      return;
    lines.push(line);
  }
  const text = lines.join('\n');
  if (text.length > 14000 || text !== input.text) return;
  const readTables = validateTables(input.readTables, lines);
  if ((input.readTables !== undefined || followId !== undefined) && !readTables) return;
  let readSources: string[] | undefined;
  if (input.readSources !== undefined) {
    if (!readTables || mode) return;
    readSources = sourceLabels(input.readSources, lines, readTables, readId, followId);
    if (!readSources) return;
  }
  const observation = { text, readId, readLines: lines, readTables, readSources, followId };
  const { advanceId } = input;
  if (!mode) {
    if (input.page !== undefined || input.range !== undefined || advanceId !== undefined) return;
    return { ...observation, page: undefined, range: undefined, advanceId: undefined };
  }
  if (followId !== undefined || readTables?.length !== 1 || !readTables[0].complete) return;
  const { start, count, headers } = readTables[0];
  if (lines.slice(start, start + count).some((line) => line.split(' | ').length !== headers.length)) return;
  const page = pagePosition(input.page);
  const range = rowRange(input.range, count);
  if (mode === 'scroll' ? !range || input.page !== undefined : !page || input.range !== undefined) return;
  const more = range ? range.end < range.total : page && page.index < page.total;
  // A confirmation permits exactly one movement, scoped to the same mode.
  if (expectedId && more) {
    if (!isId(advanceId) || advanceId === readId) return;
    return { ...observation, page, range, advanceId };
  }
  if (advanceId !== undefined) return;
  return { ...observation, page, range, advanceId: undefined };
}

function readTargets(targets: unknown[]): FieldTarget[] | undefined {
  const result: FieldTarget[] = [];
  const ids = new Set<string>();
  for (const item of targets) {
    if (
      !item ||
      typeof item !== 'object' ||
      !('ref' in item) ||
      typeof item.ref !== 'string' ||
      !/^t[1-9]\d{0,2}$/.test(item.ref) ||
      ids.has(item.ref) ||
      !('label' in item) ||
      !isLabel(item.label)
    )
      return;
    const { ref, label } = item;
    ids.add(ref);
    if (!('kind' in item) || item.kind === 'text') result.push({ ref, label });
    else if (item.kind === 'manual') result.push({ ref, label, kind: 'manual' });
    else if (item.kind === 'checkbox' && 'checked' in item && typeof item.checked === 'boolean')
      result.push({ ref, label, kind: 'checkbox', checked: item.checked });
    else if (
      item.kind === 'select' &&
      'options' in item &&
      Array.isArray(item.options) &&
      item.options.length <= 120 &&
      item.options.every(isLabel)
    )
      result.push({ ref, label, kind: 'select', options: item.options });
    else return;
  }
  return result;
}

function fieldEvidence(command: Command, input: Record<string, unknown>): Partial<Reply> {
  if (input.blocked || input.login || input.notExecuted) return {};
  const { fillId, labels, fieldChecks, fieldTargets } = input;
  if (
    command.action === 'inspect_fields' &&
    isId(fillId) &&
    fillId !== command.fillId &&
    Array.isArray(labels) &&
    labels.length === command.fields?.length &&
    labels.every(isLabel) &&
    new Set(labels).size === labels.length
  )
    return { fillId, labels };
  const matched = isId(fillId) && command.fillId === fillId;
  if (command.action === 'inspect' && matched) return { fillId };
  if (command.action !== 'snapshot') return {};
  const reply: Partial<Reply> = {};
  if (Array.isArray(fieldTargets) && fieldTargets.length <= 120) {
    reply.fieldTargets = readTargets(fieldTargets);
    reply.supportsChoices = Boolean(reply.fieldTargets && input.supportsChoices === true);
  }
  if (
    matched &&
    Array.isArray(fieldChecks) &&
    fieldChecks.length > 0 &&
    fieldChecks.length <= 12 &&
    fieldChecks.every((check) => typeof check === 'boolean')
  ) {
    reply.fillId = fillId;
    reply.fieldChecks = fieldChecks;
  }
  return reply;
}

function equals(actual: unknown, expected?: string) {
  return (
    typeof actual === 'string' &&
    expected &&
    actual.length === expected.length &&
    Buffer.byteLength(actual) === expected.length &&
    timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
  );
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('请求过大。');
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('请求格式无效。');
  return value;
}

export class TabHandoff {
  private server?: ReturnType<typeof createServer>;
  private pairing?: { token: string; expires: number };
  private readonly grants = new Map<string, Grant>();

  constructor(private readonly openSession: (origin: string) => string) {}

  async pair() {
    if (!this.server?.listening) {
      this.server ??= createServer((req, res) => void this.handle(req, res));
      const server = this.server;
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
    }
    this.pairing = { token: secret(), expires: Date.now() + 5 * 60_000 };
    return this.pairing.token;
  }

  origin(sessionId: string) {
    return this.grants.get(sessionId)?.origin;
  }

  revoke() {
    this.pairing = undefined;
    for (const grant of this.grants.values()) grant.pending?.finish();
    this.grants.clear();
  }

  close() {
    this.revoke();
    this.server?.close();
  }

  async run(sessionId: string, command: Command, signal: AbortSignal): Promise<Reply> {
    signal.throwIfAborted();
    const grant = this.grants.get(sessionId);
    if (!grant || Date.now() - grant.touched > 90_000)
      throw new Error('浏览器接管已离线。请在原标签页重新授权。');
    if (grant.pending) throw new Error('该标签页正在执行另一个动作。');
    return new Promise((resolve, reject) => {
      const finish = (reply?: Reply) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancelled);
        grant.pending = undefined;
        if (reply) resolve(reply);
        else reject(new Error('浏览器动作未返回结果。请先重新读取原标签页，核对实际结果。'));
      };
      const cancelled = () => finish();
      const timer = setTimeout(cancelled, 12_000);
      grant.pending = { id: randomUUID(), command, sent: false, finish };
      signal.addEventListener('abort', cancelled, { once: true });
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const origin = req.headers.origin ?? '';
    const send = (code: number, data: unknown) => {
      res.writeHead(code, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        ...(extensionOrigin.test(origin) ? { 'Access-Control-Allow-Origin': origin } : {})
      });
      res.end(JSON.stringify(data));
    };
    if (req.headers.host !== `127.0.0.1:${port}` || !extensionOrigin.test(origin)) return send(403, {});
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'POST');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
      return send(200, {});
    }
    if (req.method !== 'POST' || req.headers['content-type'] !== 'application/json') return send(405, {});
    const token = req.headers.authorization?.replace(/^Bearer /, '');
    try {
      if (req.url === '/claim') {
        if (!this.pairing || Date.now() > this.pairing.expires || !equals(token, this.pairing.token))
          return send(401, {});
        const input = await body(req);
        const url = new URL(String(input.origin ?? ''));
        if (
          !['http:', 'https:'].includes(url.protocol) ||
          url.origin !== input.origin ||
          !Number.isInteger(input.tab) ||
          Number(input.tab) < 0 ||
          this.grants.size >= 12
        )
          return send(400, {});
        const sessionId = this.openSession(url.origin);
        const grant = {
          token: secret(),
          extension: origin,
          origin: url.origin,
          tab: Number(input.tab),
          touched: Date.now()
        };
        this.grants.set(sessionId, grant);
        return send(200, { sessionId, token: grant.token });
      }
      const input = await body(req);
      const id = typeof input.sessionId === 'string' ? input.sessionId : '';
      const grant = this.grants.get(id);
      if (!grant || grant.extension !== origin || !equals(token, grant.token) || input.tab !== grant.tab)
        return send(401, {});
      grant.touched = Date.now();
      if (req.url === '/revoke') {
        this.grants.delete(id);
        grant.pending?.finish();
        return send(200, {});
      }
      if (req.url === '/poll') {
        const pending = grant.pending;
        if (!pending || pending.sent) return send(200, {});
        pending.sent = true;
        return send(200, { id: pending.id, command: pending.command });
      }
      if (req.url === '/still-current') {
        const pending = grant.pending;
        const active =
          pending?.sent === true && pending.id === input.id && pending.command.action === 'next_page';
        return send(200, { active });
      }
      if (req.url === '/result') {
        const pending = grant.pending;
        if (!pending?.sent || pending.id !== input.id || typeof input.text !== 'string') return send(409, {});
        const { action, receipt, receiptId } = pending.command;
        const advancing = action === 'next_page' || action === 'scroll_rows';
        if ((action === 'snapshot' && pending.command.readOnly) || advancing) {
          const mode =
            action === 'scroll_rows' || pending.command.scrollRows
              ? 'scroll'
              : action === 'next_page' || pending.command.pagination
                ? 'page'
                : undefined;
          const observation =
            pending.command.followId === input.followId || pending.command.readId
              ? pageObservation(input, pending.command.readId, mode)
              : undefined;
          pending.finish(
            observation
              ? { ...observation, blocked: false }
              : {
                  blocked: true,
                  notExecuted: !advancing || input.notExecuted === true,
                  tableIssue:
                    mode && input.blocked === true && typeof input.tableIssue === 'string'
                      ? tableIssues.get(input.tableIssue)
                      : undefined,
                  login: input.login === true,
                  upgradeRequired:
                    !input.blocked && !input.login && !input.notExecuted && !input.readId && !input.readLines,
                  text: '未能核实授权标签页的正文。'
                }
          );
          return send(200, {});
        }
        const acceptsReceipt =
          receipt &&
          (action === 'inspect' || (action === 'snapshot' && receiptId && receiptId === input.receiptId));
        pending.finish({
          ...fieldEvidence(pending.command, input),
          text: input.text.slice(0, 14000),
          effect:
            action === 'inspect' &&
            (input.effect === 'submit' || input.effect === 'navigate' || input.effect === 'click')
              ? input.effect
              : undefined,
          receiptId:
            acceptsReceipt && !input.blocked && !input.notExecuted && !input.login && isId(input.receiptId)
              ? input.receiptId
              : undefined,
          proof: typeof input.proof === 'string' ? input.proof.slice(0, 8192) : undefined,
          blocked: input.blocked === true,
          login: input.login === true,
          notExecuted: input.notExecuted === true
        });
        return send(200, {});
      }
      return send(404, {});
    } catch {
      return send(400, {});
    }
  }
}
