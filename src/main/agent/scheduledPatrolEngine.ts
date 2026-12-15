import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { appendAuditEntry } from './auditTrailStore';

export interface ScheduledPatrolJob {
  id: string;
  name: string;
  scheduleInput: string;
  cron: string;
  prompt: string;
  workspaceDir: string;
  enabled: boolean;
  notifyChannel?: 'desktop' | 'wechat' | 'feishu' | 'none';
  createdAt: string;
  lastRunAt?: string;
  lastStatus?: 'ok' | 'error';
  lastSummary?: string;
  runCount: number;
}

const WEEKDAY_MAP: Record<string, number> = {
  日: 0,
  天: 0,
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6
};

/**
 * Compiles Chinese natural-language schedule expressions or standard 5-field Cron expressions
 * into a normalized 5-field cron string (`min hour dom mon dow`).
 */
export function compilePatrolSchedule(input: string): { ok: boolean; cron?: string; description?: string; error?: string } {
  const raw = String(input || '').trim();
  if (!raw) return { ok: false, error: '排程表达式不能为空' };

  // 1. Standard 5-field cron: "0 9 * * 1-5" or "*/15 * * * *"
  const fields = raw.split(/\s+/);
  if (fields.length === 5 && fields.every((f) => /^[\d*,/-]+$/.test(f))) {
    return { ok: true, cron: fields.join(' '), description: `Cron (${fields.join(' ')})` };
  }

  // 2. Every N minutes: "每 30 分钟" / "每隔15分钟"
  const everyMin = /^每(?:隔)?\s*(\d{1,2})\s*分钟?$/u.exec(raw);
  if (everyMin) {
    const n = Number(everyMin[1]);
    if (n >= 1 && n <= 59) {
      return { ok: true, cron: `*/${n} * * * *`, description: `每 ${n} 分钟执行一次` };
    }
  }

  // 3. Every N hours: "每 2 小时" / "每小时"
  if (/^每(?:隔)?\s*1?\s*小时$/u.test(raw)) {
    return { ok: true, cron: '0 * * * *', description: '每小时整点执行' };
  }
  const everyHr = /^每(?:隔)?\s*(\d{1,2})\s*小时$/u.exec(raw);
  if (everyHr) {
    const n = Number(everyHr[1]);
    if (n >= 1 && n <= 23) {
      return { ok: true, cron: `0 */${n} * * *`, description: `每 ${n} 小时执行一次` };
    }
  }

  // 4. Weekly / Weekday / Daily with time: "每周五下午 6 点", "工作日早上 9:30", "每天 8 点半"
  const timeMatch =
    /^(每天|每日|工作日|每(?:个)?周([日天一二三四五六]))\s*(早上|上午|中午|下午|傍晚|晚上)?\s*(\d{1,2})\s*(?:[:：点时])\s*(?:(\d{1,2})\s*分?|半)?$/u.exec(
      raw
    );
  if (timeMatch) {
    const freq = timeMatch[1];
    const wdChar = timeMatch[2];
    const period = timeMatch[3] || '';
    let hour = Number(timeMatch[4]);
    const minute = timeMatch[0].includes('半') && !timeMatch[5] ? 30 : timeMatch[5] ? Number(timeMatch[5]) : 0;

    if (hour > 23 || minute > 59) return { ok: false, error: `时间超出范围：${raw}` };
    if (/下午|傍晚|晚上/.test(period) && hour < 12) hour += 12;
    else if (/中午/.test(period) && hour < 11) hour += 12;
    else if (/早上|上午/.test(period) && hour === 12) hour = 0;

    let dow = '*';
    if (freq === '工作日') dow = '1-5';
    else if (wdChar && wdChar in WEEKDAY_MAP) dow = String(WEEKDAY_MAP[wdChar]);

    const cron = `${minute} ${hour} * * ${dow}`;
    return { ok: true, cron, description: `${raw} (${cron})` };
  }

  return {
    ok: false,
    error: `无法解析排程「${raw}」（支持标准 5 段 Cron 或自然语言如「每天早上 9 点」「每 30 分钟」「每周五下午 6 点」）`
  };
}

function matchCronField(field: string, value: number): boolean {
  for (const part of field.split(',')) {
    const p = part.trim();
    if (!p) continue;
    if (p === '*') return true;
    const stepMatch = /^(\*|\d+-\d+)\/(\d+)$/.exec(p);
    if (stepMatch) {
      const step = Number(stepMatch[2]);
      if (step <= 0) continue;
      if (stepMatch[1] === '*') {
        if (value % step === 0) return true;
      } else {
        const [a, b] = stepMatch[1].split('-').map(Number);
        if (value >= a && value <= b && (value - a) % step === 0) return true;
      }
      continue;
    }
    const rangeMatch = /^(\d+)-(\d+)$/.exec(p);
    if (rangeMatch) {
      const a = Number(rangeMatch[1]);
      const b = Number(rangeMatch[2]);
      if (value >= a && value <= b) return true;
      continue;
    }
    if (/^\d+$/.test(p) && Number(p) === value) return true;
  }
  return false;
}

