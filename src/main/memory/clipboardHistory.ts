import * as path from 'node:path';
import { redactSecrets } from '../security/securityGuard';
import { readJsonWithBackupRecovery, writeJsonAtomicSync } from '../store/atomicPersistence';

export type ClipboardItemKind =
  | 'url'
  | 'file_path'
  | 'code'
  | 'tracking_or_id'
  | 'contact_or_email'
  | 'text';

export interface ClipboardHistoryEntry {
  id: string;
  text: string;
  preview: string;
  kind: ClipboardItemKind;
  sourceApp?: string;
  copiedAt: number;
  copyCount: number;
}

const PASSWORD_MANAGER_APPS = [
  '1password',
  'keychain access',
  '钥匙串访问',
  'bitwarden',
  'keepass',
  'lastpass',
  'dashlane',
  'enpass',
  'nordpass',
  'proton pass',
  'secrets'
];

const PURE_SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /^(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{15,}|AKIA[0-9A-Z]{16})$/,
  /^Bearer\s+[A-Za-z0-9._-]{24,}$/i
];

export function isSensitiveClipboardEntry(text: string, sourceApp?: string): boolean {
  const appLower = (sourceApp || '').trim().toLowerCase();
  if (appLower && PASSWORD_MANAGER_APPS.some((p) => appLower.includes(p))) {
    return true;
  }
  const trimmed = (text || '').trim();
  if (!trimmed) return true;
  return PURE_SECRET_PATTERNS.some((re) => re.test(trimmed));
}

