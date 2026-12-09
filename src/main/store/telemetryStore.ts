import * as fs from 'node:fs';
import * as path from 'node:path';

export type TelemetryRouteKind = 'fast_lane' | 'local_4b' | 'hybrid_escalated' | 'cloud';

export interface TurnTelemetryRecord {
  ts: number;
  route: TelemetryRouteKind;
  status: string;
  durationMs: number;
  firstTokenMs?: number;
  promptTokens: number;
  completionTokens: number;
  tools: Array<{ name: string; status: string; durationMs: number }>;
  escalationReason?: string;
}

export interface TelemetryToolStat {
  name: string;
  calls: number;
  errors: number;
  successRate: number;
  avgMs: number;
}

export interface TelemetrySummary {
  totalTurns: number;
  successRate: number;
  avgDurationMs: number;
  p95DurationMs: number;
  avgFirstTokenMs: number;
  totalTokens: number;
  routeBreakdown: Record<TelemetryRouteKind, number>;
  topTools: TelemetryToolStat[];
  failureHotspots: TelemetryToolStat[];
}

const MAX_RECORDS = 500;

export function appendTurnTelemetry(filePath: string, record: TurnTelemetryRecord): void {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, JSON.stringify(record) + '\n', { encoding: 'utf-8', mode: 0o600 });

    // Periodically trim if file grows past 600 lines
    const stat = fs.statSync(filePath);
    if (stat.size > 380 * 1024) {
      const lines = fs
        .readFileSync(filePath, 'utf-8')
        .split('\n')
        .filter(Boolean);
      if (lines.length > MAX_RECORDS) {
        fs.writeFileSync(filePath, lines.slice(-MAX_RECORDS).join('\n') + '\n', {
          encoding: 'utf-8',
          mode: 0o600
        });
      }
    }
  } catch {}
}

export function loadTurnTelemetry(filePath: string, limit = MAX_RECORDS): TurnTelemetryRecord[] {
  try {
    if (!fs.existsSync(filePath)) return [];
    const lines = fs
      .readFileSync(filePath, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .slice(-limit);
    const out: TurnTelemetryRecord[] = [];
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj.ts === 'number' && typeof obj.durationMs === 'number') {
          out.push(obj as TurnTelemetryRecord);
        }
      } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

export function clearTurnTelemetry(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) fs.rmSync(filePath, { force: true });
  } catch {}
}

export function summarizeTelemetry(records: TurnTelemetryRecord[]): TelemetrySummary {
  const breakdown: Record<TelemetryRouteKind, number> = {
    fast_lane: 0,
    local_4b: 0,
    hybrid_escalated: 0,
    cloud: 0
  };
  if (records.length === 0) {
    return {
      totalTurns: 0,
      successRate: 100,
      avgDurationMs: 0,
      p95DurationMs: 0,
      avgFirstTokenMs: 0,
      totalTokens: 0,
      routeBreakdown: breakdown,
      topTools: [],
      failureHotspots: []
    };
  }

  let okCount = 0;
  let totalDur = 0;
  let totalTokens = 0;
  let ttftSum = 0;
  let ttftCount = 0;
  const durations: number[] = [];
  const toolAcc = new Map<string, { calls: number; errors: number; durSum: number }>();

  for (const r of records) {
    if (r.route in breakdown) breakdown[r.route]++;
    if (['completed', 'answered'].includes(r.status)) okCount++;
    const dur = Math.max(0, Number(r.durationMs) || 0);
    totalDur += dur;
    durations.push(dur);
    totalTokens += (Number(r.promptTokens) || 0) + (Number(r.completionTokens) || 0);
    if (typeof r.firstTokenMs === 'number' && r.firstTokenMs > 0) {
      ttftSum += r.firstTokenMs;
      ttftCount++;
    }
    for (const t of r.tools || []) {
      const entry = toolAcc.get(t.name) || { calls: 0, errors: 0, durSum: 0 };
      entry.calls++;
      if (t.status === 'error') entry.errors++;
      entry.durSum += Math.max(0, Number(t.durationMs) || 0);
      toolAcc.set(t.name, entry);
    }
  }

  durations.sort((a, b) => a - b);
  const p95Idx = Math.min(durations.length - 1, Math.floor(durations.length * 0.95));

  const toolStats: TelemetryToolStat[] = Array.from(toolAcc.entries()).map(([name, s]) => ({
    name,
    calls: s.calls,
    errors: s.errors,
    successRate: Math.round(((s.calls - s.errors) / Math.max(1, s.calls)) * 100),
    avgMs: Math.round(s.durSum / Math.max(1, s.calls))
  }));

  const topTools = [...toolStats].sort((a, b) => b.calls - a.calls).slice(0, 8);
  const failureHotspots = toolStats
    .filter((t) => t.errors > 0)
    .sort((a, b) => b.errors - a.errors || a.successRate - b.successRate)
    .slice(0, 5);

  return {
    totalTurns: records.length,
    successRate: Math.round((okCount / records.length) * 100),
    avgDurationMs: Math.round(totalDur / records.length),
    p95DurationMs: Math.round(durations[p95Idx] || 0),
    avgFirstTokenMs: ttftCount > 0 ? Math.round(ttftSum / ttftCount) : 0,
    totalTokens,
    routeBreakdown: breakdown,
    topTools,
    failureHotspots
  };
}