export function matchesCronExpression(cron: string, date: Date): boolean {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const [minF, hourF, domF, monF, dowF] = parts;
  return (
    matchCronField(minF, date.getMinutes()) &&
    matchCronField(hourF, date.getHours()) &&
    matchCronField(domF, date.getDate()) &&
    matchCronField(monF, date.getMonth() + 1) &&
    matchCronField(dowF, date.getDay())
  );
}

export function computeNextCronRun(cron: string, fromDate = new Date()): Date | null {
  const cursor = new Date(fromDate.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);
  // Scan up to 31 days (44,640 minutes)
  for (let i = 0; i < 44_640; i++) {
    if (matchesCronExpression(cron, cursor)) return cursor;
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  return null;
}

export class ScheduledPatrolStore {
  private readonly filePath: string;

  constructor(opts?: { filePath?: string; userHome?: string }) {
    this.filePath = opts?.filePath || path.join(opts?.userHome || os.homedir(), '.petpilot', 'patrols', 'jobs.json');
  }

  listJobs(): ScheduledPatrolJob[] {
    try {
      if (!fs.existsSync(this.filePath)) return [];
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf-8'));
      return Array.isArray(parsed?.jobs) ? parsed.jobs : [];
    } catch {
      return [];
    }
  }

  private writeJobs(jobs: ScheduledPatrolJob[]): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify({ version: 1, jobs }, null, 2), 'utf-8');
  }

  upsertJob(input: {
    id?: string;
    name: string;
    schedule: string;
    prompt: string;
    workspaceDir: string;
    enabled?: boolean;
    notifyChannel?: ScheduledPatrolJob['notifyChannel'];
  }): ScheduledPatrolJob {
    const compiled = compilePatrolSchedule(input.schedule);
    if (!compiled.ok || !compiled.cron) {
      throw new Error(compiled.error || '排程解析失败');
    }
    const jobs = this.listJobs();
    const existing = input.id ? jobs.find((j) => j.id === input.id) : undefined;
    const job: ScheduledPatrolJob = {
      id: existing?.id || input.id || `patrol_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
      name: input.name.trim(),
      scheduleInput: input.schedule.trim(),
      cron: compiled.cron,
      prompt: input.prompt.trim(),
      workspaceDir: path.resolve(input.workspaceDir || process.cwd()),
      enabled: input.enabled ?? existing?.enabled ?? true,
      notifyChannel: input.notifyChannel ?? existing?.notifyChannel ?? 'desktop',
      createdAt: existing?.createdAt || new Date().toISOString(),
      lastRunAt: existing?.lastRunAt,
      lastStatus: existing?.lastStatus,
      lastSummary: existing?.lastSummary,
      runCount: existing?.runCount ?? 0
    };
    const next = jobs.filter((j) => j.id !== job.id);
    next.push(job);
    this.writeJobs(next);
    return job;
  }

  deleteJob(id: string): boolean {
    const jobs = this.listJobs();
    const next = jobs.filter((j) => j.id !== id);
    if (next.length === jobs.length) return false;
    this.writeJobs(next);
    return true;
  }

  findDueJobs(now = new Date()): ScheduledPatrolJob[] {
    const minuteKey = now.toISOString().slice(0, 16);
    return this.listJobs().filter((j) => {
      if (!j.enabled) return false;
      if (j.lastRunAt && j.lastRunAt.slice(0, 16) === minuteKey) return false;
      return matchesCronExpression(j.cron, now);
    });
  }

  markJobRun(id: string, outcome: { ok: boolean; summary: string; runAt?: Date }): ScheduledPatrolJob | null {
    const jobs = this.listJobs();
    const target = jobs.find((j) => j.id === id);
    if (!target) return null;
    target.lastRunAt = (outcome.runAt || new Date()).toISOString();
    target.lastStatus = outcome.ok ? 'ok' : 'error';
    target.lastSummary = outcome.summary.slice(0, 400);
    target.runCount += 1;
    this.writeJobs(jobs);
    return target;
  }
}

export async function runPatrolJob(
  store: ScheduledPatrolStore,
  job: ScheduledPatrolJob,
  executor: (job: ScheduledPatrolJob) => Promise<{ ok: boolean; summary: string }>,
  opts?: { auditFilePath?: string }
): Promise<{ ok: boolean; summary: string; durationMs: number }> {
  const t0 = Date.now();
  let ok = false;
  let summary = '';
  try {
    const res = await executor(job);
    ok = Boolean(res.ok);
    summary = res.summary || (ok ? '巡检完成' : '巡检失败');
  } catch (err: any) {
    ok = false;
    summary = `巡检执行异常：${err?.message || String(err)}`;
  }
  const durationMs = Date.now() - t0;
  store.markJobRun(job.id, { ok, summary });
  appendAuditEntry(
    {
      category: 'patrol',
      toolName: 'scheduled_patrol',
      workspaceDir: job.workspaceDir,
      summary: `[巡检:${job.name}] ${summary}`,
      status: ok ? 'ok' : 'error',
      durationMs
    },
    { filePath: opts?.auditFilePath }
  );
  return { ok, summary, durationMs };
}
