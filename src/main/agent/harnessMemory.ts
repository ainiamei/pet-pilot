import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AgentSession, BrowserProfile, ChatMessage } from '../../shared/types';
import type { ObservationSurface } from './actionObservations';
import { classifyHarnessTool, collectHarnessEvidence, type HarnessEvidence } from './harnessEvidence';
import type { HarnessReplayValidator } from './harnessLearning';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export function browserOrigin(value?: string): string | undefined {
  try {
    const parsed = new URL(value ?? '');
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.origin;
  } catch {}
}

function features(prompt: string): string[] {
  const text = prompt.normalize('NFKC').toLowerCase()
    .replace(/https?:\/\/[^\s，。；]+/g, ' ')
    .replace(/填写|填入|填上|录入|填好|填一下|\b(?:populate|fill in|fill out|enter)\b/g, '填写')
    .replace(/核对|查验|检查|验证|复核|确认|\b(?:check|verify|review)\b/g, '核对')
    .replace(/备注|说明栏|notes? field/g, '备注')
    .replace(/保存|交付|输出|另存|\b(?:deliver|export|save)\b/g, '交付')
    .replace(/请|帮我|一下|然后|完成|重新|再|\b(?:please|then|again|the|and)\b/g, ' ');
  const words = text.match(/[a-z0-9_]{2,}/g) ?? [];
  const phrases = text.match(/[\p{Script=Han}]{2,}/gu) ?? [];
  const pairs = phrases.flatMap((phrase) => {
    const chars = Array.from(phrase);
    return chars.slice(1).map((char, index) => chars[index] + char);
  });
  return [...new Set([...words, ...pairs])].slice(0, 160).map(digest);
}

const scopeFor = (evidence: HarnessEvidence): ObservationSurface | undefined => {
  if (evidence.family === 'browser' || evidence.family === 'desktop') return evidence.family;
  if (evidence.family === 'office' || evidence.check === 'artifact' && evidence.family === 'task') return 'file';
};

function requestedActions(prompt: string): Set<HarnessEvidence['action']> {
  const actions = new Set<HarnessEvidence['action']>();
  if (/填(?:写|入|上|个|表|好)|录入|字段|选择|下拉|\b(?:fill|populate|select|enter)\b/i.test(prompt)) actions.add('browser_fields');
  if (/送出|发送|提交|上传|\b(?:send|submit|upload)\b/i.test(prompt)) actions.add('browser_submit');
  if (/下载|\bdownload\b/i.test(prompt)) actions.add('browser_download');
  if (/点击|点开|打开|\b(?:click|open|navigate)\b/i.test(prompt)) {
    actions.add('browser_target');
    actions.add('desktop_target');
  }
  if (/填写|填入|输入|修改|编辑|录入|\b(?:fill|type|edit|enter|set)\b/i.test(prompt)) actions.add('desktop_value');
  if (/文件|文档|导出|交付|写入|保存|\b(?:file|document|export|save|write)\b/i.test(prompt)) {
    actions.add('office_artifact');
    actions.add('task_result');
  }
  return actions;
}

interface RecordEntry {
  id: string;
  workspace: string;
  features: string[];
  surface: ObservationSurface;
  site?: string;
  profile?: BrowserProfile;
  action: HarnessEvidence['action'];
  outcome: 'feedback' | 'verified';
  recovered?: boolean;
  updatedAt: number;
}

export class HarnessMemory {
  private entries: RecordEntry[] = [];
  private ignored = new Set<string>();

  constructor(private readonly file: string) {
    try {
      const stored = JSON.parse(readFileSync(file, 'utf8'));
      if (stored.version !== 1 || !Array.isArray(stored.entries) || !Array.isArray(stored.ignored)) return;
      this.entries = stored.entries.filter((item: RecordEntry) => item && typeof item.id === 'string' &&
        Array.isArray(item.features) && ['browser', 'desktop', 'file'].includes(item.surface) &&
        ['verified', 'feedback'].includes(item.outcome)).slice(0, 1500);
      this.ignored = new Set(stored.ignored.filter((id: unknown) => typeof id === 'string').slice(0, 3000));
    } catch {}
  }

  private save() {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      writeFileSync(this.file + '.tmp', JSON.stringify({ version: 1, entries: this.entries, ignored: [...this.ignored] }), { mode: 0o600 });
      renameSync(this.file + '.tmp', this.file);
    } catch (error) { console.warn('无法保存长期核验经验：', (error as NodeJS.ErrnoException).code); }
  }

  remember(session: AgentSession, original: ChatMessage, reply: ChatMessage): boolean {
    if (this.ignored.has(reply.id)) return false;
    const evidence = collectHarnessEvidence(reply);
    if (!evidence || evidence.outcome === 'unconfirmed') return false;
    const surface = scopeFor(evidence);
    if (!surface) return false;
    const call = reply.wrongActionToolId ? reply.toolCalls?.find((entry) => entry.id === reply.wrongActionToolId)
      : reply.toolCalls?.slice().reverse().find((entry) => classifyHarnessTool(entry).operation === evidence.operation);
    const site = surface === 'browser' ? browserOrigin(call?.harnessBrowserOrigin ??
      (typeof call?.args?.url === 'string' ? call.args.url : undefined)) : undefined;
    if (surface === 'browser' && (!site || !reply.harnessBrowserProfile)) return false;
    if (evidence.outcome === 'verified' && !['browser_fields', 'desktop_value', 'office_artifact', 'task_result'].includes(evidence.action)) return false;
    const tokens = features(original.content);
    if (tokens.length < 2) return false;
    this.entries = [{
      id: reply.id, workspace: digest(session.workspaceDir), features: tokens, surface,
      site: site && digest(site), profile: surface === 'browser' ? reply.harnessBrowserProfile : undefined,
      action: evidence.action, outcome: evidence.outcome,
      recovered: evidence.recovery === 'verified_retry' || undefined, updatedAt: reply.createdAt
    }, ...this.entries.filter((entry) => entry.id !== reply.id)].slice(0, 1500);
    this.save();
    return true;
  }

  revoke(id: string) {
    this.entries = this.entries.filter((entry) => entry.id !== id);
    this.ignored.add(id);
    if (this.ignored.size > 3000) this.ignored.delete(this.ignored.values().next().value!);
    this.save();
  }

  isRevoked(id: string) { return this.ignored.has(id); }

  prime(replay: HarnessReplayValidator) {
    for (const surface of new Set(this.entries.map((entry) => entry.surface))) replay.check(surface);
  }

  match(workspace: string, prompt: string, profile?: BrowserProfile, origin?: string): Array<Pick<RecordEntry, 'surface' | 'outcome' | 'action' | 'recovered'>> {
    const work = digest(workspace);
    const site = origin && digest(origin);
    const tokens = new Set(features(prompt));
    const action = requestedActions(prompt);
    if (tokens.size < 2 || !action.size) return [];
    const matches = [];
    for (const entry of this.entries) {
      if (work !== entry.workspace || !action.has(entry.action) ||
          entry.surface === 'browser' && (!site || entry.site !== site || entry.profile !== profile)) continue;
      const overlap = entry.features.filter((token) => tokens.has(token)).length;
      if (overlap >= 2 && overlap / (tokens.size + entry.features.length - overlap) >= 0.48) {
        const { surface, outcome, action, recovered } = entry;
        matches.push({ surface, outcome, action, recovered: recovered === true });
      }
      if (matches.length >= 6) break;
    }
    return matches;
  }
}