export function classifyClipboardKind(raw: string): ClipboardItemKind {
  const s = raw.trim();
  if (/^https?:\/\/\S+$/i.test(s)) return 'url';
  if (/^(?:\/(?:Users|Applications|Volumes|tmp|var|etc)\/\S+|~\/\S+|[A-Za-z]:\\\S+)$/.test(s)) {
    return 'file_path';
  }
  if (/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(s) || /^1[3-9]\d{9}$/.test(s)) {
    return 'contact_or_email';
  }
  if (
    /^(?:SF|YT|ZT|YD|JD|JT|EMS)\d{10,16}$/i.test(s) ||
    /^\d{12,20}$/.test(s) ||
    /(?:快递单号|运单号|订单号|税号|发票号|校验码)\s*[:：]?\s*[A-Za-z0-9-]{6,}/.test(s)
  ) {
    return 'tracking_or_id';
  }
  if (
    (s.includes('\n') && /(?:function\s|const\s|import\s|export\s|def\s|class\s|SELECT\s|=>|\{\s*$)/m.test(s)) ||
    /^\{[\s\S]*\}$/.test(s)
  ) {
    return 'code';
  }
  return 'text';
}

const KIND_HINTS: Record<ClipboardItemKind, string[]> = {
  url: ['网址', '链接', '网页', 'url', 'link', 'http'],
  file_path: ['路径', '文件', '目录', 'path', 'file'],
  code: ['代码', 'json', '脚本', 'code', 'sql'],
  tracking_or_id: ['快递', '单号', '运单', '订单', '税号', '发票', '顺丰', '圆通', '中通', '京东', '编号'],
  contact_or_email: ['邮箱', '邮件', '手机', '电话', 'email', 'phone'],
  text: ['文本', '文字', '段落', '摘录']
};

export function formatRelativeAge(ts: number, now = Date.now()): string {
  const sec = Math.max(0, Math.floor((now - ts) / 1000));
  if (sec < 60) return '刚刚';
  const mins = Math.floor(sec / 60);
  if (mins < 60) return `${mins}分钟前`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}小时前`;
  const days = Math.floor(hrs / 24);
  return `${days}天前`;
}

export class ClipboardHistoryStore {
  private filePath?: string;
  private maxEntries: number;
  private entries: ClipboardHistoryEntry[] = [];
  private lastObservedRaw = '';
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(opts?: { filePath?: string; maxEntries?: number }) {
    this.filePath = opts?.filePath;
    this.maxEntries = Math.max(20, Math.min(300, opts?.maxEntries ?? 120));
    if (this.filePath) {
      const loaded = readJsonWithBackupRecovery<{ entries?: ClipboardHistoryEntry[] }>(this.filePath);
      if (loaded.data && Array.isArray(loaded.data.entries)) {
        this.entries = loaded.data.entries.slice(0, this.maxEntries);
      }
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    try {
      writeJsonAtomicSync(
        this.filePath,
        { version: 1, updatedAt: Date.now(), entries: this.entries },
        { mode: 0o600 }
      );
    } catch {}
  }

  record(rawText: string, sourceApp?: string, timestamp = Date.now()): ClipboardHistoryEntry | null {
    const trimmed = (rawText || '').trim();
    if (!trimmed || trimmed.length > 24_000) return null;
    if (isSensitiveClipboardEntry(trimmed, sourceApp)) return null;

    const sanitized = redactSecrets(trimmed).slice(0, 6000);
    if (!sanitized) return null;

    const existingIdx = this.entries.findIndex((e) => e.text === sanitized);
    if (existingIdx >= 0) {
      const existing = this.entries[existingIdx];
      existing.copiedAt = timestamp;
      existing.copyCount += 1;
      if (sourceApp) existing.sourceApp = sourceApp;
      this.entries.splice(existingIdx, 1);
      this.entries.unshift(existing);
      this.persist();
      return existing;
    }

    const kind = classifyClipboardKind(sanitized);
    const preview = sanitized.replace(/\s+/g, ' ').slice(0, 110);
    const entry: ClipboardHistoryEntry = {
      id: `clip_${timestamp}_${Math.random().toString(36).slice(2, 6)}`,
      text: sanitized,
      preview,
      kind,
      sourceApp: sourceApp?.trim() || undefined,
      copiedAt: timestamp,
      copyCount: 1
    };

    this.entries.unshift(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries = this.entries.slice(0, this.maxEntries);
    }
    this.persist();
    return entry;
  }

  list(limit = 15, kind?: ClipboardItemKind): ClipboardHistoryEntry[] {
    const filtered = kind ? this.entries.filter((e) => e.kind === kind) : this.entries;
    return filtered.slice(0, Math.max(1, Math.min(50, limit)));
  }

  search(query: string, limit = 10, kind?: ClipboardItemKind): ClipboardHistoryEntry[] {
    const q = (query || '').trim().toLowerCase();
    const pool = kind ? this.entries.filter((e) => e.kind === kind) : this.entries;
    if (!q) return pool.slice(0, limit);

    const tokens = q
      .split(/[\s,，、/]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 1);

    const now = Date.now();
    const scored = pool
      .map((entry) => {
        const hay = `${entry.text} ${entry.sourceApp || ''}`.toLowerCase();
        const hints = KIND_HINTS[entry.kind] || [];
        let score = 0;

        if (hay.includes(q)) score += 10;
        for (const tok of tokens) {
          if (hay.includes(tok)) score += 4;
          if (hints.some((h) => h.includes(tok) || tok.includes(h))) score += 3;
        }

        if (score > 0) {
          const ageHours = Math.max(0, (now - entry.copiedAt) / 3_600_000);
          score += Math.max(0, 2 - ageHours * 0.15);
        }
        return { entry, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || b.entry.copiedAt - a.entry.copiedAt);

    return scored.slice(0, Math.max(1, Math.min(30, limit))).map((x) => x.entry);
  }

  clear(): void {
    this.entries = [];
    this.lastObservedRaw = '';
    this.persist();
  }

  startMonitoring(
    readClipboard: () => string,
    getFrontmostApp?: () => string | undefined,
    intervalMs = 1800
  ): void {
    this.stopMonitoring();
    try {
      this.lastObservedRaw = readClipboard() || '';
    } catch {}
    this.timer = setInterval(() => {
      try {
        const current = readClipboard() || '';
        if (!current || current === this.lastObservedRaw) return;
        this.lastObservedRaw = current;
        const appName = getFrontmostApp?.();
        this.record(current, appName);
      } catch {}
    }, intervalMs);
    this.timer.unref?.();
  }

  stopMonitoring(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

let sharedClipboardHistory: ClipboardHistoryStore | undefined;

export function getSharedClipboardHistory(dataDir?: string): ClipboardHistoryStore {
  if (!sharedClipboardHistory) {
    sharedClipboardHistory = new ClipboardHistoryStore({
      filePath: dataDir ? path.join(dataDir, 'clipboard-history.json') : undefined,
      maxEntries: 150
    });
  }
  return sharedClipboardHistory;
}

export function formatClipboardHistoryForTool(
  entries: ClipboardHistoryEntry[],
  heading = '📋 剪贴板时间轴'
): string {
  if (entries.length === 0) {
    return `${heading}：暂无匹配的历史剪贴板记录。`;
  }
  const now = Date.now();
  const lines = entries.map((e, i) => {
    const meta = [
      formatRelativeAge(e.copiedAt, now),
      e.kind,
      e.sourceApp ? `来自 ${e.sourceApp}` : ''
    ]
      .filter(Boolean)
      .join(' · ');
    return `${i + 1}. [${meta}]\n   ${e.text.slice(0, 420)}`;
  });
  return `${heading}（共 ${entries.length} 条，已自动跳过密码管理器与脱敏敏感密钥）：\n${lines.join('\n')}`;
}
