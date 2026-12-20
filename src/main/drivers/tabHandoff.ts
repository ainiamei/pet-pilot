import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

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

type Command = {
  action: 'snapshot' | 'inspect' | 'inspect_fields' | 'fill_fields' | 'click_ref';
  readOnly?: true;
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
  upgradeRequired?: boolean;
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

// A read can never mint an action proof, a field reference or a submission receipt.
// Do not fall back to parsing the ordinary snapshot from older extensions.
export function pageObservation(input: Record<string, unknown>, expectedId?: string) {
  const { readId, readLines } = input;
  if (
    input.blocked ||
    input.notExecuted ||
    input.login ||
    !isId(readId) ||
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
  if (text.length <= 14000 && text === input.text) return { text, readId, readLines: lines };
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
      if (req.url === '/result') {
        const pending = grant.pending;
        if (!pending?.sent || pending.id !== input.id || typeof input.text !== 'string') return send(409, {});
        const { action, receipt, receiptId } = pending.command;
        if (action === 'snapshot' && pending.command.readOnly) {
          const observation = pageObservation(input, pending.command.readId);
          pending.finish(
            observation
              ? { ...observation, blocked: false }
              : {
                  blocked: true,
                  notExecuted: true,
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
